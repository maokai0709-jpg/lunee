//! Enriches Perplexity ACP history replays with timestamps and duration read from Perplexity's
//! own local transcripts (`~/.perplexity/computer/runtime/*/transcripts/<id>.jsonl`).

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use lunee_agent_api::Transcript;
use serde_json::Value;

use crate::{
    mapping,
    omp_history::{self, TurnFacts},
    SpawnSpec,
};

pub(crate) fn is_perplexity(spec: &SpawnSpec) -> bool {
    spec.program
        .file_stem()
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| stem.eq_ignore_ascii_case("perplexity"))
}

fn runtime_root(spec: &SpawnSpec) -> Option<PathBuf> {
    omp_history::home_dir(spec).map(|home| home.join(".perplexity/computer/runtime"))
}

fn find_session(root: &Path, id: &str) -> Option<PathBuf> {
    let name = format!("{id}.jsonl");
    fs::read_dir(root).ok()?.flatten().find_map(|folder| {
        if !folder.file_type().is_ok_and(|kind| kind.is_dir()) {
            return None;
        }
        let path = folder.path().join("transcripts").join(&name);
        path.is_file().then_some(path)
    })
}

struct ParsedTurn {
    facts: TurnFacts,
    ended: bool,
    answered: bool,
}

fn turn_key(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn read_all_turns(path: &Path) -> Vec<TurnFacts> {
    let Ok(data) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut order = Vec::new();
    let mut turns: HashMap<String, ParsedTurn> = HashMap::new();
    for line in data.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let kind = entry["type"].as_str();
        let item_kind = entry["item"]["kind"].as_str();
        let relevant = match kind {
            Some("item") => matches!(item_kind, Some("user_message" | "answer_markdown")),
            Some("turn") => entry["ended"].as_bool() == Some(true),
            _ => false,
        };
        if !relevant {
            continue;
        }
        let Some(key) = turn_key(&entry["turn"]) else {
            continue;
        };
        let parsed = match turns.entry(key.clone()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(slot) => {
                order.push(key);
                slot.insert(ParsedTurn {
                    facts: TurnFacts::default(),
                    ended: false,
                    answered: false,
                })
            }
        };
        match kind {
            Some("item") if item_kind == Some("user_message") => {
                if parsed.facts.user_ts.is_none() {
                    parsed.facts.user_ts = mapping::timestamp(&entry["item"]["created_at"]);
                }
            }
            Some("item") => parsed.answered = true,
            Some("turn") if !parsed.ended => {
                parsed.ended = true;
                parsed.facts.end_ts = mapping::timestamp(&entry["ts"]);
            }
            _ => {}
        }
    }
    order
        .into_iter()
        .filter_map(|key| turns.remove(&key))
        .map(|mut parsed| {
            parsed.facts.completed = parsed.ended && parsed.answered;
            parsed.facts
        })
        .collect()
}

pub(crate) async fn enrich_replay(spec: &SpawnSpec, native_id: &str, transcript: &mut Transcript) {
    if !omp_history::valid_id(native_id) {
        return;
    }
    let Some(root) = runtime_root(spec) else {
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

    fn read(lines: &[&str]) -> Vec<TurnFacts> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("perplexity.jsonl");
        fs::write(&path, lines.join("\n")).unwrap();
        read_all_turns(&path)
    }

    #[test]
    fn reads_completed_turns_with_timestamps() {
        let turns = read(&[
            r#"{"type":"item","turn":"t1","item":{"kind":"user_message","created_at":"2026-12-30T10:00:00.123456789Z"}}"#,
            r#"{"type":"item","turn":"t1","item":{"kind":"answer_markdown","text":"first"}}"#,
            r#"{"type":"turn","turn":"t1","ended":true,"ts":"2026-12-30T10:00:05.987654321Z"}"#,
            r#"{"type":"item","turn":"t2","item":{"kind":"user_message","created_at":"2026-12-30T10:01:00Z"}}"#,
            r#"{"type":"item","turn":"t2","item":{"kind":"answer_markdown","text":"second"}}"#,
            r#"{"type":"turn","turn":"t2","ended":true,"ts":"2026-12-30T10:01:07Z"}"#,
        ]);
        assert_eq!(turns.len(), 2);
        assert!(turns.iter().all(|turn| turn.completed));
        assert_eq!(turns[0].user_ts, Some(1_798_624_800_123));
        assert_eq!(turns[0].end_ts, Some(1_798_624_805_987));
        assert_eq!(turns[1].user_ts, Some(1_798_624_860_000));
        assert_eq!(turns[1].end_ts, Some(1_798_624_867_000));
        assert!(turns
            .iter()
            .all(|turn| turn.model.is_none() && turn.effort.is_none() && turn.usage.is_none()));
    }

    #[test]
    fn keeps_the_first_start_of_a_repeated_user_message() {
        let turns = read(&[
            r#"{"type":"item","turn":"t1","item":{"kind":"user_message","created_at":"2026-12-30T10:00:00Z"}}"#,
            r#"{"type":"item","turn":"t1","item":{"kind":"user_message","created_at":"2026-12-30T10:00:01Z"}}"#,
            r#"{"type":"item","turn":"t1","item":{"kind":"answer_markdown","text":"answer"}}"#,
            r#"{"type":"turn","turn":"t1","ended":true,"ts":"2026-12-30T10:00:05Z"}"#,
        ]);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].user_ts, Some(1_798_624_800_000));
    }

    #[test]
    fn leaves_unfinished_turns_incomplete() {
        let turns = read(&[
            r#"{"type":"item","turn":"t1","item":{"kind":"user_message","created_at":"2026-12-30T10:00:00Z"}}"#,
            r#"{"type":"item","turn":"t1","item":{"kind":"answer_markdown","text":"answer"}}"#,
        ]);
        assert_eq!(turns.len(), 1);
        assert!(!turns[0].completed);
        assert_eq!(turns[0].user_ts, Some(1_798_624_800_000));
        assert_eq!(turns[0].end_ts, None);
    }

    #[test]
    fn requires_an_answer_to_complete_a_turn() {
        let turns = read(&[
            r#"{"type":"item","turn":"t1","item":{"kind":"user_message","created_at":"2026-12-30T10:00:00Z"}}"#,
            r#"{"type":"turn","turn":"t1","ended":true,"ts":"2026-12-30T10:00:05Z"}"#,
        ]);
        assert_eq!(turns.len(), 1);
        assert!(!turns[0].completed);
        assert_eq!(turns[0].end_ts, Some(1_798_624_805_000));
    }

    #[test]
    fn skips_bad_lines_and_ignored_records() {
        let turns = read(&[
            "not json",
            r#"{"type":"item","turn":"t1","item":{"kind":"tool_call"}}"#,
            r#"{"type":"turn","turn":"t1","ended":false,"ts":"2026-12-30T10:00:02Z"}"#,
            r#"{"type":"item","item":{"kind":"user_message","created_at":"2026-12-30T10:00:00Z"}}"#,
            r#"{"type":"item","turn":"t2","item":{"kind":"user_message","created_at":"2026-12-30T10:02:00Z"}}"#,
            r#"{"type":"item","turn":"t2","item":{"kind":"answer_markdown","text":"answer"}}"#,
            r#"{"type":"turn","turn":"t2","ended":true,"ts":"2026-12-30T10:02:09Z"}"#,
        ]);
        assert_eq!(turns.len(), 1);
        assert!(turns[0].completed);
        assert_eq!(turns[0].user_ts, Some(1_798_624_920_000));
        assert_eq!(turns[0].end_ts, Some(1_798_624_929_000));
    }

    #[test]
    fn matches_perplexity_by_program_name() {
        assert!(is_perplexity(&SpawnSpec::new(PathBuf::from(
            "/usr/local/bin/perplexity"
        ))));
        assert!(is_perplexity(&SpawnSpec::new(PathBuf::from(
            "C:/tools/Perplexity.EXE"
        ))));
        assert!(!is_perplexity(&SpawnSpec::new(PathBuf::from(
            "/usr/local/bin/omp"
        ))));
    }
}
