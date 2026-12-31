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

use lunee_agent_api::{AgentError, ItemDraft, SessionRecord, Transcript};
use lunee_proto::{
    ContentBlock, ItemKind, NoticeLevel, StopReason, TokenUsage, ToolCall, ToolContent, ToolStatus,
    TurnRun,
};
use serde_json::{json, Value};

use crate::{mapping, session::replay_turns, SpawnSpec};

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

pub(crate) fn home_dir(spec: &SpawnSpec) -> Option<PathBuf> {
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    spec.env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(home_key))
        .map(|(_, value)| PathBuf::from(value))
        .or_else(env::home_dir)
        .filter(|path| path.is_absolute())
}

fn sessions_root(spec: &SpawnSpec) -> Option<PathBuf> {
    home_dir(spec).map(|home| home.join(".omp/agent/sessions"))
}

pub(crate) fn valid_id(id: &str) -> bool {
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
                    facts.last_message_at =
                        Some(facts.last_message_at.map_or(at, |last| last.max(at)));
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

#[derive(Debug, Default)]
pub(crate) struct TurnFacts {
    pub(crate) user_ts: Option<i64>,
    pub(crate) end_ts: Option<i64>,
    pub(crate) model: Option<String>,
    pub(crate) effort: Option<String>,
    pub(crate) usage: Option<TokenUsage>,
    pub(crate) completed: bool,
}

fn parse_usage(value: &Value) -> Option<TokenUsage> {
    let input = value["input"].as_u64();
    let output = value["output"].as_u64();
    let cached_input = value["cacheRead"].as_u64();
    let cost_usd = value["cost"]["total"]
        .as_f64()
        .filter(|&v| v.is_finite() && v > 0.0);
    if input.is_none() && output.is_none() && cached_input.is_none() && cost_usd.is_none() {
        return None;
    }
    Some(TokenUsage {
        input,
        output,
        cached_input,
        cost_usd,
        ..TokenUsage::default()
    })
}

fn read_all_turns(path: &Path) -> Vec<TurnFacts> {
    let Ok(data) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut turns = Vec::new();
    let mut current: Option<TurnFacts> = None;
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["type"].as_str() != Some("message") {
            continue;
        }
        let message = &entry["message"];
        let ts = mapping::timestamp(&entry["timestamp"]);
        match message["role"].as_str() {
            Some("user") => {
                if let Some(prev) = current.take() {
                    turns.push(prev);
                }
                current = Some(TurnFacts {
                    user_ts: ts,
                    ..TurnFacts::default()
                });
            }
            Some("assistant") => {
                if matches!(message["stopReason"].as_str(), Some("aborted" | "error")) {
                    continue;
                }
                let turn = current.get_or_insert_with(TurnFacts::default);
                turn.completed = true;
                if ts.is_some() {
                    turn.end_ts = ts;
                }
                if let Some(model) = message["model"].as_str().filter(|s| !s.is_empty()) {
                    let provider = message["provider"].as_str().filter(|s| !s.is_empty());
                    turn.model = Some(match provider {
                        Some(p) if !model.starts_with(&format!("{p}/")) => format!("{p}/{model}"),
                        _ => model.to_owned(),
                    });
                }
                if let Some(usage) = parse_usage(&message["usage"]) {
                    turn.usage = Some(usage);
                }
            }
            _ => {}
        }
    }
    if let Some(last) = current {
        turns.push(last);
    }
    turns
}

#[cfg(test)]
fn read_turns(path: &Path) -> Vec<TurnFacts> {
    read_all_turns(path)
        .into_iter()
        .filter(|turn| turn.completed)
        .collect()
}

fn turn_duration(turn: &TurnFacts) -> Option<u64> {
    let (Some(start), Some(end)) = (turn.user_ts, turn.end_ts) else {
        return None;
    };
    u64::try_from(end.checked_sub(start)?).ok()
}

fn fill_turn_end(
    ts: &mut Option<i64>,
    duration_ms: &mut Option<u64>,
    usage: &mut Option<TokenUsage>,
    run: &mut TurnRun,
    turn: &TurnFacts,
) {
    *ts = ts.or(turn.end_ts);
    if duration_ms.is_none() {
        *duration_ms = turn_duration(turn);
    }
    if usage.is_none() {
        *usage = turn.usage.clone();
    } else if let (Some(existing), Some(credits)) =
        (usage.as_mut(), turn.usage.as_ref().and_then(|u| u.credits))
    {
        if existing.credits.is_none() {
            existing.credits = Some(credits);
        }
    }
    if run.model.is_none() {
        run.model.clone_from(&turn.model);
    }
    if run.effort.is_none() {
        run.effort.clone_from(&turn.effort);
    }
}

fn synthetic_turn_end(turn_id: &str, turn: &TurnFacts) -> ItemDraft {
    ItemDraft::turn_end(
        turn_id,
        StopReason::EndTurn,
        turn.end_ts,
        turn_duration(turn),
        turn.usage.clone(),
    )
    .with_run(TurnRun {
        model: turn.model.clone(),
        effort: turn.effort.clone(),
        ..TurnRun::default()
    })
}

pub(crate) fn apply_turns(transcript: &mut Transcript, all_turns: &[TurnFacts]) {
    if all_turns.is_empty() {
        return;
    }
    let replay_user_count = transcript
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::UserMessage { .. }))
        .count();
    let matched: Vec<&TurnFacts> = if all_turns.len() == replay_user_count {
        all_turns.iter().collect()
    } else {
        let completed: Vec<&TurnFacts> = all_turns.iter().filter(|t| t.completed).collect();
        if completed.len() == replay_user_count {
            completed
        } else {
            if transcript.usage.last_turn.is_none() {
                if let Some(last_usage) = all_turns.iter().rev().find_map(|t| t.usage.clone()) {
                    transcript.usage.last_turn = Some(last_usage);
                }
            }
            return;
        }
    };

    let old_items = std::mem::take(&mut transcript.items);
    let mut new_items = Vec::with_capacity(old_items.len() + 1);
    let mut current: Option<(usize, String, bool)> = None;
    let mut next_idx = 0usize;

    for mut item in old_items {
        match &mut item.kind {
            ItemKind::UserMessage { .. } => {
                if let Some((idx, turn_id, saw_end)) = current.take() {
                    if !saw_end {
                        if let Some(turn) = matched.get(idx).filter(|t| t.completed) {
                            new_items.push(synthetic_turn_end(&turn_id, turn));
                        }
                    }
                }
                let idx = next_idx;
                next_idx += 1;
                if let Some(turn) = matched.get(idx) {
                    item.ts = item.ts.or(turn.user_ts);
                }
                let turn_id = item
                    .turn_id
                    .clone()
                    .unwrap_or_else(|| format!("replay:{}", item.id));
                current = Some((idx, turn_id, false));
                new_items.push(item);
            }
            ItemKind::TurnEnd {
                usage,
                duration_ms,
                run,
                ..
            } => {
                if let Some((idx, _, saw_end)) = current.as_mut() {
                    *saw_end = true;
                    if let Some(turn) = matched.get(*idx) {
                        fill_turn_end(&mut item.ts, duration_ms, usage, run, turn);
                    }
                }
                new_items.push(item);
            }
            _ => {
                new_items.push(item);
            }
        }
    }
    if let Some((idx, turn_id, saw_end)) = current {
        if !saw_end {
            if let Some(turn) = matched.get(idx).filter(|t| t.completed) {
                new_items.push(synthetic_turn_end(&turn_id, turn));
            }
        }
    }
    transcript.items = new_items;

    if transcript.usage.last_turn.is_none() {
        if let Some(last_usage) = all_turns.iter().rev().find_map(|t| t.usage.clone()) {
            transcript.usage.last_turn = Some(last_usage);
        }
    }
}

pub(crate) async fn enrich_replay(spec: &SpawnSpec, native_id: &str, transcript: &mut Transcript) {
    if !valid_id(native_id) {
        return;
    }
    let Some(root) = sessions_root(spec) else {
        return;
    };
    let id = native_id.to_owned();
    let (turns, notes) = tokio::task::spawn_blocking(move || {
        let files = session_files(&root);
        let file = files.get(&id)?;
        Some((read_all_turns(&file.path), read_chunk_notes(&file.path)))
    })
    .await
    .ok()
    .flatten()
    .unwrap_or_default();
    apply_notes(transcript, &notes);
    apply_turns(transcript, &turns);
}

/// One marker per session entry omp replays as `user_message_chunk`: whether it is a note the
/// agent wrote for display, which becomes a notice instead of a user message.
fn read_chunk_notes(path: &Path) -> Vec<bool> {
    let Ok(data) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut notes = Vec::new();
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match entry["type"].as_str() {
            Some("custom_message") => {
                if entry["excludeFromContext"].as_bool() != Some(true)
                    && entry["display"].as_bool() == Some(true)
                {
                    notes.push(entry["attribution"].as_str() == Some("agent"));
                }
            }
            Some("message") => {
                let message = &entry["message"];
                let displayed = [entry["display"].as_bool(), message["display"].as_bool()]
                    .into_iter()
                    .flatten()
                    .any(|shown| shown);
                match message["role"].as_str() {
                    Some("user" | "bashExecution" | "pythonExecution" | "compactionSummary") => {
                        notes.push(false);
                    }
                    Some("custom" | "hookMessage") if displayed => {
                        let attribution = entry["attribution"]
                            .as_str()
                            .or_else(|| message["attribution"].as_str());
                        notes.push(attribution == Some("agent"));
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    notes
}

/// Turns the user messages that are agent notes into notices, when the file's entries line up
/// with the replayed messages.
fn apply_notes(transcript: &mut Transcript, notes: &[bool]) {
    let users: Vec<usize> = transcript
        .items
        .iter()
        .enumerate()
        .filter(|(_, item)| matches!(item.kind, ItemKind::UserMessage { .. }))
        .map(|(index, _)| index)
        .collect();
    if users.len() != notes.len() || !notes.iter().any(|note| *note) {
        return;
    }
    for (index, note) in users.into_iter().zip(notes) {
        if !*note {
            continue;
        }
        let item = &mut transcript.items[index];
        let text = match &item.kind {
            ItemKind::UserMessage { content } => content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
            _ => continue,
        };
        if text.trim().is_empty() {
            continue;
        }
        item.kind = ItemKind::Notice {
            level: NoticeLevel::Info,
            text,
            detail: None,
        };
    }
}

/// The model omp names when it refuses to load a session because it no longer offers its model.
pub(crate) fn missing_model(error: &AgentError) -> Option<&str> {
    let (_, rest) = error.message.split_once("Could not restore model ")?;
    rest.split('"').next().filter(|model| !model.is_empty())
}

/// omp refuses to load a session whose model is gone and replays nothing, so its history is read
/// from the session file.
pub(crate) async fn read_without_model(
    spec: &SpawnSpec,
    native_id: &str,
    model: &str,
) -> Option<Transcript> {
    if !valid_id(native_id) {
        return None;
    }
    let root = sessions_root(spec)?;
    let id = native_id.to_owned();
    let items =
        tokio::task::spawn_blocking(move || read_items(&session_files(&root).get(&id)?.path))
            .await
            .ok()
            .flatten()?;
    let mut transcript = Transcript {
        items: replay_turns(items, &HashMap::new(), false),
        ..Transcript::default()
    };
    enrich_replay(spec, native_id, &mut transcript).await;
    transcript.items.push(ItemDraft {
        id: "omp:model-gone".into(),
        ts: None,
        turn_id: None,
        kind: ItemKind::Notice {
            level: NoticeLevel::Warning,
            text: format!(
                "omp no longer offers {model}, which this session uses. You can read the session, but omp cannot continue it."
            ),
            detail: None,
        },
    });
    Some(transcript)
}

/// The messages on the branch the session file ends with.
fn read_items(path: &Path) -> Option<Vec<ItemDraft>> {
    let data = fs::read_to_string(path).ok()?;
    let mut entries = HashMap::new();
    let mut next = None;
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["type"] == "session" {
            continue;
        }
        if let Some(id) = mapping::string(&entry, "id") {
            next = Some(id.clone());
            entries.insert(id, entry);
        }
    }
    let mut branch = Vec::new();
    while let Some(entry) = next.and_then(|id| entries.remove(&id)) {
        next = mapping::string(&entry, "parentId");
        branch.push(entry);
    }
    let mut items = Vec::new();
    let mut tools = HashMap::new();
    for entry in branch.iter().rev() {
        push_entry(entry, &mut items, &mut tools);
    }
    (!items.is_empty()).then_some(items)
}

fn push_entry(entry: &Value, items: &mut Vec<ItemDraft>, tools: &mut HashMap<String, usize>) {
    let id = entry["id"].as_str().unwrap_or_default();
    let ts = mapping::timestamp(&entry["timestamp"]);
    let draft = |part: usize, kind| ItemDraft {
        id: format!("omp:{id}:{part}"),
        ts,
        turn_id: None,
        kind,
    };
    let message = &entry["message"];
    let shown = entry["type"] == "custom_message"
        && entry["display"].as_bool() == Some(true)
        && entry["excludeFromContext"].as_bool() != Some(true);
    if shown || message["role"] == "user" {
        let content = blocks(if shown {
            &entry["content"]
        } else {
            &message["content"]
        });
        let kind = match content.first() {
            None => return,
            Some(ContentBlock::Text { text }) if shown && entry["attribution"] == "agent" => {
                ItemKind::Notice {
                    level: NoticeLevel::Info,
                    text: text.clone(),
                    detail: None,
                }
            }
            Some(_) => ItemKind::UserMessage { content },
        };
        items.push(draft(0, kind));
        return;
    }
    match message["role"].as_str() {
        Some("assistant") => {
            for (index, part) in mapping::array(&message["content"]).enumerate() {
                let text = |key: &str| {
                    mapping::string(part, key).filter(|text: &String| !text.trim().is_empty())
                };
                let kind = match part["type"].as_str() {
                    Some("thinking") => text("thinking").map(|text| ItemKind::Reasoning {
                        text,
                        streaming: false,
                    }),
                    Some("text") => text("text").map(|text| ItemKind::AgentMessage {
                        text,
                        streaming: false,
                    }),
                    Some("toolCall") => stored_tool(part).map(|tool| {
                        tools.insert(tool.call_id.clone(), items.len());
                        ItemKind::ToolCall(tool)
                    }),
                    _ => None,
                };
                items.extend(kind.map(|kind| draft(index, kind)));
            }
        }
        Some("toolResult") => {
            let index = message["toolCallId"].as_str().and_then(|id| tools.get(id));
            if let Some(ItemKind::ToolCall(tool)) = index.map(|&index| &mut items[index].kind) {
                if message["isError"].as_bool() != Some(true) {
                    tool.status = ToolStatus::Completed;
                }
                tool.content = blocks(&message["content"])
                    .into_iter()
                    .filter_map(|block| match block {
                        ContentBlock::Text { text } => Some(ToolContent::Text { text }),
                        ContentBlock::Image {
                            mime_type,
                            data: Some(data),
                            ..
                        } => Some(ToolContent::Image { mime_type, data }),
                        _ => None,
                    })
                    .collect();
            }
        }
        _ => {}
    }
}

fn blocks(content: &Value) -> Vec<ContentBlock> {
    match content.as_str() {
        Some(text) => vec![ContentBlock::Text { text: text.into() }],
        None => mapping::array(content)
            .filter_map(mapping::content)
            .collect(),
    }
}

/// A call without a result never finished, so it counts as failed until one is found.
fn stored_tool(call: &Value) -> Option<ToolCall> {
    let mut tool = mapping::new_tool(mapping::string(call, "id")?);
    let name = mapping::string(call, "name")?;
    let input = &call["arguments"];
    let subject = ["path", "pattern", "query", "url"]
        .iter()
        .find_map(|key| input[*key].as_str());
    let title = match (input["command"].as_str(), subject) {
        (Some(command), _) => format!("$ {command}"),
        (None, Some(subject)) => format!("{name} {subject}"),
        (None, None) => name.clone(),
    };
    let kind = match name.as_str() {
        "bash" => "execute",
        "read" => "read",
        "edit" | "write" => "edit",
        "grep" | "glob" | "find" => "search",
        _ => "other",
    };
    mapping::patch_tool(
        &mut tool,
        &json!({"name": name, "title": title, "kind": kind, "status": "failed", "rawInput": input}),
    );
    Some(tool)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lunee_agent_api::ItemDraft;
    use lunee_proto::{ContentBlock, StopReason};

    #[test]
    fn read_items_follows_the_last_branch_and_its_tools() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("omp.jsonl");
        let entry = |id: &str, parent: &str, message: Value| {
            json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-24T13:54:42.779Z","message":message}).to_string()
        };
        let call = |id: &str, name: &str, arguments: Value| json!({"type":"toolCall","id":id,"name":name,"arguments":arguments});
        let result = |id: &str, error: bool| json!({"role":"toolResult","toolCallId":id,"isError":error,"content":[{"type":"text","text":"output"}]});
        let lines = [
            json!({"type":"session","id":"s"}).to_string(),
            entry("u1", "", json!({"role":"user","content":"hello"})),
            entry("x1", "u1", json!({"role":"assistant","content":[{"type":"text","text":"abandoned"}]})),
            "not json".into(),
            entry("d1", "u1", json!({"role":"developer","content":"hidden"})),
            entry(
                "a1",
                "d1",
                json!({"role":"assistant","content":[
                    {"type":"thinking","thinking":"plan"},
                    call("c1", "bash", json!({"command":"ls"})),
                    call("c2", "read", json!({"path":"a.txt"})),
                    call("c3", "wait", json!({})),
                ]}),
            ),
            entry("r1", "a1", result("c1", false)),
            entry("r2", "r1", result("c2", true)),
            json!({"type":"custom_message","id":"n1","parentId":"r2","display":true,"attribution":"agent","content":"note"}).to_string(),
            json!({"type":"custom_message","id":"n2","parentId":"n1","display":false,"attribution":"agent","content":"hidden note"}).to_string(),
            entry("a2", "n2", json!({"role":"assistant","content":[{"type":"text","text":"done"}]})),
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let items = read_items(&path).unwrap();
        let [user, thought, list, read, wait, note, answer] = items.as_slice() else {
            panic!("unexpected items: {items:?}");
        };
        assert!(matches!(&user.kind, ItemKind::UserMessage { .. }));
        assert!(matches!(&thought.kind, ItemKind::Reasoning { text, .. } if text == "plan"));
        assert!(matches!(&note.kind, ItemKind::Notice { text, .. } if text == "note"));
        assert!(matches!(&answer.kind, ItemKind::AgentMessage { text, .. } if text == "done"));
        let tool = |item: &ItemDraft| match &item.kind {
            ItemKind::ToolCall(tool) => (tool.title.clone(), tool.status, tool.content.len()),
            kind => panic!("not a tool: {kind:?}"),
        };
        assert_eq!(tool(list), ("$ ls".into(), ToolStatus::Completed, 1));
        assert_eq!(tool(read), ("read a.txt".into(), ToolStatus::Failed, 1));
        assert_eq!(tool(wait), ("wait".into(), ToolStatus::Failed, 0));

        fs::write(&path, &lines[0]).unwrap();
        assert!(read_items(&path).is_none());
    }

    #[test]
    fn enrich_replay_reads_duration_model_and_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("omp.jsonl");
        let lines = [
            r#"{"type":"message","timestamp":"2026-12-24T13:54:42.779Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T13:54:47.837Z","message":{"role":"assistant","stopReason":"stop","provider":"magpie","model":"catpaw/longcat-2.5","usage":{"input":10197,"output":100,"cacheRead":16384,"cost":{"total":0.0032}}}}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let turns = read_turns(&path);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].model.as_deref(), Some("magpie/catpaw/longcat-2.5"));
        assert_eq!(turns[0].end_ts.unwrap() - turns[0].user_ts.unwrap(), 5058);
        assert_eq!(turns[0].usage.as_ref().unwrap().input, Some(10197));
        assert_eq!(turns[0].usage.as_ref().unwrap().output, Some(100));

        let mut transcript = Transcript {
            items: vec![
                ItemDraft {
                    id: "u1".into(),
                    ts: None,
                    turn_id: Some("t1".into()),
                    kind: ItemKind::UserMessage {
                        content: vec![ContentBlock::Text {
                            text: "测试".into(),
                        }],
                    },
                },
                ItemDraft::turn_end("t1", StopReason::EndTurn, None, None, None),
            ],
            ..Transcript::default()
        };
        let turn = &turns[0];
        transcript.items[0].ts = turn.user_ts;
        if let ItemKind::TurnEnd {
            duration_ms,
            usage,
            run,
            ..
        } = &mut transcript.items[1].kind
        {
            *duration_ms = Some((turn.end_ts.unwrap() - turn.user_ts.unwrap()) as u64);
            *usage = turn.usage.clone();
            run.model.clone_from(&turn.model);
        }
        assert!(matches!(
            &transcript.items[1].kind,
            ItemKind::TurnEnd {
                duration_ms: Some(5058),
                ..
            }
        ));
    }

    #[test]
    fn read_turns_skips_aborted_and_error_turns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("omp.jsonl");
        let lines = [
            r#"{"type":"message","timestamp":"2026-12-20T09:06:35.783Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-20T09:07:23.881Z","message":{"role":"assistant","stopReason":"stop","provider":"magpie","model":"m1"}}"#,
            r#"{"type":"message","timestamp":"2026-12-21T19:21:48.952Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-21T19:23:20.000Z","message":{"role":"assistant","stopReason":"error"}}"#,
            r#"{"type":"message","timestamp":"2026-12-21T19:23:31.526Z","message":{"role":"assistant","stopReason":"aborted"}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T13:49:25.952Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T13:49:57.166Z","message":{"role":"assistant","stopReason":"aborted"}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T13:54:42.779Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T13:54:47.837Z","message":{"role":"assistant","stopReason":"stop","provider":"magpie","model":"m2"}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T14:18:28.708Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T14:18:33.045Z","message":{"role":"assistant","stopReason":"stop","provider":"magpie","model":"m3"}}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let turns = read_turns(&path);
        assert_eq!(turns.len(), 3);
        assert_eq!(turns[0].model.as_deref(), Some("magpie/m1"));
        assert_eq!(turns[1].model.as_deref(), Some("magpie/m2"));
        assert_eq!(turns[2].model.as_deref(), Some("magpie/m3"));
        assert_eq!(
            turns[2].user_ts,
            mapping::timestamp(&serde_json::json!("2026-12-24T14:18:28.708Z"))
        );
    }

    #[test]
    fn apply_turns_synthesizes_final_turn_end_and_matches_completed_or_all_turns() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("omp.jsonl");
        let lines = [
            r#"{"type":"message","timestamp":"2026-12-24T14:28:32.564Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T14:28:37.016Z","message":{"role":"assistant","stopReason":"stop","provider":"magpie","model":"m1"}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T14:30:00.000Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T14:30:05.000Z","message":{"role":"assistant","stopReason":"aborted"}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T16:59:25.238Z","message":{"role":"user","content":[{"type":"text","text":"测试"}]}}"#,
            r#"{"type":"message","timestamp":"2026-12-24T16:59:29.606Z","message":{"role":"assistant","stopReason":"stop","provider":"magpie","model":"m2"}}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let all_turns = read_all_turns(&path);

        let user = |id: &str, tid: &str| ItemDraft {
            id: id.into(),
            ts: None,
            turn_id: Some(tid.into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "测试".into(),
                }],
            },
        };
        let agent = |id: &str, tid: &str| ItemDraft {
            id: id.into(),
            ts: None,
            turn_id: Some(tid.into()),
            kind: ItemKind::AgentMessage {
                text: "ok".into(),
                streaming: false,
            },
        };

        // Case A: all 3 user turns replayed, no trailing TurnEnd.
        let mut t_all = Transcript {
            items: vec![
                user("u1", "replay:u1"),
                agent("a1", "replay:u1"),
                ItemDraft::turn_end("replay:u1", StopReason::EndTurn, None, None, None),
                user("u2", "replay:u2"),
                user("u3", "replay:u3"),
                agent("a3", "replay:u3"),
            ],
            ..Transcript::default()
        };
        apply_turns(&mut t_all, &all_turns);
        let ends: Vec<_> = t_all
            .items
            .iter()
            .filter_map(|item| match &item.kind {
                ItemKind::TurnEnd {
                    duration_ms, run, ..
                } => Some((item.turn_id.as_deref(), *duration_ms, run.model.as_deref())),
                _ => None,
            })
            .collect();
        assert_eq!(
            ends,
            vec![
                (Some("replay:u1"), Some(4452), Some("magpie/m1")),
                (Some("replay:u3"), Some(4368), Some("magpie/m2")),
            ]
        );
        assert_eq!(
            t_all.items.iter().find(|i| i.id == "u3").unwrap().ts,
            mapping::timestamp(&serde_json::json!("2026-12-24T16:59:25.238Z"))
        );

        // Case B: only 2 completed user turns replayed, no trailing TurnEnd.
        let mut t_completed = Transcript {
            items: vec![
                user("u1", "replay:u1"),
                agent("a1", "replay:u1"),
                ItemDraft::turn_end("replay:u1", StopReason::EndTurn, None, None, None),
                user("u3", "replay:u3"),
                agent("a3", "replay:u3"),
            ],
            ..Transcript::default()
        };
        apply_turns(&mut t_completed, &all_turns);
        let ends: Vec<_> = t_completed
            .items
            .iter()
            .filter_map(|item| match &item.kind {
                ItemKind::TurnEnd {
                    duration_ms, run, ..
                } => Some((item.turn_id.as_deref(), *duration_ms, run.model.as_deref())),
                _ => None,
            })
            .collect();
        assert_eq!(
            ends,
            vec![
                (Some("replay:u1"), Some(4452), Some("magpie/m1")),
                (Some("replay:u3"), Some(4368), Some("magpie/m2")),
            ]
        );
    }

    #[test]
    fn agent_notes_in_replay_become_notices() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("omp.jsonl");
        let lines = [
            r#"{"type":"message","timestamp":"2026-12-30T18:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}"#,
            r#"{"type":"custom_message","customType":"mid-run-todo-nudge","display":false,"attribution":"agent","content":"hidden"}"#,
            r#"{"type":"custom_message","customType":"async-result","display":true,"attribution":"agent","content":"<system-notice>Background job x finished</system-notice>"}"#,
            r#"{"type":"message","timestamp":"2026-12-30T18:00:05.000Z","message":{"role":"assistant","stopReason":"stop"}}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let notes = read_chunk_notes(&path);
        assert_eq!(notes, vec![false, true]);
        let mut transcript = Transcript {
            items: vec![
                ItemDraft {
                    id: "u1".into(),
                    ts: None,
                    turn_id: None,
                    kind: ItemKind::UserMessage {
                        content: vec![ContentBlock::Text { text: "hi".into() }],
                    },
                },
                ItemDraft {
                    id: "n1".into(),
                    ts: None,
                    turn_id: None,
                    kind: ItemKind::UserMessage {
                        content: vec![ContentBlock::Text {
                            text: "Background job x finished".into(),
                        }],
                    },
                },
            ],
            ..Transcript::default()
        };
        apply_notes(&mut transcript, &notes);
        assert!(matches!(
            &transcript.items[0].kind,
            ItemKind::UserMessage { .. }
        ));
        assert!(matches!(
            &transcript.items[1].kind,
            ItemKind::Notice {
                level: NoticeLevel::Info,
                text,
                ..
            } if text == "Background job x finished"
        ));

        let mut unmatched = Transcript {
            items: vec![ItemDraft {
                id: "u1".into(),
                ts: None,
                turn_id: None,
                kind: ItemKind::UserMessage {
                    content: vec![ContentBlock::Text {
                        text: "only".into(),
                    }],
                },
            }],
            ..Transcript::default()
        };
        apply_notes(&mut unmatched, &notes);
        assert!(matches!(
            &unmatched.items[0].kind,
            ItemKind::UserMessage { .. }
        ));
    }
}
