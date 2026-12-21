//! omp reports each session's `updatedAt` as the session file's modification time, and loading a
//! session through `session/load` appends `session_activation`/`session_exit` records to that
//! file. Lunee indexes history by loading sessions, so every indexing pass made omp sessions look
//! freshly updated, which queued them for indexing again: old omp sessions kept jumping to the top
//! of the sidebar. omp also leaves untitled sessions without a title. Read both from the session
//! file instead, ignoring the records that loading itself writes.

use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
};

use serde_json::Value;
use lunee_agent_api::SessionRecord;

use crate::{mapping, SpawnSpec};

const TITLE_LIMIT: usize = 80;

struct SessionFile {
    path: PathBuf,
    title: Option<String>,
    created_at: Option<i64>,
}

struct SessionFacts {
    title: Option<String>,
    first_prompt: Option<String>,
    created_at: Option<i64>,
    last_message_at: Option<i64>,
}

fn sessions_root(spec: &SpawnSpec) -> Option<PathBuf> {
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    spec.env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(home_key))
        .map(|(_, value)| PathBuf::from(value))
        .or_else(env::home_dir)
        .filter(|path| path.is_absolute())
        .map(|home| home.join(".omp/agent/sessions"))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

fn session_files(root: &Path) -> HashMap<String, SessionFile> {
    let mut files = HashMap::new();
    for folder in fs::read_dir(root).into_iter().flatten().flatten() {
        if !folder.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        for entry in fs::read_dir(folder.path()).into_iter().flatten().flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(stem) = name.strip_suffix(".jsonl") else {
                continue;
            };
            let Some((_, id)) = stem.rsplit_once('_') else {
                continue;
            };
            if !valid_id(id) || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            files.insert(
                id.to_owned(),
                SessionFile {
                    path,
                    title: None,
                    created_at: None,
                },
            );
        }
    }
    files
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

/// The first line of a prompt that is not a pasted history header or a system reminder.
fn prompt_title(text: &str) -> Option<String> {
    let mut in_summary = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with("<chat-history-summary>") {
            in_summary = true;
        }
        if in_summary {
            if line.contains("</chat-history-summary>") {
                in_summary = false;
            }
            continue;
        }
        if line.is_empty() || line.starts_with("<system-reminder>") {
            continue;
        }
        return Some(line.chars().take(TITLE_LIMIT).collect());
    }
    None
}

fn read_facts(file: &SessionFile) -> Option<SessionFacts> {
    let data = fs::read_to_string(&file.path).ok()?;
    let mut facts = SessionFacts {
        title: file.title.clone(),
        first_prompt: None,
        created_at: file.created_at,
        last_message_at: None,
    };
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match entry["type"].as_str() {
            Some("title") => {
                if let Some(title) = entry["title"].as_str().map(str::trim) {
                    facts.title = (!title.is_empty()).then(|| title.to_owned());
                }
            }
            Some("session") => {
                facts.created_at = facts
                    .created_at
                    .or_else(|| mapping::timestamp(&entry["timestamp"]));
            }
            Some("message") => {
                if let Some(at) = mapping::timestamp(&entry["timestamp"]) {
                    facts.last_message_at = Some(facts.last_message_at.map_or(at, |last| last.max(at)));
                }
                let message = &entry["message"];
                if facts.first_prompt.is_none() && message["role"] == "user" {
                    facts.first_prompt = prompt_title(&text_of(&message["content"]));
                }
            }
            _ => {}
        }
    }
    Some(facts)
}

pub(crate) async fn enrich_inventory(spec: &SpawnSpec, sessions: &mut [SessionRecord]) {
    let Some(root) = sessions_root(spec) else {
        return;
    };
    if sessions.is_empty() {
        return;
    }
    let ids: Vec<String> = sessions
        .iter()
        .map(|record| record.native_id.clone())
        .filter(|id| valid_id(id))
        .collect();
    let facts = tokio::task::spawn_blocking(move || {
        let files = session_files(&root);
        ids.into_iter()
            .filter_map(|id| {
                let facts = read_facts(files.get(&id)?)?;
                Some((id, facts))
            })
            .collect::<HashMap<_, _>>()
    })
    .await
    .unwrap_or_default();
    for record in sessions {
        let Some(facts) = facts.get(&record.native_id) else {
            continue;
        };
        if let Some(updated_at) = facts.last_message_at.or(facts.created_at) {
            record.updated_at = updated_at;
        }
        record.created_at = record.created_at.or(facts.created_at);
        if record.title.trim().is_empty() {
            if let Some(title) = facts.title.clone().or_else(|| facts.first_prompt.clone()) {
                record.title = title;
            }
        }
    }
}
