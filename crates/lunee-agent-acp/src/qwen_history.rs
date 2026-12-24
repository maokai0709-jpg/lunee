//! Enriches Qwen Code ACP history replays with timestamps, duration, model, and token usage
//! read from Qwen Code's own session transcripts (`~/.qwen/projects/*/chats/<id>.jsonl`).

use std::{
    fs,
    path::{Path, PathBuf},
};

use lunee_agent_api::Transcript;
use lunee_proto::TokenUsage;
use serde_json::Value;

use crate::{
    mapping,
    omp_history::{self, TurnFacts},
    SpawnSpec,
};

fn projects_root(spec: &SpawnSpec) -> Option<PathBuf> {
    omp_history::home_dir(spec).map(|home| home.join(".qwen/projects"))
}

fn find_session(root: &Path, id: &str) -> Option<PathBuf> {
    let name = format!("{id}.jsonl");
    fs::read_dir(root).ok()?.flatten().find_map(|folder| {
        let path = folder.path().join("chats").join(&name);
        path.is_file().then_some(path)
    })
}

fn parse_usage(value: &Value, context_window: Option<u64>) -> Option<TokenUsage> {
    let input = value["promptTokenCount"].as_u64();
    let output = value["candidatesTokenCount"].as_u64();
    let cached_input = value["cachedContentTokenCount"].as_u64();
    let reasoning = value["thoughtsTokenCount"].as_u64();
    if input.is_none() && output.is_none() && cached_input.is_none() && reasoning.is_none() {
        return None;
    }
    Some(TokenUsage {
        input,
        output,
        cached_input,
        reasoning,
        context_window,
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
        let ts = mapping::timestamp(&entry["timestamp"]);
        match entry["type"].as_str() {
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
                let turn = current.get_or_insert_with(TurnFacts::default);
                turn.completed = true;
                if ts.is_some() {
                    turn.end_ts = ts;
                }
                if let Some(model) = entry["model"].as_str().filter(|s| !s.is_empty()) {
                    turn.model = Some(model.to_owned());
                }
                let window = entry["contextWindowSize"].as_u64().filter(|&w| w > 0);
                if let Some(usage) = parse_usage(&entry["usageMetadata"], window) {
                    turn.usage = Some(usage);
                }
            }
            Some("system")
                if entry["subtype"].as_str() == Some("turn_result")
                    && entry["systemPayload"]["state"].as_str() == Some("cancelled") =>
            {
                if let Some(turn) = current.as_mut() {
                    turn.completed = false;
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

pub(crate) async fn enrich_replay(spec: &SpawnSpec, native_id: &str, transcript: &mut Transcript) {
    if !omp_history::valid_id(native_id) {
        return;
    }
    let Some(root) = projects_root(spec) else {
        return;
    };
    let id = native_id.to_owned();
    let turns = tokio::task::spawn_blocking(move || {
        let path = find_session(&root, &id)?;
        Some(read_all_turns(&path))
    })
    .await
    .ok()
    .flatten()
    .unwrap_or_default();
    omp_history::apply_turns(transcript, &turns);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_qwen_turn_timestamps_model_and_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("qwen.jsonl");
        let lines = [
            r#"{"type":"user","timestamp":"2026-11-26T19:24:45.000Z","message":{"role":"user","parts":[{"text":"hi"}]}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-26T19:24:50.000Z","model":"qoder-cn/hmodel","contextWindowSize":200000,"usageMetadata":{"promptTokenCount":22819,"candidatesTokenCount":16,"thoughtsTokenCount":1,"cachedContentTokenCount":192}}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let turns = read_all_turns(&path);
        assert_eq!(turns.len(), 1);
        assert!(turns[0].completed);
        assert_eq!(turns[0].end_ts.unwrap() - turns[0].user_ts.unwrap(), 5_000);
        assert_eq!(turns[0].model.as_deref(), Some("qoder-cn/hmodel"));
        let usage = turns[0].usage.as_ref().unwrap();
        assert_eq!(usage.input, Some(22819));
        assert_eq!(usage.output, Some(16));
        assert_eq!(usage.cached_input, Some(192));
        assert_eq!(usage.reasoning, Some(1));
        assert_eq!(usage.context_window, Some(200000));
    }
}
