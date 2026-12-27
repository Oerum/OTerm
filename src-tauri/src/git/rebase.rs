use crate::process::git_program;
use std::path::PathBuf;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebaseTodoInfo {
    pub action: String,
    pub commit: String,
    pub message: String,
}

fn rebase_todo_path(repo_root: &str) -> Result<PathBuf, String> {
    let mut cmd = crate::process::hidden_command(&git_program());
    cmd.current_dir(repo_root);
    cmd.arg("rev-parse").arg("--git-path").arg("rebase-merge");
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let message = stderr.trim();
        return Err(if message.is_empty() {
            "Failed to resolve rebase directory".into()
        } else {
            message.into()
        });
    }
    let git_path_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if git_path_str.is_empty() {
        return Err("Failed to resolve rebase directory".into());
    }
    Ok(PathBuf::from(repo_root)
        .join(git_path_str)
        .join("git-rebase-todo"))
}

fn has_forbidden_line_char(value: &str) -> bool {
    value
        .chars()
        .any(|ch| (ch.is_control() && ch != '\t') || matches!(ch, '\u{2028}' | '\u{2029}'))
}

const ALLOWED_TODO_ACTIONS: &[&str] = &[
    "pick", "p", "reword", "r", "edit", "e", "squash", "s", "fixup", "f", "drop", "d",
];

fn validate_rebase_todo(todo: &RebaseTodoInfo) -> Result<(), String> {
    if !ALLOWED_TODO_ACTIONS.contains(&todo.action.as_str()) {
        return Err("Unsupported rebase todo action".into());
    }
    if todo.commit.is_empty() || !todo.commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid rebase commit hash".into());
    }
    if has_forbidden_line_char(&todo.message) {
        return Err("Rebase commit message contains invalid control characters".into());
    }
    Ok(())
}

pub fn get_rebase_todo(repo_root: String) -> Result<Vec<RebaseTodoInfo>, String> {
    let path = rebase_todo_path(&repo_root)?;
    let content = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut todos = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.splitn(3, ' ').collect();
        if parts.len() >= 2 {
            todos.push(RebaseTodoInfo {
                action: parts[0].to_string(),
                commit: parts[1].to_string(),
                message: parts.get(2).unwrap_or(&"").to_string(),
            });
        }
    }
    Ok(todos)
}

pub fn set_rebase_todo(repo_root: String, todos: Vec<RebaseTodoInfo>) -> Result<(), String> {
    for t in &todos {
        validate_rebase_todo(t)?;
    }
    let path = rebase_todo_path(&repo_root)?;
    let mut out = String::new();
    for t in todos {
        out.push_str(&format!("{} {} {}\n", t.action, t.commit, t.message));
    }
    std::fs::write(path, out).map_err(|e| e.to_string())
}

pub fn git_rebase_action(repo_root: String, action: String) -> Result<(), String> {
    let flag = match action.as_str() {
        "continue" => "--continue",
        "abort" => "--abort",
        "skip" => "--skip",
        "quit" => "--quit",
        _ => return Err("Unsupported rebase action".into()),
    };
    let root = PathBuf::from(repo_root);
    let mut cmd = crate::process::hidden_command(&git_program());
    cmd.current_dir(&root);
    cmd.arg("rebase").arg(flag);

    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rebase_todo_parsing() {
        let dir = std::env::temp_dir().join(format!(
            "rebase_test_{}",
            std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos()
        ));
        std::fs::create_dir_all(dir.join(".git/rebase-merge")).unwrap();

        let _ = crate::process::hidden_command(&git_program())
            .arg("init")
            .current_dir(&dir)
            .output();

        let path = dir.join(".git/rebase-merge/git-rebase-todo");
        std::fs::write(&path, "pick 1234567 init\n# comment\nsquash 89abcdef feat").unwrap();

        let todos = get_rebase_todo(dir.to_string_lossy().into_owned()).unwrap();
        assert_eq!(todos.len(), 2);
        assert_eq!(todos[0].action, "pick");
        assert_eq!(todos[1].action, "squash");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn init_temp_repo(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join(".git/rebase-merge")).unwrap();
        let out = crate::process::hidden_command(&git_program())
            .arg("init")
            .current_dir(&dir)
            .output()
            .unwrap();
        assert!(out.status.success());
        dir
    }

    #[test]
    fn test_git_rebase_action_rejects_disallowed_flags() {
        let dir = init_temp_repo("rebase_action_test");
        let repo = dir.to_string_lossy().into_owned();
        for invalid in ["", "exec=echo unexpected", "--abort", "interactive", "root"] {
            let err = git_rebase_action(repo.clone(), invalid.into()).unwrap_err();
            assert_eq!(err, "Unsupported rebase action", "input: {invalid:?}");
        }
        for allowed in ["continue", "abort", "skip", "quit"] {
            assert_ne!(
                git_rebase_action(repo.clone(), allowed.into())
                    .err()
                    .as_deref(),
                Some("Unsupported rebase action"),
                "input: {allowed:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_set_rebase_todo_rejects_unsafe_entries_without_overwriting() {
        let dir = init_temp_repo("rebase_todo_validate");
        let todo_path = dir.join(".git/rebase-merge/git-rebase-todo");
        let original = "pick 1234567 init\n";
        std::fs::write(&todo_path, original).unwrap();
        let repo = dir.to_string_lossy().into_owned();

        let invalid_cases = [
            RebaseTodoInfo {
                action: "exec".into(),
                commit: "1234567".into(),
                message: "cmd".into(),
            },
            RebaseTodoInfo {
                action: "x".into(),
                commit: "1234567".into(),
                message: "cmd".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567\nexec".into(),
                message: "cmd".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "-C".into(),
                message: "cmd".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "".into(),
                message: "cmd".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "init\nexec cmd".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "init\rdrop 1234567".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "init\u{2028}drop 1234567".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "init\u{2029}drop 1234567".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "init\0drop 1234567".into(),
            },
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "init\x1b[31mred".into(),
            },
        ];

        for entry in invalid_cases {
            assert!(
                set_rebase_todo(repo.clone(), vec![entry]).is_err(),
                "expected invalid todo entry to fail"
            );
            assert_eq!(std::fs::read_to_string(&todo_path).unwrap(), original);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_set_rebase_todo_accepts_valid_actions_and_round_trips() {
        let dir = init_temp_repo("rebase_todo_valid");
        let repo = dir.to_string_lossy().into_owned();
        let todos = vec![
            RebaseTodoInfo {
                action: "pick".into(),
                commit: "0123abcd".into(),
                message: "first\tcommit".into(),
            },
            RebaseTodoInfo {
                action: "s".into(),
                commit: "89ABCDEF".into(),
                message: "second commit".into(),
            },
        ];

        set_rebase_todo(repo.clone(), todos).unwrap();
        let loaded = get_rebase_todo(repo).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].action, "pick");
        assert_eq!(loaded[0].commit, "0123abcd");
        assert_eq!(loaded[0].message, "first\tcommit");
        assert_eq!(loaded[1].action, "s");
        assert_eq!(loaded[1].commit, "89ABCDEF");
        assert_eq!(loaded[1].message, "second commit");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rebase_todo_errors_outside_git_repo() {
        let dir = std::env::temp_dir().join(format!("rebase_non_repo_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let decoys = dir.join("git-rebase-todo");
        std::fs::write(&decoys, "pick 1234567 decoy\n").unwrap();
        let repo = dir.to_string_lossy().into_owned();

        assert!(get_rebase_todo(repo.clone()).is_err());
        assert!(set_rebase_todo(
            repo,
            vec![RebaseTodoInfo {
                action: "pick".into(),
                commit: "1234567".into(),
                message: "safe".into(),
            }]
        )
        .is_err());
        assert_eq!(
            std::fs::read_to_string(&decoys).unwrap(),
            "pick 1234567 decoy\n"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
