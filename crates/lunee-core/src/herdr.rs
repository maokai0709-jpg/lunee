use std::{
    path::{Path, PathBuf},
    process::Stdio,
};

use lunee_agent_api::Result;
use lunee_proto::rpc::TerminalSessionInfo;
use serde_json::Value;

use crate::{bad_request, internal};

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Discovers the bundled `herdr-core` sidecar first, then dev override and user installs.
pub(crate) fn find_binary() -> Option<PathBuf> {
    if let Some(over) = std::env::var_os("LUNEE_HERDR_CORE") {
        let p = PathBuf::from(over);
        if is_executable(&p) {
            return Some(p);
        }
    }
    let bin_name = if cfg!(windows) {
        "herdr-core.exe"
    } else {
        "herdr-core"
    };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join(bin_name);
            if is_executable(&bundled) {
                return Some(bundled);
            }
        }
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let local = PathBuf::from(home).join(".local/bin").join(bin_name);
        if is_executable(&local) {
            return Some(local);
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in [bin_name, if cfg!(windows) { "hc.exe" } else { "hc" }] {
                let cand = dir.join(name);
                if is_executable(&cand) {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn cmd(bin: &Path) -> std::process::Command {
    let mut c = std::process::Command::new(bin);
    c.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    #[cfg(target_os = "linux")]
    lunee_agent_api::process::remove_appimage_environment(&mut c);
    c
}

pub(crate) fn run(bin: &Path, cwd: &Path, shell: &str, name: Option<&str>) -> Result<String> {
    let mut c = cmd(bin);
    c.args([
        "run",
        "--bg",
        "--keep",
        "--no-parent",
        "--no-notify",
        "--outlive-parent",
        "--label",
        "lunee=1",
        "--cwd",
    ])
    .arg(cwd)
    .arg("--json");
    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        let sanitized: String = n
            .to_ascii_lowercase()
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                    ch
                } else {
                    '-'
                }
            })
            .take(32)
            .collect();
        if !sanitized.is_empty() {
            c.args(["--name", &sanitized]);
        }
    }
    c.args(["--", shell]);
    let out = c
        .output()
        .map_err(|e| internal(format!("Could not start herdr-core: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        let out_s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        return Err(bad_request(if !err.is_empty() { err } else { out_s }));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let val: Value = serde_json::from_str(text.trim())
        .map_err(|e| internal(format!("Invalid herdr-core run output: {e} ({text})")))?;
    let addr = val["address"]
        .as_str()
        .or_else(|| val["terminal"]["address"].as_str())
        .or_else(|| val["id"].as_str())
        .ok_or_else(|| {
            internal(format!(
                "Missing terminal address in herdr-core output: {text}"
            ))
        })?;
    Ok(addr.to_owned())
}

pub(crate) fn list(bin: &Path) -> Result<Vec<TerminalSessionInfo>> {
    let out = cmd(bin)
        .args(["ls", "--json"])
        .output()
        .map_err(|e| internal(format!("Could not list herdr-core terminals: {e}")))?;
    if !out.status.success() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let Ok(val) = serde_json::from_str::<Value>(text.trim()) else {
        return Ok(Vec::new());
    };
    let terminals = val["terminals"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    let id = t["address"].as_str()?.to_owned();
                    let state = t["state"].as_str().unwrap_or("live");
                    Some(TerminalSessionInfo {
                        id,
                        cwd: t["cwd"].as_str().unwrap_or_default().to_owned(),
                        agent: t["agent"].as_str().unwrap_or("shell").to_owned(),
                        alive: state == "live",
                        backend: "herdr".into(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(terminals)
}

pub(crate) fn is_live(bin: &Path, address: &str) -> bool {
    list(bin)
        .ok()
        .is_some_and(|items| items.iter().any(|t| t.id == address && t.alive))
}

pub(crate) fn kill_and_rm(bin: &Path, address: &str) {
    let _ = cmd(bin).args(["kill", address]).output();
    let _ = cmd(bin).args(["rm", address]).output();
}
