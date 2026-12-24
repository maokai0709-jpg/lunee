//! Enriches Antigravity ACP history replays with timestamps, duration, and token usage read from
//! Antigravity's own transcripts (`~/.gemini/antigravity{,-cli}/brain/<id>/.system_generated/logs/transcript.jsonl`).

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

fn find_session(spec: &SpawnSpec, id: &str) -> Option<PathBuf> {
    let home = omp_history::home_dir(spec)?;
    for dir in [".gemini/antigravity/brain", ".gemini/antigravity-cli/brain"] {
        let path = home
            .join(dir)
            .join(id)
            .join(".system_generated/logs/transcript.jsonl");
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

fn parse_usage(value: &Value) -> Option<TokenUsage> {
    let input = value["input_tokens"].as_u64();
    let output = value["output_tokens"].as_u64();
    let cached_input = value["cache_read_tokens"].as_u64();
    if input.is_none() && output.is_none() && cached_input.is_none() {
        return None;
    }
    Some(TokenUsage {
        input,
        output,
        cached_input,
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
        let ts = mapping::timestamp(&entry["created_at"]);
        match entry["type"].as_str() {
            Some("USER_INPUT") => {
                if let Some(prev) = current.take() {
                    turns.push(prev);
                }
                current = Some(TurnFacts {
                    user_ts: ts,
                    ..TurnFacts::default()
                });
            }
            Some("PLANNER_RESPONSE") => {
                let turn = current.get_or_insert_with(TurnFacts::default);
                turn.completed = true;
                if ts.is_some() {
                    turn.end_ts = ts;
                }
                if let Some(usage) = parse_usage(&entry) {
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

pub(crate) async fn enrich_replay(spec: &SpawnSpec, native_id: &str, transcript: &mut Transcript) {
    if !omp_history::valid_id(native_id) {
        return;
    }
    let spec = spec.clone();
    let id = native_id.to_owned();
    let turns = tokio::task::spawn_blocking(move || {
        let path = find_session(&spec, &id)?;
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
    fn reads_antigravity_turn_timestamps_and_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript.jsonl");
        let lines = [
            r#"{"type":"USER_INPUT","created_at":"2026-11-18T06:36:40Z"}"#,
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-18T06:36:44Z","input_tokens":2980,"output_tokens":225,"cache_read_tokens":13227}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let turns = read_all_turns(&path);
        assert_eq!(turns.len(), 1);
        assert!(turns[0].completed);
        assert_eq!(turns[0].end_ts.unwrap() - turns[0].user_ts.unwrap(), 4_000);
        let usage = turns[0].usage.as_ref().unwrap();
        assert_eq!(usage.input, Some(2980));
        assert_eq!(usage.output, Some(225));
        assert_eq!(usage.cached_input, Some(13227));
    }
}
