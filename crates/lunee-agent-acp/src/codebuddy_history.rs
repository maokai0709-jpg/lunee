//! Enriches CodeBuddy ACP history replays with timestamps, duration, model, and token usage
//! read from CodeBuddy's own session transcripts (`~/.codebuddy/projects/*/<id>.jsonl`).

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
    omp_history::home_dir(spec).map(|home| home.join(".codebuddy/projects"))
}

fn find_session(root: &Path, id: &str) -> Option<PathBuf> {
    let name = format!("{id}.jsonl");
    fs::read_dir(root).ok()?.flatten().find_map(|folder| {
        let path = folder.path().join(&name);
        path.is_file().then_some(path)
    })
}

fn detail_sum(details: &Value, key: &str) -> Option<u64> {
    let items = details.as_array()?;
    let mut found = false;
    let mut total = 0u64;
    for item in items {
        if let Some(value) = item[key].as_u64() {
            found = true;
            total = total.saturating_add(value);
        }
    }
    found.then_some(total)
}

fn parse_usage(value: &Value, context_window: Option<u64>) -> Option<TokenUsage> {
    let input = value["inputTokens"].as_u64();
    let output = value["outputTokens"].as_u64();
    let cached_input = detail_sum(&value["inputTokensDetails"], "cached_tokens");
    let reasoning = detail_sum(&value["outputTokensDetails"], "reasoning_tokens");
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
    let mut context_window: Option<u64> = None;
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let ts = mapping::timestamp(&entry["timestamp"]);
        match entry["type"].as_str() {
            Some("session-meta") => {
                if let Some(window) = entry["contextWindow"].as_u64().filter(|&w| w > 0) {
                    context_window = Some(window);
                }
            }
            Some("message") if entry["role"].as_str() == Some("user") => {
                if entry["providerData"]["startsNewUserRequest"].as_bool() == Some(false) {
                    continue;
                }
                if let Some(prev) = current.take() {
                    turns.push(prev);
                }
                current = Some(TurnFacts {
                    user_ts: ts,
                    ..TurnFacts::default()
                });
            }
            Some("message") if entry["role"].as_str() == Some("assistant") => {
                let turn = current.get_or_insert_with(TurnFacts::default);
                turn.completed = true;
                if ts.is_some() {
                    turn.end_ts = ts;
                }
                if let Some(model) = entry["model"].as_str().filter(|s| !s.is_empty()) {
                    turn.model = Some(model.to_owned());
                }
                if let Some(usage) = parse_usage(&entry["usage"], context_window) {
                    turn.usage = Some(usage);
                }
            }
            Some("function_call") => {
                if let Some(turn) = current.as_mut() {
                    if let Some(model) = entry["model"].as_str().filter(|s| !s.is_empty()) {
                        turn.model = Some(model.to_owned());
                    }
                    if let Some(usage) = parse_usage(&entry["usage"], context_window) {
                        turn.usage = Some(usage);
                    }
                }
            }
            Some("context-usage") => {
                if let Some(turn) = current.as_mut() {
                    if let Some(used) = entry["contextTokens"].as_u64() {
                        let usage = turn.usage.get_or_insert_with(|| TokenUsage {
                            context_window,
                            ..TokenUsage::default()
                        });
                        usage.context_used = Some(used);
                        if usage.context_window.is_none() {
                            usage.context_window = context_window;
                        }
                    }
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
    fn reads_codebuddy_turn_timestamps_model_and_usage() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cb.jsonl");
        let lines = [
            r#"{"type":"session-meta","contextWindow":960000,"timestamp":1798133868491}"#,
            r#"{"type":"message","role":"user","timestamp":1798133867739,"providerData":{"startsNewUserRequest":true}}"#,
            r#"{"type":"message","role":"assistant","timestamp":1798133883632,"model":"hy4.1-flash","usage":{"inputTokens":30787,"outputTokens":156,"inputTokensDetails":[{"cached_tokens":30592}],"outputTokensDetails":[{"reasoning_tokens":35}]}}"#,
            r#"{"type":"context-usage","timestamp":1798133883700,"contextTokens":30787}"#,
        ];
        fs::write(&path, lines.join("\n")).unwrap();
        let turns = read_all_turns(&path);
        assert_eq!(turns.len(), 1);
        assert!(turns[0].completed);
        assert_eq!(turns[0].user_ts, Some(1798133867739));
        assert_eq!(turns[0].end_ts, Some(1798133883632));
        assert_eq!(turns[0].model.as_deref(), Some("hy4.1-flash"));
        let usage = turns[0].usage.as_ref().unwrap();
        assert_eq!(usage.input, Some(30787));
        assert_eq!(usage.output, Some(156));
        assert_eq!(usage.cached_input, Some(30592));
        assert_eq!(usage.reasoning, Some(35));
        assert_eq!(usage.context_used, Some(30787));
        assert_eq!(usage.context_window, Some(960000));
    }
}
