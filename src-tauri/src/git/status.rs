mod queue;

use super::{
    find_git_root, find_main_repo_root, git_metadata_dir, git_output, GitFileEntry,
    GitSourceControlStatus, GitStatus,
};
use queue::{discover_root, StatusQueue};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

pub(super) async fn resolve_git_status(path: Option<String>) -> Result<GitStatus, String> {
    static QUEUE: LazyLock<Arc<StatusQueue<GitStatus>>> =
        LazyLock::new(|| StatusQueue::new(read_git_status));
    match resolve_status_root(path, true).await? {
        Some(root) => {
            let mut status = QUEUE.read(root.key).await?;
            status.repo_root = Some(root.display);
            status.main_repo_root = root.main;
            Ok(status)
        }
        None => Ok(GitStatus::default()),
    }
}

pub(super) async fn resolve_source_control(
    path: Option<String>,
) -> Result<GitSourceControlStatus, String> {
    static QUEUE: LazyLock<Arc<StatusQueue<GitSourceControlStatus>>> =
        LazyLock::new(|| StatusQueue::new(read_source_control));
    match resolve_status_root(path, false).await? {
        Some(root) => {
            let mut status = QUEUE.read(root.key).await?;
            status.repo_root = Some(root.display);
            Ok(status)
        }
        None => Ok(GitSourceControlStatus::default()),
    }
}

struct StatusRoot {
    key: PathBuf,
    display: String,
    main: Option<String>,
}

async fn resolve_status_root(
    path: Option<String>,
    summary: bool,
) -> Result<Option<StatusRoot>, String> {
    discover_root(move || {
        let cwd = match path {
            Some(value) => crate::fs::expand_path(&value)?,
            None => crate::fs::default_project_root()?,
        };
        Ok(cwd
            .is_dir()
            .then(|| find_git_root(cwd))
            .flatten()
            .map(|root| {
                let key = root.canonicalize().unwrap_or_else(|_| root.clone());
                let main = if summary {
                    find_main_repo_root(&root).map(|p| p.to_string_lossy().into_owned())
                } else {
                    None
                };
                StatusRoot {
                    key,
                    display: root.to_string_lossy().into_owned(),
                    main,
                }
            }))
    })
    .await
}

pub(super) fn read_git_status(repo_root: &Path) -> GitStatus {
    let sc = read_status(repo_root, false);
    GitStatus {
        is_repo: sc.is_repo,
        repo_root: sc.repo_root,
        main_repo_root: find_main_repo_root(repo_root).map(|p| p.to_string_lossy().into_owned()),
        is_worktree: sc.is_worktree,
        branch: sc.branch,
        upstream: sc.upstream,
        ahead: sc.ahead,
        behind: sc.behind,
        changed_files: sc.changed_files,
        additions: sc.additions,
        deletions: sc.deletions,
    }
}

pub(super) fn read_source_control(repo_root: &Path) -> GitSourceControlStatus {
    read_status(repo_root, true)
}

fn read_status(repo_root: &Path, detail: bool) -> GitSourceControlStatus {
    let mut worktree_key = DefaultHasher::new();
    repo_root.hash(&mut worktree_key);
    let mut status = GitSourceControlStatus {
        is_repo: true,
        repo_root: Some(repo_root.to_string_lossy().into_owned()),
        worktree_id: Some(format!("{:016x}", worktree_key.finish())),
        is_worktree: repo_root.join(".git").is_file(),
        ..Default::default()
    };
    let (has_staged, has_unstaged) = if let Ok(output) = git_output(
        repo_root,
        &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
    ) {
        let flags = parse_porcelain(&output, &mut status, detail);
        if status.branch.as_deref() == Some("(detached)") {
            // A legal branch name can collide with porcelain's detached HEAD marker.
            status.branch = git_metadata_dir(repo_root)
                .and_then(|dir| std::fs::read_to_string(dir.join("HEAD")).ok())
                .filter(|head| head.trim_end() == "ref: refs/heads/(detached)")
                .map(|_| "(detached)".into());
        }
        flags
    } else {
        (false, false)
    };
    let (staged_add, staged_del) = if has_staged {
        apply_numstat(
            repo_root,
            &["diff", "--cached", "--numstat", "-z"],
            &mut status.staged,
        )
    } else {
        (0, 0)
    };
    let (unstaged_add, unstaged_del) = if has_unstaged {
        apply_numstat(repo_root, &["diff", "--numstat", "-z"], &mut status.changes)
    } else {
        (0, 0)
    };
    status.additions = staged_add.saturating_add(unstaged_add);
    status.deletions = staged_del.saturating_add(unstaged_del);
    for entry in &mut status.untracked {
        if let Ok(content) = std::fs::read_to_string(repo_root.join(&entry.path)) {
            entry.additions = content.lines().count() as u32;
        }
    }
    status
}

fn parse_porcelain(
    output: &str,
    status: &mut GitSourceControlStatus,
    detail: bool,
) -> (bool, bool) {
    let (mut has_staged, mut has_unstaged) = (false, false);
    let mut records = output.split_terminator('\0');
    while let Some(record) = records.next() {
        let Some((kind, fields)) = record.split_once(' ') else {
            continue;
        };
        let field_count = match kind {
            "#" => {
                parse_branch_header(fields, status);
                continue;
            }
            "?" => {
                status.changed_files += 1;
                if detail {
                    status
                        .untracked
                        .push(file_entry(fields, "??".into(), false, true));
                }
                continue;
            }
            "1" => 8,
            "2" => {
                records.next(); // The original rename or copy path occupies the next record.
                9
            }
            "u" => 10,
            _ => continue,
        };
        let mut fields = fields.splitn(field_count, ' ');
        let Some([index, worktree]) = fields.next().map(str::as_bytes) else {
            continue;
        };
        let Some(path) = fields.nth(field_count - 2) else {
            continue;
        };
        for (&code, staged, flag, entries) in [
            (index, true, &mut has_staged, &mut status.staged),
            (worktree, false, &mut has_unstaged, &mut status.changes),
        ] {
            if code != b'.' {
                *flag = true;
                status.changed_files += 1;
                if detail {
                    entries.push(file_entry(
                        path,
                        char::from(code).to_string(),
                        staged,
                        false,
                    ));
                }
            }
        }
    }
    (has_staged, has_unstaged)
}

fn parse_branch_header(fields: &str, status: &mut GitSourceControlStatus) {
    match fields.split_once(' ') {
        Some(("branch.head", name)) => status.branch = Some(name.into()),
        Some(("branch.upstream", name)) => status.upstream = Some(name.into()),
        Some(("branch.ab", counts)) => {
            if let Some((ahead, behind)) = counts.split_once(' ') {
                status.ahead = ahead.trim_start_matches('+').parse().unwrap_or(0);
                status.behind = behind.trim_start_matches('-').parse().unwrap_or(0);
            }
        }
        _ => {}
    }
}

fn file_entry(path: &str, status: String, staged: bool, untracked: bool) -> GitFileEntry {
    GitFileEntry {
        path: path.into(),
        status,
        staged,
        untracked,
        additions: 0,
        deletions: 0,
    }
}

fn apply_numstat(repo_root: &Path, args: &[&str], entries: &mut [GitFileEntry]) -> (u32, u32) {
    let Ok(output) = git_output(repo_root, args) else {
        return (0, 0);
    };
    parse_numstat(&output, entries)
}

fn parse_numstat(output: &str, entries: &mut [GitFileEntry]) -> (u32, u32) {
    let mut records = output.split_terminator('\0');
    let mut by_path = HashMap::new();
    let (mut additions, mut deletions) = (0u32, 0u32);
    while let Some(record) = records.next() {
        let mut fields = record.splitn(3, '\t');
        let (Some(add), Some(del), Some(path)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let path = if path.is_empty() {
            records.next(); // With -z a rename or copy carries two additional path fields.
            let Some(destination) = records.next() else {
                break;
            };
            destination
        } else {
            path
        };
        if let (Ok(add), Ok(del)) = (add.parse::<u32>(), del.parse::<u32>()) {
            additions = additions.saturating_add(add);
            deletions = deletions.saturating_add(del);
            if !entries.is_empty() {
                by_path.insert(path, (add, del));
            }
        }
    }
    for entry in entries {
        if let Some(&(add, del)) = by_path.get(entry.path.as_str()) {
            entry.additions = add;
            entry.deletions = del;
        }
    }
    (additions, deletions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::git_run;
    use std::fs;

    #[test]
    fn nul_records_keep_conflict_and_unusual_paths_distinct() {
        let unusual = "nested/has => tab\tand newline\n.txt";
        let mut status = GitSourceControlStatus::default();
        parse_porcelain(
            &format!(
                "# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
                 u UU N... 100644 100644 100644 100644 0 0 0 conflict.txt\0\
                 1 .M N... 100644 100644 100644 0 0 {unusual}\0"
            ),
            &mut status,
            true,
        );
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.upstream.as_deref(), Some("origin/main"));
        assert_eq!(
            (status.ahead, status.behind, status.changed_files),
            (2, 1, 3)
        );
        assert_eq!(status.staged[0].status, "U");
        assert_eq!(status.changes[0].status, "U");
        let totals = parse_numstat(
            &format!(
                "-\t-\t\0old binary\0new binary\0\
                      0\t0\tconflict.txt\0\
                      3\t1\tconflict.txt\0\
                      2\t4\t{unusual}\0"
            ),
            &mut status.changes,
        );
        assert_eq!(totals, (5, 5));
        assert_eq!(
            (status.changes[0].additions, status.changes[0].deletions),
            (3, 1)
        );
        assert_eq!(status.changes[1].path, unusual);
        assert_eq!(
            (status.changes[1].additions, status.changes[1].deletions),
            (2, 4)
        );
    }

    #[tokio::test]
    async fn resolves_each_worktree_and_reads_mutations_fresh() {
        let base =
            std::env::temp_dir().join(format!("oterm-worktree-status-{}", uuid::Uuid::new_v4()));
        let main = base.join("primary");
        let linked = base.join("linked");
        fs::create_dir_all(&main).unwrap();
        git_run(&main, &["init", "--initial-branch=main"]).unwrap();
        assert_eq!(read_git_status(&main).branch.as_deref(), Some("main"));
        git_run(&main, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&main, &["config", "user.name", "test"]).unwrap();
        fs::write(main.join("tracked"), "first\n").unwrap();
        git_run(&main, &["add", "tracked"]).unwrap();
        git_run(&main, &["commit", "-m", "initial"]).unwrap();
        git_run(
            &main,
            &[
                "worktree",
                "add",
                "-b",
                "(detached)",
                linked.to_str().unwrap(),
            ],
        )
        .unwrap();
        let nested = linked.join("nested");
        fs::create_dir(&nested).unwrap();
        fs::write(linked.join("tracked"), "first\nsecond\n").unwrap();
        let main_path = || Some(main.to_string_lossy().into_owned());
        let linked_path = || Some(nested.to_string_lossy().into_owned());
        let (primary, worktree) = tokio::join!(
            resolve_git_status(main_path()),
            resolve_git_status(linked_path()),
        );
        let (primary, worktree) = (primary.unwrap(), worktree.unwrap());
        let detail = resolve_source_control(main_path()).await.unwrap();
        #[cfg(windows)]
        {
            let alias = base.join("PRIMARY");
            if alias.is_dir() {
                let alias_path = Some(alias.to_string_lossy().into_owned());
                let (alias_detail, alias_summary) = tokio::join!(
                    resolve_source_control(alias_path.clone()),
                    resolve_git_status(alias_path),
                );
                let (alias_detail, alias_summary) = (alias_detail.unwrap(), alias_summary.unwrap());
                assert_eq!(detail.worktree_id, alias_detail.worktree_id);
                assert_eq!(alias_detail.repo_root.as_deref(), alias.to_str());
                assert_eq!(alias_summary.repo_root.as_deref(), alias.to_str());
                assert_eq!(alias_summary.main_repo_root.as_deref(), alias.to_str());
            }
        }
        git_run(&linked, &["add", "tracked"]).unwrap();
        let staged = resolve_source_control(linked_path()).await.unwrap();
        git_run(&linked, &["switch", "--detach"]).unwrap();
        let detached = resolve_git_status(linked_path()).await.unwrap();
        let points_to_primary =
            same_file::is_same_file(&main, worktree.main_repo_root.as_deref().unwrap()).unwrap();
        fs::remove_dir_all(&base).unwrap();

        assert_eq!((primary.changed_files, primary.additions), (0, 0));
        assert_eq!((worktree.changed_files, worktree.additions), (1, 1));
        assert!(!primary.is_worktree);
        assert!(worktree.is_worktree);
        assert!(!detail.is_worktree);
        assert!(staged.is_worktree);
        assert_ne!(detail.worktree_id, staged.worktree_id);
        assert!(points_to_primary);
        assert_eq!(worktree.repo_root.as_deref(), linked.to_str());
        assert_eq!(worktree.branch.as_deref(), Some("(detached)"));
        assert_eq!(staged.staged[0].path, "tracked");
        assert_eq!(staged.staged[0].additions, 1);
        assert!(staged.changes.is_empty());
        assert_eq!(detached.branch, None);
    }

    #[test]
    fn parse_porcelain_reports_staged_and_unstaged_presence_for_both_modes() {
        let cases = [
            ("# branch.head main\0", (false, false)),
            ("# branch.head main\0? untracked.txt\0", (false, false)),
            (
                "1 A. N... 000000 100644 100644 0 0 staged.txt\0",
                (true, false),
            ),
            (
                "1 .M N... 100644 100644 100644 0 0 dirty.txt\0",
                (false, true),
            ),
            (
                "2 R. N... 100644 100644 100644 0 0 R100 new.txt\0old.txt\0",
                (true, false),
            ),
            (
                "u UU N... 100644 100644 100644 100644 0 0 0 conflict.txt\0",
                (true, true),
            ),
        ];

        for (output, expected) in cases {
            for detail in [false, true] {
                let mut status = GitSourceControlStatus::default();
                assert_eq!(parse_porcelain(output, &mut status, detail), expected);
                if !detail {
                    assert!(status.staged.is_empty());
                    assert!(status.changes.is_empty());
                    assert!(status.untracked.is_empty());
                }
            }
        }
    }

    #[test]
    fn read_source_control_and_git_status_cover_tracking_and_unborn_repos() {
        let base = std::env::temp_dir().join(format!("oterm-git-sc-{}", uuid::Uuid::new_v4()));
        let origin = base.join("origin.git");
        let repo = base.join("repo");
        let unborn = base.join("unborn");
        fs::create_dir_all(&origin).unwrap();
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&unborn).unwrap();

        git_run(&origin, &["init", "--bare"]).unwrap();
        git_run(&repo, &["init", "--initial-branch=main"]).unwrap();
        git_run(&repo, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&repo, &["config", "user.name", "test"]).unwrap();
        fs::write(repo.join("tracked.txt"), "one\ntwo\nthree\n").unwrap();
        git_run(&repo, &["add", "tracked.txt"]).unwrap();
        git_run(&repo, &["commit", "-m", "init"]).unwrap();
        git_run(
            &repo,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        )
        .unwrap();
        git_run(&repo, &["push", "-u", "origin", "main"]).unwrap();

        let clean = read_git_status(&repo);
        assert_eq!(clean.branch.as_deref(), Some("main"));
        assert_eq!(clean.upstream.as_deref(), Some("origin/main"));
        assert_eq!(
            (
                clean.ahead,
                clean.behind,
                clean.changed_files,
                clean.additions,
                clean.deletions
            ),
            (0, 0, 0, 0, 0)
        );

        fs::write(repo.join("tracked.txt"), "one\ntwo_v2\n").unwrap();
        git_run(&repo, &["commit", "-am", "ahead"]).unwrap();
        fs::write(repo.join("staged.txt"), "s1\ns2\n").unwrap();
        git_run(&repo, &["add", "staged.txt"]).unwrap();
        let staged_only = read_git_status(&repo);
        assert_eq!(
            (
                staged_only.changed_files,
                staged_only.additions,
                staged_only.deletions
            ),
            (1, 2, 0)
        );

        fs::write(repo.join("tracked.txt"), "one\nchanged\n").unwrap();
        fs::write(repo.join("## notes.txt"), "u1\nu2\nu3\n").unwrap();
        let sc = read_source_control(&repo);
        let summary = read_git_status(&repo);
        assert_eq!(
            (
                sc.ahead,
                sc.behind,
                sc.changed_files,
                sc.additions,
                sc.deletions
            ),
            (1, 0, 3, 3, 1)
        );
        assert_eq!(sc.untracked[0].path, "## notes.txt");
        assert_eq!(sc.untracked[0].additions, 3);
        assert_eq!(
            (
                summary.changed_files,
                summary.additions,
                summary.deletions,
                summary.ahead,
                summary.behind
            ),
            (3, 3, 1, 1, 0)
        );

        git_run(&unborn, &["init", "--initial-branch=main"]).unwrap();
        fs::write(unborn.join("new.txt"), "a\nb\n").unwrap();
        let unborn_sc = read_source_control(&unborn);
        let unborn_summary = read_git_status(&unborn);
        assert_eq!(unborn_sc.branch.as_deref(), Some("main"));
        assert_eq!(unborn_sc.upstream, None);
        assert_eq!(
            (
                unborn_sc.changed_files,
                unborn_sc.additions,
                unborn_sc.deletions
            ),
            (1, 0, 0)
        );
        assert_eq!(unborn_sc.untracked[0].additions, 2);
        assert_eq!(
            (
                unborn_summary.changed_files,
                unborn_summary.additions,
                unborn_summary.deletions
            ),
            (1, 0, 0)
        );

        let _ = fs::remove_dir_all(&base);
    }
}
