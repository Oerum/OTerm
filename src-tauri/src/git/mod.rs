pub mod ai_preflight;
pub mod branches;
pub mod commands;
pub mod issues;
pub mod merge;
pub mod pr;
pub mod rebase;
pub mod stash;
mod status;
pub mod sync;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::process::{git_program, hidden_command, hidden_command_with_stdin};

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub is_repo: bool,
    pub repo_root: Option<String>,
    pub main_repo_root: Option<String>,
    pub is_worktree: bool,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changed_files: u32,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileEntry {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub untracked: bool,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSourceControlStatus {
    pub is_repo: bool,
    pub repo_root: Option<String>,
    pub worktree_id: Option<String>,
    pub is_worktree: bool,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changed_files: u32,
    pub additions: u32,
    pub deletions: u32,
    pub staged: Vec<GitFileEntry>,
    pub changes: Vec<GitFileEntry>,
    pub untracked: Vec<GitFileEntry>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitEntry {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub date: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub path: String,
    pub staged: bool,
    pub untracked: bool,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStagedDiffContext {
    pub stat: String,
    pub diff: String,
    pub truncated: bool,
}

const STAGED_DIFF_MAX_BYTES: usize = 12_000;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkingFile {
    pub content: String,
    pub exists: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchList {
    pub current: Option<String>,
    pub local: Vec<String>,
    pub remote: Vec<String>,
}

pub fn stage_paths(repo_root: String, paths: Vec<String>) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec!["add", "--"];
    for path in &paths {
        args.push(path.as_str());
    }
    git_run(&root, &args)
}

pub fn unstage_paths(repo_root: String, paths: Vec<String>) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec!["restore", "--staged", "--"];
    for path in &paths {
        args.push(path.as_str());
    }
    git_run(&root, &args)
}

pub fn revert_tracked_paths(repo_root: String, paths: Vec<String>) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec!["restore", "--staged", "--worktree", "--"];
    for path in &paths {
        args.push(path.as_str());
    }
    git_run(&root, &args)
}

pub fn revert_untracked_paths(repo_root: String, paths: Vec<String>) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec!["clean", "-f", "--"];
    for path in &paths {
        args.push(path.as_str());
    }
    git_run(&root, &args)
}

fn apply_hunk_patch(
    repo_root: &Path,
    path: &str,
    hunk_patch: &str,
    extra_args: &[&str],
) -> Result<(), String> {
    if hunk_patch.trim().is_empty() {
        return Err("Hunk patch is empty".into());
    }

    let normalized = path.replace('\\', "/");
    let patch_path = format!("a/{normalized}");
    if !hunk_patch.contains(&format!("--- {patch_path}"))
        && !hunk_patch.contains(&format!("--- a/{path}"))
    {
        return Err(format!("Patch does not match file: {path}"));
    }

    let mut cmd = hidden_command_with_stdin(&git_program());
    cmd.current_dir(repo_root);
    cmd.args([
        "apply",
        "-p1",
        "--recount",
        "--unidiff-zero",
        "--whitespace=nowarn",
    ]);
    cmd.args(extra_args);
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|err| err.to_string())?;
    if let Some(stdin) = child.stdin.as_mut() {
        stdin
            .write_all(hunk_patch.as_bytes())
            .map_err(|err| err.to_string())?;
    }

    let output = child.wait_with_output().map_err(|err| err.to_string())?;
    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if stderr.trim().is_empty() {
        Err("Failed to apply hunk patch".into())
    } else {
        Err(stderr)
    }
}

pub fn revert_hunk(
    repo_root: String,
    path: String,
    hunk_patch: String,
    staged: bool,
) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if staged {
        apply_hunk_patch(&root, &path, &hunk_patch, &["-R", "--cached"])
    } else {
        apply_hunk_patch(&root, &path, &hunk_patch, &["-R"])
    }
}

pub fn stage_hunk(repo_root: String, path: String, hunk_patch: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    apply_hunk_patch(&root, &path, &hunk_patch, &["--cached"])
}

pub fn unstage_hunk(repo_root: String, path: String, hunk_patch: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    apply_hunk_patch(&root, &path, &hunk_patch, &["-R", "--cached"])
}

pub fn commit_changes(repo_root: String, message: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err("Commit message is required".into());
    }
    git_run(&root, &["commit", "-m", trimmed])
}

pub fn resolve_staged_diff(repo_root: String) -> Result<GitStagedDiffContext, String> {
    let root = PathBuf::from(repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    read_staged_diff_context(&root, STAGED_DIFF_MAX_BYTES)
}

pub fn push_changes(repo_root: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }

    let has_upstream = git_output(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_ok();
    if has_upstream {
        return git_run(&root, &["push"]);
    }

    let branch = git_output(&root, &["branch", "--show-current"])?
        .trim()
        .to_string();
    if branch.is_empty() {
        return Err("Cannot push: detached HEAD".into());
    }

    git_run(&root, &["push", "-u", "origin", &branch])
}

pub fn fetch_changes(repo_root: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    git_run(&root, &["fetch", "--all", "--prune"])
}

enum PullMode {
    FastForwardOnly,
    Rebase,
}

pub fn pull_changes(repo_root: String) -> Result<(), String> {
    pull_with_mode(repo_root, PullMode::FastForwardOnly)
}

pub fn sync_changes(repo_root: String) -> Result<(), String> {
    pull_with_mode(repo_root.clone(), PullMode::Rebase)?;
    push_changes(repo_root)
}

fn pull_with_mode(repo_root: String, mode: PullMode) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }

    let has_upstream = git_output(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_ok();
    match mode {
        PullMode::FastForwardOnly if has_upstream => git_run(&root, &["pull", "--ff-only"]),
        PullMode::Rebase if has_upstream => git_run(&root, &["pull", "--rebase", "--autostash"]),
        _ => {
            let branch = git_output(&root, &["branch", "--show-current"])?
                .trim()
                .to_string();
            if branch.is_empty() {
                return Err("Cannot pull: detached HEAD".into());
            }
            match mode {
                PullMode::FastForwardOnly => {
                    git_run(&root, &["pull", "--ff-only", "origin", &branch])
                }
                PullMode::Rebase => git_run(
                    &root,
                    &["pull", "--rebase", "--autostash", "origin", &branch],
                ),
            }
        }
    }
}

pub fn list_branches(repo_root: String) -> Result<GitBranchList, String> {
    let root = PathBuf::from(repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }

    let current = git_output(&root, &["branch", "--show-current"])
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let mut local = list_ref_names(&root, "refs/heads/")?;
    let mut remote = list_ref_names(&root, "refs/remotes/")?;
    remote.retain(|name| !name.ends_with("/HEAD"));
    local.sort_by(|a, b| branches::compare_branch_names(a, b));
    remote.sort_by(|a, b| branches::compare_branch_names(a, b));

    Ok(GitBranchList {
        current,
        local,
        remote,
    })
}

pub fn checkout_branch(repo_root: String, branch: String, is_remote: bool) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }

    let trimmed = branch.trim();
    if trimmed.is_empty() {
        return Err("Branch name is required".into());
    }

    if is_remote {
        let Some((_, local_name)) = trimmed.split_once('/') else {
            return Err("Invalid remote branch".into());
        };
        let local_ref = format!("refs/heads/{local_name}");
        if git_output(&root, &["show-ref", "--verify", "--quiet", &local_ref]).is_ok() {
            return git_run(&root, &["switch", local_name]);
        }
        return git_run(&root, &["switch", "-c", local_name, "--track", trimmed]);
    }

    git_run(&root, &["switch", trimmed])
}

fn list_ref_names(repo_root: &Path, prefix: &str) -> Result<Vec<String>, String> {
    let output = git_output(
        repo_root,
        &[
            "for-each-ref",
            "--format=%(refname:short)",
            "--sort=refname",
            prefix,
        ],
    )?;

    Ok(output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect())
}

pub fn resolve_file_diff(
    repo_root: String,
    path: String,
    staged: bool,
    untracked: bool,
) -> Result<GitFileDiff, String> {
    let root = PathBuf::from(&repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    read_file_diff(&root, &path, staged, untracked)
}

pub fn resolve_read_working_file(
    repo_root: String,
    path: String,
) -> Result<GitWorkingFile, String> {
    let root = PathBuf::from(&repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    read_working_file(&root, &path)
}

pub fn resolve_write_working_file(
    repo_root: String,
    path: String,
    content: String,
) -> Result<(), String> {
    let root = PathBuf::from(&repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    write_working_file(&root, &path, &content)
}

pub fn read_log(repo_root: String, limit: u32) -> Result<Vec<GitCommitEntry>, String> {
    let root = PathBuf::from(repo_root);
    let count = limit.clamp(1, 100);
    let output = git_output(
        &root,
        &[
            "log",
            &format!("-n{count}"),
            "--pretty=format:%H|%h|%s|%an|%ai",
        ],
    )?;

    let commits = output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(parse_commit_line)
        .collect();

    Ok(commits)
}

fn parse_commit_line(line: &str) -> Option<GitCommitEntry> {
    let mut parts = line.splitn(5, '|');
    let hash = parts.next()?.to_string();
    let short_hash = parts.next()?.to_string();
    let subject = parts.next()?.to_string();
    let author = parts.next()?.to_string();
    let date = parts.next()?.to_string();
    Some(GitCommitEntry {
        hash,
        short_hash,
        subject,
        author,
        date,
    })
}

pub(crate) fn find_git_root(mut current: PathBuf) -> Option<PathBuf> {
    loop {
        if current.join(".git").exists() {
            return Some(current);
        }
        if !current.pop() {
            return None;
        }
    }
}

pub(crate) fn find_main_repo_root(repo_root: &Path) -> Option<PathBuf> {
    let git_dir = git_metadata_dir(repo_root)?;
    if git_dir == repo_root.join(".git") {
        return Some(repo_root.to_path_buf());
    }
    let worktrees = git_dir.parent()?;
    if worktrees.file_name()?.to_str()? == "worktrees" {
        return Some(worktrees.parent()?.parent()?.to_path_buf());
    }
    None
}

fn git_metadata_dir(repo_root: &Path) -> Option<PathBuf> {
    let marker = repo_root.join(".git");
    if marker.is_dir() {
        return Some(marker);
    }
    let content = std::fs::read_to_string(marker).ok()?;
    let git_dir = content
        .lines()
        .find_map(|line| line.trim().strip_prefix("gitdir:"))?;
    Some(repo_root.join(git_dir.trim()))
}

pub(crate) fn resolve_repo_path(repo_root: &Path, path: &str) -> Result<PathBuf, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("Path is required".into());
    }

    let relative = Path::new(path);
    if relative.is_absolute() {
        return Err("Invalid path".into());
    }

    for component in relative.components() {
        use std::path::Component;
        if matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err("Invalid path".into());
        }
    }

    let joined = repo_root.join(relative);
    let canon_root = std::fs::canonicalize(repo_root).map_err(|_| "Invalid path".to_string())?;
    let mut probe = joined.as_path();
    loop {
        match std::fs::canonicalize(probe) {
            Ok(resolved) if resolved.starts_with(&canon_root) => break,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if std::fs::symlink_metadata(probe).is_ok_and(|m| m.file_type().is_symlink()) {
                    return Err("Invalid path".into());
                }
                match probe.parent() {
                    Some(parent) if parent != probe => probe = parent,
                    _ => return Err("Invalid path".into()),
                }
            }
            _ => return Err("Invalid path".into()),
        }
    }

    Ok(joined)
}

pub(crate) fn read_working_file(repo_root: &Path, path: &str) -> Result<GitWorkingFile, String> {
    let file_path = resolve_repo_path(repo_root, path)?;
    if !file_path.is_file() {
        return Ok(GitWorkingFile {
            content: String::new(),
            exists: false,
        });
    }
    let content = std::fs::read_to_string(&file_path).map_err(|err| err.to_string())?;
    Ok(GitWorkingFile {
        content,
        exists: true,
    })
}

pub(crate) fn write_working_file(
    repo_root: &Path,
    path: &str,
    content: &str,
) -> Result<(), String> {
    let file_path = resolve_repo_path(repo_root, path)?;
    if let Some(parent) = file_path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    std::fs::write(&file_path, content.as_bytes()).map_err(|err| err.to_string())
}

pub(crate) fn read_staged_diff_context(
    repo_root: &Path,
    max_bytes: usize,
) -> Result<GitStagedDiffContext, String> {
    let stat = git_output(repo_root, &["diff", "--cached", "--stat"]).unwrap_or_default();
    let mut diff = git_diff_output(repo_root, &["diff", "--cached", "-U3"]).unwrap_or_default();
    let truncated = diff.len() > max_bytes;
    if truncated {
        diff.truncate(max_bytes);
        diff.push_str("\n\n... (diff truncated for LM context)");
    }
    Ok(GitStagedDiffContext {
        stat,
        diff,
        truncated,
    })
}

pub(crate) fn read_file_diff(
    repo_root: &Path,
    path: &str,
    staged: bool,
    untracked: bool,
) -> Result<GitFileDiff, String> {
    let file_path = resolve_repo_path(repo_root, path)?;
    let relative = path.trim();
    let content = if untracked {
        if !file_path.is_file() {
            return Ok(GitFileDiff {
                path: path.into(),
                staged,
                untracked,
                content: String::new(),
            });
        }
        let null_device = if cfg!(windows) { "NUL" } else { "/dev/null" };
        git_diff_output(
            repo_root,
            &["diff", "--no-index", "-U3", "--", null_device, relative],
        )
        .unwrap_or_default()
    } else if staged {
        git_diff_output(repo_root, &["diff", "--cached", "-U3", "--", relative]).unwrap_or_default()
    } else {
        git_diff_output(repo_root, &["diff", "-U3", "--", relative]).unwrap_or_default()
    };

    Ok(GitFileDiff {
        path: path.into(),
        staged,
        untracked,
        content,
    })
}

pub(crate) fn git_output(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = hidden_command(&git_program())
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|err| err.to_string())?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub(crate) fn git_diff_output(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = hidden_command(&git_program())
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|err| err.to_string())?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if output.status.success() || output.status.code() == Some(1) {
        return Ok(stdout);
    }

    Err(String::from_utf8_lossy(&output.stderr).into_owned())
}

pub(crate) fn git_run(cwd: &Path, args: &[&str]) -> Result<(), String> {
    let output = hidden_command(&git_program())
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|err| err.to_string())?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::status::{read_git_status, read_source_control};
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn reads_repo_status_for_project_root() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let project_root = manifest.parent().expect("project root");
        let status = read_git_status(project_root);
        assert!(status.is_repo);
    }

    #[test]
    fn source_control_includes_repo_root() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let project_root = manifest.parent().expect("project root");
        let status = read_source_control(project_root);
        assert!(status.is_repo);
        assert!(status.repo_root.is_some());
    }

    #[test]
    fn status_keeps_rename_destination_and_both_tracked_counts() {
        use std::fs;

        let repo = std::env::temp_dir().join(format!("oterm-status-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&repo).unwrap();
        git_run(&repo, &["init"]).unwrap();
        git_run(&repo, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&repo, &["config", "user.name", "test"]).unwrap();
        let original = "AM original.txt";
        let renamed = "renamed café.txt";
        let initial = "unchanged content for rename similarity\n".repeat(10);
        fs::write(repo.join(original), &initial).unwrap();
        git_run(&repo, &["add", "--", original]).unwrap();
        git_run(&repo, &["commit", "-m", "initial"]).unwrap();
        git_run(&repo, &["mv", "--", original, renamed]).unwrap();
        fs::write(repo.join(renamed), format!("{initial}staged\n")).unwrap();
        git_run(&repo, &["add", "--", renamed]).unwrap();
        fs::write(repo.join(renamed), format!("{initial}unstaged\nnew\n")).unwrap();
        fs::write(repo.join("untracked.txt"), "first\nsecond\nthird\n").unwrap();

        let detail = read_source_control(&repo);
        let summary = read_git_status(&repo);
        fs::remove_dir_all(&repo).unwrap();

        assert_eq!(
            (summary.changed_files, summary.additions, summary.deletions),
            (3, 3, 1)
        );
        assert_eq!(
            (detail.changed_files, detail.additions, detail.deletions),
            (3, 3, 1)
        );
        assert_eq!(detail.staged.len(), 1);
        assert_eq!(detail.changes.len(), 1);
        assert_eq!(detail.untracked.len(), 1);
        let staged = &detail.staged[0];
        assert_eq!(
            (
                staged.path.as_str(),
                staged.status.as_str(),
                staged.additions,
                staged.deletions
            ),
            (renamed, "R", 1, 0)
        );
        let changed = &detail.changes[0];
        assert_eq!(
            (
                changed.path.as_str(),
                changed.status.as_str(),
                changed.additions,
                changed.deletions
            ),
            (renamed, "M", 2, 1)
        );
        assert_eq!(detail.untracked[0].additions, 3);
    }

    #[test]
    fn read_file_diff_shows_staged_content() {
        use std::fs;

        let dir = std::env::temp_dir().join(format!("oterm-git-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&dir, &["config", "user.name", "test"]).unwrap();
        fs::write(dir.join("a.txt"), "hello").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();
        git_run(&dir, &["commit", "-m", "init"]).unwrap();
        fs::write(dir.join("a.txt"), "hello world").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();

        let diff = read_file_diff(&dir, "a.txt", true, false).expect("staged diff");
        assert!(diff.content.contains("+++"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_hunk_stage_and_revert() {
        use std::fs;

        let dir = std::env::temp_dir().join(format!("oterm-hunk-apply-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&dir, &["config", "user.name", "test"]).unwrap();
        fs::write(dir.join("a.txt"), "line1\nline2\nline3\n").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();
        git_run(&dir, &["commit", "-m", "init"]).unwrap();
        fs::write(dir.join("a.txt"), "line1\nline2changed\nline3\n").unwrap();

        let diff = read_file_diff(&dir, "a.txt", false, false).expect("diff");
        let patch = diff.content;
        assert!(patch.contains("--- a/a.txt"));

        stage_hunk(
            dir.to_string_lossy().into_owned(),
            "a.txt".into(),
            patch.clone(),
        )
        .expect("stage hunk");

        let staged = read_file_diff(&dir, "a.txt", true, false).expect("staged diff");
        assert!(staged.content.contains("line2changed"));

        revert_hunk(
            dir.to_string_lossy().into_owned(),
            "a.txt".into(),
            patch,
            false,
        )
        .expect("revert working hunk");

        let content = fs::read_to_string(dir.join("a.txt")).unwrap();
        assert_eq!(content.replace("\r\n", "\n"), "line1\nline2\nline3\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_write_working_file_roundtrip() {
        use std::fs;

        let dir = std::env::temp_dir().join(format!("oterm-git-write-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        git_run(&dir, &["init"]).unwrap();

        write_working_file(&dir, "nested/a.txt", "first").expect("write");
        let first = read_working_file(&dir, "nested/a.txt").expect("read");
        assert!(first.exists);
        assert_eq!(first.content, "first");

        write_working_file(&dir, "nested/a.txt", "second").expect("rewrite");
        let second = read_working_file(&dir, "nested/a.txt").expect("read");
        assert!(second.exists);
        assert_eq!(second.content, "second");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_main_repo_root_resolves_main_and_worktrees() {
        use std::fs;

        let base = std::env::temp_dir().join(format!("oterm-git-main-root-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let main_repo = base.join("main-repo");
        let worktree = base.join("worktree-1");
        fs::create_dir_all(main_repo.join(".git")).unwrap();
        fs::create_dir_all(main_repo.join(".git").join("worktrees").join("worktree-1")).unwrap();
        fs::create_dir_all(&worktree).unwrap();

        let gitdir_target = main_repo
            .join(".git")
            .join("worktrees")
            .join("worktree-1")
            .to_string_lossy()
            .into_owned();
        fs::write(worktree.join(".git"), format!("gitdir: {gitdir_target}\n")).unwrap();

        let resolved_main = find_main_repo_root(&main_repo);
        assert_eq!(resolved_main.as_deref(), Some(main_repo.as_path()));

        let resolved_wt = find_main_repo_root(&worktree);
        assert_eq!(resolved_wt.as_deref(), Some(main_repo.as_path()));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn read_file_diff_rejects_paths_outside_repo_and_handles_leading_dash() {
        use std::fs;

        let base = std::env::temp_dir().join(format!("oterm-diff-guard-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let outside = base.join("outside.txt");
        fs::create_dir_all(&repo).unwrap();
        fs::write(&outside, "outside-secret\n").unwrap();
        git_run(&repo, &["init"]).unwrap();
        fs::write(repo.join("--dash-file"), "dash-content\n").unwrap();

        assert!(read_file_diff(&repo, "../outside.txt", false, true).is_err());
        assert!(read_file_diff(&repo, &outside.to_string_lossy(), false, true).is_err());
        assert!(read_file_diff(&repo, "../outside.txt", false, false).is_err());
        assert!(read_file_diff(&repo, "../outside.txt", true, false).is_err());

        let dash_diff = read_file_diff(&repo, "--dash-file", false, true).expect("dash diff");
        assert!(dash_diff.content.contains("+dash-content"));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_repo_path_rejects_symlink_escapes_and_allows_in_repo_paths() {
        use std::fs;
        use std::os::unix::fs::symlink;

        let base =
            std::env::temp_dir().join(format!("oterm-symlink-guard-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let outside_dir = base.join("outside");
        let outside_file = outside_dir.join("secret.txt");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(&outside_file, "secret\n").unwrap();
        fs::write(repo.join("inside.txt"), "inside\n").unwrap();

        symlink(&outside_file, repo.join("escape-file")).unwrap();
        symlink(&outside_dir, repo.join("escape-dir")).unwrap();
        symlink(outside_dir.join("missing.txt"), repo.join("dangling")).unwrap();
        symlink(repo.join("inside.txt"), repo.join("internal-link")).unwrap();

        assert!(resolve_repo_path(&repo, "escape-file").is_err());
        assert!(resolve_repo_path(&repo, "escape-dir/new.txt").is_err());
        assert!(resolve_repo_path(&repo, "dangling").is_err());
        assert!(resolve_repo_path(&repo, "internal-link").is_ok());
        assert!(resolve_repo_path(&repo, "nested/new.txt").is_ok());

        let _ = fs::remove_dir_all(&base);
    }
}
