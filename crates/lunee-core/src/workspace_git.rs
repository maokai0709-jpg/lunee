use std::{path::Path, process::Stdio, time::Duration};

use lunee_agent_api::Result;
use lunee_proto::rpc::{
    GitChangesParams, GitChangesResult, GitCommitActionKind, GitCommitActionParams,
    GitCommitFilesResult, GitCommitInfo, GitCommitParams, GitCommitsResult, GitDiffMode,
    GitDiffParams, GitDiffResult, GitDiscardParams, GitFileChange, GitMergeParams, GitOpResult,
    GitRenameBranchParams, GitStageParams, GitStashEntry, GitStashListResult, GitStashPopParams,
    GitStashSaveParams, GitStatusResult,
};

use crate::{bad_request, internal};

const GIT_READ_TIMEOUT: Duration = Duration::from_secs(10);
const GIT_MUT_TIMEOUT: Duration = Duration::from_secs(60);
const DIFF_LIMIT: usize = 256 * 1024;

async fn git_exec(cwd: &Path, args: &[&str], timeout: Duration) -> Result<std::process::Output> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.current_dir(cwd)
        .args(["-c", "core.fsmonitor=false", "--literal-pathspecs"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_INDEX_FILE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(target_os = "linux")]
    lunee_agent_api::process::remove_appimage_environment(cmd.as_std_mut());
    let child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            bad_request("Git is not installed")
        } else {
            internal(e)
        }
    })?;
    tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| internal("Git command timed out"))?
        .map_err(internal)
}

async fn git_ok(cwd: &Path, args: &[&str], timeout: Duration) -> Result<String> {
    let out = git_exec(cwd, args, timeout).await?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "Git command failed".into()
        };
        return Err(bad_request(detail));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn git_opt(cwd: &Path, args: &[&str]) -> Option<String> {
    let out = git_exec(cwd, args, GIT_READ_TIMEOUT).await.ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn validate_rel_file(raw: &str) -> Result<String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains('\0')
        || trimmed.split('/').any(|p| p == ".." || p == ".git")
    {
        return Err(bad_request("Invalid file path"));
    }
    Ok(trimmed)
}

fn validate_ref(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains(char::is_whitespace)
        || trimmed.contains('\0')
    {
        return Err(bad_request("Invalid Git ref"));
    }
    Ok(trimmed.to_owned())
}

async fn repo_root(cwd: &Path) -> Result<std::path::PathBuf> {
    let root = git_ok(cwd, &["rev-parse", "--show-toplevel"], GIT_READ_TIMEOUT).await?;
    Ok(std::path::PathBuf::from(root.trim()))
}

pub(crate) async fn detect_base_ref(root: &Path, branch: Option<&str>) -> Option<String> {
    if let Some(sym) = git_opt(
        root,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
    )
    .await
    {
        if branch.is_none_or(|b| sym != format!("origin/{b}") && sym != b) {
            return Some(sym);
        }
    }
    for candidate in ["origin/main", "origin/master", "main", "master"] {
        if branch == Some(candidate) {
            continue;
        }
        if git_opt(root, &["rev-parse", "--verify", "--quiet", candidate])
            .await
            .is_some()
        {
            return Some(candidate.to_owned());
        }
    }
    None
}

pub(crate) async fn remote_url(root: &Path) -> Option<String> {
    git_opt(root, &["remote", "get-url", "origin"]).await
}

fn parse_porcelain_v2_branch(text: &str) -> (Option<String>, u32, u32) {
    let mut upstream = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            upstream = Some(rest.trim().to_owned());
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for part in rest.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    behind = n.parse().unwrap_or(0);
                }
            }
        }
    }
    (upstream, ahead, behind)
}

fn parse_status_z(bytes: &[u8]) -> (Vec<GitFileChange>, u32) {
    let mut files = Vec::new();
    let mut staged_count = 0u32;
    let mut parts = bytes.split(|&b| b == 0).filter(|p| !p.is_empty());
    while let Some(entry) = parts.next() {
        let s = String::from_utf8_lossy(entry);
        if s.len() < 4 {
            continue;
        }
        let x = s.as_bytes()[0];
        let y = s.as_bytes()[1];
        let path = s[3..].replace('\\', "/");
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            let _old = parts.next();
        }
        let staged = x != b' ' && x != b'?';
        let unstaged = y != b' ' || x == b'?';
        if staged {
            staged_count += 1;
        }
        let status = if x == b'?' && y == b'?' {
            "untracked"
        } else if matches!((x, y), (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D')) {
            "conflict"
        } else if x == b'D' || y == b'D' {
            "deleted"
        } else if x == b'A' || y == b'A' {
            "added"
        } else if x == b'R' || y == b'R' {
            "renamed"
        } else if x == b'M' || y == b'M' {
            "modified"
        } else {
            "other"
        };
        files.push(GitFileChange {
            path,
            status: status.to_owned(),
            additions: None,
            deletions: None,
            staged,
            unstaged,
        });
    }
    (files, staged_count)
}

fn apply_numstat(files: &mut [GitFileChange], bytes: &[u8]) {
    let mut parts = bytes.split(|&b| b == 0);
    while let Some(entry) = parts.next() {
        if entry.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(entry);
        let mut cols = line.splitn(3, '\t');
        let (Some(add_s), Some(del_s), Some(path_s)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        let path = if path_s.is_empty() {
            let _old = parts.next();
            parts
                .next()
                .map(|p| String::from_utf8_lossy(p).replace('\\', "/"))
                .unwrap_or_default()
        } else {
            path_s.replace('\\', "/")
        };
        let adds = add_s.parse::<u32>().ok();
        let dels = del_s.parse::<u32>().ok();
        if let Some(f) = files.iter_mut().find(|f| f.path == path) {
            f.additions = adds;
            f.deletions = dels;
        }
    }
}

fn parse_name_status_z(bytes: &[u8]) -> Vec<GitFileChange> {
    let mut files = Vec::new();
    let mut parts = bytes.split(|&b| b == 0).filter(|p| !p.is_empty());
    while let Some(code) = parts.next() {
        let c = String::from_utf8_lossy(code);
        let ch = c.chars().next().unwrap_or('M');
        let path = if matches!(ch, 'R' | 'C') {
            let _old = parts.next();
            let Some(new_p) = parts.next() else { break };
            String::from_utf8_lossy(new_p).replace('\\', "/")
        } else {
            let Some(p) = parts.next() else { break };
            String::from_utf8_lossy(p).replace('\\', "/")
        };
        let status = match ch {
            'A' => "added",
            'D' => "deleted",
            'R' | 'C' => "renamed",
            'M' => "modified",
            _ => "other",
        };
        files.push(GitFileChange {
            path,
            status: status.to_owned(),
            additions: None,
            deletions: None,
            staged: false,
            unstaged: false,
        });
    }
    files
}

pub(crate) async fn status_rich(cwd: &Path) -> Result<GitStatusResult> {
    let Ok(root) = repo_root(cwd).await else {
        return Ok(GitStatusResult::default());
    };
    let branch = git_opt(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .await
        .or(git_opt(&root, &["rev-parse", "--short", "HEAD"]).await);

    let v2 = git_exec(
        &root,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--ignore-submodules=dirty",
        ],
        GIT_READ_TIMEOUT,
    )
    .await?;
    let (upstream, ahead, behind) = if v2.status.success() {
        parse_porcelain_v2_branch(&String::from_utf8_lossy(&v2.stdout))
    } else {
        (None, 0, 0)
    };

    let z_out = git_exec(
        &root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "-uall",
            "--ignore-submodules=dirty",
        ],
        GIT_READ_TIMEOUT,
    )
    .await?;
    let (mut files, staged_count) = if z_out.status.success() {
        parse_status_z(&z_out.stdout)
    } else {
        (Vec::new(), 0)
    };
    if !files.is_empty() {
        let base = if git_opt(&root, &["rev-parse", "--verify", "HEAD"])
            .await
            .is_some()
        {
            "HEAD".to_owned()
        } else {
            git_opt(&root, &["hash-object", "-t", "tree", "--stdin"])
                .await
                .unwrap_or_else(|| "HEAD".into())
        };
        if let Ok(stats) = git_exec(
            &root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--numstat",
                "-z",
                "--find-renames",
                &base,
                "--",
            ],
            GIT_READ_TIMEOUT,
        )
        .await
        {
            if stats.status.success() {
                apply_numstat(&mut files, &stats.stdout);
            }
        }
    }

    let base_ref = detect_base_ref(&root, branch.as_deref()).await;
    let ahead_of_base = if let Some(ref br) = base_ref {
        git_opt(&root, &["rev-list", "--count", &format!("{br}..HEAD")])
            .await
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(0)
    } else {
        0
    };
    let remote_url = remote_url(&root).await;
    let git_dir = git_opt(&root, &["rev-parse", "--git-dir"]).await;
    let common_dir = git_opt(&root, &["rev-parse", "--git-common-dir"]).await;
    let is_worktree = match (git_dir, common_dir) {
        (Some(gd), Some(cd)) => gd != cd,
        _ => false,
    };

    Ok(GitStatusResult {
        is_repo: true,
        root: Some(root.to_string_lossy().into_owned()),
        branch,
        dirty: !files.is_empty(),
        files,
        upstream,
        ahead,
        behind,
        base_ref,
        ahead_of_base,
        remote_url,
        staged_count,
        is_worktree,
    })
}

pub(crate) async fn list_changes(
    cwd: &Path,
    params: &GitChangesParams,
) -> Result<GitChangesResult> {
    let root = repo_root(cwd).await?;
    let mode = params.mode.unwrap_or(GitDiffMode::Uncommitted);
    if mode == GitDiffMode::Uncommitted {
        let status = status_rich(&root).await?;
        return Ok(GitChangesResult {
            mode,
            base_ref: status.base_ref,
            files: status.files,
        });
    }
    let branch = git_opt(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await;
    let base_ref = match params.base_ref.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(r) => Some(validate_ref(r)?),
        None => detect_base_ref(&root, branch.as_deref()).await,
    };
    let Some(ref base) = base_ref else {
        return Ok(GitChangesResult {
            mode,
            base_ref: None,
            files: Vec::new(),
        });
    };
    let range = match mode {
        GitDiffMode::Committed => format!("{base}...HEAD"),
        GitDiffMode::All => base.clone(),
        GitDiffMode::Uncommitted => unreachable!(),
    };
    let merge_base = if mode == GitDiffMode::All {
        git_opt(&root, &["merge-base", base, "HEAD"])
            .await
            .unwrap_or_else(|| base.clone())
    } else {
        range.clone()
    };
    let ns_args = if mode == GitDiffMode::All {
        vec![
            "diff",
            "--name-status",
            "-z",
            "--find-renames",
            &merge_base,
            "--",
        ]
    } else {
        vec![
            "diff",
            "--name-status",
            "-z",
            "--find-renames",
            &range,
            "--",
        ]
    };
    let ns_out = git_exec(&root, &ns_args, GIT_READ_TIMEOUT).await?;
    let mut files = if ns_out.status.success() {
        parse_name_status_z(&ns_out.stdout)
    } else {
        Vec::new()
    };
    let num_args = if mode == GitDiffMode::All {
        vec![
            "diff",
            "--numstat",
            "-z",
            "--find-renames",
            &merge_base,
            "--",
        ]
    } else {
        vec!["diff", "--numstat", "-z", "--find-renames", &range, "--"]
    };
    if let Ok(num_out) = git_exec(&root, &num_args, GIT_READ_TIMEOUT).await {
        if num_out.status.success() {
            apply_numstat(&mut files, &num_out.stdout);
        }
    }
    Ok(GitChangesResult {
        mode,
        base_ref,
        files,
    })
}

pub(crate) async fn diff_extended(cwd: &Path, params: &GitDiffParams) -> Result<GitDiffResult> {
    let root = repo_root(cwd).await?;
    let path = validate_rel_file(&params.path)?;
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "--unified=3"];
    if params.hide_whitespace.unwrap_or(false) {
        args.push("-w");
    }
    let commit_range;
    let base_owned;
    if let Some(ref sha) = params.commit_sha {
        let sha = validate_ref(sha)?;
        let ws_flag = if params.hide_whitespace.unwrap_or(false) {
            "-w"
        } else {
            "--unified=3"
        };
        let out = if params.compare_head.unwrap_or(false) {
            git_exec(
                &root,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    ws_flag,
                    &sha,
                    "HEAD",
                    "--",
                    &path,
                ],
                GIT_READ_TIMEOUT,
            )
            .await?
        } else {
            git_exec(
                &root,
                &[
                    "show",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--format=",
                    ws_flag,
                    &sha,
                    "--",
                    &path,
                ],
                GIT_READ_TIMEOUT,
            )
            .await?
        };
        let text = String::from_utf8_lossy(&out.stdout);
        let truncated = text.len() > DIFF_LIMIT;
        let diff = if truncated {
            Some(text.chars().take(DIFF_LIMIT).collect())
        } else if text.is_empty() {
            None
        } else {
            Some(text.into_owned())
        };
        return Ok(GitDiffResult {
            path,
            old_text: None,
            new_text: None,
            binary: diff.as_deref().is_some_and(|d| d.contains("Binary files ")),
            diff,
            truncated,
        });
    }
    let mode = params.mode.unwrap_or(GitDiffMode::Uncommitted);
    if params.staged_only.unwrap_or(false) {
        args.push("--cached");
    } else {
        match mode {
            GitDiffMode::Uncommitted => {
                if git_opt(&root, &["rev-parse", "--verify", "HEAD"])
                    .await
                    .is_some()
                {
                    args.push("HEAD");
                }
            }
            GitDiffMode::Committed => {
                let branch = git_opt(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await;
                let base = match params.base_ref.as_deref().filter(|s| !s.trim().is_empty()) {
                    Some(r) => validate_ref(r)?,
                    None => detect_base_ref(&root, branch.as_deref())
                        .await
                        .ok_or_else(|| bad_request("No base branch found"))?,
                };
                commit_range = format!("{base}...HEAD");
                args.push(&commit_range);
            }
            GitDiffMode::All => {
                let branch = git_opt(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await;
                let base = match params.base_ref.as_deref().filter(|s| !s.trim().is_empty()) {
                    Some(r) => validate_ref(r)?,
                    None => detect_base_ref(&root, branch.as_deref())
                        .await
                        .ok_or_else(|| bad_request("No base branch found"))?,
                };
                base_owned = git_opt(&root, &["merge-base", &base, "HEAD"])
                    .await
                    .unwrap_or(base);
                args.push(&base_owned);
            }
        }
    }
    args.push("--");
    args.push(&path);
    let out = git_exec(&root, &args, GIT_READ_TIMEOUT).await?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    let mut old_text = None;
    let mut new_text = None;
    if text.trim().is_empty() && mode == GitDiffMode::Uncommitted {
        let full = root.join(&path);
        if full.is_file() {
            if let Ok(bytes) = std::fs::read(&full) {
                if bytes.len() <= DIFF_LIMIT && !bytes.contains(&0) {
                    new_text = Some(String::from_utf8_lossy(&bytes).into_owned());
                    old_text = Some(String::new());
                } else if bytes.contains(&0) {
                    return Ok(GitDiffResult {
                        path,
                        old_text: None,
                        new_text: None,
                        diff: None,
                        binary: true,
                        truncated: false,
                    });
                }
            }
        }
    }
    let truncated = text.len() > DIFF_LIMIT;
    if truncated {
        text = text.chars().take(DIFF_LIMIT).collect();
    }
    let binary = text.contains("Binary files ");
    Ok(GitDiffResult {
        path,
        old_text,
        new_text,
        diff: (!text.is_empty()).then_some(text),
        binary,
        truncated,
    })
}

pub(crate) async fn commits(
    cwd: &Path,
    base_ref: Option<&str>,
    all_refs: bool,
) -> Result<GitCommitsResult> {
    let root = repo_root(cwd).await?;
    let branch = git_opt(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await;
    let base = if all_refs {
        None
    } else {
        match base_ref.filter(|s| !s.trim().is_empty()) {
            Some(r) => Some(validate_ref(r)?),
            None => detect_base_ref(&root, branch.as_deref()).await,
        }
    };
    let range = base.as_ref().map(|b| format!("{b}..HEAD"));
    let mut args = vec![
        "log",
        if all_refs {
            "--max-count=120"
        } else {
            "--max-count=50"
        },
        "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct%x1f%P%x1f%D",
    ];
    if all_refs {
        args.push("--all");
        args.push("--topo-order");
    } else if let Some(ref r) = range {
        args.push(r);
    }
    let out = git_exec(&root, &args, GIT_READ_TIMEOUT).await?;
    let commits = if out.status.success() {
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| {
                let mut parts = line.split('\x1f');
                let sha = parts.next()?.to_owned();
                let short_sha = parts.next()?.to_owned();
                let subject = parts.next()?.to_owned();
                let author = parts.next()?.to_owned();
                let ts = parts.next()?.parse::<i64>().ok()? * 1000;
                let parents = parts
                    .next()
                    .unwrap_or("")
                    .split_whitespace()
                    .map(str::to_owned)
                    .collect();
                let refs = parts
                    .next()
                    .unwrap_or("")
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                Some(GitCommitInfo {
                    sha,
                    short_sha,
                    subject,
                    author,
                    ts,
                    parents,
                    refs,
                })
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(GitCommitsResult {
        base_ref: base,
        commits,
    })
}

fn worktree_path_for_branch(porcelain: &str, branch: &str) -> Option<(String, bool)> {
    let target_ref = format!("refs/heads/{branch}");
    let mut index = 0usize;
    let mut current_path: Option<String> = None;
    let mut is_main = false;
    for line in porcelain.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            current_path = None;
            continue;
        }
        if let Some(p) = line.strip_prefix("worktree ") {
            current_path = Some(p.to_owned());
            is_main = index == 0;
            index += 1;
        } else if let Some(r) = line.strip_prefix("branch ") {
            if r == target_ref {
                return current_path.map(|p| (p, is_main));
            }
        }
    }
    None
}

pub(crate) async fn delete_branch(cwd: &Path, branch: &str) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let branch = validate_ref(branch)?;
    if let Ok(wt_out) = git_exec(
        &root,
        &["worktree", "list", "--porcelain"],
        GIT_READ_TIMEOUT,
    )
    .await
    {
        if wt_out.status.success() {
            let text = String::from_utf8_lossy(&wt_out.stdout);
            if let Some((wt_path, is_main)) = worktree_path_for_branch(&text, &branch) {
                if is_main {
                    return Err(bad_request(format!(
                        "Cannot delete branch '{branch}': it is checked out in the main repository"
                    )));
                }
                if Path::new(&wt_path) == root {
                    return Err(bad_request(format!(
                        "Cannot delete branch '{branch}': switch away from this worktree first"
                    )));
                }
                git_ok(&root, &["worktree", "remove", &wt_path], GIT_MUT_TIMEOUT).await?;
            }
        }
    }
    let out = git_ok(&root, &["branch", "-d", &branch], GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: if out.trim().is_empty() {
            format!("Deleted branch {branch}")
        } else {
            out.trim().to_owned()
        },
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn commit_files(
    cwd: &Path,
    sha: &str,
    compare_head: bool,
) -> Result<GitCommitFilesResult> {
    let root = repo_root(cwd).await?;
    let sha = validate_ref(sha)?;
    let subject = git_ok(
        &root,
        &["show", "-s", "--format=%s", &sha],
        GIT_READ_TIMEOUT,
    )
    .await?
    .trim()
    .to_owned();
    let ns_out = if compare_head {
        git_exec(
            &root,
            &[
                "diff",
                "--name-status",
                "-r",
                "-z",
                "--find-renames",
                &sha,
                "HEAD",
            ],
            GIT_READ_TIMEOUT,
        )
        .await?
    } else {
        git_exec(
            &root,
            &[
                "diff-tree",
                "--no-commit-id",
                "--name-status",
                "-r",
                "-z",
                "--find-renames",
                "--root",
                &sha,
            ],
            GIT_READ_TIMEOUT,
        )
        .await?
    };
    let mut files = if ns_out.status.success() {
        parse_name_status_z(&ns_out.stdout)
    } else {
        Vec::new()
    };
    let num_res = if compare_head {
        git_exec(
            &root,
            &[
                "diff",
                "--numstat",
                "-r",
                "-z",
                "--find-renames",
                &sha,
                "HEAD",
            ],
            GIT_READ_TIMEOUT,
        )
        .await
    } else {
        git_exec(
            &root,
            &[
                "diff-tree",
                "--no-commit-id",
                "--numstat",
                "-r",
                "-z",
                "--find-renames",
                "--root",
                &sha,
            ],
            GIT_READ_TIMEOUT,
        )
        .await
    };
    if let Ok(num_out) = num_res {
        if num_out.status.success() {
            apply_numstat(&mut files, &num_out.stdout);
        }
    }
    Ok(GitCommitFilesResult {
        sha,
        subject,
        files,
    })
}

pub(crate) struct CommitContext {
    pub staged: bool,
    pub diff_stat: String,
    pub diff: String,
    pub recent_subjects: Vec<String>,
    pub untracked: Vec<String>,
}

pub(crate) async fn commit_context(cwd: &Path) -> Result<CommitContext> {
    let root = repo_root(cwd).await?;
    let status_out = git_exec(&root, &["status", "--porcelain=v1", "-z"], GIT_READ_TIMEOUT).await?;
    let (files, staged_count) = if status_out.status.success() {
        parse_status_z(&status_out.stdout)
    } else {
        (Vec::new(), 0)
    };
    let staged = staged_count > 0;
    let stat_args: &[&str] = if staged {
        &["diff", "--cached", "--stat", "--no-color"]
    } else {
        &["diff", "--stat", "--no-color"]
    };
    let diff_args: &[&str] = if staged {
        &["diff", "--cached", "--no-ext-diff", "--no-color"]
    } else {
        &["diff", "--no-ext-diff", "--no-color"]
    };
    let diff_stat = git_opt(&root, stat_args).await.unwrap_or_default();
    let diff = git_opt(&root, diff_args).await.unwrap_or_default();
    let untracked = if staged {
        Vec::new()
    } else {
        files
            .into_iter()
            .filter(|f| f.status == "untracked")
            .map(|f| f.path)
            .collect()
    };
    let recent_subjects = git_opt(&root, &["log", "-n", "5", "--format=%s"])
        .await
        .map(|s| {
            s.lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Ok(CommitContext {
        staged,
        diff_stat,
        diff,
        recent_subjects,
        untracked,
    })
}

pub(crate) async fn stage(cwd: &Path, params: &GitStageParams) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let unstage = params.unstage.unwrap_or(false);
    if params.all.unwrap_or(false) {
        if unstage {
            let _ = git_exec(&root, &["reset", "HEAD", "--"], GIT_MUT_TIMEOUT).await?;
        } else {
            git_ok(&root, &["add", "-A"], GIT_MUT_TIMEOUT).await?;
        }
    } else {
        let paths = params.paths.as_deref().unwrap_or(&[]);
        if paths.is_empty() {
            return Err(bad_request("No files specified"));
        }
        let validated: Vec<String> = paths
            .iter()
            .map(|p| validate_rel_file(p))
            .collect::<Result<_>>()?;
        let mut args = if unstage {
            vec!["reset", "HEAD", "--"]
        } else {
            vec!["add", "--"]
        };
        for p in &validated {
            args.push(p);
        }
        git_ok(&root, &args, GIT_MUT_TIMEOUT).await?;
    }
    Ok(GitOpResult {
        message: if unstage {
            "Unstaged".into()
        } else {
            "Staged".into()
        },
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn commit(cwd: &Path, params: &GitCommitParams) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let msg = params.message.trim();
    if msg.is_empty() && !params.amend.unwrap_or(false) {
        return Err(bad_request("Commit message cannot be empty"));
    }
    if params.stage_all.unwrap_or(false) {
        git_ok(&root, &["add", "-A"], GIT_MUT_TIMEOUT).await?;
    }
    let mut args = vec!["commit"];
    if params.amend.unwrap_or(false) {
        args.push("--amend");
    }
    if !msg.is_empty() {
        args.push("-m");
        args.push(msg);
    } else {
        args.push("--no-edit");
    }
    let out = git_ok(&root, &args, GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: out.lines().next().unwrap_or("Committed").to_owned(),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn pull(cwd: &Path) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let out = git_ok(&root, &["pull"], GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: out.lines().next().unwrap_or("Pulled").to_owned(),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn push(cwd: &Path) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let has_upstream = git_opt(&root, &["rev-parse", "--abbrev-ref", "@{upstream}"])
        .await
        .is_some();
    let out = if has_upstream {
        git_ok(&root, &["push"], GIT_MUT_TIMEOUT).await?
    } else {
        let branch = git_opt(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
            .await
            .ok_or_else(|| bad_request("Cannot push from detached HEAD"))?;
        git_ok(&root, &["push", "-u", "origin", &branch], GIT_MUT_TIMEOUT).await?
    };
    Ok(GitOpResult {
        message: if out.trim().is_empty() {
            "Pushed".into()
        } else {
            out.lines().next().unwrap_or("Pushed").to_owned()
        },
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn pull_and_push(cwd: &Path) -> Result<GitOpResult> {
    let _ = pull(cwd).await?;
    push(cwd).await
}

pub(crate) async fn discard(cwd: &Path, params: &GitDiscardParams) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    if params.all.unwrap_or(false) {
        let _ = git_exec(&root, &["reset", "HEAD", "--"], GIT_MUT_TIMEOUT).await?;
        let _ = git_exec(&root, &["checkout", "--", "."], GIT_MUT_TIMEOUT).await?;
        let _ = git_exec(&root, &["clean", "-fd"], GIT_MUT_TIMEOUT).await?;
    } else {
        let rel = validate_rel_file(
            params
                .path
                .as_deref()
                .ok_or_else(|| bad_request("File path is required"))?,
        )?;
        let tracked = git_exec(
            &root,
            &["ls-files", "--error-unmatch", "--", &rel],
            GIT_READ_TIMEOUT,
        )
        .await?
        .status
        .success();
        if tracked {
            let _ = git_exec(&root, &["reset", "HEAD", "--", &rel], GIT_MUT_TIMEOUT).await?;
            git_ok(&root, &["checkout", "--", &rel], GIT_MUT_TIMEOUT).await?;
        } else {
            git_ok(&root, &["clean", "-fd", "--", &rel], GIT_MUT_TIMEOUT).await?;
        }
    }
    Ok(GitOpResult {
        message: "Changes discarded".into(),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn stash_list(cwd: &Path) -> Result<GitStashListResult> {
    let root = repo_root(cwd).await?;
    let out = git_exec(
        &root,
        &["stash", "list", "--format=%gd%x1f%gs"],
        GIT_READ_TIMEOUT,
    )
    .await?;
    let stashes = if out.status.success() {
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| {
                let mut parts = line.splitn(2, '\x1f');
                let gd = parts.next()?.trim();
                let msg = parts.next().unwrap_or("").trim().to_owned();
                let index = gd
                    .strip_prefix("stash@{")?
                    .strip_suffix('}')?
                    .parse::<u32>()
                    .ok()?;
                let branch = msg
                    .strip_prefix("WIP on ")
                    .or_else(|| msg.strip_prefix("On "))
                    .and_then(|s| s.split(':').next())
                    .map(str::to_owned);
                Some(GitStashEntry {
                    index,
                    message: msg,
                    branch,
                })
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(GitStashListResult { stashes })
}

pub(crate) async fn stash_save(cwd: &Path, params: &GitStashSaveParams) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let mut args = vec!["stash", "push"];
    if params.include_untracked.unwrap_or(true) {
        args.push("-u");
    }
    if let Some(msg) = params
        .message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("-m");
        args.push(msg);
    }
    let out = git_ok(&root, &args, GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: out.lines().next().unwrap_or("Stashed").to_owned(),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn stash_pop(cwd: &Path, params: &GitStashPopParams) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let stash_ref;
    let mut args = vec!["stash", "pop"];
    if let Some(idx) = params.index {
        stash_ref = format!("stash@{{{idx}}}");
        args.push(&stash_ref);
    }
    let out = git_ok(&root, &args, GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: out.lines().next().unwrap_or("Stash restored").to_owned(),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn rename_branch(
    cwd: &Path,
    params: &GitRenameBranchParams,
) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let branch = validate_ref(&params.branch)?;
    git_ok(
        &root,
        &["check-ref-format", "--branch", &branch],
        GIT_READ_TIMEOUT,
    )
    .await?;
    git_ok(&root, &["branch", "-m", &branch], GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: format!("Renamed branch to {branch}"),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn merge(cwd: &Path, params: &GitMergeParams) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let target = validate_ref(&params.target)?;
    let out = git_ok(&root, &["merge", &target], GIT_MUT_TIMEOUT).await?;
    Ok(GitOpResult {
        message: out.lines().next().unwrap_or("Merged").to_owned(),
        status: status_rich(&root).await?,
    })
}

pub(crate) async fn commit_action(
    cwd: &Path,
    params: &GitCommitActionParams,
) -> Result<GitOpResult> {
    let root = repo_root(cwd).await?;
    let target = validate_ref(&params.target)?;
    let message = match params.action {
        GitCommitActionKind::Checkout => {
            git_ok(&root, &["checkout", "--detach", &target], GIT_MUT_TIMEOUT).await?;
            format!("Detached HEAD at {target}")
        }
        GitCommitActionKind::CreateBranch => {
            let raw = params.name.as_deref().unwrap_or("");
            let name = validate_ref(raw)?;
            git_ok(
                &root,
                &["check-ref-format", "--branch", &name],
                GIT_READ_TIMEOUT,
            )
            .await?;
            git_ok(&root, &["checkout", "-b", &name, &target], GIT_MUT_TIMEOUT).await?;
            format!("Created and switched to branch {name}")
        }
        GitCommitActionKind::CreateTag => {
            let raw = params.name.as_deref().unwrap_or("");
            let name = validate_ref(raw)?;
            git_ok(
                &root,
                &["check-ref-format", &format!("refs/tags/{name}")],
                GIT_READ_TIMEOUT,
            )
            .await?;
            git_ok(&root, &["tag", &name, &target], GIT_MUT_TIMEOUT).await?;
            format!("Created tag {name}")
        }
        GitCommitActionKind::CherryPick => {
            let out = git_ok(&root, &["cherry-pick", &target], GIT_MUT_TIMEOUT).await?;
            out.lines()
                .next()
                .unwrap_or("Cherry-picked commit")
                .to_owned()
        }
        GitCommitActionKind::Revert => {
            let out = git_ok(&root, &["revert", "--no-edit", &target], GIT_MUT_TIMEOUT).await?;
            out.lines().next().unwrap_or("Reverted commit").to_owned()
        }
        GitCommitActionKind::ResetSoft => {
            git_ok(&root, &["reset", "--soft", &target], GIT_MUT_TIMEOUT).await?;
            format!("Soft reset to {target}")
        }
        GitCommitActionKind::ResetMixed => {
            git_ok(&root, &["reset", "--mixed", &target], GIT_MUT_TIMEOUT).await?;
            format!("Mixed reset to {target}")
        }
        GitCommitActionKind::ResetHard => {
            git_ok(&root, &["reset", "--hard", &target], GIT_MUT_TIMEOUT).await?;
            format!("Hard reset to {target}")
        }
        GitCommitActionKind::Rebase => {
            let out = git_ok(&root, &["rebase", &target], GIT_MUT_TIMEOUT).await?;
            out.lines()
                .next()
                .unwrap_or("Rebased onto target")
                .to_owned()
        }
    };
    Ok(GitOpResult {
        message,
        status: status_rich(&root).await?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn delete_branch_removes_clean_linked_worktree_first() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let wt = dir.path().join("wt-feature");
        std::fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-b", "main"], GIT_MUT_TIMEOUT)
            .await
            .unwrap();
        git_ok(
            &repo,
            &["config", "user.email", "test@example.com"],
            GIT_MUT_TIMEOUT,
        )
        .await
        .unwrap();
        git_ok(&repo, &["config", "user.name", "Test"], GIT_MUT_TIMEOUT)
            .await
            .unwrap();
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        git_ok(&repo, &["add", "."], GIT_MUT_TIMEOUT).await.unwrap();
        git_ok(&repo, &["commit", "-m", "init"], GIT_MUT_TIMEOUT)
            .await
            .unwrap();
        git_ok(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "lunee/wt-test",
                wt.to_str().unwrap(),
            ],
            GIT_MUT_TIMEOUT,
        )
        .await
        .unwrap();
        assert!(wt.exists());

        let res = delete_branch(&repo, "lunee/wt-test").await.unwrap();
        assert!(!wt.exists());
        assert!(res.message.contains("lunee/wt-test"));
        assert!(
            git_opt(&repo, &["show-ref", "--verify", "refs/heads/lunee/wt-test"])
                .await
                .is_none()
        );
    }

    #[test]
    fn parse_status_z_marks_unmerged_entries_as_conflict() {
        let bytes = b"UU src/a.rs\0AA src/b.rs\0DU src/c.rs\0M  src/d.rs\0?? src/e.rs\0";
        let (files, staged) = parse_status_z(bytes);
        let statuses: Vec<(&str, &str)> = files
            .iter()
            .map(|f| (f.path.as_str(), f.status.as_str()))
            .collect();
        assert_eq!(
            statuses,
            vec![
                ("src/a.rs", "conflict"),
                ("src/b.rs", "conflict"),
                ("src/c.rs", "conflict"),
                ("src/d.rs", "modified"),
                ("src/e.rs", "untracked"),
            ]
        );
        assert_eq!(staged, 4);
    }
}
