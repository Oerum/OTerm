pub mod ai_preflight;
pub mod branches;
pub mod commands;
pub mod issues;
pub mod merge;
pub mod pr;
pub mod rebase;
pub mod stash;
pub mod sync;

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use crate::process::{git_program, hidden_command, hidden_command_with_stdin};

#[derive(Debug, Clone, serde::Serialize)]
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

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitSourceControlStatus {
    pub is_repo: bool,
    pub repo_root: Option<String>,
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

pub fn resolve_git_status(path: Option<String>) -> Result<GitStatus, String> {
    let cwd = resolve_cwd(path)?;
    Ok(read_git_status(&cwd))
}

pub fn resolve_source_control(path: Option<String>) -> Result<GitSourceControlStatus, String> {
    let cwd = resolve_cwd(path)?;
    Ok(read_source_control(&cwd))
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

fn resolve_cwd(path: Option<String>) -> Result<PathBuf, String> {
    match path {
        Some(value) => crate::fs::expand_path(&value),
        None => crate::fs::default_project_root(),
    }
}

pub(crate) fn read_git_status(cwd: &Path) -> GitStatus {
    let sc = read_source_control_inner(cwd, false);
    let is_worktree = sc
        .repo_root
        .as_ref()
        .map(|root| Path::new(root).join(".git").is_file())
        .unwrap_or(false);
    let main_repo_root = sc
        .repo_root
        .as_ref()
        .and_then(|root| find_main_repo_root(Path::new(root)))
        .map(|p| p.to_string_lossy().into_owned());
    GitStatus {
        is_repo: sc.is_repo,
        repo_root: sc.repo_root,
        main_repo_root,
        is_worktree,
        branch: sc.branch,
        upstream: sc.upstream,
        ahead: sc.ahead,
        behind: sc.behind,
        changed_files: sc.changed_files,
        additions: sc.additions,
        deletions: sc.deletions,
    }
}

pub(crate) fn read_source_control(cwd: &Path) -> GitSourceControlStatus {
    read_source_control_inner(cwd, true)
}

fn read_source_control_inner(cwd: &Path, include_untracked_stats: bool) -> GitSourceControlStatus {
    if !cwd.is_dir() {
        return GitSourceControlStatus::empty();
    }

    let Some(repo_root) = find_git_root(cwd.to_path_buf()) else {
        return GitSourceControlStatus::empty();
    };

    let branch = git_output(&repo_root, &["branch", "--show-current"])
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    let ParsedPorcelainStatus {
        upstream,
        ahead,
        behind,
        mut staged,
        mut changes,
        mut untracked,
    } = parse_porcelain_status(&repo_root);
    let (additions, deletions) = apply_file_stats(
        &repo_root,
        &mut staged,
        &mut changes,
        &mut untracked,
        include_untracked_stats,
    );
    let changed_files = (staged.len() + changes.len() + untracked.len()) as u32;

    GitSourceControlStatus {
        is_repo: true,
        repo_root: Some(repo_root.to_string_lossy().into_owned()),
        branch,
        upstream,
        ahead,
        behind,
        changed_files,
        additions,
        deletions,
        staged,
        changes,
        untracked,
    }
}

fn parse_tracking_header(header: &str) -> (Option<String>, u32, u32) {
    let (name_part, bracket) = match header.find(" [") {
        Some(idx) => (&header[..idx], Some(&header[idx + 2..])),
        None => (header, None),
    };

    let upstream = name_part
        .split_once("...")
        .map(|(_, remote)| remote.trim().to_string())
        .filter(|value| !value.is_empty());

    let mut ahead = 0u32;
    let mut behind = 0u32;
    if let Some(inner) = bracket.and_then(|value| value.strip_suffix(']')) {
        for segment in inner.split(',') {
            let segment = segment.trim();
            if let Some(count) = segment.strip_prefix("ahead ") {
                ahead = count.trim().parse().unwrap_or(0);
            } else if let Some(count) = segment.strip_prefix("behind ") {
                behind = count.trim().parse().unwrap_or(0);
            }
        }
    }

    (upstream, ahead, behind)
}

#[derive(Default)]
struct ParsedPorcelainStatus {
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    staged: Vec<GitFileEntry>,
    changes: Vec<GitFileEntry>,
    untracked: Vec<GitFileEntry>,
}

fn parse_porcelain_status(repo_root: &Path) -> ParsedPorcelainStatus {
    let Ok(output) = git_output(repo_root, &["status", "--porcelain", "-z", "-b", "-uall"]) else {
        return ParsedPorcelainStatus::default();
    };

    let mut staged = Vec::new();
    let mut changes = Vec::new();
    let mut untracked = Vec::new();

    let mut parts = output
        .split('\0')
        .filter(|part| !part.is_empty())
        .peekable();
    let (upstream, ahead, behind) =
        if let Some(header) = parts.peek().and_then(|first| first.strip_prefix("## ")) {
            let parsed = parse_tracking_header(header);
            parts.next();
            parsed
        } else {
            (None, 0, 0)
        };

    for entry in parts {
        if entry.len() < 3 {
            continue;
        }

        let index_status = entry.as_bytes().first().copied().unwrap_or(b' ');
        let worktree_status = entry.as_bytes().get(1).copied().unwrap_or(b' ');
        let path = entry[3..].to_string();

        if index_status == b'?' && worktree_status == b'?' {
            untracked.push(GitFileEntry {
                path: path.clone(),
                status: "??".into(),
                staged: false,
                untracked: true,
                additions: 0,
                deletions: 0,
            });
            continue;
        }

        if index_status != b' ' && index_status != b'?' {
            staged.push(GitFileEntry {
                path: path.clone(),
                status: status_label(index_status, worktree_status, true),
                staged: true,
                untracked: false,
                additions: 0,
                deletions: 0,
            });
        }

        if worktree_status != b' ' && worktree_status != b'?' {
            changes.push(GitFileEntry {
                path,
                status: status_label(index_status, worktree_status, false),
                staged: false,
                untracked: false,
                additions: 0,
                deletions: 0,
            });
        }
    }

    ParsedPorcelainStatus {
        upstream,
        ahead,
        behind,
        staged,
        changes,
        untracked,
    }
}

fn status_label(index: u8, worktree: u8, staged: bool) -> String {
    let code = if staged { index } else { worktree };
    match code as char {
        'M' => "M".into(),
        'A' => "A".into(),
        'D' => "D".into(),
        'R' => "R".into(),
        'C' => "C".into(),
        'U' => "U".into(),
        'T' => "T".into(),
        _ => format!("{index}{worktree}"),
    }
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
    let git_path = repo_root.join(".git");
    if git_path.is_dir() {
        return Some(repo_root.to_path_buf());
    }
    if git_path.is_file() {
        if let Ok(content) = std::fs::read_to_string(&git_path) {
            for line in content.lines() {
                let trimmed = line.trim();
                if let Some(rest) = trimmed.strip_prefix("gitdir:") {
                    let gitdir_str = rest.trim();
                    let gitdir_path = PathBuf::from(gitdir_str);
                    let abs_gitdir = if gitdir_path.is_absolute() {
                        gitdir_path
                    } else {
                        repo_root.join(gitdir_path)
                    };
                    if let Some(worktree_dir) = abs_gitdir.parent() {
                        if worktree_dir.file_name().and_then(|n| n.to_str()) == Some("worktrees") {
                            if let Some(dot_git) = worktree_dir.parent() {
                                if let Some(main_repo) = dot_git.parent() {
                                    return Some(main_repo.to_path_buf());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn resolve_repo_path(repo_root: &Path, path: &str) -> Result<PathBuf, String> {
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

    Ok(repo_root.join(relative))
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
    let content = if untracked {
        let file_path = repo_root.join(path);
        if !file_path.is_file() {
            return Ok(GitFileDiff {
                path: path.into(),
                staged,
                untracked,
                content: String::new(),
            });
        }
        let null_device = if cfg!(windows) { "NUL" } else { "/dev/null" };
        git_diff_output(repo_root, &["diff", "--no-index", "-U3", null_device, path])
            .unwrap_or_default()
    } else if staged {
        git_diff_output(repo_root, &["diff", "--cached", "-U3", "--", path]).unwrap_or_default()
    } else {
        git_diff_output(repo_root, &["diff", "-U3", "--", path]).unwrap_or_default()
    };

    Ok(GitFileDiff {
        path: path.into(),
        staged,
        untracked,
        content,
    })
}

fn normalize_numstat_path(path: &str) -> String {
    path.rsplit(" => ").next().unwrap_or(path).to_string()
}

fn numstat_map(repo_root: &Path, args: &[&str]) -> (HashMap<String, (u32, u32)>, u32, u32) {
    let Ok(output) = git_output(repo_root, args) else {
        return (HashMap::new(), 0, 0);
    };

    let mut map = HashMap::new();
    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;
    for line in output.lines() {
        let mut parts = line.split('\t');
        let Some(add_raw) = parts.next() else {
            continue;
        };
        let Some(del_raw) = parts.next() else {
            continue;
        };
        let Some(path_raw) = parts.next() else {
            continue;
        };
        let Ok(additions) = add_raw.parse::<u32>() else {
            continue;
        };
        let Ok(deletions) = del_raw.parse::<u32>() else {
            continue;
        };
        total_additions += additions;
        total_deletions += deletions;
        let path = normalize_numstat_path(path_raw);
        map.insert(path, (additions, deletions));
    }
    (map, total_additions, total_deletions)
}

fn lookup_file_stats(map: &HashMap<String, (u32, u32)>, path: &str) -> (u32, u32) {
    if let Some(stats) = map.get(path) {
        return *stats;
    }
    for (key, stats) in map {
        if path.ends_with(key.as_str()) || key.ends_with(path) {
            return *stats;
        }
    }
    (0, 0)
}

fn untracked_line_stats(repo_root: &Path, path: &str) -> (u32, u32) {
    let file_path = repo_root.join(path);
    let Ok(content) = std::fs::read_to_string(&file_path) else {
        return (0, 0);
    };
    let lines = content.lines().count() as u32;
    (lines, 0)
}

fn apply_file_stats(
    repo_root: &Path,
    staged: &mut [GitFileEntry],
    changes: &mut [GitFileEntry],
    untracked: &mut [GitFileEntry],
    include_untracked_stats: bool,
) -> (u32, u32) {
    // Skip numstat subprocesses when porcelain status reports no entries in that section.
    let (staged_stats, staged_add, staged_del) = if staged.is_empty() {
        (HashMap::new(), 0, 0)
    } else {
        numstat_map(repo_root, &["diff", "--cached", "--numstat"])
    };
    let (unstaged_stats, unstaged_add, unstaged_del) = if changes.is_empty() {
        (HashMap::new(), 0, 0)
    } else {
        numstat_map(repo_root, &["diff", "--numstat"])
    };

    for entry in staged.iter_mut() {
        let (additions, deletions) = lookup_file_stats(&staged_stats, &entry.path);
        entry.additions = additions;
        entry.deletions = deletions;
    }

    for entry in changes.iter_mut() {
        let (additions, deletions) = lookup_file_stats(&unstaged_stats, &entry.path);
        entry.additions = additions;
        entry.deletions = deletions;
    }

    if include_untracked_stats {
        for entry in untracked.iter_mut() {
            let (additions, deletions) = untracked_line_stats(repo_root, &entry.path);
            entry.additions = additions;
            entry.deletions = deletions;
        }
    }

    (staged_add + unstaged_add, staged_del + unstaged_del)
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

impl GitSourceControlStatus {
    fn empty() -> Self {
        Self {
            is_repo: false,
            repo_root: None,
            branch: None,
            upstream: None,
            ahead: 0,
            behind: 0,
            changed_files: 0,
            additions: 0,
            deletions: 0,
            staged: vec![],
            changes: vec![],
            untracked: vec![],
        }
    }
}

#[cfg(test)]
mod tests {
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
    fn parses_branch_tracking_header() {
        assert_eq!(
            parse_tracking_header("main...origin/main [ahead 2]"),
            (Some("origin/main".into()), 2, 0)
        );
        assert_eq!(
            parse_tracking_header("main...origin/main [ahead 2, behind 1]"),
            (Some("origin/main".into()), 2, 1)
        );
        assert_eq!(parse_tracking_header("main"), (None, 0, 0));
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
    fn read_source_control_and_git_status_cover_tracking_and_mixed_changes() {
        use std::fs;

        let base = std::env::temp_dir().join(format!("oterm-git-sc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let origin = base.join("origin.git");
        let repo = base.join("repo");
        fs::create_dir_all(&origin).unwrap();
        fs::create_dir_all(&repo).unwrap();
        git_run(&origin, &["init", "--bare"]).unwrap();
        git_run(&repo, &["init"]).unwrap();
        git_run(&repo, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&repo, &["config", "user.name", "test"]).unwrap();

        fs::write(repo.join("tracked.txt"), "one\ntwo\nthree\n").unwrap();
        git_run(&repo, &["add", "tracked.txt"]).unwrap();
        git_run(&repo, &["commit", "-m", "init"]).unwrap();
        git_run(&repo, &["branch", "-M", "main"]).unwrap();
        git_run(
            &repo,
            &["remote", "add", "origin", origin.to_str().unwrap()],
        )
        .unwrap();
        git_run(&repo, &["push", "-u", "origin", "main"]).unwrap();

        let clean_status = read_git_status(&repo);
        assert_eq!(clean_status.branch.as_deref(), Some("main"));
        assert_eq!(clean_status.upstream.as_deref(), Some("origin/main"));
        assert_eq!(clean_status.ahead, 0);
        assert_eq!(clean_status.behind, 0);
        assert_eq!(clean_status.changed_files, 0);
        assert_eq!(clean_status.additions, 0);
        assert_eq!(clean_status.deletions, 0);

        fs::write(repo.join("tracked.txt"), "one\ntwo_v2\n").unwrap();
        git_run(&repo, &["commit", "-am", "ahead"]).unwrap();

        fs::write(repo.join("staged.txt"), "s1\ns2\n").unwrap();
        git_run(&repo, &["add", "staged.txt"]).unwrap();
        fs::write(repo.join("tracked.txt"), "one\nchanged\n").unwrap();
        fs::write(repo.join("## notes.txt"), "u1\nu2\nu3\n").unwrap();

        let sc = read_source_control(&repo);
        let summary = read_git_status(&repo);

        assert_eq!(sc.branch.as_deref(), Some("main"));
        assert_eq!(sc.upstream.as_deref(), Some("origin/main"));
        assert_eq!(sc.ahead, 1);
        assert_eq!(sc.behind, 0);
        assert_eq!(sc.changed_files, 3);
        assert_eq!(sc.additions, 3);
        assert_eq!(sc.deletions, 1);
        assert_eq!(sc.staged.len(), 1);
        assert_eq!(sc.staged[0].path, "staged.txt");
        assert_eq!(sc.staged[0].additions, 2);
        assert_eq!(sc.changes.len(), 1);
        assert_eq!(sc.changes[0].path, "tracked.txt");
        assert_eq!((sc.changes[0].additions, sc.changes[0].deletions), (1, 1));
        assert_eq!(sc.untracked.len(), 1);
        assert_eq!(sc.untracked[0].path, "## notes.txt");
        assert_eq!(sc.untracked[0].additions, 3);

        assert_eq!(summary.branch, sc.branch);
        assert_eq!(summary.upstream, sc.upstream);
        assert_eq!(summary.ahead, sc.ahead);
        assert_eq!(summary.behind, sc.behind);
        assert_eq!(summary.changed_files, sc.changed_files);
        assert_eq!(summary.additions, sc.additions);
        assert_eq!(summary.deletions, sc.deletions);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn read_status_handles_unborn_and_untracked_only_repos() {
        use std::fs;

        let dir = std::env::temp_dir().join(format!("oterm-git-unborn-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["symbolic-ref", "HEAD", "refs/heads/main"]).unwrap();
        fs::write(dir.join("new.txt"), "a\nb\n").unwrap();

        let sc = read_source_control(&dir);
        let summary = read_git_status(&dir);

        assert!(sc.is_repo);
        assert_eq!(sc.branch.as_deref(), Some("main"));
        assert_eq!(sc.upstream, None);
        assert_eq!(sc.changed_files, 1);
        assert_eq!(sc.additions, 0);
        assert_eq!(sc.deletions, 0);
        assert_eq!(sc.untracked.len(), 1);
        assert_eq!(sc.untracked[0].additions, 2);

        assert_eq!(summary.branch, sc.branch);
        assert_eq!(summary.changed_files, 1);
        assert_eq!(summary.additions, 0);
        assert_eq!(summary.deletions, 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
