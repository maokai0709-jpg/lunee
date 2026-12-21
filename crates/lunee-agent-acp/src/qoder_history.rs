//! Qoder CN lists every session with an empty `cwd`. Loading a session then falls back to the
//! directory the ACP process was started in, where Qoder CN cannot find sessions that belong to
//! other projects, so indexing their history fails with `INVALID_SESSION_IDENTIFIER`. Recover the
//! session's project directory from Qoder CN's own session files.

use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde_json::Value;
use lunee_agent_api::SessionRecord;

use crate::{mapping, SpawnSpec};

fn projects_root(spec: &SpawnSpec) -> Option<PathBuf> {
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    spec.env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(home_key))
        .map(|(_, value)| PathBuf::from(value))
        .or_else(env::home_dir)
        .filter(|path| path.is_absolute())
        .map(|home| home.join(".qoder-cn/projects"))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

/// The session file and the project folder that holds it.
fn find_session(root: &Path, id: &str) -> Option<(PathBuf, PathBuf)> {
    let name = format!("{id}.jsonl");
    fs::read_dir(root).ok()?.flatten().find_map(|folder| {
        let dir = folder.path();
        let path = dir.join(&name);
        path.is_file().then_some((path, dir))
    })
}

fn encode_cwd(cwd: &Path) -> String {
    cwd.to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn content_cwd(path: &Path) -> Option<PathBuf> {
    let data = fs::read_to_string(path).ok()?;
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let candidate = match entry["type"].as_str() {
            Some("workspace-directories") => entry["directories"]
                .as_array()
                .and_then(|dirs| dirs.first())
                .and_then(Value::as_str),
            Some("file-history-snapshot") => entry["snapshot"]["cwd"].as_str(),
            _ => entry["cwd"].as_str(),
        };
        if let Some(cwd) = candidate.map(str::trim).filter(|cwd| !cwd.is_empty()) {
            let cwd = PathBuf::from(cwd);
            if cwd.is_absolute() {
                return Some(cwd);
            }
        }
    }
    None
}

/// Empty sessions record no directory. Their project folder is named after the encoded cwd, so
/// borrow the cwd from another session in the same folder, or decode the folder name when that
/// gives an existing directory.
fn folder_cwd(dir: &Path) -> Option<PathBuf> {
    let folder = dir.file_name()?.to_str()?.to_owned();
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "jsonl") {
            if let Some(cwd) = content_cwd(&path) {
                if encode_cwd(&cwd) == folder {
                    return Some(cwd);
                }
            }
        }
    }
    fn descend(current: &Path, rest: &str, depth: usize) -> Option<PathBuf> {
        if rest.is_empty() {
            return current.is_dir().then(|| current.to_owned());
        }
        if depth > 24 {
            return None;
        }
        for entry in fs::read_dir(current).ok()?.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let encoded = encode_cwd(Path::new(name));
            if rest == encoded {
                let path = entry.path();
                if path.is_dir() {
                    return Some(path);
                }
            } else if let Some(next) = rest
                .strip_prefix(encoded.as_str())
                .and_then(|next| next.strip_prefix('-'))
            {
                let path = entry.path();
                if path.is_dir() {
                    if let Some(found) = descend(&path, next, depth + 1) {
                        return Some(found);
                    }
                }
            }
        }
        None
    }
    descend(Path::new("/"), folder.strip_prefix('-')?, 0)
}

fn cwd_of(path: &Path, dir: &Path) -> Option<PathBuf> {
    content_cwd(path).or_else(|| folder_cwd(dir))
}

struct Facts {
    cwd: Option<PathBuf>,
    last_message_at: Option<i64>,
    created_at: Option<i64>,
    /// The session file was read and holds no user or assistant message.
    empty: bool,
}

fn birth_time(path: &Path) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    let time = meta.created().or_else(|_| meta.modified()).ok()?;
    i64::try_from(time.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
}

/// Qoder CN reports updatedAt from the session file, and loading a session appends
/// runtime-config records, which makes old sessions look freshly updated. Use the last
/// user or assistant message instead.
fn facts_of(path: &Path, dir: &Path) -> Facts {
    let mut last_message_at: Option<i64> = None;
    let data = fs::read_to_string(path);
    let empty = data.as_ref().is_ok_and(|data| {
        data.lines().all(|line| {
            serde_json::from_str::<Value>(line).map_or(true, |entry| {
                !matches!(
                    entry["type"].as_str(),
                    Some("user" | "assistant" | "last-prompt")
                )
            })
        })
    });
    if let Ok(data) = &data {
        for line in data.lines() {
            let Ok(entry) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if matches!(entry["type"].as_str(), Some("user" | "assistant")) {
                if let Some(at) = mapping::timestamp(&entry["timestamp"]) {
                    last_message_at = Some(last_message_at.map_or(at, |last| last.max(at)));
                }
            }
        }
    }
    Facts {
        cwd: cwd_of(path, dir),
        last_message_at,
        created_at: birth_time(path),
        empty,
    }
}

fn missing_cwd(record: &SessionRecord) -> bool {
    record
        .cwd
        .as_deref()
        .is_none_or(|cwd| cwd.as_os_str().is_empty())
}

pub(crate) async fn enrich_inventory(spec: &SpawnSpec, sessions: &mut Vec<SessionRecord>) {
    let Some(root) = projects_root(spec) else {
        return;
    };
    let ids: Vec<String> = sessions
        .iter()
        .map(|record| record.native_id.clone())
        .filter(|id| valid_id(id))
        .collect();
    if ids.is_empty() {
        return;
    }
    let found = tokio::task::spawn_blocking(move || {
        ids.into_iter()
            .filter_map(|id| {
                let (path, dir) = find_session(&root, &id)?;
                Some((id, facts_of(&path, &dir)))
            })
            .collect::<HashMap<_, _>>()
    })
    .await
    .unwrap_or_default();
    for record in sessions.iter_mut() {
        let Some(facts) = found.get(&record.native_id) else {
            continue;
        };
        if missing_cwd(record) {
            if let Some(cwd) = &facts.cwd {
                record.cwd = Some(cwd.clone());
            }
        }
        if let Some(updated_at) = facts.last_message_at.or(facts.created_at) {
            record.updated_at = updated_at;
        }
        record.created_at = record.created_at.or(facts.created_at);
    }
    // Lunee opens a Qoder CN session just to read the agent's options, and Qoder CN keeps that
    // session on disk after it is discarded. Such sessions never received a message, so Qoder CN
    // lists them as Empty conversation. Leave them out of the history: each probe would
    // otherwise add another empty sidebar row, which looks like an archived empty session
    // coming back. Once a message is sent, the session is listed normally.
    sessions.retain(|record| {
        !found
            .get(&record.native_id)
            .is_some_and(|facts| facts.empty)
    });
}

/// The project directory of one session, for loading it when the caller did not pass one.
pub(crate) async fn session_cwd(spec: &SpawnSpec, id: &str) -> Option<PathBuf> {
    let root = projects_root(spec)?;
    if !valid_id(id) {
        return None;
    }
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
            let (path, dir) = find_session(&root, &id)?;
            cwd_of(&path, &dir)
        })
        .await
        .ok()
        .flatten()
}
