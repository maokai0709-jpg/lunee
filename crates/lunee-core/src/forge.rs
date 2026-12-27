use std::{path::Path, process::Stdio, time::Duration};

use lunee_agent_api::Result;
use lunee_proto::rpc::{
    ForgeActionResult, ForgeCheck, ForgeComment, ForgePrCreateParams, ForgePrInfo,
    ForgePrMergeParams, ForgePrStatusResult, LinkedIssue,
};
use serde_json::Value;

use crate::{bad_request, internal, workspace_git};

const CLI_TIMEOUT: Duration = Duration::from_secs(20);

async fn run_cli(
    cwd: &Path,
    bin: &str,
    args: &[&str],
) -> Result<std::result::Result<String, (bool, String)>> {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(target_os = "linux")]
    lunee_agent_api::process::remove_appimage_environment(cmd.as_std_mut());
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Err((false, format!("{bin} CLI is not installed"))));
        }
        Err(e) => return Err(internal(e)),
    };
    let out = tokio::time::timeout(CLI_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| internal(format!("{bin} command timed out")))?
        .map_err(internal)?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        return Ok(Err((true, msg)));
    }
    Ok(Ok(String::from_utf8_lossy(&out.stdout).into_owned()))
}

fn detect_forge(remote_url: &str) -> Option<&'static str> {
    let lower = remote_url.to_ascii_lowercase();
    if lower.contains("github.com") || lower.contains("github") {
        Some("github")
    } else if lower.contains("gitlab.com") || lower.contains("gitlab") {
        Some("gitlab")
    } else {
        None
    }
}

pub(crate) async fn pr_status(cwd: &Path) -> Result<ForgePrStatusResult> {
    let Some(remote_url) = workspace_git::remote_url(cwd).await else {
        return Ok(ForgePrStatusResult::default());
    };
    let Some(forge) = detect_forge(&remote_url) else {
        return Ok(ForgePrStatusResult {
            remote_url: Some(remote_url),
            ..Default::default()
        });
    };
    match forge {
        "github" => github_status(cwd, remote_url).await,
        "gitlab" => gitlab_status(cwd, remote_url).await,
        _ => Ok(ForgePrStatusResult {
            remote_url: Some(remote_url),
            ..Default::default()
        }),
    }
}

async fn github_status(cwd: &Path, remote_url: String) -> Result<ForgePrStatusResult> {
    let auth = run_cli(cwd, "gh", &["auth", "status"]).await?;
    match auth {
        Err((false, msg)) => {
            return Ok(ForgePrStatusResult {
                forge: Some("github".into()),
                cli_available: false,
                authenticated: false,
                remote_url: Some(remote_url),
                error: Some(msg),
                pr: None,
            });
        }
        Err((true, msg)) => {
            return Ok(ForgePrStatusResult {
                forge: Some("github".into()),
                cli_available: true,
                authenticated: false,
                remote_url: Some(remote_url),
                error: Some(msg),
                pr: None,
            });
        }
        Ok(_) => {}
    }

    let fields = "number,title,url,state,isDraft,baseRefName,headRefName,author,body,mergeable,reviewDecision,autoMergeRequest,statusCheckRollup,comments";
    let view = run_cli(cwd, "gh", &["pr", "view", "--json", fields]).await?;
    let raw = match view {
        Ok(s) => s,
        Err((_, msg)) => {
            let no_pr = msg.to_ascii_lowercase().contains("no pull requests found");
            return Ok(ForgePrStatusResult {
                forge: Some("github".into()),
                cli_available: true,
                authenticated: true,
                remote_url: Some(remote_url),
                error: if no_pr { None } else { Some(msg) },
                pr: None,
            });
        }
    };
    let v: Value =
        serde_json::from_str(&raw).map_err(|e| internal(format!("Invalid gh JSON: {e}")))?;
    let checks = v["statusCheckRollup"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| ForgeCheck {
                    name: c["name"]
                        .as_str()
                        .or_else(|| c["context"].as_str())
                        .unwrap_or("check")
                        .to_owned(),
                    status: c["status"]
                        .as_str()
                        .or_else(|| c["state"].as_str())
                        .unwrap_or("unknown")
                        .to_owned(),
                    conclusion: c["conclusion"].as_str().map(str::to_owned),
                    url: c["detailsUrl"]
                        .as_str()
                        .or_else(|| c["targetUrl"].as_str())
                        .map(str::to_owned),
                })
                .collect()
        })
        .unwrap_or_default();
    let comments = v["comments"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    Some(ForgeComment {
                        id: c["id"].as_str().unwrap_or_default().to_owned(),
                        author: c["author"]["login"]
                            .as_str()
                            .unwrap_or("unknown")
                            .to_owned(),
                        body: c["body"].as_str()?.to_owned(),
                        path: None,
                        line: None,
                        created_at: c["createdAt"].as_str().unwrap_or_default().to_owned(),
                        url: c["url"].as_str().map(str::to_owned),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(ForgePrStatusResult {
        forge: Some("github".into()),
        cli_available: true,
        authenticated: true,
        remote_url: Some(remote_url),
        error: None,
        pr: Some(ForgePrInfo {
            number: v["number"].as_u64().unwrap_or(0) as u32,
            title: v["title"].as_str().unwrap_or_default().to_owned(),
            url: v["url"].as_str().unwrap_or_default().to_owned(),
            state: v["state"].as_str().unwrap_or("OPEN").to_owned(),
            is_draft: v["isDraft"].as_bool().unwrap_or(false),
            base_ref: v["baseRefName"].as_str().unwrap_or_default().to_owned(),
            head_ref: v["headRefName"].as_str().unwrap_or_default().to_owned(),
            author: v["author"]["login"].as_str().map(str::to_owned),
            body: v["body"].as_str().map(str::to_owned),
            mergeable: v["mergeable"].as_str().map(str::to_owned),
            review_decision: v["reviewDecision"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            auto_merge: !v["autoMergeRequest"].is_null(),
            checks,
            comments,
        }),
    })
}

async fn gitlab_status(cwd: &Path, remote_url: String) -> Result<ForgePrStatusResult> {
    let auth = run_cli(cwd, "glab", &["auth", "status"]).await?;
    match auth {
        Err((false, msg)) => {
            return Ok(ForgePrStatusResult {
                forge: Some("gitlab".into()),
                cli_available: false,
                authenticated: false,
                remote_url: Some(remote_url),
                error: Some(msg),
                pr: None,
            });
        }
        Err((true, msg)) => {
            return Ok(ForgePrStatusResult {
                forge: Some("gitlab".into()),
                cli_available: true,
                authenticated: false,
                remote_url: Some(remote_url),
                error: Some(msg),
                pr: None,
            });
        }
        Ok(_) => {}
    }

    let view = run_cli(cwd, "glab", &["mr", "view", "-F", "json"]).await?;
    let raw = match view {
        Ok(s) => s,
        Err((_, msg)) => {
            let no_mr = msg.to_ascii_lowercase().contains("no merge request");
            return Ok(ForgePrStatusResult {
                forge: Some("gitlab".into()),
                cli_available: true,
                authenticated: true,
                remote_url: Some(remote_url),
                error: if no_mr { None } else { Some(msg) },
                pr: None,
            });
        }
    };
    let v: Value =
        serde_json::from_str(&raw).map_err(|e| internal(format!("Invalid glab JSON: {e}")))?;
    let iid = v["iid"].as_u64().unwrap_or(0);
    let mut checks = Vec::new();
    if let Some(pipeline) = v
        .get("head_pipeline")
        .filter(|pipeline| !pipeline.is_null())
    {
        let raw_status = pipeline["status"].as_str().unwrap_or("unknown");
        let status = match raw_status {
            "success" => "success",
            "failed" => "failure",
            "canceled" => "cancelled",
            "running" => "in_progress",
            "pending" => "pending",
            "created" | "waiting_for_resource" | "preparing" => "queued",
            other => other,
        };
        checks.push(ForgeCheck {
            name: "Pipeline".into(),
            status: status.into(),
            conclusion: Some(status.into()),
            url: pipeline["web_url"].as_str().map(str::to_owned),
        });
    }
    let mut comments = Vec::new();
    if let Some(project_id) = v["project_id"].as_u64() {
        let endpoint =
            format!("projects/{project_id}/merge_requests/{iid}/notes?per_page=100&sort=asc");
        if let Ok(Ok(notes)) = run_cli(cwd, "glab", &["api", &endpoint]).await {
            if let Ok(Value::Array(notes)) = serde_json::from_str::<Value>(&notes) {
                for note in notes {
                    if note["system"].as_bool().unwrap_or(false) {
                        continue;
                    }
                    let body = note["body"].as_str().unwrap_or_default();
                    if body.trim().is_empty() {
                        continue;
                    }
                    comments.push(ForgeComment {
                        id: note["id"].to_string(),
                        author: note["author"]["username"]
                            .as_str()
                            .or_else(|| note["author"]["name"].as_str())
                            .unwrap_or("unknown")
                            .to_owned(),
                        body: body.to_owned(),
                        path: note["position"]["new_path"]
                            .as_str()
                            .or_else(|| note["position"]["old_path"].as_str())
                            .map(str::to_owned),
                        line: note["position"]["new_line"]
                            .as_u64()
                            .or_else(|| note["position"]["old_line"].as_u64())
                            .map(|line| line as u32),
                        created_at: note["created_at"].as_str().unwrap_or_default().to_owned(),
                        url: None,
                    });
                }
            }
        }
    }
    Ok(ForgePrStatusResult {
        forge: Some("gitlab".into()),
        cli_available: true,
        authenticated: true,
        remote_url: Some(remote_url),
        error: None,
        pr: Some(ForgePrInfo {
            number: iid as u32,
            title: v["title"].as_str().unwrap_or_default().to_owned(),
            url: v["web_url"].as_str().unwrap_or_default().to_owned(),
            state: v["state"].as_str().unwrap_or("opened").to_ascii_uppercase(),
            is_draft: v["draft"]
                .as_bool()
                .or_else(|| v["work_in_progress"].as_bool())
                .unwrap_or(false),
            base_ref: v["target_branch"].as_str().unwrap_or_default().to_owned(),
            head_ref: v["source_branch"].as_str().unwrap_or_default().to_owned(),
            author: v["author"]["username"]
                .as_str()
                .or_else(|| v["author"]["name"].as_str())
                .map(str::to_owned),
            body: v["description"].as_str().map(str::to_owned),
            mergeable: v["detailed_merge_status"]
                .as_str()
                .or_else(|| v["merge_status"].as_str())
                .map(str::to_owned),
            review_decision: v["blocking_discussions_resolved"]
                .as_bool()
                .map(|resolved| {
                    if resolved {
                        "Discussions resolved".into()
                    } else {
                        "Discussions unresolved".into()
                    }
                }),
            auto_merge: v["merge_when_pipeline_succeeds"]
                .as_bool()
                .or_else(|| v["auto_merge_enabled"].as_bool())
                .unwrap_or(false),
            checks,
            comments,
        }),
    })
}

fn remote_host(remote: &str) -> Option<String> {
    let remote = remote.trim();
    if let Ok(url) = reqwest::Url::parse(remote) {
        return url.host_str().map(|host| host.to_ascii_lowercase());
    }
    // SCP-style git remote: git@github.com:owner/repo.git
    let after_at = remote.split_once('@').map_or(remote, |(_, rest)| rest);
    let host = after_at.split_once(':')?.0;
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

fn issue_number(reference: &str, expected_host: Option<&str>) -> Option<u32> {
    let reference = reference.trim();
    if let Ok(number) = reference.trim_start_matches('#').parse::<u32>() {
        return (number > 0).then_some(number);
    }
    let url = reqwest::Url::parse(reference).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if let Some(expected) = expected_host {
        let host = url.host_str()?.to_ascii_lowercase();
        if host != expected {
            return None;
        }
    }
    let segments: Vec<&str> = url
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    // Accept GitHub (.../owner/repo/issues/123) and GitLab (.../group/repo/-/issues/123 or .../issues/123)
    if segments.len() >= 4 && segments[segments.len() - 2] == "issues" {
        return segments
            .last()?
            .parse::<u32>()
            .ok()
            .filter(|&number| number > 0);
    }
    None
}

pub(crate) async fn link_issue(cwd: &Path, reference: &str) -> Result<LinkedIssue> {
    let remote = workspace_git::remote_url(cwd)
        .await
        .ok_or_else(|| bad_request("Repository has no origin remote"))?;
    let forge = detect_forge(&remote).ok_or_else(|| bad_request("Unsupported Git remote host"))?;
    let host = remote_host(&remote);
    let number = issue_number(reference, host.as_deref())
        .ok_or_else(|| bad_request("Enter an issue number or a GitHub/GitLab issue URL"))?;
    let number_text = number.to_string();
    let raw = match forge {
        "github" => match run_cli(
            cwd,
            "gh",
            &[
                "issue",
                "view",
                &number_text,
                "--json",
                "number,title,state,url",
            ],
        )
        .await?
        {
            Ok(raw) => raw,
            Err((_, message)) => return Err(bad_request(message)),
        },
        "gitlab" => {
            match run_cli(cwd, "glab", &["issue", "view", &number_text, "-F", "json"]).await? {
                Ok(raw) => raw,
                Err((_, message)) => return Err(bad_request(message)),
            }
        }
        _ => return Err(bad_request("Unsupported forge")),
    };
    let value: Value =
        serde_json::from_str(&raw).map_err(|e| internal(format!("Invalid issue JSON: {e}")))?;
    let title = value["title"].as_str().unwrap_or_default().trim();
    if title.is_empty() {
        return Err(internal("The issue has no title"));
    }
    let url = value["web_url"]
        .as_str()
        .or_else(|| value["url"].as_str())
        .unwrap_or_default()
        .to_owned();
    let state = value["state"]
        .as_str()
        .unwrap_or("open")
        .to_ascii_uppercase();
    let id = format!("{forge}:{number}");
    Ok(LinkedIssue {
        id,
        url,
        title: title.to_owned(),
        state,
        number,
        forge: forge.to_owned(),
    })
}

pub(crate) async fn create_pr(
    cwd: &Path,
    params: &ForgePrCreateParams,
) -> Result<ForgeActionResult> {
    let remote = workspace_git::remote_url(cwd)
        .await
        .ok_or_else(|| bad_request("Repository has no origin remote"))?;
    let forge = detect_forge(&remote).ok_or_else(|| bad_request("Unsupported Git remote host"))?;
    let title = params.title.trim();
    if title.is_empty() {
        return Err(bad_request("Title cannot be empty"));
    }
    let body = params.body.as_deref().unwrap_or("");
    let msg = match forge {
        "github" => {
            let mut args = vec!["pr", "create", "--title", title, "--body", body];
            if let Some(base) = params.base_ref.as_deref().filter(|s| !s.is_empty()) {
                args.push("--base");
                args.push(base);
            }
            if params.draft.unwrap_or(false) {
                args.push("--draft");
            }
            match run_cli(cwd, "gh", &args).await? {
                Ok(out) => out.trim().to_owned(),
                Err((_, e)) => return Err(bad_request(e)),
            }
        }
        "gitlab" => {
            let mut args = vec![
                "mr",
                "create",
                "--title",
                title,
                "--description",
                body,
                "--yes",
            ];
            if let Some(base) = params.base_ref.as_deref().filter(|s| !s.is_empty()) {
                args.push("--target-branch");
                args.push(base);
            }
            if params.draft.unwrap_or(false) {
                args.push("--draft");
            }
            match run_cli(cwd, "glab", &args).await? {
                Ok(out) => out.trim().to_owned(),
                Err((_, e)) => return Err(bad_request(e)),
            }
        }
        _ => return Err(bad_request("Unsupported forge")),
    };
    Ok(ForgeActionResult {
        message: msg,
        status: pr_status(cwd).await?,
    })
}

pub(crate) async fn merge_pr(cwd: &Path, params: &ForgePrMergeParams) -> Result<ForgeActionResult> {
    let remote = workspace_git::remote_url(cwd)
        .await
        .ok_or_else(|| bad_request("Repository has no origin remote"))?;
    let forge = detect_forge(&remote).ok_or_else(|| bad_request("Unsupported Git remote host"))?;
    let msg = match forge {
        "github" => {
            let method_flag = match params.method.as_str() {
                "squash" => "--squash",
                "rebase" => "--rebase",
                "merge" => "--merge",
                _ => return Err(bad_request("Invalid merge method")),
            };
            let mut args = vec!["pr", "merge", method_flag];
            if params.auto.unwrap_or(false) {
                args.push("--auto");
            }
            match run_cli(cwd, "gh", &args).await? {
                Ok(out) => {
                    if out.trim().is_empty() {
                        "Merged".into()
                    } else {
                        out.trim().to_owned()
                    }
                }
                Err((_, e)) => return Err(bad_request(e)),
            }
        }
        "gitlab" => {
            let mut args = vec!["mr", "merge", "--yes"];
            if params.method == "squash" {
                args.push("--squash");
            } else if params.method == "rebase" {
                args.push("--rebase");
            }
            if params.auto.unwrap_or(false) {
                args.push("--auto-merge");
            } else {
                args.push("--auto-merge=false");
            }
            match run_cli(cwd, "glab", &args).await? {
                Ok(out) => {
                    if out.trim().is_empty() {
                        "Merged".into()
                    } else {
                        out.trim().to_owned()
                    }
                }
                Err((_, e)) => return Err(bad_request(e)),
            }
        }
        _ => return Err(bad_request("Unsupported forge")),
    };
    Ok(ForgeActionResult {
        message: msg,
        status: pr_status(cwd).await?,
    })
}

#[cfg(test)]
mod tests {
    use super::issue_number;

    #[test]
    fn issue_numbers_come_from_numbers_and_urls() {
        assert_eq!(issue_number("42", None), Some(42));
        assert_eq!(issue_number("#42", None), Some(42));
        assert_eq!(issue_number("0", None), None);
        assert_eq!(
            issue_number(
                "https://github.com/lunee/lunee/issues/128",
                Some("github.com")
            ),
            Some(128)
        );
        assert_eq!(
            issue_number(
                "https://gitlab.example.com/team/app/-/issues/7#note",
                Some("gitlab.example.com")
            ),
            Some(7)
        );
        assert_eq!(
            issue_number(
                "https://github.com/lunee/lunee/issues/128/comments/999",
                Some("github.com")
            ),
            None
        );
        assert_eq!(
            issue_number("https://github.com/lunee/lunee/pull/42", Some("github.com")),
            None
        );
        assert_eq!(
            issue_number("https://evil.example/a/b/issues/42", Some("github.com")),
            None
        );
        assert_eq!(
            issue_number("https://example.com/issues/not-a-number", None),
            None
        );
    }
}
