use super::*;

fn user(id: &str, turn_id: Option<&str>, text: &str) -> ItemDraft {
    ItemDraft {
        id: id.into(),
        ts: None,
        turn_id: turn_id.map(Into::into),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text { text: text.into() }],
        },
    }
}

fn user_count(state: &Timeline) -> usize {
    state
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::UserMessage { .. }))
        .count()
}

#[test]
fn deepseek_history_merge_keeps_live_tool_details_and_image_data() {
    let mut state = Timeline::new(new_summary("deepseek", "dsh", "DSH".into(), None));
    let image = |data| ContentBlock::Image {
        mime_type: "image/png".into(),
        data,
        uri: None,
    };
    let request = |id: &str, turn: &str, data| ItemDraft {
        id: id.into(),
        ts: None,
        turn_id: Some(turn.into()),
        kind: ItemKind::UserMessage {
            content: vec![image(data)],
        },
    };
    state.item(request("local-image", "live", Some("live-image".into())));
    let call = lunee_proto::ToolCall {
        call_id: "example".into(),
        kind: lunee_proto::ToolKind::Edit,
        name: Some("edit".into()),
        title: "Edit the test file".into(),
        status: lunee_proto::ToolStatus::Completed,
        input: None,
        output: None,
        content: vec![lunee_proto::ToolContent::Text {
            text: "Live detail".into(),
        }],
        locations: vec![lunee_proto::ToolLocation {
            path: "test.txt".into(),
            line: Some(1),
        }],
        child_thread_ids: Vec::new(),
    };
    let mut tool = ItemDraft {
        id: "tool:example".into(),
        ts: None,
        turn_id: Some("live".into()),
        kind: ItemKind::ToolCall(call.clone()),
    };
    state.item(tool.clone());
    let ItemKind::ToolCall(stored) = &mut tool.kind else {
        unreachable!()
    };
    stored.kind = lunee_proto::ToolKind::Other;
    stored.title = "edit".into();
    stored.status = lunee_proto::ToolStatus::Failed;
    stored.locations.clear();
    stored.content.clear();
    tool.turn_id = Some("replay:dsh:1:1".into());
    state.merge_history(vec![
        request("message:user:1", "replay:dsh:1:1", None),
        tool,
    ]);
    assert_eq!(state.items.len(), 2);
    assert_eq!(
        state.items[0].kind,
        request("local-image", "live", Some("live-image".into())).kind
    );
    assert_eq!(state.items[1].kind, ItemKind::ToolCall(call));
}

#[test]
fn store_history_with_its_own_ids_replaces_session_items_once_complete() {
    let mut state = Timeline::new(new_summary("antigravity", "c1", "c1".into(), None));
    let session = |turn: usize, prompt: &str| {
        let turn_id = format!("acp:1:turn:{turn}");
        [
            user(&format!("acp:1:user:{turn}"), Some(&turn_id), prompt),
            assistant(&format!("acp:1:message:{turn}"), Some(&turn_id), "answer"),
            ItemDraft::turn_end(&turn_id, StopReason::EndTurn, None, Some(5), None),
        ]
    };
    let store = |turns: &[&str]| Transcript {
        items: turns
            .iter()
            .enumerate()
            .flat_map(|(index, prompt)| {
                let turn_id = format!("turn-{index}");
                let step_id = format!("step-{index}");
                [
                    user(&step_id, Some(&turn_id), prompt),
                    assistant(&format!("{step_id}-text"), Some(&turn_id), "answer"),
                    ItemDraft::turn_end(&step_id, StopReason::EndTurn, None, None, None),
                ]
            })
            .collect(),
        store_ids: true,
        ..Transcript::default()
    };
    for item in session(1, "first").into_iter().chain(session(2, "second")) {
        state.item(item);
    }
    state.session_items = true;
    let seq = state.seq;

    assert!(state.store_behind(&store(&["first"])));
    assert!(!state.store_behind(&Transcript {
        store_ids: false,
        ..store(&["first"])
    }));
    let mut unanswered = store(&["first", "second"]);
    unanswered.items.truncate(4);
    assert!(
        state.store_behind(&unanswered),
        "the last answer is not stored yet"
    );
    let complete = store(&["first", "second"]);
    assert!(!state.store_behind(&complete));
    state.rebuild(complete.clone());
    assert_eq!(
        state.seq,
        seq + 1,
        "the skipped number makes clients reopen"
    );
    assert!(!state.session_items);
    let ids: Vec<_> = state.items.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "step-0",
            "step-0-text",
            "step-0:end",
            "step-1",
            "step-1-text",
            "step-1:end"
        ]
    );
    assert_eq!(user_count(&state), 2);
    assert_eq!(state.items[3].turn_id.as_deref(), Some("turn-1"));
    assert!(!state.store_behind(&store(&["first"])));
    assert!(state.merge_history(complete.items).is_empty());
}
#[test]
fn turns_list_each_prompt_with_its_last_answer() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(user("u1", Some("turn-1"), "  first\n question  "));
    state.item(assistant("a1", Some("turn-1"), "thinking out loud"));
    state.item(assistant("a2", Some("turn-1"), "final answer"));
    state.item(user("u2", Some("turn-2"), &"long ".repeat(60)));
    let turns = state.turns().turns;
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0].item_id, "u1");
    assert_eq!(turns[0].prompt, "first question");
    assert_eq!(turns[0].reply.as_deref(), Some("final answer"));
    assert!(turns[0].ordinal < turns[1].ordinal);
    assert_eq!(turns[1].reply, None);
    assert_eq!(turns[1].prompt.chars().count(), 161);
    assert!(turns[1].prompt.ends_with('…'));
}

#[test]
fn turns_skip_team_handoffs() {
    let mut state = Timeline::new(new_summary("codex", "m1", "m1".into(), None));
    state.item(user("u1", Some("turn-1"), "first"));
    state.item(assistant("a1", Some("turn-1"), "answer"));
    state.item(user(
        "u2",
        Some("turn-2"),
        "Handoff from 设计:\n\n@开发 build it\n\n[Lunee team context]\nYou are 开发",
    ));
    state.item(assistant("a2", Some("turn-2"), "built"));
    state.item(user("u3", Some("turn-3"), "next"));
    let turns = state.turns().turns;
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0].item_id, "u1");
    assert_eq!(turns[0].reply.as_deref(), Some("answer"));
    assert_eq!(turns[1].item_id, "u3");
    assert_eq!(turns[1].reply, None);
}

#[test]
fn history_user_message_reuses_live_local_id() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(user("local-user:1", None, "question"));
    state.item(user("local-user:2", None, "second"));
    let events = state.merge_history(vec![
        user("native-1", Some("turn-1"), "question"),
        user("native-2", Some("turn-2"), "second"),
    ]);
    assert_eq!(user_count(&state), 2);
    assert_eq!(events.len(), 2);
    assert!(events
        .iter()
        .all(|event| matches!(event, ThreadEvent::ItemUpdated { .. })));
    assert_eq!(state.items[0].id, "local-user:1");
    assert_eq!(state.items[0].turn_id.as_deref(), Some("turn-1"));
}

#[test]
fn identical_history_user_messages_are_each_matched_once() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(user("local-user:1", None, "again"));
    state.merge_history(vec![
        user("native-1", Some("turn-1"), "again"),
        user("native-2", Some("turn-2"), "again"),
    ]);
    assert_eq!(user_count(&state), 2);
}

#[test]
fn acp_replay_aligns_repeated_turns_by_order_and_keeps_live_completion() {
    let mut state = Timeline::new(new_summary("kiro", "session", "Test".into(), None));
    let items = |prefix: &str, duration_ms| {
        (0..2)
            .flat_map(|index| {
                let turn = format!("{prefix}:{index}");
                [
                    user(&format!("{turn}:user"), Some(&turn), "Repeat"),
                    ItemDraft {
                        id: format!("{turn}:answer"),
                        turn_id: Some(turn.clone()),
                        ts: None,
                        kind: ItemKind::AgentMessage {
                            text: "Done".into(),
                            streaming: false,
                        },
                    },
                    ItemDraft::turn_end(&turn, StopReason::EndTurn, None, duration_ms, None),
                ]
            })
            .collect::<Vec<_>>()
    };
    for item in items("acp:live", Some(42)) {
        state.item(item);
    }
    let mut replay = items("replay:stored", None);
    replay.push(user("external", Some("replay:external"), "New"));
    assert_eq!(state.merge_history(replay.clone()).len(), 1);
    assert!(state.merge_history(replay).is_empty());
    assert_eq!(state.items.len(), 7);
    assert!(matches!(
        state.items[2].kind,
        ItemKind::TurnEnd {
            duration_ms: Some(42),
            ..
        }
    ));
    assert!(matches!(
        state.items[5].kind,
        ItemKind::TurnEnd {
            duration_ms: Some(42),
            ..
        }
    ));
}

fn assistant(id: &str, turn_id: Option<&str>, text: &str) -> ItemDraft {
    ItemDraft {
        id: id.into(),
        ts: None,
        turn_id: turn_id.map(Into::into),
        kind: ItemKind::AgentMessage {
            text: text.into(),
            streaming: false,
        },
    }
}

#[test]
fn consecutive_identical_user_messages_stay_deduped_across_rescans() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(user("local-user:1", None, "ping"));
    state.item(user("local-user:2", None, "ping"));

    let first_rescan = vec![
        user("native-1", Some("turn-1"), "ping"),
        user("native-2", Some("turn-2"), "ping"),
    ];
    assert_eq!(state.merge_history(first_rescan.clone()).len(), 2);
    assert_eq!(user_count(&state), 2);
    assert!(state.merge_history(first_rescan).is_empty());

    let full_rescan = vec![
        user("native-1", Some("turn-1"), "ping"),
        user("native-2", Some("turn-2"), "ping"),
        user("native-3", Some("turn-3"), "ping"),
    ];
    assert_eq!(state.merge_history(full_rescan.clone()).len(), 1);
    assert_eq!(user_count(&state), 3);
    assert!(state.merge_history(full_rescan).is_empty());
}

#[test]
fn steer_consecutive_user_messages_and_synthetic_turn_ids_reconcile() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(user("local-1", Some("live-turn-1"), "start"));
    state.item(user("local-2", Some("live-turn-1"), "steer"));

    let history = vec![
        user("native-u1", Some("turn-1"), "start"),
        user("native-u2", Some("turn-1"), "steer"),
        assistant("native-a1", Some("turn-1"), "handled both"),
    ];
    let events = state.merge_history(history.clone());
    assert_eq!(events.len(), 3);
    assert_eq!(user_count(&state), 2);
    assert_eq!(state.items.len(), 3);
    assert_eq!(state.items[0].id, "local-1");
    assert_eq!(state.items[1].id, "local-2");
    assert_eq!(state.items[0].turn_id.as_deref(), Some("turn-1"));
    assert_eq!(state.items[1].turn_id.as_deref(), Some("turn-1"));
    assert!(state.merge_history(history).is_empty());
}

#[test]
fn a_rate_limit_report_keeps_the_context_read_from_history() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    let context = |used| {
        Some(TokenUsage {
            context_used: Some(used),
            context_window: Some(100),
            ..TokenUsage::default()
        })
    };
    state.merge_history_usage(ThreadUsage {
        last_turn: context(50),
        total: context(50),
        ..ThreadUsage::default()
    });
    state.report_usage(ThreadUsage::default());
    assert_eq!(state.usage.last_turn, context(50));
    assert_eq!(state.usage.total, context(50));
    state.report_usage(ThreadUsage {
        last_turn: context(60),
        ..ThreadUsage::default()
    });
    assert_eq!(state.usage.last_turn, context(60));
}

#[test]
fn detach_rescan_preserves_live_turn_end_metadata_when_history_omits_it() {
    let mut state = Timeline::new(new_summary("claude", "c1", "c1".into(), None));
    let usage = TokenUsage {
        input: Some(100),
        cached_input: None,
        output: Some(25),
        reasoning: None,
        context_used: Some(125),
        context_window: Some(200_000),
        ..TokenUsage::default()
    };
    state.item(ItemDraft {
        id: "u1".into(),
        ts: Some(1000),
        turn_id: Some("t1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text { text: "hi".into() }],
        },
    });
    state.item(ItemDraft::turn_end(
        "t1",
        StopReason::EndTurn,
        Some(2000),
        Some(320),
        Some(usage.clone()),
    ));

    let events = state.merge_history(vec![
        user("u1", Some("t1"), "hi"),
        ItemDraft::turn_end("t1", StopReason::EndTurn, None, None, None),
    ]);
    assert!(events.is_empty());
    assert_eq!(state.items[0].ts, Some(1000));
    assert_eq!(state.items[1].ts, Some(2000));
    assert!(matches!(
        &state.items[1].kind,
        ItemKind::TurnEnd {
            duration_ms: Some(320),
            usage: Some(u),
            ..
        } if *u == usage
    ));
}

#[test]
fn updating_earlier_error_turn_end_does_not_overwrite_latest_idle_status() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(user("u1", Some("t1"), "first"));
    state.item(ItemDraft::turn_end(
        "t1",
        StopReason::Error,
        Some(1000),
        None,
        None,
    ));
    state.item(user("u2", Some("t2"), "second"));
    state.item(ItemDraft::turn_end(
        "t2",
        StopReason::EndTurn,
        Some(2000),
        Some(50),
        None,
    ));
    state.update_status();
    assert_eq!(state.summary.status, ThreadStatus::Idle);

    state.merge_history(vec![
        user("u1", Some("t1"), "first"),
        ItemDraft::turn_end("t1", StopReason::Error, Some(1000), Some(12), None),
        user("u2", Some("t2"), "second"),
        ItemDraft::turn_end("t2", StopReason::EndTurn, Some(2000), Some(50), None),
    ]);
    state.update_status();
    assert_eq!(state.summary.status, ThreadStatus::Idle);
}

#[test]
fn live_reused_turn_end_id_still_marks_thread_idle() {
    let mut state = Timeline::new(new_summary("codex", "t1", "t1".into(), None));
    state.item(ItemDraft::turn_end(
        "end",
        StopReason::EndTurn,
        Some(1000),
        None,
        None,
    ));
    state.item(ItemDraft::turn_end(
        "interrupt",
        StopReason::Cancelled,
        Some(1500),
        None,
        None,
    ));
    state.status = ThreadStatus::Running;
    state.update_status();
    assert_eq!(state.summary.status, ThreadStatus::Running);

    state.item(ItemDraft::turn_end(
        "end",
        StopReason::EndTurn,
        Some(2000),
        Some(40),
        None,
    ));
    state.update_status();
    assert_eq!(state.status, ThreadStatus::Idle);
    assert_eq!(state.summary.status, ThreadStatus::Idle);
}

/// A session that does nothing; a stuck one never finishes detaching.
struct Quiet {
    stuck: bool,
}

#[lunee_agent_api::async_trait]
impl Session for Quiet {
    fn native_id(&self) -> &str {
        "c1"
    }

    async fn send(&self, _: Vec<ContentBlock>) -> Result<()> {
        Ok(())
    }

    async fn interrupt(&self) -> Result<()> {
        Ok(())
    }

    async fn set_option(&self, _: &str, _: &str) -> Result<Vec<ConfigOption>> {
        unreachable!()
    }

    async fn respond(&self, _: &str, _: RequestResolution) -> Result<()> {
        Ok(())
    }

    async fn detach(&self) {
        if self.stuck {
            std::future::pending::<()>().await;
        }
    }

    fn wire_log(&self) -> Arc<lunee_agent_api::WireLog> {
        Arc::new(lunee_agent_api::WireLog::new(1024))
    }
}

#[test]
fn find_visible_text_and_page_both_directions() {
    let body = searchable_markdown("a **bold** [label](https://hidden.test) and `x_y`");
    assert!(body.contains("a bold label and x_y"));
    assert!(!body.contains("hidden.test"));
    let (_root, core) = test_core();
    let mut state = Timeline::new(new_summary("fake", "test", "test".into(), None));
    for i in 1..=10 {
        state.item(user(&i.to_string(), None, "message"));
    }
    let thread = Thread::new(&core, state);
    let older = thread.items(7, None, Some(2), false);
    assert_eq!(older.items[0].ordinal, 5);
    assert!(older.has_more);
    let newer = thread.items(7, Some(2), Some(2), false);
    assert_eq!(newer.items[0].ordinal, 3);
    assert!(newer.has_more);
    assert!(!thread.items(7, Some(4), Some(2), false).has_more);
    assert!(thread.items(7, Some(9), Some(2), false).items.is_empty());
}

#[test]
fn paging_bounds_bytes_and_always_makes_progress() {
    let (_root, core) = test_core();
    let mut state = Timeline::new(new_summary("fake", "big", "big".into(), None));
    let chunk = "x".repeat(200 * 1024);
    let giant = "y".repeat(PAGE_BYTE_BUDGET + 64 * 1024);
    for i in 1..=4 {
        state.item(ItemDraft {
            id: format!("m{i}"),
            ts: Some(i),
            turn_id: None,
            kind: ItemKind::AgentMessage {
                text: chunk.clone(),
                streaming: false,
            },
        });
    }
    state.item(ItemDraft {
        id: "giant".into(),
        ts: Some(5),
        turn_id: None,
        kind: ItemKind::AgentMessage {
            text: giant,
            streaming: false,
        },
    });
    let thread = Thread::new(&core, state);

    // Newest item alone exceeds the budget, so the first page still returns it and marks has_more.
    let first = thread.snapshot(Some(200), false);
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.items[0].id, "giant");
    assert!(first.has_more);

    // Next backward page packs two 200 KiB items (~400 KiB <= 512 KiB) and stops before the third.
    let second = thread.items(first.items[0].ordinal, None, Some(200), false);
    assert_eq!(second.items.len(), 2);
    assert_eq!(second.items[0].id, "m3");
    assert_eq!(second.items[1].id, "m4");
    assert!(second.has_more);

    // Remaining two items finish the history.
    let third = thread.items(second.items[0].ordinal, None, Some(200), false);
    assert_eq!(third.items.len(), 2);
    assert_eq!(third.items[0].id, "m1");
    assert_eq!(third.items[1].id, "m2");
    assert!(!third.has_more);

    // Forward paging applies the same budget and still returns a single oversized item.
    let forward_one = thread.items(u64::MAX, Some(0), Some(200), false);
    assert_eq!(forward_one.items.len(), 2);
    assert_eq!(forward_one.items[0].id, "m1");
    assert_eq!(forward_one.items[1].id, "m2");
    assert!(forward_one.has_more);

    let forward_two = thread.items(
        u64::MAX,
        Some(forward_one.items[1].ordinal),
        Some(200),
        false,
    );
    assert_eq!(forward_two.items.len(), 2);
    assert_eq!(forward_two.items[0].id, "m3");
    assert_eq!(forward_two.items[1].id, "m4");
    assert!(forward_two.has_more);

    let forward_giant = thread.items(
        u64::MAX,
        Some(forward_two.items[1].ordinal),
        Some(200),
        false,
    );
    assert_eq!(forward_giant.items.len(), 1);
    assert_eq!(forward_giant.items[0].id, "giant");
    assert!(!forward_giant.has_more);
}

#[test]
fn collapsed_pages_leave_finished_tool_bodies_to_be_read_on_demand() {
    let (_root, core) = test_core();
    let mut state = Timeline::new(new_summary("fake", "tools", "tools".into(), None));
    let output = "log line\n".repeat(32 * 1024);
    for i in 1..=60 {
        state.item(ItemDraft {
            id: format!("t{i}"),
            ts: Some(i),
            turn_id: None,
            kind: ItemKind::ToolCall(ToolCall {
                call_id: format!("t{i}"),
                kind: ToolKind::Execute,
                name: Some("Bash".into()),
                title: "cargo test".into(),
                status: if i == 60 {
                    ToolStatus::InProgress
                } else {
                    ToolStatus::Completed
                },
                input: None,
                output: None,
                content: vec![ToolContent::Terminal {
                    command: None,
                    cwd: None,
                    output: if i == 59 { "ok".into() } else { output.clone() },
                    exit_code: Some(0),
                }],
                locations: Vec::new(),
                child_thread_ids: Vec::new(),
            }),
        });
    }
    let thread = Thread::new(&core, state);
    let omitted = |item: &Item| {
        matches!(&item.kind, ItemKind::ToolCall(tool)
                if matches!(tool.content[..], [ToolContent::Omitted { exit_code: Some(0), .. }]))
    };

    let opened = thread.snapshot(Some(200), true);
    assert_eq!(opened.items.len(), 60);
    assert!(!opened.has_more);
    assert!(opened.items[..58].iter().all(omitted));
    assert!(!opened.items[58..].iter().any(omitted));
    assert!(serde_json::to_vec(&opened.items[..58]).unwrap().len() < 32 * 1024);

    let older = thread.items(59, None, Some(200), true);
    assert_eq!(older.items, opened.items[..58]);
    let forward = thread.items(59, Some(0), Some(200), true);
    assert_eq!(forward.items, opened.items[..58]);

    let full = thread.items(59, None, Some(1), false).items.remove(0);
    assert!(!omitted(&full));
    assert_eq!(thread.full_item("t58").unwrap(), full);
    assert_eq!(
        thread.full_item("gone").unwrap_err().code,
        ErrorCode::NotFound
    );
}

fn test_core() -> (tempfile::TempDir, Arc<Core>) {
    let root = tempfile::tempdir().unwrap();
    let home = crate::home::Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    (root, Core::new(home, crate::registry::Registry::default()))
}

/// A thread with a session attached, and the generation its events carry.
fn attached(core: &Arc<Core>) -> (Arc<Thread>, u64) {
    attached_to(core, Quiet { stuck: false })
}

fn attached_to(core: &Arc<Core>, session: Quiet) -> (Arc<Thread>, u64) {
    let mut state = Timeline::new(new_summary("antigravity", "c1", "c1".into(), None));
    state.session = Some(Arc::new(session));
    state.summary.live = true;
    let generation = state.generation;
    (Arc::new(Thread::new(core, state)), generation)
}

fn options(ids: &[&str], model: &str) -> Vec<ConfigOption> {
    ids.iter()
        .map(|id| {
            let (category, value) = if *id == "model" {
                ("model", model)
            } else {
                ("other", "default")
            };
            serde_json::from_value(serde_json::json!({
                "id": id, "name": id, "category": category, "currentValue": value,
                "choices": [
                    {"name": "Pro", "value": "pro"},
                    {"name": "Flash", "value": "flash"},
                    {"name": "Default", "value": "default"}
                ]
            }))
            .unwrap()
        })
        .collect()
}

/// An agent that takes messages while it works, and echoes them like a live session.
#[derive(Default)]
struct Asker {
    replies: Mutex<Vec<(String, RequestResolution)>>,
    sent: Mutex<Vec<String>>,
    refuse: std::sync::atomic::AtomicBool,
    thread: Mutex<Option<(std::sync::Weak<Thread>, u64)>>,
}

#[lunee_agent_api::async_trait]
impl Session for Asker {
    fn native_id(&self) -> &str {
        "c1"
    }
    async fn send(&self, content: Vec<ContentBlock>) -> Result<()> {
        if self.refuse.load(Ordering::Relaxed) {
            return Err(internal("refused"));
        }
        let [ContentBlock::Text { text }] = content.as_slice() else {
            panic!("expected one text block");
        };
        let mut sent = self.sent.lock().unwrap();
        sent.push(text.clone());
        let (thread, generation) = self.thread.lock().unwrap().clone().unwrap();
        thread.upgrade().unwrap().handle(
            generation,
            SessionEvent::Item(user(&format!("sent-{}", sent.len()), None, text)),
        );
        Ok(())
    }
    async fn interrupt(&self) -> Result<()> {
        Ok(())
    }
    async fn set_option(&self, _: &str, _: &str) -> Result<Vec<ConfigOption>> {
        unreachable!()
    }
    async fn respond(&self, id: &str, resolution: RequestResolution) -> Result<()> {
        if self.refuse.load(Ordering::Relaxed) {
            return Err(internal("refused"));
        }
        self.replies
            .lock()
            .unwrap()
            .push((id.to_owned(), resolution));
        Ok(())
    }
    async fn detach(&self) {}
    fn wire_log(&self) -> Arc<lunee_agent_api::WireLog> {
        Arc::new(lunee_agent_api::WireLog::new(1024))
    }
}

#[lunee_agent_api::async_trait]
impl lunee_agent_api::Agent for Asker {
    fn id(&self) -> &str {
        "codex"
    }
    fn snapshot(&self) -> Option<AgentInfo> {
        let mut info = crate::registry::disabled_info("codex");
        info.installed = true;
        info.capabilities.mid_turn_input = true;
        Some(info)
    }
    async fn info(&self) -> AgentInfo {
        self.snapshot().unwrap()
    }
    async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
        unreachable!()
    }
    async fn options(
        &self,
        _: Option<&Path>,
        _: &BTreeMap<String, String>,
    ) -> Result<lunee_agent_api::AgentOptions> {
        unreachable!()
    }
    async fn list(&self, _: Option<String>) -> Result<lunee_agent_api::SessionPage> {
        unreachable!()
    }
    async fn read(&self, _: &str, _: Option<&Path>) -> Result<Transcript> {
        unreachable!()
    }
    async fn start(
        &self,
        _: StartRequest,
        _: lunee_agent_api::EventSink,
    ) -> Result<Arc<dyn Session>> {
        unreachable!()
    }
    async fn attach(
        &self,
        _: &str,
        _: Option<&Path>,
        _: lunee_agent_api::EventSink,
    ) -> Result<Arc<dyn Session>> {
        unreachable!()
    }
    async fn shutdown(&self) {}
}

#[test]
fn a_watched_turn_keeps_the_settings_shown_when_it_began() {
    let (_root, _core, thread, _) = asking(&[]);
    let options = |model: &str, effort: &str| {
        let option = |id: &str, category, value: &str| ConfigOption {
            id: id.into(),
            name: id.into(),
            description: None,
            category,
            current_value: value.into(),
            choices: Vec::new(),
        };
        SessionEvent::Options(vec![
            option("model", ConfigCategory::Model, model),
            option("effort", ConfigCategory::ThoughtLevel, effort),
        ])
    };
    let turn = |id: &str, model: Option<&str>| {
        thread.handle(0, SessionEvent::Status(ThreadStatus::Running));
        thread.handle(0, options("later", "low"));
        thread.handle(
            0,
            SessionEvent::Item(
                ItemDraft::turn_end(id, StopReason::EndTurn, None, None, None).with_run(TurnRun {
                    model: model.map(Into::into),
                    ..TurnRun::default()
                }),
            ),
        );
        thread.handle(0, SessionEvent::Status(ThreadStatus::Idle));
        let state = thread.state.lock().unwrap();
        let ItemKind::TurnEnd { run, .. } = &state.items.last().unwrap().kind else {
            panic!("expected the end of the turn");
        };
        (run.model.clone(), run.effort.clone())
    };
    turn("t0", None);
    thread.handle(0, options("first", "high"));
    let some = |value: &str| Some(value.to_owned());
    assert_eq!(turn("t1", None), (some("first"), some("high")));
    // What the agent reports itself wins, and "default" names nothing.
    thread.handle(0, options("first", "default"));
    assert_eq!(turn("t2", Some("native")), (some("native"), None));
}

/// A running thread whose agent asked `ids` without waiting, each a request with two questions.
fn asking(ids: &[&str]) -> (tempfile::TempDir, Arc<Core>, Arc<Thread>, Arc<Asker>) {
    let root = tempfile::tempdir().unwrap();
    let home = crate::home::Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let registry = crate::registry::Registry::new([
        Arc::new(Asker::default()) as Arc<dyn lunee_agent_api::Agent>
    ])
    .unwrap();
    let core = Core::new(home, registry);
    let session = Arc::new(Asker::default());
    let mut state = Timeline::new(new_summary("codex", "c1", "c1".into(), None));
    state.session = Some(session.clone());
    state.summary.live = true;
    let thread = Arc::new(Thread::new(&core, state));
    *session.thread.lock().unwrap() = Some((Arc::downgrade(&thread), 0));
    thread.handle(0, SessionEvent::Status(ThreadStatus::Running));
    for id in ids {
        let questions = ["Which branch?", "Push it?"]
            .iter()
            .enumerate()
            .map(|(index, text)| Question {
                id: index.to_string(),
                header: None,
                text: (*text).into(),
                choices: Vec::new(),
                multi_select: false,
                allow_free_text: true,
                required: true,
            })
            .collect();
        thread.handle(
            0,
            SessionEvent::Item(ItemDraft {
                id: (*id).into(),
                ts: None,
                turn_id: Some("t1".into()),
                kind: ItemKind::Request(InteractionRequest {
                    request_id: (*id).into(),
                    call_id: None,
                    title: "Question".into(),
                    detail: None,
                    body: RequestBody::Questions { questions },
                    blocking: false,
                    can_auto_deny: false,
                    expires_at: None,
                    resolution: None,
                }),
            }),
        );
    }
    (root, core, thread, session)
}

fn set_auto_deny(core: &Core, thread: &Arc<Thread>, enabled: bool) {
    let id = thread.summary().id;
    core.home
        .change_state(|s| s.threads.entry(id).or_default().auto_deny = enabled)
        .unwrap();
    assert_eq!(thread.overlay_changed().auto_deny, enabled);
}

fn tool_request(thread: &Arc<Thread>, id: &str, native: Option<i64>) {
    thread.handle(
        0,
        SessionEvent::Item(ItemDraft {
            id: id.into(),
            ts: None,
            turn_id: Some("t1".into()),
            kind: ItemKind::Request(InteractionRequest {
                request_id: id.into(),
                call_id: None,
                title: "Run tool?".into(),
                detail: None,
                body: RequestBody::Permission { options: vec![] },
                blocking: true,
                can_auto_deny: native.is_none(),
                expires_at: native,
                resolution: None,
            }),
        }),
    );
}

fn deadline(thread: &Thread, id: &str) -> Option<i64> {
    let state = thread.state.lock().unwrap();
    let ItemKind::Request(request) = &state.items[state.by_id[id]].kind else {
        unreachable!()
    };
    request.expires_at
}

async fn elapse(seconds: u64) {
    tokio::time::advance(Duration::from_secs(seconds)).await;
    tokio::task::yield_now().await;
}

#[tokio::test(start_paused = true)]
async fn auto_deny_is_opt_in_and_never_affects_questions_or_native_timers() {
    let (_root, core, thread, session) = asking(&["q"]);
    tool_request(&thread, "r", None);
    tool_request(&thread, "native", Some(42));
    assert!(reply(&thread, "r", RequestResolution::TimedOut)
        .await
        .is_err());
    assert_eq!(deadline(&thread, "r"), None);
    elapse(130).await;
    set_auto_deny(&core, &thread, true);
    assert!(deadline(&thread, "r").is_some());
    assert_eq!(deadline(&thread, "q"), None);
    elapse(119).await;
    set_auto_deny(&core, &thread, false);
    assert_eq!(deadline(&thread, "r"), None);
    assert_eq!(deadline(&thread, "native"), Some(42));
    set_auto_deny(&core, &thread, true);
    elapse(119).await;
    assert!(session.replies.lock().unwrap().is_empty());
    elapse(1).await;
    assert_eq!(deadline(&thread, "r"), None);
    assert_eq!(resolution(&thread, "r"), Some(RequestResolution::TimedOut));
    assert_eq!(resolution(&thread, "q"), None);
    assert_eq!(resolution(&thread, "native"), None);
    assert_eq!(
        session.replies.lock().unwrap().as_slice(),
        &[("r".into(), RequestResolution::TimedOut)]
    );
}

#[tokio::test(start_paused = true)]
async fn manual_reply_cancels_only_its_timer_and_reused_ids_get_two_minutes() {
    let (_root, core, thread, session) = asking(&[]);
    set_auto_deny(&core, &thread, true);
    tool_request(&thread, "a", None);
    tool_request(&thread, "b", None);
    elapse(60).await;
    reply(&thread, "a", RequestResolution::Cancelled)
        .await
        .unwrap();
    tool_request(&thread, "a", None);
    elapse(60).await;
    assert_eq!(resolution(&thread, "b"), Some(RequestResolution::TimedOut));
    assert_eq!(resolution(&thread, "a"), None);
    assert_eq!(status(&thread), ThreadStatus::AwaitingInput);
    elapse(60).await;
    assert_eq!(resolution(&thread, "a"), Some(RequestResolution::TimedOut));
    assert_eq!(status(&thread), ThreadStatus::Running);
    assert_eq!(session.replies.lock().unwrap().len(), 3);
}

#[tokio::test(start_paused = true)]
async fn failed_auto_deny_leaves_manual_approval_available() {
    let (_root, core, thread, session) = asking(&[]);
    set_auto_deny(&core, &thread, true);
    session.refuse.store(true, Ordering::Relaxed);
    tool_request(&thread, "r", None);
    elapse(120).await;
    assert_eq!(deadline(&thread, "r"), None);
    assert_eq!(resolution(&thread, "r"), None);
    session.refuse.store(false, Ordering::Relaxed);
    reply(&thread, "r", RequestResolution::Cancelled)
        .await
        .unwrap();
}

fn answered(answers: &[(&str, &str)]) -> RequestResolution {
    RequestResolution::Answered {
        answers: answers
            .iter()
            .map(|(id, answer)| ((*id).into(), vec![(*answer).into()]))
            .collect(),
    }
}

async fn reply(thread: &Arc<Thread>, id: &str, resolution: RequestResolution) -> Result<()> {
    thread
        .respond(ThreadRespondParams {
            thread_id: "codex:c1".into(),
            request_id: id.into(),
            resolution,
        })
        .await
}

fn status(thread: &Thread) -> ThreadStatus {
    thread.state.lock().unwrap().summary.status
}

fn resolution(thread: &Thread, id: &str) -> Option<RequestResolution> {
    let state = thread.state.lock().unwrap();
    match &state.items[state.by_id[id]].kind {
        ItemKind::Request(request) => request.resolution.clone(),
        _ => panic!("expected a request"),
    }
}

#[tokio::test]
async fn answering_a_question_the_agent_does_not_wait_on_sends_a_message() {
    let (_root, _core, thread, session) = asking(&["a", "b"]);
    assert_eq!(status(&thread), ThreadStatus::AwaitingInput);
    assert!(reply(&thread, "a", answered(&[("9", "main")]))
        .await
        .is_err());
    assert!(reply(&thread, "a", answered(&[])).await.is_err());
    assert_eq!(resolution(&thread, "a"), None);

    let answer = answered(&[("0", "main"), ("1", "yes")]);
    reply(&thread, "a", answer.clone()).await.unwrap();
    assert_eq!(
        *session.sent.lock().unwrap(),
        ["Which branch?\nmain\n\nPush it?\nyes"]
    );
    assert_eq!(resolution(&thread, "a"), Some(answer));
    assert_eq!(resolution(&thread, "b"), None, "the other stays open");
    assert_eq!(status(&thread), ThreadStatus::AwaitingInput);
    assert!(reply(&thread, "a", answered(&[("0", "dev")]))
        .await
        .is_err());

    reply(&thread, "b", RequestResolution::Cancelled)
        .await
        .unwrap();
    assert_eq!(session.sent.lock().unwrap().len(), 1);
    assert_eq!(status(&thread), ThreadStatus::Running);
}

fn command(id: &str, status: ToolStatus, output: &str) -> SessionEvent {
    SessionEvent::Item(ItemDraft {
        id: id.into(),
        ts: None,
        turn_id: Some("t1".into()),
        kind: ItemKind::ToolCall(ToolCall {
            call_id: id.into(),
            name: None,
            kind: ToolKind::Execute,
            title: "build".into(),
            status,
            input: None,
            output: None,
            content: vec![ToolContent::Terminal {
                command: None,
                cwd: None,
                output: output.into(),
                exit_code: None,
            }],
            locations: Vec::new(),
            child_thread_ids: Vec::new(),
        }),
    })
}

/// The status and output length of each update sent for a command, in order.
fn command_updates(thread: &Thread, id: &str) -> Vec<(ToolStatus, usize)> {
    let state = thread.state.lock().unwrap();
    state
        .events
        .iter()
        .filter_map(|event| match &**event {
            ServerEvent::Thread {
                event: ThreadEvent::ItemUpdated { item },
                ..
            } if item.id == id => match &item.kind {
                ItemKind::ToolCall(tool) => match &tool.content[0] {
                    ToolContent::Terminal { output, .. } => Some((tool.status, output.len())),
                    _ => None,
                },
                _ => None,
            },
            _ => None,
        })
        .collect()
}

#[tokio::test(start_paused = true)]
async fn growing_command_output_is_not_resent_for_every_piece() {
    const LINES: usize = 2000;
    let (_root, _core, thread, _) = asking(&[]);
    let (sink, events) = mpsc::unbounded_channel();
    thread.listen(0, events);
    let mut output = String::new();
    sink.send(command("c", ToolStatus::InProgress, &output))
        .unwrap();
    for _ in 0..LINES {
        output.push_str(&"x".repeat(80));
        sink.send(command("c", ToolStatus::InProgress, &output))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let sent = command_updates(&thread, "c");
    assert!(sent.len() > 20, "the output still moves: {}", sent.len());
    assert!(sent.len() < 60, "sent {} times", sent.len());
    let bytes: usize = sent.iter().map(|(_, bytes)| bytes).sum();
    assert!(bytes < 25 * output.len(), "sent {bytes} bytes");

    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(
        command_updates(&thread, "c").last(),
        Some(&(ToolStatus::InProgress, output.len())),
        "a pause shows everything printed so far"
    );
    let settled = command_updates(&thread, "c").len();
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(command_updates(&thread, "c").len(), settled);
}

#[tokio::test(start_paused = true)]
async fn a_command_that_ends_is_shown_at_once() {
    let (_root, _core, thread, _) = asking(&[]);
    thread.handle(0, command("c", ToolStatus::InProgress, ""));
    thread.handle(0, command("c", ToolStatus::InProgress, "a"));
    thread.handle(0, command("c", ToolStatus::InProgress, "ab"));
    assert!(thread.state.lock().unwrap().held_until().is_some());
    thread.handle(0, command("c", ToolStatus::Completed, "abc"));
    assert_eq!(
        command_updates(&thread, "c"),
        [(ToolStatus::InProgress, 1), (ToolStatus::Completed, 3)]
    );
    assert!(thread.state.lock().unwrap().held_until().is_none());
}

#[tokio::test(start_paused = true)]
async fn a_session_that_closes_leaves_no_output_held() {
    let (_root, _core, thread, _) = asking(&[]);
    for output in ["", "a", "ab"] {
        thread.handle(0, command("c", ToolStatus::InProgress, output));
    }
    thread.handle(0, SessionEvent::Closed { error: None });
    assert_eq!(
        command_updates(&thread, "c"),
        [(ToolStatus::InProgress, 1), (ToolStatus::InProgress, 2)]
    );
}

#[tokio::test]
async fn an_open_question_outlives_its_turn_without_keeping_the_thread_busy() {
    let (_root, _core, thread, session) = asking(&["a"]);
    confirm(&thread, 0, "t1", StopReason::EndTurn);
    assert_eq!(status(&thread), ThreadStatus::Idle);
    assert!(!thread.state.lock().unwrap().active());
    assert_eq!(resolution(&thread, "a"), None);
    assert!(thread.state.lock().unwrap().summary.open_question);
    let mut listed = new_summary("codex", "c1", "c1".into(), None);
    thread.live_overlay_into(&mut listed);
    assert!(listed.open_question);

    session.refuse.store(true, Ordering::Relaxed);
    let answer = answered(&[("0", "main")]);
    assert!(reply(&thread, "a", answer.clone()).await.is_err());
    assert_eq!(
        resolution(&thread, "a"),
        None,
        "a failed answer can be retried"
    );
    session.refuse.store(false, Ordering::Relaxed);
    assert!(thread.state.lock().unwrap().summary.open_question);
    reply(&thread, "a", answer.clone()).await.unwrap();
    assert_eq!(resolution(&thread, "a"), Some(answer));
    assert!(!thread.state.lock().unwrap().summary.open_question);
}

#[tokio::test]
async fn unused_threads_leave_memory_once_idle() {
    let (_root, core, asked, _session) = asking(&["a"]);
    core.sessions.insert(asked);
    let summary = new_summary("codex", "c2", "c2".into(), None);
    let unused = Arc::new(Thread::new(&core, Timeline::new(summary)));
    let used = core.sessions.insert(unused);
    let known = || core.sessions.get("codex:c2").is_some();
    core.sessions.maintenance(Some(Duration::ZERO)).await;
    assert!(known(), "someone still has it open");
    drop(used);
    core.sessions
        .maintenance(Some(Duration::from_secs(1800)))
        .await;
    assert!(known());
    core.sessions.maintenance(None).await;
    assert!(known(), "idle release is off");
    core.sessions.maintenance(Some(Duration::ZERO)).await;
    assert!(!known());
    assert!(core.sessions.get("codex:c1").is_some(), "it has a question");
}

#[tokio::test]
async fn an_archived_thread_releases_its_agent_once_the_turn_ends() {
    let (_root, core, thread, _session) = asking(&[]);
    let live = || thread.state.lock().unwrap().summary.live;
    let idle = Some(Duration::from_secs(1800));
    core.home
        .change_state(|state| {
            state.threads.entry("codex:c1".into()).or_default().archived = Some(true)
        })
        .unwrap();
    thread.maintain(idle).await;
    assert!(live(), "a running turn goes on");
    confirm(&thread, 0, "t1", StopReason::EndTurn);
    core.home
        .change_state(|state| state.threads.get_mut("codex:c1").unwrap().archived = None)
        .unwrap();
    thread.maintain(idle).await;
    assert!(live(), "an open thread keeps its agent warm");
    core.home
        .change_state(|state| state.threads.get_mut("codex:c1").unwrap().archived = Some(true))
        .unwrap();
    thread.maintain(idle).await;
    assert!(!live());
}

#[tokio::test]
async fn an_open_question_keeps_an_idle_thread_active_after_its_session_is_released() {
    let (_root, core, thread, _session) = asking(&["a"]);
    core.sessions.insert(thread.clone());
    confirm(&thread, 0, "t1", StopReason::EndTurn);
    thread.release(Release::Idle(Duration::ZERO)).await.unwrap();
    assert!(!thread.state.lock().unwrap().summary.live);
    let active = core.active_threads().unwrap().threads;
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].status, ThreadStatus::Idle);
    assert!(active[0].open_question);

    reply(&thread, "a", RequestResolution::Cancelled)
        .await
        .unwrap();
    assert!(core.active_threads().unwrap().threads.is_empty());
}

#[tokio::test]
async fn a_typed_message_settles_open_questions() {
    let (_root, _core, thread, session) = asking(&["a", "b"]);
    let content = vec![ContentBlock::Text { text: "go".into() }];
    thread
        .send(content, None, SendGate::default())
        .await
        .unwrap();
    assert_eq!(*session.sent.lock().unwrap(), ["go"]);
    for id in ["a", "b"] {
        assert_eq!(resolution(&thread, id), Some(answered(&[])));
    }
    assert_eq!(status(&thread), ThreadStatus::Running);
}

#[tokio::test]
async fn a_delegated_result_leaves_questions_open() {
    let (_root, _core, thread, session) = asking(&["a"]);
    let text = "Result from helper".to_owned();
    thread
        .send_result(vec![ContentBlock::Text { text }])
        .await
        .unwrap();
    assert_eq!(*session.sent.lock().unwrap(), ["Result from helper"]);
    assert_eq!(resolution(&thread, "a"), None);
}

#[tokio::test]
async fn an_archived_thread_takes_messages_only_once_it_is_restored() {
    let (_root, core, thread, session) = asking(&["a"]);
    let archive = |archived| {
        core.home
            .change_state(|state| {
                state.threads.entry("codex:c1".into()).or_default().archived = Some(archived);
            })
            .unwrap();
    };
    let content = |text: &str| vec![ContentBlock::Text { text: text.into() }];
    archive(true);
    assert!(thread
        .send(content("go"), None, SendGate::default())
        .await
        .is_err());
    assert!(thread.send_result(content("result")).await.is_err());
    assert!(
        reply(&thread, "a", answered(&[("0", "main"), ("1", "yes")]))
            .await
            .is_err()
    );
    queue(&thread, &["queued"]);
    confirm(&thread, 0, "t1", StopReason::EndTurn);
    thread.send_queued().await;
    assert!(session.sent.lock().unwrap().is_empty());
    assert!(thread.has_queued());
    assert!(core.overlay(thread.summary()).archived);

    archive(false);
    thread
        .send(content("go"), None, SendGate::default())
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while session.sent.lock().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "nothing was sent");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(session.sent.lock().unwrap()[0], "queued");
}

/// Queues messages behind the running turn, as for an agent that takes none meanwhile.
fn queue(thread: &Thread, texts: &[&str]) {
    let mut state = thread.state.lock().unwrap();
    for text in texts {
        state.queue_seq += 1;
        let id = format!("q:{}", state.queue_seq);
        state.queue.push_back(QueuedMessage {
            id,
            content: vec![ContentBlock::Text {
                text: (*text).into(),
            }],
        });
    }
}

fn queued(thread: &Thread) -> Vec<String> {
    thread
        .snapshot(None, false)
        .queue
        .into_iter()
        .map(|message| match message.content.into_iter().next() {
            Some(ContentBlock::Text { text }) => text,
            other => panic!("expected text, got {other:?}"),
        })
        .collect()
}

async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn a_queue_outlives_the_session_and_goes_out_after_the_next_message() {
    let (_root, core, thread, session) = asking(&[]);
    core.sessions.insert(thread.clone());
    queue(&thread, &["first", "second"]);
    thread.handle(
        0,
        SessionEvent::Closed {
            error: Some("crashed".into()),
        },
    );
    assert_eq!(status(&thread), ThreadStatus::Error);
    assert_eq!(queued(&thread), ["first", "second"]);
    assert!(!core.sessions.settled(), "an update must not drop them");

    {
        let mut state = thread.state.lock().unwrap();
        state.session = Some(session.clone());
        let generation = state.generation;
        *session.thread.lock().unwrap() = Some((Arc::downgrade(&thread), generation));
    }
    assert!(!thread.ready_to_send(), "resuming alone sends nothing");
    thread.send_queued().await;
    assert!(session.sent.lock().unwrap().is_empty());

    let content = vec![ContentBlock::Text {
        text: "third".into(),
    }];
    thread
        .send(content, None, SendGate::default())
        .await
        .unwrap();
    settle().await;
    assert_eq!(*session.sent.lock().unwrap(), ["first"]);
    assert_eq!(queued(&thread), ["second", "third"]);
    for _ in 0..2 {
        thread.state.lock().unwrap().status = ThreadStatus::Idle;
        assert!(thread.ready_to_send());
        thread.send_queued().await;
    }
    assert_eq!(*session.sent.lock().unwrap(), ["first", "second", "third"]);
    assert!(queued(&thread).is_empty());
}

#[tokio::test]
async fn a_refused_queued_message_stays_queued_with_those_behind_it() {
    let (_root, _core, thread, session) = asking(&[]);
    queue(&thread, &["first", "second"]);
    thread.state.lock().unwrap().status = ThreadStatus::Idle;
    session.refuse.store(true, Ordering::Relaxed);
    thread.send_queued().await;
    assert_eq!(status(&thread), ThreadStatus::Error);
    assert_eq!(queued(&thread), ["first", "second"]);
    assert!(!thread.ready_to_send(), "it is not retried by itself");

    assert!(thread.cancel_queued("q:1").is_some());
    thread.release(Release::Idle(Duration::ZERO)).await.unwrap();
    assert!(!thread.state.lock().unwrap().summary.live);
    assert_eq!(queued(&thread), ["second"]);
}

#[test]
fn one_question_is_answered_without_repeating_it() {
    let question: Question = serde_json::from_value(serde_json::json!({
        "id": "0", "text": "Which branch?", "choices": [], "multiSelect": false,
        "allowFreeText": true
    }))
    .unwrap();
    let answers = BTreeMap::from([("0".to_owned(), vec![" main ".to_owned()])]);
    assert_eq!(answer_text(&[question], &answers).unwrap(), "main");
}

fn remembered(core: &Core) -> Vec<String> {
    let options = core.store.thread_options("antigravity:c1").unwrap();
    options
        .unwrap_or_default()
        .into_iter()
        .map(|option| option.id)
        .collect()
}

fn confirm(thread: &Arc<Thread>, generation: u64, turn: &str, stop_reason: StopReason) {
    let end = ItemDraft::turn_end(turn, stop_reason, None, None, None);
    let end_item_id = end.id.clone();
    thread.handle(generation, SessionEvent::Item(end));
    thread.handle(generation, SessionEvent::TurnConfirmed { end_item_id });
}

#[tokio::test]
async fn listing_decides_resumability_only_while_no_session_is_attached() {
    let (_root, core) = test_core();
    let mut listed = new_summary("antigravity", "c1", "c1".into(), None);
    listed.resumable = false;
    let thread = Thread::new(&core, Timeline::new(listed.clone()));
    listed.resumable = true;
    thread.apply_listing(&listed);
    assert!(thread.state.lock().unwrap().summary.resumable);
    listed.resumable = false;
    thread.apply_listing(&listed);
    assert!(!thread.state.lock().unwrap().summary.resumable);

    let (live, _) = attached(&core);
    live.apply_listing(&listed);
    assert!(live.state.lock().unwrap().summary.resumable);
}

#[tokio::test]
async fn fewer_options_are_remembered_only_after_a_confirmed_turn() {
    let (_root, core) = test_core();
    let all = ["model", "thought_level", "mode"];
    let full = options(&all, "pro");
    core.store
        .set_thread_options("antigravity:c1", &full)
        .unwrap();

    // The same options with other values are remembered at once.
    let (thread, generation) = attached(&core);
    let switched = options(&all, "flash");
    thread.handle(generation, SessionEvent::Options(switched.clone()));
    assert_eq!(
        core.store.thread_options("antigravity:c1").unwrap(),
        Some(switched.clone())
    );

    // Fewer options are shown but not remembered. Neither a turn end the agent did not confirm
    // (an ACP load can produce one) nor a failed turn it confirms counts. Later reports are
    // compared with what the thread showed before the first partial list, even if the cache
    // changed in the meantime. When the session ends the thread shows and remembers that again.
    let partial = options(&["mode"], "");
    thread.handle(generation, SessionEvent::Options(partial.clone()));
    assert_eq!(thread.state.lock().unwrap().options, partial);
    thread.handle(
        generation,
        SessionEvent::Item(ItemDraft::turn_end(
            "t1",
            StopReason::EndTurn,
            None,
            None,
            None,
        )),
    );
    confirm(&thread, generation, "t0", StopReason::Error);
    confirm(&thread, generation, "t0b", StopReason::Cancelled);
    assert_eq!(remembered(&core), all);
    core.store
        .set_thread_options("antigravity:c1", &partial)
        .unwrap();
    thread.handle(
        generation,
        SessionEvent::Options(options(&["thought_level", "mode"], "")),
    );
    assert_eq!(remembered(&core), ["mode"]);
    thread.handle(generation, SessionEvent::Closed { error: None });
    {
        let state = thread.state.lock().unwrap();
        assert_eq!(state.options, switched);
        assert!(!state.options_dirty && state.options_before.is_none());
    }
    assert!(thread.options_reported());
    assert_eq!(remembered(&core), all);

    // A turn the agent confirms after them makes them the thread's options.
    let (thread, generation) = attached(&core);
    thread.handle(generation, SessionEvent::Options(partial.clone()));
    assert_eq!(remembered(&core), all);
    confirm(&thread, generation, "t2", StopReason::EndTurn);
    assert_eq!(remembered(&core), ["mode"]);

    // A confirmation covers only the options it was shown with.
    thread.handle(generation, SessionEvent::Options(full.clone()));
    assert_eq!(remembered(&core), all);
    thread.handle(
        generation,
        SessionEvent::Options(options(&["thought_level", "mode"], "")),
    );
    assert_eq!(remembered(&core), all);

    // Models show that the agent has its backend, so the options missing next to them are gone.
    thread.handle(
        generation,
        SessionEvent::Options(options(&["model", "mode"], "pro")),
    );
    assert_eq!(remembered(&core), ["model", "mode"]);
}

#[tokio::test]
async fn vouched_options_may_offer_fewer() {
    let (_root, core) = test_core();
    core.store
        .set_thread_options(
            "antigravity:c1",
            &options(&["model", "thought_level", "mode"], "pro"),
        )
        .unwrap();
    let (thread, generation) = attached(&core);
    let switched = options(&["model", "mode"], "flash");
    thread.state.lock().unwrap().vouched_options = Some((generation, switched.clone()));
    thread.handle(generation, SessionEvent::Options(options(&["mode"], "")));
    assert_eq!(remembered(&core), ["model", "thought_level", "mode"]);
    thread.handle(generation, SessionEvent::Options(switched));
    assert_eq!(remembered(&core), ["model", "mode"]);
}

#[tokio::test]
async fn a_vouch_still_counts_when_the_session_ends_before_it_is_written() {
    let (_root, core) = test_core();
    core.store
        .set_thread_options("antigravity:c1", &options(&["model", "mode"], "pro"))
        .unwrap();
    let (thread, generation) = attached(&core);
    let partial = options(&["mode"], "");
    thread.handle(generation, SessionEvent::Options(partial.clone()));
    thread.state.lock().unwrap().vouch_confirmed(generation);
    thread.handle(generation, SessionEvent::Closed { error: None });
    assert_eq!(thread.state.lock().unwrap().options, partial);
    assert_eq!(remembered(&core), ["mode"]);
}

#[tokio::test]
async fn releasing_shows_earlier_options_before_the_agent_detaches() {
    let (_root, core) = test_core();
    let full = options(&["model", "mode"], "pro");
    core.store
        .set_thread_options("antigravity:c1", &full)
        .unwrap();
    let (thread, generation) = attached_to(&core, Quiet { stuck: true });
    thread.handle(generation, SessionEvent::Options(options(&["mode"], "")));
    let release = thread.release(Release::Detach { force: false });
    assert!(tokio::time::timeout(Duration::from_millis(50), release)
        .await
        .is_err());
    assert_eq!(thread.state.lock().unwrap().options, full);
    assert_eq!(remembered(&core), ["model", "mode"]);
}

#[tokio::test]
async fn starting_options_are_cached_unless_the_session_offered_more_since() {
    let (_root, core) = test_core();
    let cached = |key: &str| {
        core.home
            .read_state(|state| state.options.get(key).map(|cached| cached.options.len()))
    };
    let started = |ids: &[&str]| AgentOptionsResult {
        options: options(ids, "pro"),
        commands: Vec::new(),
        needs_session: false,
    };

    let (thread, generation) = attached(&core);
    thread.state.lock().unwrap().initial_options = Some(("a".into(), started(&["mode"])));
    thread.handle(
        generation,
        SessionEvent::Options(options(&["model", "mode"], "pro")),
    );
    confirm(&thread, generation, "t1", StopReason::EndTurn);
    assert_eq!(cached("a"), None);

    let (thread, generation) = attached(&core);
    thread.state.lock().unwrap().initial_options = Some(("b".into(), started(&["mode"])));
    thread.handle(generation, SessionEvent::Options(options(&["mode"], "")));
    confirm(&thread, generation, "t1", StopReason::EndTurn);
    assert_eq!(cached("b"), Some(1));
}

#[tokio::test]
async fn saved_choices_are_forgotten_only_when_a_confirmed_session_lacks_them() {
    let (_root, core) = test_core();
    let saved = |id: &str| {
        core.home.read_state(|state| {
            state
                .threads
                .get("antigravity:c1")
                .and_then(|overlay| overlay.options.get(id).cloned())
        })
    };
    for (id, value) in [
        ("model", "pro"),
        ("thought_level", "high"),
        ("effort", "max"),
    ] {
        Thread::save_option(&core, "antigravity:c1", id, value).unwrap();
    }
    let (thread, generation) = attached(&core);
    thread.handle(
        generation,
        SessionEvent::Options(options(&["model", "mode"], "flash")),
    );
    thread.state.lock().unwrap().unapplied_choices = vec![
        ("model".into(), "pro".into()),
        ("thought_level".into(), "low".into()),
        ("effort".into(), "max".into()),
    ];
    thread.remember_options(&core);
    assert_eq!(saved("effort").as_deref(), Some("max"));

    confirm(&thread, generation, "t1", StopReason::EndTurn);
    assert_eq!(saved("model").as_deref(), Some("pro"));
    assert_eq!(saved("thought_level").as_deref(), Some("high"));
    assert_eq!(saved("effort"), None);
}

#[tokio::test]
async fn a_choice_saved_again_before_a_confirmation_is_written_stays() {
    let (_root, core) = test_core();
    Thread::save_option(&core, "antigravity:c1", "model", "pro").unwrap();
    let (thread, generation) = attached(&core);
    thread.handle(generation, SessionEvent::Options(options(&["mode"], "")));
    let initial = {
        let mut state = thread.state.lock().unwrap();
        state.unapplied_choices = vec![("model".into(), "pro".into())];
        state.vouch_confirmed(generation)
    };
    {
        let _write = thread.options_write.lock().unwrap();
        Thread::save_option(&core, "antigravity:c1", "model", "pro").unwrap();
        thread
            .state
            .lock()
            .unwrap()
            .unapplied_choices
            .retain(|(id, _)| id != "model");
    }
    thread.turn_confirmed(&core, generation, initial);
    let saved = core.home.read_state(|state| {
        state
            .threads
            .get("antigravity:c1")
            .and_then(|overlay| overlay.options.get("model").cloned())
    });
    assert_eq!(saved.as_deref(), Some("pro"));
}

#[tokio::test]
async fn a_confirmed_list_is_what_later_reports_are_compared_with() {
    let (_root, core) = test_core();
    let all = ["model", "thought_level", "mode"];
    core.store
        .set_thread_options("antigravity:c1", &options(&all, "pro"))
        .unwrap();
    let (thread, generation) = attached(&core);
    let two = options(&["thought_level", "mode"], "");
    thread.handle(generation, SessionEvent::Options(two.clone()));
    assert_eq!(remembered(&core), all);
    let _ = thread.state.lock().unwrap().vouch_confirmed(generation);
    let mut changed = two;
    changed[1].current_value = "flash".into();
    thread.handle(generation, SessionEvent::Options(changed.clone()));
    assert_eq!(
        core.store.thread_options("antigravity:c1").unwrap(),
        Some(changed)
    );
}

#[tokio::test]
async fn earlier_options_shown_again_keep_what_the_session_showed() {
    let (_root, core) = test_core();
    let full = options(&["model", "thought_level", "mode"], "pro");
    core.store
        .set_thread_options("antigravity:c1", &full)
        .unwrap();
    let shown = |thread: &Thread| thread.state.lock().unwrap().options.clone();

    // The pickers the session showed stay as it reported them; the others come back.
    let (thread, generation) = attached(&core);
    let mut partial = options(&["mode"], "");
    partial[0].current_value = "flash".into();
    partial[0].choices.retain(|choice| choice.value != "pro");
    Thread::save_option(&core, "antigravity:c1", "mode", "flash").unwrap();
    thread.handle(generation, SessionEvent::Options(partial.clone()));
    thread.handle(generation, SessionEvent::Closed { error: None });
    let mut expected = full;
    expected[2] = partial[0].clone();
    assert_eq!(shown(&thread), expected);
    assert_eq!(
        core.store.thread_options("antigravity:c1").unwrap(),
        Some(expected.clone())
    );

    // A saved choice the session refused is not shown as if it applied.
    let (thread, generation) = attached(&core);
    let mut refused = options(&["mode"], "");
    refused[0]
        .choices
        .retain(|choice| choice.value == "default");
    thread.handle(generation, SessionEvent::Options(refused.clone()));
    thread.handle(generation, SessionEvent::Closed { error: None });
    expected[2] = refused[0].clone();
    assert_eq!(shown(&thread), expected);
}

#[tokio::test]
async fn a_changed_catalog_is_remembered_as_reported() {
    let (_root, core) = test_core();
    core.store
        .set_thread_options("antigravity:c1", &options(&["model", "sandbox"], "pro"))
        .unwrap();
    let (thread, generation) = attached(&core);
    thread.handle(
        generation,
        SessionEvent::Options(options(&["model", "permissions"], "pro")),
    );
    assert_eq!(remembered(&core), ["model", "permissions"]);
}

#[tokio::test]
async fn set_option_vouches_when_adapter_emits_same_options_before_returning() {
    struct OptionSession {
        emitted: Mutex<Option<Vec<ConfigOption>>>,
        returned: Vec<ConfigOption>,
        thread: Mutex<Option<std::sync::Weak<Thread>>>,
        generation: u64,
    }
    #[lunee_agent_api::async_trait]
    impl Session for OptionSession {
        fn native_id(&self) -> &str {
            "c1"
        }
        async fn send(&self, _: Vec<ContentBlock>) -> Result<()> {
            Ok(())
        }
        async fn interrupt(&self) -> Result<()> {
            Ok(())
        }
        async fn set_option(&self, _: &str, _: &str) -> Result<Vec<ConfigOption>> {
            if let (Some(emitted), Some(thread)) = (
                self.emitted.lock().unwrap().take(),
                self.thread
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(std::sync::Weak::upgrade),
            ) {
                thread.handle(self.generation, SessionEvent::Options(emitted));
            }
            Ok(self.returned.clone())
        }
        async fn respond(&self, _: &str, _: RequestResolution) -> Result<()> {
            Ok(())
        }
        async fn detach(&self) {}
        fn wire_log(&self) -> Arc<lunee_agent_api::WireLog> {
            Arc::new(lunee_agent_api::WireLog::new(1024))
        }
    }

    struct DummyAgent;
    #[lunee_agent_api::async_trait]
    impl lunee_agent_api::Agent for DummyAgent {
        fn id(&self) -> &str {
            "antigravity"
        }
        async fn info(&self) -> lunee_proto::AgentInfo {
            unreachable!()
        }
        async fn authenticate(&self, _: &str) -> Result<lunee_proto::rpc::AuthenticateResult> {
            unreachable!()
        }
        async fn options(
            &self,
            _: Option<&Path>,
            _: &BTreeMap<String, String>,
        ) -> Result<lunee_agent_api::AgentOptions> {
            unreachable!()
        }
        async fn list(&self, _: Option<String>) -> Result<lunee_agent_api::SessionPage> {
            unreachable!()
        }
        async fn read(&self, _: &str, _: Option<&Path>) -> Result<lunee_agent_api::Transcript> {
            unreachable!()
        }
        async fn start(
            &self,
            _: lunee_agent_api::StartRequest,
            _: lunee_agent_api::EventSink,
        ) -> Result<Arc<dyn Session>> {
            unreachable!()
        }
        async fn attach(
            &self,
            _: &str,
            _: Option<&Path>,
            _: lunee_agent_api::EventSink,
        ) -> Result<Arc<dyn Session>> {
            unreachable!()
        }
        async fn shutdown(&self) {}
    }

    let root = tempfile::tempdir().unwrap();
    let home = crate::home::Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let registry =
        crate::registry::Registry::new([Arc::new(DummyAgent) as Arc<dyn lunee_agent_api::Agent>])
            .unwrap();
    let core = Core::new(home, registry);
    core.store
        .set_thread_options(
            "antigravity:c1",
            &options(&["model", "thought_level", "mode"], "pro"),
        )
        .unwrap();

    // Case 1: Adapter emits the exact same reduced option list before set_option returns.
    let switched = options(&["model", "mode"], "flash");
    let session = Arc::new(OptionSession {
        emitted: Mutex::new(Some(switched.clone())),
        returned: switched.clone(),
        thread: Mutex::new(None),
        generation: 0,
    });
    let mut state = Timeline::new(new_summary("antigravity", "c1", "c1".into(), None));
    state.session = Some(session.clone());
    state.summary.live = true;
    state.show_options(&options(&["model", "thought_level", "mode"], "pro"));
    let thread = Arc::new(Thread::new(&core, state));
    *session.thread.lock().unwrap() = Some(Arc::downgrade(&thread));
    let result = thread
        .set_option(ThreadSetOptionParams {
            thread_id: "antigravity:c1".into(),
            option_id: "model".into(),
            value: "flash".into(),
            allow_background_release: None,
        })
        .await
        .unwrap();
    assert_eq!(result.options, switched);
    assert_eq!(remembered(&core), ["model", "mode"]);

    // Case 2: A newer concurrent event with different options wins over the stale return value.
    let newer = options(&["model", "mode"], "pro");
    let stale = options(&["model", "mode"], "flash");
    let session2 = Arc::new(OptionSession {
        emitted: Mutex::new(Some(newer.clone())),
        returned: stale,
        thread: Mutex::new(None),
        generation: 0,
    });
    let mut state2 = Timeline::new(new_summary("antigravity", "c1", "c1".into(), None));
    state2.session = Some(session2.clone());
    state2.summary.live = true;
    let thread2 = Arc::new(Thread::new(&core, state2));
    *session2.thread.lock().unwrap() = Some(Arc::downgrade(&thread2));
    let result2 = thread2
        .set_option(ThreadSetOptionParams {
            thread_id: "antigravity:c1".into(),
            option_id: "model".into(),
            value: "flash".into(),
            allow_background_release: None,
        })
        .await
        .unwrap();
    assert_eq!(result2.options, newer);
    assert_eq!(thread2.state.lock().unwrap().options, newer);
}

#[test]
fn acp_replay_alignment_preserves_native_fork_point_and_avoids_duplicate_turn_ends() {
    let mut timeline = Timeline::new(new_summary("kiro", "sess_1", "Kiro".into(), None));
    timeline.item(ItemDraft {
        id: "acp:1:user:1".into(),
        ts: Some(100),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text {
                text: "hello".into(),
            }],
        },
    });
    timeline.item(ItemDraft {
        id: "acp:1:message:2".into(),
        ts: Some(150),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "hi".into(),
            streaming: false,
        },
    });
    // Live turn fell back to the agent message ID, while enriched replay supplies the canonical turn-end ID.
    timeline.item(ItemDraft {
        id: "msg-say-1:end".into(),
        ts: Some(200),
        turn_id: Some("msg-say-1".into()),
        kind: ItemKind::TurnEnd {
            stop_reason: StopReason::EndTurn,
            usage: None,
            duration_ms: Some(100),
            run: TurnRun::default(),
        },
    });

    let drafts = vec![
        ItemDraft {
            id: "acp:0:message:1".into(),
            ts: Some(100),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "hello".into(),
                }],
            },
        },
        ItemDraft {
            id: "acp:0:message:2".into(),
            ts: Some(150),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::AgentMessage {
                text: "hi".into(),
                streaming: false,
            },
        },
        ItemDraft::turn_end(
            "turn-1-end",
            StopReason::EndTurn,
            Some(200),
            Some(100),
            None,
        ),
    ];
    timeline.merge_history(drafts);

    let endings: Vec<_> = timeline
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::TurnEnd { .. }))
        .collect();
    assert_eq!(endings.len(), 1);
    assert_eq!(endings[0].turn_id.as_deref(), Some("turn-1-end"));

    // P0-1: A fallback replay with only a synthetic replay: TurnEnd must not overwrite an
    // existing live native fork point with the synthetic acp: turn ID.
    let synthetic_replay = vec![
        ItemDraft {
            id: "acp:0:message:1".into(),
            ts: Some(100),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "hello".into(),
                }],
            },
        },
        ItemDraft {
            id: "acp:0:message:2".into(),
            ts: Some(150),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::AgentMessage {
                text: "hi".into(),
                streaming: false,
            },
        },
        ItemDraft::turn_end(
            "replay:acp:0:message:1",
            StopReason::EndTurn,
            Some(200),
            Some(100),
            None,
        ),
    ];
    timeline.merge_history(synthetic_replay);
    let endings: Vec<_> = timeline
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::TurnEnd { .. }))
        .collect();
    assert_eq!(endings.len(), 1);
    assert_eq!(endings[0].turn_id.as_deref(), Some("turn-1-end"));
}

#[test]
fn acp_replay_alignment_keeps_final_steered_turn_end_and_preserves_trailing_autonomous_end() {
    let mut timeline = Timeline::new(new_summary("antigravity", "c1", "AGY".into(), None));
    timeline.item(ItemDraft {
        id: "acp:1:user:1".into(),
        ts: Some(100),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text {
                text: "first".into(),
            }],
        },
    });
    timeline.item(ItemDraft {
        id: "message:agent:step-1".into(),
        ts: Some(120),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "working".into(),
            streaming: false,
        },
    });
    timeline.item(ItemDraft {
        id: "acp:1:user:2".into(),
        ts: Some(140),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text {
                text: "steer".into(),
            }],
        },
    });
    timeline.item(ItemDraft {
        id: "message:agent:step-4".into(),
        ts: Some(160),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "final".into(),
            streaming: false,
        },
    });
    timeline.item(ItemDraft::turn_end(
        "step-4",
        StopReason::EndTurn,
        Some(180),
        Some(80),
        None,
    ));

    // Replay split the steered live turn into two replay turns, plus a trailing autonomous TurnEnd.
    let drafts = vec![
        ItemDraft {
            id: "acp:0:message:1".into(),
            ts: Some(100),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "first".into(),
                }],
            },
        },
        ItemDraft {
            id: "message:agent:step-1".into(),
            ts: Some(120),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::AgentMessage {
                text: "working".into(),
                streaming: false,
            },
        },
        ItemDraft::turn_end("step-1", StopReason::EndTurn, None, None, None),
        ItemDraft {
            id: "acp:0:message:2".into(),
            ts: Some(140),
            turn_id: Some("replay:acp:0:message:2".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "steer".into(),
                }],
            },
        },
        ItemDraft {
            id: "message:agent:step-4".into(),
            ts: Some(160),
            turn_id: Some("replay:acp:0:message:2".into()),
            kind: ItemKind::AgentMessage {
                text: "final".into(),
                streaming: false,
            },
        },
        ItemDraft::turn_end("step-4", StopReason::EndTurn, Some(180), Some(80), None),
        ItemDraft::turn_end("step-9", StopReason::EndTurn, Some(300), None, None),
    ];
    timeline.merge_history(drafts);

    let endings: Vec<_> = timeline
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::TurnEnd { .. }))
        .map(|item| item.turn_id.as_deref())
        .collect();
    assert_eq!(endings, [Some("step-4"), Some("step-9")]);
}

#[test]
fn acp_replay_alignment_drops_intermediate_steered_turn_end_without_trailing_end_and_keeps_cancelled_none(
) {
    // Final steered turn in live Kiro session: replay emits an intermediate TurnEnd before
    // the steering message, and omits the final trailing TurnEnd.
    let mut timeline = Timeline::new(new_summary("kiro", "k1", "Kiro".into(), None));
    timeline.item(ItemDraft {
        id: "acp:1:user:1".into(),
        ts: Some(100),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text {
                text: "first".into(),
            }],
        },
    });
    timeline.item(ItemDraft {
        id: "message:agent:msg-1".into(),
        ts: Some(120),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "working".into(),
            streaming: false,
        },
    });
    timeline.item(ItemDraft {
        id: "acp:1:user:2".into(),
        ts: Some(140),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text {
                text: "steer".into(),
            }],
        },
    });
    timeline.item(ItemDraft {
        id: "message:agent:msg-2".into(),
        ts: Some(160),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "final".into(),
            streaming: false,
        },
    });
    timeline.item(ItemDraft::turn_end(
        "turn-1-end",
        StopReason::EndTurn,
        Some(180),
        Some(80),
        None,
    ));

    let replay_without_trailing_end = vec![
        ItemDraft {
            id: "acp:0:message:1".into(),
            ts: Some(100),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "first".into(),
                }],
            },
        },
        ItemDraft {
            id: "message:agent:msg-1".into(),
            ts: Some(120),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::AgentMessage {
                text: "working".into(),
                streaming: false,
            },
        },
        ItemDraft::turn_end("msg-1", StopReason::EndTurn, None, None, None),
        ItemDraft {
            id: "acp:0:message:2".into(),
            ts: Some(140),
            turn_id: Some("replay:acp:0:message:2".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "steer".into(),
                }],
            },
        },
        ItemDraft {
            id: "message:agent:msg-2".into(),
            ts: Some(160),
            turn_id: Some("replay:acp:0:message:2".into()),
            kind: ItemKind::AgentMessage {
                text: "final".into(),
                streaming: false,
            },
        },
    ];
    timeline.merge_history(replay_without_trailing_end);

    let endings: Vec<_> = timeline
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::TurnEnd { .. }))
        .map(|item| item.turn_id.as_deref())
        .collect();
    assert_eq!(endings, [Some("turn-1-end")]);

    // Cancelled live turn with turn_id: None must stay turn_id: None even if replay
    // emits a native fork point (since replay has no stop_reason on non-final turns).
    let mut cancelled = Timeline::new(new_summary("antigravity", "a1", "AGY".into(), None));
    cancelled.item(ItemDraft {
        id: "acp:1:user:1".into(),
        ts: Some(100),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text { text: "go".into() }],
        },
    });
    cancelled.item(ItemDraft {
        id: "message:agent:step-2".into(),
        ts: Some(120),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "partial".into(),
            streaming: false,
        },
    });
    cancelled.item(ItemDraft {
        id: "acp:1:turn:1:end".into(),
        ts: Some(130),
        turn_id: None,
        kind: ItemKind::TurnEnd {
            stop_reason: StopReason::Cancelled,
            usage: None,
            duration_ms: Some(30),
            run: TurnRun::default(),
        },
    });
    cancelled.merge_history(vec![
        ItemDraft {
            id: "acp:0:message:1".into(),
            ts: Some(100),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text { text: "go".into() }],
            },
        },
        ItemDraft {
            id: "message:agent:step-2".into(),
            ts: Some(120),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::AgentMessage {
                text: "partial".into(),
                streaming: false,
            },
        },
        ItemDraft::turn_end("step-2", StopReason::EndTurn, None, None, None),
    ]);
    let end = cancelled
        .items
        .iter()
        .find(|item| matches!(item.kind, ItemKind::TurnEnd { .. }))
        .expect("cancelled turn end");
    assert_eq!(end.turn_id, None);
    assert!(matches!(
        end.kind,
        ItemKind::TurnEnd {
            stop_reason: StopReason::Cancelled,
            ..
        }
    ));
}

#[test]
fn align_acp_replay_deduplicates_matching_reasoning() {
    let mut timeline = Timeline::new(new_summary("omp", "test-replay", "测试".into(), None));
    timeline.item(ItemDraft {
        id: "acp:1:message:1".into(),
        ts: Some(100),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::UserMessage {
            content: vec![ContentBlock::Text {
                text: "测试".into(),
            }],
        },
    });
    timeline.item(ItemDraft {
        id: "acp:1:message:2".into(),
        ts: Some(110),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::Reasoning {
            text: "Just a simple test.".into(),
            streaming: false,
        },
    });
    timeline.item(ItemDraft {
        id: "acp:1:message:3".into(),
        ts: Some(120),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::AgentMessage {
            text: "收到".into(),
            streaming: false,
        },
    });
    timeline.item(ItemDraft {
        id: "acp:1:turn:1:end".into(),
        ts: Some(130),
        turn_id: Some("acp:1:turn:1".into()),
        kind: ItemKind::TurnEnd {
            stop_reason: StopReason::EndTurn,
            usage: None,
            duration_ms: Some(30),
            run: TurnRun::default(),
        },
    });

    timeline.merge_history(vec![
        ItemDraft {
            id: "acp:0:message:1".into(),
            ts: Some(100),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::UserMessage {
                content: vec![ContentBlock::Text {
                    text: "测试".into(),
                }],
            },
        },
        ItemDraft {
            id: "acp:0:message:2".into(),
            ts: Some(110),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::Reasoning {
                text: "\nJust a simple test.".into(),
                streaming: false,
            },
        },
        ItemDraft {
            id: "acp:0:message:3".into(),
            ts: Some(120),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::AgentMessage {
                text: "收到".into(),
                streaming: false,
            },
        },
        ItemDraft {
            id: "acp:0:turn:1:end".into(),
            ts: Some(130),
            turn_id: Some("replay:acp:0:message:1".into()),
            kind: ItemKind::TurnEnd {
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: None,
                run: TurnRun::default(),
            },
        },
    ]);

    assert_eq!(timeline.items.len(), 4);
    let reasonings = timeline
        .items
        .iter()
        .filter(|item| matches!(item.kind, ItemKind::Reasoning { .. }))
        .count();
    assert_eq!(reasonings, 1);
}
