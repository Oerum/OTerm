use std::cmp::Ordering;
use std::path::{Path, PathBuf};

use super::{git_diff_output, git_output, git_run, GitCommitEntry};
use crate::process::{git_program, hidden_command};

pub(crate) fn branch_sort_key(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '-' | '_' | '.' | ' ' | '\t'))
        .collect()
}

pub(crate) fn compare_branch_names(a: &str, b: &str) -> Ordering {
    branch_sort_key(a)
        .cmp(&branch_sort_key(b))
        .then_with(|| a.to_lowercase().cmp(&b.to_lowercase()))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchRefInfo {
    pub name: String,
    pub short_hash: String,
    pub is_remote: bool,
    pub is_current: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub remote_name: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagRefInfo {
    pub name: String,
    pub hash: String,
    pub short_hash: String,
    pub on_origin: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphCommit {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub subject: String,
    pub author: String,
    pub date: String,
    pub decorations: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitGraphPage {
    pub commits: Vec<GraphCommit>,
    pub has_more: bool,
    pub next_skip: u32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub body: String,
    pub author: String,
    pub author_email: String,
    pub date: String,
    pub parents: Vec<String>,
    pub diff: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareResult {
    pub base: String,
    pub target: String,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    pub is_main: bool,
}

pub fn list_worktrees(repo_root: String) -> Result<Vec<GitWorktreeInfo>, String> {
    let root = PathBuf::from(&repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }

    let output = git_output(&root, &["worktree", "list", "--porcelain"])?;

    let mut worktrees = Vec::new();
    let mut path: Option<String> = None;
    let mut head: Option<String> = None;
    let mut branch: Option<String> = None;

    let flush = |path: &mut Option<String>,
                 head: &mut Option<String>,
                 branch: &mut Option<String>,
                 worktrees: &mut Vec<GitWorktreeInfo>| {
        let Some(wt_path) = path.take() else {
            head.take();
            branch.take();
            return;
        };
        let Some(wt_head) = head.take() else {
            branch.take();
            return;
        };
        let wt_branch = branch.take();
        let is_main = PathBuf::from(&wt_path).join(".git").is_dir();
        worktrees.push(GitWorktreeInfo {
            path: wt_path,
            branch: wt_branch,
            head: wt_head,
            is_main,
        });
    };

    for line in output.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            flush(&mut path, &mut head, &mut branch, &mut worktrees);
            path = Some(rest.to_string());
            continue;
        }
        if let Some(rest) = line.strip_prefix("HEAD ") {
            head = Some(rest.to_string());
            continue;
        }
        if let Some(rest) = line.strip_prefix("branch ") {
            branch = rest
                .strip_prefix("refs/heads/")
                .map(|name| name.to_string());
            continue;
        }
        if line == "detached" {
            branch = None;
        }
    }

    flush(&mut path, &mut head, &mut branch, &mut worktrees);

    Ok(worktrees)
}

pub fn list_branch_refs(repo_root: String) -> Result<Vec<BranchRefInfo>, String> {
    let root = PathBuf::from(&repo_root);
    let current = git_output(&root, &["branch", "--show-current"])
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let output = git_output(
        &root,
        &[
            "for-each-ref",
            "--format=%(refname)|%(refname:short)|%(objectname:short)|%(upstream:short)|%(upstream:track)",
            "refs/heads/",
            "refs/remotes/",
        ],
    )?;

    let mut refs = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('|');
        let refname = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("").to_string();
        if name.is_empty() || name.ends_with("/HEAD") {
            continue;
        }
        let short_hash = parts.next().unwrap_or("").to_string();
        let upstream = parts.next().filter(|v| !v.is_empty()).map(str::to_string);
        let track = parts.next().unwrap_or("");
        let (ahead, behind) = parse_track(track);
        let is_remote = refname.starts_with("refs/remotes/");
        let remote_name = is_remote
            .then(|| name.split_once('/').map(|(remote, _)| remote.to_string()))
            .flatten();
        let is_current = !is_remote && current.as_deref() == Some(name.as_str());

        refs.push(BranchRefInfo {
            name,
            short_hash,
            is_remote,
            is_current,
            upstream,
            ahead,
            behind,
            remote_name,
        });
    }

    refs.sort_by(|a, b| compare_branch_names(&a.name, &b.name));
    Ok(refs)
}

pub fn list_tag_refs(repo_root: String) -> Result<Vec<TagRefInfo>, String> {
    let root = PathBuf::from(&repo_root);
    let output = git_output(
        &root,
        &[
            "for-each-ref",
            "--format=%(refname:short)|%(objectname)|%(objectname:short)",
            "refs/tags/",
        ],
    )?;

    let mut remote_tags = std::collections::HashSet::new();
    if let Ok(remote_output) = git_output(&root, &["ls-remote", "--tags", "origin"]) {
        for line in remote_output.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Some((oid, refname)) = line.split_once('\t') {
                if let Some(tag_name) = refname.strip_prefix("refs/tags/") {
                    let tag_name = tag_name.strip_suffix("^{}").unwrap_or(tag_name);
                    remote_tags.insert((tag_name.to_string(), oid.trim().to_string()));
                }
            }
        }
    }

    let mut refs = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('|');
        let name = parts.next().unwrap_or("").to_string();
        if name.is_empty() {
            continue;
        }
        let tag_object = parts.next().unwrap_or("").to_string();
        let short_hash = parts.next().unwrap_or("").to_string();
        if tag_object.is_empty() {
            continue;
        }
        let hash = tag_commit_oid(&root, &name).unwrap_or(tag_object.clone());
        let display_short = if hash.len() >= 7 {
            hash[..7].to_string()
        } else {
            short_hash
        };
        let on_origin = remote_tags.contains(&(name.clone(), tag_object.clone()))
            || remote_tags.contains(&(name.clone(), hash.clone()));
        refs.push(TagRefInfo {
            name,
            hash,
            short_hash: display_short,
            on_origin,
        });
    }

    refs.sort_by(|a, b| compare_branch_names(&a.name, &b.name));
    Ok(refs)
}

fn is_safe_ref_token(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && !value.contains(':')
        && !value.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn validate_git_remote(root: &Path, raw: &str) -> Result<String, String> {
    if !is_safe_ref_token(raw) {
        return Err("Invalid remote name".into());
    }
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    git_output(root, &["remote"])?
        .lines()
        .any(|line| line.trim_end_matches('\r') == raw)
        .then(|| raw.to_string())
        .ok_or_else(|| format!("Unknown git remote: {raw}"))
}

fn validate_git_ref(root: &Path, value: &str, is_tag: bool) -> Result<String, String> {
    let label = if is_tag { "tag" } else { "branch" };
    if !is_safe_ref_token(value) || value.contains("@{") {
        return Err(format!("Invalid {label} name"));
    }
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }
    let tag_ref;
    let check_args: &[&str] = if is_tag {
        tag_ref = format!("refs/tags/{value}");
        &["check-ref-format", &tag_ref]
    } else {
        &["check-ref-format", "--branch", value]
    };
    let output = hidden_command(&git_program())
        .args(check_args)
        .current_dir(root)
        .output()
        .map_err(|err| err.to_string())?;
    if !output.status.success() {
        return Err(format!("Invalid {label} name"));
    }
    Ok(value.to_string())
}

pub fn push_tag(repo_root: String, name: String, remote: Option<String>) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if name.chars().any(char::is_control) {
        return Err("Invalid tag name".into());
    }
    let name = name.trim();
    if name.is_empty() {
        return Err("Tag name is required".into());
    }
    let name = validate_git_ref(&root, name, true)?;
    let raw_remote = remote.as_deref().unwrap_or("origin");
    if raw_remote.chars().any(char::is_control) {
        return Err("Invalid remote name".into());
    }
    let r = raw_remote.trim();
    let remote = validate_git_remote(&root, if r.is_empty() { "origin" } else { r })?;
    let tag_ref = format!("refs/tags/{name}");
    git_run(&root, &["push", "--end-of-options", &remote, &tag_ref])
}

fn tag_commit_oid(root: &Path, tag_name: &str) -> Option<String> {
    git_output(root, &["rev-parse", &format!("{tag_name}^{{commit}}")])
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .or_else(|| {
            git_output(root, &["rev-parse", tag_name])
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        })
}

pub fn read_commit_graph(
    repo_root: String,
    limit: u32,
    skip: u32,
    scope: &str,
) -> Result<CommitGraphPage, String> {
    let root = PathBuf::from(&repo_root);
    let count = limit.clamp(1, 500);
    let pretty = "--pretty=format:%H|%P|%h|%s|%an|%ai|%d";

    let mut args: Vec<String> = vec![
        "log".into(),
        "--topo-order".into(),
        format!("-n{count}"),
        format!("--skip={skip}"),
        pretty.into(),
    ];

    if scope == "all" {
        args.insert(1, "--all".into());
    } else {
        args.push("HEAD".into());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = git_output(&root, &arg_refs)?;

    let raw_line_count = output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count() as u32;
    let commits = dedupe_graph_commits(
        output
            .lines()
            .filter(|line| !line.trim().is_empty())
            .filter_map(parse_graph_line)
            .collect(),
    );

    Ok(CommitGraphPage {
        has_more: raw_line_count >= count,
        next_skip: skip.saturating_add(raw_line_count),
        commits,
    })
}

fn dedupe_graph_commits(commits: Vec<GraphCommit>) -> Vec<GraphCommit> {
    let mut seen = std::collections::HashSet::new();
    commits
        .into_iter()
        .filter(|commit| seen.insert(commit.hash.clone()))
        .collect()
}

pub fn read_commit_details(repo_root: String, hash: String) -> Result<CommitDetails, String> {
    let root = PathBuf::from(&repo_root);
    let trimmed = hash.trim();
    if trimmed.is_empty() {
        return Err("Commit hash is required".into());
    }

    let meta = git_output(
        &root,
        &[
            "show",
            "-s",
            "--format=%H|%h|%s|%b---BODY---|%an|%ae|%ai|%P",
            trimmed,
        ],
    )?;
    let line = meta.lines().next().ok_or("Commit not found")?;
    let mut parts = line.splitn(8, '|');
    let hash = parts.next().unwrap_or("").to_string();
    let short_hash = parts.next().unwrap_or("").to_string();
    let subject = parts.next().unwrap_or("").to_string();
    let body = parts
        .next()
        .unwrap_or("")
        .replace("---BODY---", "")
        .trim()
        .to_string();
    let author = parts.next().unwrap_or("").to_string();
    let author_email = parts.next().unwrap_or("").to_string();
    let date = parts.next().unwrap_or("").to_string();
    let parents_raw = parts.next().unwrap_or("");
    let parents = parents_raw
        .split_whitespace()
        .map(str::to_string)
        .filter(|p| !p.is_empty())
        .collect();

    let diff = git_diff_output(&root, &["show", "--stat", "--patch", trimmed]).unwrap_or_default();

    Ok(CommitDetails {
        hash,
        short_hash,
        subject,
        body,
        author,
        author_email,
        date,
        parents,
        diff,
    })
}

pub fn compare_commits(
    repo_root: String,
    base: String,
    target: String,
) -> Result<CompareResult, String> {
    let root = PathBuf::from(&repo_root);
    let base = base.trim().to_string();
    let target = target.trim().to_string();
    if base.is_empty() || target.is_empty() {
        return Err("Base and target are required".into());
    }
    let range = format!("{base}..{target}");
    let content = git_diff_output(&root, &["diff", "-U3", &range]).unwrap_or_default();
    Ok(CompareResult {
        base,
        target,
        content,
    })
}

pub fn list_incoming_outgoing(
    repo_root: String,
    direction: String,
) -> Result<Vec<GitCommitEntry>, String> {
    let root = PathBuf::from(&repo_root);
    let has_upstream = git_output(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"]).is_ok();
    if !has_upstream {
        return Err("No upstream configured for current branch".into());
    }

    let range = match direction.as_str() {
        "incoming" => "HEAD..@{upstream}",
        "outgoing" => "@{upstream}..HEAD",
        _ => return Err("Direction must be incoming or outgoing".into()),
    };

    let output = git_output(&root, &["log", range, "--pretty=format:%H|%h|%s|%an|%ai"])?;

    Ok(output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| {
            let mut parts = line.splitn(5, '|');
            Some(GitCommitEntry {
                hash: parts.next()?.to_string(),
                short_hash: parts.next()?.to_string(),
                subject: parts.next()?.to_string(),
                author: parts.next()?.to_string(),
                date: parts.next()?.to_string(),
            })
        })
        .collect())
}

pub fn checkout_detached(repo_root: String, hash: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    git_run(&root, &["switch", "--detach", hash.trim()])
}

pub fn create_branch(
    repo_root: String,
    name: String,
    start_point: Option<String>,
) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    let name = name.trim();
    if name.is_empty() {
        return Err("Branch name is required".into());
    }
    match start_point.filter(|s| !s.trim().is_empty()) {
        Some(start) => git_run(&root, &["switch", "-c", name, start.trim()]),
        None => git_run(&root, &["switch", "-c", name]),
    }
}

pub fn create_tag(
    repo_root: String,
    name: String,
    commit: Option<String>,
    message: Option<String>,
) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    let name = name.trim();
    if name.is_empty() {
        return Err("Tag name is required".into());
    }
    if let Some(msg) = message.filter(|m| !m.trim().is_empty()) {
        let mut args = vec!["tag", "-a", name, "-m", msg.trim()];
        if let Some(c) = commit.as_deref().filter(|s| !s.is_empty()) {
            args.push(c);
        }
        git_run(&root, &args)
    } else if let Some(c) = commit.as_deref().filter(|s| !s.is_empty()) {
        git_run(&root, &["tag", name, c])
    } else {
        git_run(&root, &["tag", name])
    }
}

pub fn revert_commit(repo_root: String, hash: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    git_run(&root, &["revert", "--no-edit", hash.trim()])
}

pub fn reset_commit(repo_root: String, hash: String, mode: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    let flag = match mode.as_str() {
        "hard" => "--hard",
        _ => "--mixed",
    };
    git_run(&root, &["reset", flag, hash.trim()])
}

pub fn cherry_pick_commit(repo_root: String, hash: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    git_run(&root, &["cherry-pick", hash.trim()])
}

pub fn delete_branch(
    repo_root: String,
    name: String,
    is_remote: bool,
    force: bool,
) -> Result<(), String> {
    let root = PathBuf::from(&repo_root);
    if name.chars().any(char::is_control) {
        return Err("Invalid branch name".into());
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Branch name is required".into());
    }

    if is_remote {
        let Some((remote, branch)) = trimmed.split_once('/') else {
            return Err("Invalid remote branch name".into());
        };
        let remote = validate_git_remote(&root, remote)?;
        if branch.is_empty() || branch == "HEAD" || branch == "refs/heads/HEAD" {
            return Err("Cannot delete remote HEAD".into());
        }
        let branch = validate_git_ref(&root, branch, false)?;
        let ref_name = format!("refs/heads/{branch}");
        return git_run(
            &root,
            &["push", "--delete", "--end-of-options", &remote, &ref_name],
        );
    }

    let trimmed = validate_git_ref(&root, trimmed, false)?;
    let current = git_output(&root, &["branch", "--show-current"])
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    if current.as_deref() == Some(trimmed.as_str()) {
        return Err("Cannot delete the current branch".into());
    }

    let flag = if force { "-D" } else { "-d" };
    git_run(&root, &["branch", flag, "--", &trimmed])
}

pub fn merge_branch(repo_root: String, source: String, target: String) -> Result<(), String> {
    let root = PathBuf::from(&repo_root);
    let source = source.trim().to_string();
    let target = target.trim().to_string();
    if source.is_empty() || target.is_empty() {
        return Err("Source and target branches are required".into());
    }
    if source == target {
        return Err("Source and target branches must be different".into());
    }

    if is_working_tree_dirty(&root)? {
        return Err("Working tree has uncommitted changes. Commit or stash before merging.".into());
    }

    let previous = git_output(&root, &["branch", "--show-current"])
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    if git_run(&root, &["switch", &target]).is_err() {
        return Err(format!("Target branch '{target}' not found"));
    }

    match git_run(&root, &["merge", &source]) {
        Ok(()) => Ok(()),
        Err(err) => {
            let _ = git_run(&root, &["merge", "--abort"]);
            if let Some(prev) = previous.as_deref() {
                if prev != target {
                    let _ = git_run(&root, &["switch", prev]);
                }
            }
            Err(format!("Merge failed: {err}"))
        }
    }
}

fn is_working_tree_dirty(root: &std::path::Path) -> Result<bool, String> {
    let output = git_output(root, &["status", "--porcelain"])?;
    Ok(!output.trim().is_empty())
}

pub fn squash_commits(repo_root: String, count: u32, message: String) -> Result<(), String> {
    let root = PathBuf::from(repo_root);
    if count < 2 {
        return Err("Squash requires at least 2 commits".into());
    }
    let msg = message.trim();
    if msg.is_empty() {
        return Err("Squash commit message is required".into());
    }
    let n = count.to_string();
    git_run(&root, &["reset", "--soft", &format!("HEAD~{n}")])?;
    git_run(&root, &["commit", "-m", msg])
}

fn parse_track(track: &str) -> (u32, u32) {
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let inner = track.trim_start_matches('[').trim_end_matches(']');
    for part in inner.split(',') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix("ahead ") {
            ahead = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = part.strip_prefix("behind ") {
            behind = v.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

fn parse_graph_line(line: &str) -> Option<GraphCommit> {
    let mut parts = line.splitn(7, '|');
    let hash = parts.next()?.to_string();
    let parents_raw = parts.next().unwrap_or("");
    let short_hash = parts.next()?.to_string();
    let subject = parts.next()?.to_string();
    let author = parts.next()?.to_string();
    let date = parts.next()?.to_string();
    let decorations = parts.next().unwrap_or("").to_string();
    let parents = parents_raw
        .split_whitespace()
        .map(str::to_string)
        .filter(|p| !p.is_empty())
        .collect();
    Some(GraphCommit {
        hash,
        short_hash,
        parents,
        subject,
        author,
        date,
        decorations,
    })
}

fn normalize_worktree_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

pub fn create_worktree(
    repo_root: String,
    target_path: String,
    branch_name: String,
    start_point: String,
) -> Result<GitWorktreeInfo, String> {
    let root = PathBuf::from(&repo_root);
    if !root.is_dir() {
        return Err("Repository root does not exist".into());
    }

    let branch = branch_name.trim();
    if branch.is_empty() {
        return Err("Branch name is required".into());
    }

    let start = start_point.trim();
    if start.is_empty() {
        return Err("Start point is required".into());
    }

    let path = crate::fs::expand_path(&target_path)?;
    if path.exists() {
        return Err(format!("Path already exists: {}", path.display()));
    }

    if let Some(parent) = path.parent() {
        crate::fs::create_directory(parent)?;
    }

    let path_arg = path
        .to_str()
        .ok_or_else(|| "Invalid worktree path".to_string())?;

    git_run(&root, &["worktree", "add", "-b", branch, path_arg, start])?;

    let target_norm = normalize_worktree_path(path_arg);
    list_worktrees(repo_root)?
        .into_iter()
        .find(|wt| normalize_worktree_path(&wt.path) == target_norm)
        .ok_or_else(|| "Worktree created but could not be resolved".into())
}

pub fn remove_worktree(repo_root: String, path: String, force: bool) -> Result<(), String> {
    let root = PathBuf::from(&repo_root);
    let path = path.trim().to_string();
    if path.is_empty() {
        return Err("Worktree path is required".into());
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&path);
    git_run(&root, &args)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_track_string() {
        assert_eq!(parse_track("[ahead 2, behind 1]"), (2, 1));
    }

    #[test]
    fn dedupes_graph_commits_by_hash() {
        let sample = |hash: &str| GraphCommit {
            hash: hash.into(),
            short_hash: hash[..1.min(hash.len())].into(),
            parents: vec![],
            subject: "s".into(),
            author: "a".into(),
            date: "d".into(),
            decorations: String::new(),
        };
        let deduped = dedupe_graph_commits(vec![sample("aaa"), sample("aaa"), sample("bbb")]);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0].hash, "aaa");
        assert_eq!(deduped[1].hash, "bbb");
    }

    #[test]
    fn rejects_create_worktree_when_path_exists() {
        use std::fs;

        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("oterm-wt-create-{pid}"));
        let target = dir.join("linked");
        let _ = fs::remove_dir_all(&dir);

        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&target).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&dir, &["config", "user.name", "test"]).unwrap();
        fs::write(dir.join("a.txt"), "hello").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();
        git_run(&dir, &["commit", "-m", "init"]).unwrap();

        let root = dir.to_string_lossy().into_owned();
        let err = create_worktree(
            root.clone(),
            target.to_string_lossy().into_owned(),
            "feature-a".into(),
            "HEAD".into(),
        )
        .unwrap_err();
        assert!(err.contains("Path already exists"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_worktree_adds_linked_checkout() {
        use std::fs;

        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("oterm-wt-create-ok-{pid}"));
        let target = dir.join(".oterm").join("feature-a");
        let _ = fs::remove_dir_all(&dir);

        fs::create_dir_all(&dir).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&dir, &["config", "user.name", "test"]).unwrap();
        fs::write(dir.join("a.txt"), "hello").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();
        git_run(&dir, &["commit", "-m", "init"]).unwrap();

        let root = dir.to_string_lossy().into_owned();
        let wt = create_worktree(
            root.clone(),
            target.to_string_lossy().into_owned(),
            "feature-a".into(),
            "HEAD".into(),
        )
        .unwrap();
        assert_eq!(wt.branch.as_deref(), Some("feature-a"));
        assert!(!wt.is_main);
        assert!(target.join("a.txt").is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_tag_and_list_on_origin() {
        use std::fs;

        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("oterm-tag-push-{pid}"));
        let bare = std::env::temp_dir().join(format!("oterm-tag-push-bare-{pid}"));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&bare);

        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&bare).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&dir, &["config", "user.name", "test"]).unwrap();
        fs::write(dir.join("a.txt"), "hello").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();
        git_run(&dir, &["commit", "-m", "init"]).unwrap();

        git_run(&bare, &["init", "--bare"]).unwrap();
        git_run(&dir, &["remote", "add", "origin", bare.to_str().unwrap()]).unwrap();
        git_run(&dir, &["push", "-u", "origin", "HEAD"]).unwrap();

        let root = dir.to_string_lossy().into_owned();
        create_tag(root.clone(), "v0.0.1".into(), None, None).unwrap();

        let before = list_tag_refs(root.clone()).unwrap();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].name, "v0.0.1");
        assert!(!before[0].on_origin);

        push_tag(root.clone(), "v0.0.1".into(), None).unwrap();

        let after = list_tag_refs(root).unwrap();
        assert_eq!(after.len(), 1);
        assert!(after[0].on_origin);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&bare);
    }

    fn init_repo_with_origin(prefix: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        use std::fs;

        let id = format!(
            "{prefix}-{}-{}",
            std::process::id(),
            std::time::UNIX_EPOCH.elapsed().unwrap().as_nanos()
        );
        let dir = std::env::temp_dir().join(&id);
        let bare = std::env::temp_dir().join(format!("{id}-bare"));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&bare);

        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(&bare).unwrap();
        git_run(&dir, &["init"]).unwrap();
        git_run(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_run(&dir, &["config", "user.name", "test"]).unwrap();
        fs::write(dir.join("a.txt"), "hello").unwrap();
        git_run(&dir, &["add", "a.txt"]).unwrap();
        git_run(&dir, &["commit", "-m", "init"]).unwrap();
        git_run(&bare, &["init", "--bare"]).unwrap();
        git_run(&dir, &["remote", "add", "origin", bare.to_str().unwrap()]).unwrap();
        git_run(&dir, &["push", "-u", "origin", "HEAD"]).unwrap();
        (dir, bare)
    }

    #[test]
    fn push_tag_validates_remote_and_tag_name() {
        let (dir, bare) = init_repo_with_origin("oterm-push-tag-val");
        let root = dir.to_string_lossy().into_owned();
        create_tag(root.clone(), "v1.0.0+build.1".into(), None, None).unwrap();

        for (tag, remote, expected) in [
            ("--receive-pack=invalid", None, "Invalid tag name"),
            ("--exec=invalid", None, "Invalid tag name"),
            ("-u", None, "Invalid tag name"),
            ("+HEAD:refs/heads/main", None, "Invalid tag name"),
            ("v1:v2", None, "Invalid tag name"),
            ("v1..v2", None, "Invalid tag name"),
            ("v1 v2", None, "Invalid tag name"),
            ("v1\nv2", None, "Invalid tag name"),
            ("v1\n", None, "Invalid tag name"),
            ("v1.0.0+build.1", Some("origin\n"), "Invalid remote name"),
            (
                "v1.0.0+build.1",
                Some("--receive-pack=invalid"),
                "Invalid remote name",
            ),
            (
                "v1.0.0+build.1",
                Some("--exec=invalid"),
                "Invalid remote name",
            ),
            (
                "v1.0.0+build.1",
                Some("ext::invalid"),
                "Invalid remote name",
            ),
            ("v1.0.0+build.1", Some("upstream"), "Unknown git remote"),
        ] {
            let err = push_tag(root.clone(), tag.into(), remote.map(Into::into)).unwrap_err();
            assert!(
                err.contains(expected),
                "tag={tag:?} remote={remote:?}: expected {expected:?}, got {err:?}"
            );
        }

        // Valid tag with '+' build metadata and padded remote still pushes cleanly.
        push_tag(
            root.clone(),
            "v1.0.0+build.1".into(),
            Some(" origin ".into()),
        )
        .unwrap();
        let tags = list_tag_refs(root).unwrap();
        assert!(tags
            .iter()
            .any(|t| t.name == "v1.0.0+build.1" && t.on_origin));

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn delete_branch_validates_remote_and_branch_names() {
        let (dir, bare) = init_repo_with_origin("oterm-del-branch-val");
        let root = dir.to_string_lossy().into_owned();
        git_run(&dir, &["branch", "feature/a+b"]).unwrap();
        git_run(&dir, &["push", "origin", "refs/heads/feature/a+b"]).unwrap();
        git_run(&dir, &["branch", "local-del"]).unwrap();

        for (name, is_remote, expected) in [
            ("--receive-pack=invalid/main", true, "Invalid remote name"),
            ("--exec=invalid/main", true, "Invalid remote name"),
            ("ext::invalid/main", true, "Invalid remote name"),
            ("origin /main", true, "Invalid remote name"),
            ("upstream/main", true, "Unknown git remote"),
            ("origin/HEAD", true, "Cannot delete remote HEAD"),
            ("origin/refs/heads/HEAD", true, "Cannot delete remote HEAD"),
            ("origin/--receive-pack=invalid", true, "Invalid branch name"),
            ("origin/--all", true, "Invalid branch name"),
            ("origin/--force", true, "Invalid branch name"),
            ("origin/feat:main", true, "Invalid branch name"),
            ("origin/ feat", true, "Invalid branch name"),
            ("origin/feat\nbar", true, "Invalid branch name"),
            ("local-del\n", false, "Invalid branch name"),
            ("--list", false, "Invalid branch name"),
            ("--edit-description", false, "Invalid branch name"),
            ("bad..name", false, "Invalid branch name"),
        ] {
            let err = delete_branch(root.clone(), name.into(), is_remote, false).unwrap_err();
            assert!(
                err.contains(expected),
                "name={name:?} is_remote={is_remote}: expected {expected:?}, got {err:?}"
            );
        }

        // Valid remote branch (with '/' and '+') and local branch deletions still succeed.
        delete_branch(root.clone(), "origin/feature/a+b".into(), true, false).unwrap();
        delete_branch(root.clone(), "local-del".into(), false, false).unwrap();

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn push_tag_and_delete_branch_report_missing_repo_root() {
        let missing = std::env::temp_dir()
            .join(format!("oterm-missing-repo-{}", uuid::Uuid::new_v4()))
            .to_string_lossy()
            .into_owned();

        assert_eq!(
            push_tag(missing.clone(), "v1.0.0".into(), None).unwrap_err(),
            "Repository root does not exist"
        );
        assert_eq!(
            delete_branch(missing.clone(), "feature".into(), false, false).unwrap_err(),
            "Repository root does not exist"
        );
        assert_eq!(
            delete_branch(missing, "origin/feature".into(), true, false).unwrap_err(),
            "Repository root does not exist"
        );
    }
}
