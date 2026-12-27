use std::{collections::BTreeSet, path::Path, time::Duration};

use clap::Args as ClapArgs;
use lunee_core::{home::Home, Core};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const MIN_VIBE_VERSION: (u32, u32, u32) = (3, 2, 5);
const VIBE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(ClapArgs, Debug, Default)]
pub(crate) struct Args {
    /// Emit diagnostic report as JSON.
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckStatus {
    Ok,
    Warn,
    Error,
}

impl CheckStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

#[derive(Debug)]
pub(crate) struct CheckItem {
    pub id: &'static str,
    pub status: CheckStatus,
    pub message: String,
}

#[derive(Debug)]
pub(crate) struct DoctorReport {
    pub version: &'static str,
    pub features: Vec<&'static str>,
    pub checks: Vec<CheckItem>,
}

impl DoctorReport {
    pub(crate) fn has_errors(&self) -> bool {
        self.checks
            .iter()
            .any(|item| item.status == CheckStatus::Error)
    }

    fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "version": self.version,
            "features": self.features,
            "checks": self.checks.iter().map(|item| {
                serde_json::json!({
                    "id": item.id,
                    "status": item.status.as_str(),
                    "message": item.message,
                })
            }).collect::<Vec<_>>(),
        })
    }
}

fn compiled_features() -> Vec<&'static str> {
    let mut out = Vec::new();
    if cfg!(feature = "claude") {
        out.push("claude");
    }
    if cfg!(feature = "codex") {
        out.push("codex");
    }
    if cfg!(feature = "acp") {
        out.push("acp");
    }
    if cfg!(feature = "antigravity-store") {
        out.push("antigravity-store");
    }
    out
}

fn sanitize_proxy(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return trimmed.to_owned();
    };
    let after_auth = rest.rsplit_once('@').map_or(rest, |(_, host)| host);
    let host = after_auth.split('/').next().unwrap_or(after_auth);
    format!("{scheme}://{host}")
}

fn parse_semver_triplet(text: &str) -> Option<(u32, u32, u32)> {
    for token in text.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
        let mut parts = token.split('.');
        let (Some(a), Some(b), Some(c)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(major), Ok(minor), Ok(patch)) = (a.parse(), b.parse(), c.parse()) {
            return Some((major, minor, patch));
        }
    }
    None
}

fn parse_vibe_auth_status(
    result: &serde_json::Value,
) -> Result<(bool, Option<String>, Option<String>), &'static str> {
    let authenticated = result["authenticated"]
        .as_bool()
        .ok_or("vibe-acp returned an unexpected _auth/status payload")?;
    let auth_state = result["authState"].as_str().map(str::to_owned);
    let config_error = result["configError"].as_str().map(str::to_owned);
    Ok((authenticated, auth_state, config_error))
}

async fn check_vibe_diagnostic(binary: &Path) -> CheckItem {
    let version_out = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new(binary)
            .arg("--version")
            .output(),
    )
    .await;
    let version_text = match version_out {
        Ok(Ok(out)) if out.status.success() => String::from_utf8_lossy(&out.stdout).into_owned(),
        _ => {
            return CheckItem {
                id: "vibe",
                status: CheckStatus::Warn,
                message: format!(
                    "could not read version from {} (requires >= {}.{}.{})",
                    binary.display(),
                    MIN_VIBE_VERSION.0,
                    MIN_VIBE_VERSION.1,
                    MIN_VIBE_VERSION.2
                ),
            };
        }
    };
    let Some(ver) = parse_semver_triplet(&version_text) else {
        return CheckItem {
            id: "vibe",
            status: CheckStatus::Warn,
            message: format!(
                "unrecognized version '{}'; requires >= {}.{}.{}",
                version_text.trim(),
                MIN_VIBE_VERSION.0,
                MIN_VIBE_VERSION.1,
                MIN_VIBE_VERSION.2
            ),
        };
    };
    if ver < MIN_VIBE_VERSION {
        return CheckItem {
            id: "vibe",
            status: CheckStatus::Warn,
            message: format!(
                "Mistral Vibe {}.{}.{} is older than required {}.{}.{}",
                ver.0, ver.1, ver.2, MIN_VIBE_VERSION.0, MIN_VIBE_VERSION.1, MIN_VIBE_VERSION.2
            ),
        };
    }

    let probe = tokio::time::timeout(VIBE_PROBE_TIMEOUT, async {
        let mut child = tokio::process::Command::new(binary)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut stdin = child.stdin.take().ok_or("missing stdin pipe")?;
        let stdout = child.stdout.take().ok_or("missing stdout pipe")?;
        let mut lines = BufReader::new(stdout).lines();

        let init = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{}}}\n";
        stdin.write_all(init.as_bytes()).await.map_err(|e| e.to_string())?;
        stdin.flush().await.map_err(|e| e.to_string())?;

        let mut sent_auth = false;
        let outcome = loop {
            match lines.next_line().await {
                Ok(Some(line)) => {
                    let Ok(msg) = serde_json::from_str::<serde_json::Value>(&line) else {
                        continue;
                    };
                    if let Some(err) = msg["error"]["message"].as_str() {
                        break Err(err.to_owned());
                    }
                    if msg["id"] == 1 && !sent_auth {
                        let req = "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"_auth/status\",\"params\":{}}\n";
                        stdin.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
                        stdin.flush().await.map_err(|e| e.to_string())?;
                        sent_auth = true;
                    } else if msg["id"] == 2 {
                        break parse_vibe_auth_status(&msg["result"]).map_err(str::to_owned);
                    }
                }
                Ok(None) => break Err("vibe-acp exited before reporting _auth/status".to_owned()),
                Err(e) => break Err(e.to_string()),
            }
        };
        let _ = child.kill().await;
        outcome
    })
    .await;

    match probe {
        Ok(Ok((true, state, None))) => CheckItem {
            id: "vibe",
            status: CheckStatus::Ok,
            message: format!(
                "v{}.{}.{} ({})",
                ver.0,
                ver.1,
                ver.2,
                if state.as_deref() == Some("unsupported_provider") {
                    "custom provider"
                } else {
                    "signed in"
                }
            ),
        },
        Ok(Ok((_, _, Some(cfg_err)))) => CheckItem {
            id: "vibe",
            status: CheckStatus::Warn,
            message: format!("v{}.{}.{} config error: {cfg_err}", ver.0, ver.1, ver.2),
        },
        Ok(Ok((false, _, None))) => CheckItem {
            id: "vibe",
            status: CheckStatus::Warn,
            message: format!(
                "v{}.{}.{} not signed in (run `vibe --setup`)",
                ver.0, ver.1, ver.2
            ),
        },
        Ok(Err(err)) => CheckItem {
            id: "vibe",
            status: CheckStatus::Warn,
            message: format!("v{}.{}.{} auth probe failed: {err}", ver.0, ver.1, ver.2),
        },
        Err(_) => CheckItem {
            id: "vibe",
            status: CheckStatus::Warn,
            message: format!("v{}.{}.{} auth probe timed out", ver.0, ver.1, ver.2),
        },
    }
}

fn file_size_check(id: &'static str, path: &Path) -> CheckItem {
    match std::fs::metadata(path) {
        Ok(meta) => CheckItem {
            id,
            status: CheckStatus::Ok,
            message: format!(
                "{} ({:.1} MiB)",
                path.display(),
                meta.len() as f64 / 1_048_576.0
            ),
        },
        Err(_) => CheckItem {
            id,
            status: CheckStatus::Warn,
            message: format!("missing: {}", path.display()),
        },
    }
}

pub(crate) async fn run(args: Args) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let features = compiled_features();
    let mut checks = Vec::new();

    if features.is_empty() {
        checks.push(CheckItem {
            id: "features",
            status: CheckStatus::Error,
            message: "No agent features compiled in (rebuild with --features claude,codex,acp,antigravity-store)".to_owned(),
        });
    } else {
        checks.push(CheckItem {
            id: "features",
            status: CheckStatus::Ok,
            message: format!("enabled: {}", features.join(", ")),
        });
    }

    let mut proxy_notes = Vec::new();
    for key in ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"] {
        if let Ok(value) = std::env::var(key) {
            if !value.trim().is_empty() {
                proxy_notes.push(format!("{key}={}", sanitize_proxy(&value)));
            }
        }
    }
    checks.push(CheckItem {
        id: "proxy",
        status: CheckStatus::Ok,
        message: if proxy_notes.is_empty() {
            "none set".to_owned()
        } else {
            proxy_notes.join(", ")
        },
    });

    let home = Home::discover();
    match home {
        Ok(home) => {
            let root = home.root().to_owned();
            checks.push(CheckItem {
                id: "home",
                status: CheckStatus::Ok,
                message: root.display().to_string(),
            });
            checks.push(file_size_check("config", &root.join("config.json")));
            checks.push(file_size_check("index", &root.join("index.db")));

            let settings = home.settings();
            let registry = lunee_core::registry::Registry::from_settings(&settings)?;
            let core = Core::new(home, registry);
            let hello = core.app_info(false);
            let builtins: BTreeSet<&str> =
                hello.builtin_agent_ids.iter().map(String::as_str).collect();
            let shadowed: Vec<&str> = settings
                .custom_acp_agents
                .iter()
                .filter(|agent| builtins.contains(agent.id.as_str()))
                .map(|agent| agent.id.as_str())
                .collect();
            if !shadowed.is_empty() {
                checks.push(CheckItem {
                    id: "custom_agents",
                    status: CheckStatus::Warn,
                    message: format!("shadowed by built-in presets: {}", shadowed.join(", ")),
                });
            }

            let agents = core.agents(false).await;
            let installed = agents.iter().filter(|a| a.installed).count();
            let enabled = agents
                .iter()
                .filter(|a| settings.agents.get(&a.id).is_some_and(|c| c.enabled))
                .count();
            let missing_enabled: Vec<&str> = agents
                .iter()
                .filter(|a| !a.installed && settings.agents.get(&a.id).is_some_and(|c| c.enabled))
                .map(|a| a.id.as_str())
                .collect();
            let auth_required: Vec<&str> = agents
                .iter()
                .filter(|a| {
                    a.installed
                        && settings.agents.get(&a.id).is_some_and(|c| c.enabled)
                        && a.auth.state == lunee_proto::AuthState::Required
                })
                .map(|a| a.id.as_str())
                .collect();

            checks.push(CheckItem {
                id: "agents",
                status: if installed == 0 {
                    CheckStatus::Warn
                } else {
                    CheckStatus::Ok
                },
                message: format!("{installed}/{} installed, {enabled} enabled", agents.len()),
            });
            if !missing_enabled.is_empty() {
                checks.push(CheckItem {
                    id: "agents_missing",
                    status: CheckStatus::Warn,
                    message: format!("enabled but unavailable: {}", missing_enabled.join(", ")),
                });
            }
            if !auth_required.is_empty() {
                checks.push(CheckItem {
                    id: "agents_auth",
                    status: CheckStatus::Warn,
                    message: format!("sign-in required: {}", auth_required.join(", ")),
                });
            }
            if let Some(vibe) = agents.iter().find(|a| a.id == "vibe" && a.installed) {
                if let Some(path) = vibe.path.as_deref() {
                    checks.push(check_vibe_diagnostic(Path::new(path)).await);
                }
            }
            core.shutdown().await;
        }
        Err(error) => {
            checks.push(CheckItem {
                id: "home",
                status: CheckStatus::Error,
                message: error.to_string(),
            });
        }
    }

    let report = DoctorReport {
        version: env!("CARGO_PKG_VERSION"),
        features,
        checks,
    };
    let has_errors = report.has_errors();
    if args.json {
        println!("{}", serde_json::to_string_pretty(&report.to_json())?);
    } else {
        println!("Lunee {} doctor", report.version);
        for item in &report.checks {
            let tag = match item.status {
                CheckStatus::Ok => "OK  ",
                CheckStatus::Warn => "WARN",
                CheckStatus::Error => "ERR ",
            };
            println!("  [{tag}] {:<15} {}", item.id, item.message);
        }
    }
    Ok(has_errors)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_proxy_strips_credentials_and_path() {
        assert_eq!(
            sanitize_proxy("http://user:secret@127.0.0.1:7897/path"),
            "http://127.0.0.1:7897"
        );
        assert_eq!(
            sanitize_proxy("https://proxy.example.com:8443"),
            "https://proxy.example.com:8443"
        );
    }

    #[test]
    fn parse_semver_triplet_and_auth_status() {
        assert_eq!(parse_semver_triplet("vibe-acp 3.2.5-rc.1"), Some((3, 2, 5)));
        assert_eq!(parse_semver_triplet("3.1.9"), Some((3, 1, 9)));
        assert!(parse_semver_triplet("3.2.5").unwrap() >= MIN_VIBE_VERSION);
        assert!(parse_semver_triplet("3.2.4").unwrap() < MIN_VIBE_VERSION);
        assert_eq!(parse_semver_triplet("unknown"), None);

        let ok =
            serde_json::json!({ "authenticated": true, "authState": "ok", "configError": null });
        assert_eq!(
            parse_vibe_auth_status(&ok),
            Ok((true, Some("ok".into()), None))
        );
        let bad = serde_json::json!({ "authState": "missing" });
        assert!(parse_vibe_auth_status(&bad).is_err());
    }
}
