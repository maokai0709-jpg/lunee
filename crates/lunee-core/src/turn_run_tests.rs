use std::{
    collections::BTreeMap,
    future::Future,
    path::Path,
    sync::{
        atomic::{AtomicI64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use lunee_agent_api::{
    Agent, AgentOptions, EventSink, ItemDraft, Result, SendGate, Session, SessionEvent,
    SessionPage, SessionRecord, StartRequest, Transcript, WireLog,
};
use lunee_proto::{
    rpc::{AuthenticateResult, TeamMember, TeamSetup, ThreadSetOptionParams, ThreadStartParams},
    AgentInfo, AuthState, ConfigCategory, ConfigOption, ContentBlock, Item, ItemKind,
    RequestResolution, StopReason, ThreadSource, ThreadStatus, TurnRun,
};
use tokio::time::sleep;

use crate::{home::Home, registry::Registry, sessions::Thread, storage::Index, Core};

const BASE_TS: i64 = 1_800_000_000_000;

#[derive(Clone)]
struct RecordedTurn {
    content: Vec<ContentBlock>,
    answer: String,
    user_ts: Option<i64>,
    end_ts: Option<i64>,
    run: TurnRun,
}

#[derive(Default)]
struct Shared {
    next_id: AtomicUsize,
    clock: AtomicI64,
    sessions: Mutex<BTreeMap<String, Vec<RecordedTurn>>>,
}

impl Shared {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            clock: AtomicI64::new(BASE_TS),
            ..Self::default()
        })
    }

    fn next_session_id(&self, agent_id: &str) -> String {
        let n = self.next_id.fetch_add(1, Ordering::Relaxed);
        format!("{agent_id}-s{n}")
    }

    fn next_end_ts(&self) -> i64 {
        self.clock.fetch_add(100_000, Ordering::Relaxed)
    }
}

fn text(value: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text {
        text: value.to_owned(),
    }]
}

fn option(id: &str, category: ConfigCategory, value: &str) -> ConfigOption {
    ConfigOption {
        id: id.into(),
        name: id.into(),
        description: None,
        category,
        current_value: value.into(),
        choices: Vec::new(),
    }
}

struct FakeSession {
    native_id: String,
    sink: EventSink,
    options: Mutex<Vec<ConfigOption>>,
    shared: Arc<Shared>,
    turn_count: AtomicUsize,
}

impl FakeSession {
    fn emit_turn(&self, content: Vec<ContentBlock>, end_ts: Option<i64>) {
        let index = self.turn_count.fetch_add(1, Ordering::Relaxed);
        let turn_id = format!("{}-t{index}", self.native_id);
        let user_ts = end_ts.map(|ts| ts - 5_000);
        let sink = &self.sink;
        let _ = sink.send(SessionEvent::Item(ItemDraft {
            id: format!("{turn_id}-u"),
            ts: user_ts,
            turn_id: Some(turn_id.clone()),
            kind: ItemKind::UserMessage {
                content: content.clone(),
            },
        }));
        let _ = sink.send(SessionEvent::Status(ThreadStatus::Running));
        let _ = sink.send(SessionEvent::Item(ItemDraft {
            id: format!("{turn_id}-a"),
            ts: end_ts.map(|ts| ts - 1_000),
            turn_id: Some(turn_id.clone()),
            kind: ItemKind::AgentMessage {
                text: "done".into(),
                streaming: false,
            },
        }));
        let end = ItemDraft::turn_end(&turn_id, StopReason::EndTurn, end_ts, Some(4_000), None);
        let end_item_id = end.id.clone();
        let _ = sink.send(SessionEvent::Item(end));
        let _ = sink.send(SessionEvent::Status(ThreadStatus::Idle));
        let _ = sink.send(SessionEvent::TurnConfirmed { end_item_id });

        let mut sessions = self.shared.sessions.lock().unwrap();
        let turns = sessions.entry(self.native_id.clone()).or_default();
        turns.push(RecordedTurn {
            content,
            answer: "done".into(),
            user_ts,
            end_ts,
            run: TurnRun::default(),
        });
    }
}

#[lunee_agent_api::async_trait]
impl Session for FakeSession {
    fn native_id(&self) -> &str {
        &self.native_id
    }

    fn current_options(&self) -> Option<Vec<ConfigOption>> {
        Some(self.options.lock().unwrap().clone())
    }

    async fn send(&self, content: Vec<ContentBlock>) -> Result<()> {
        let ts = Some(self.shared.next_end_ts());
        self.emit_turn(content, ts);
        Ok(())
    }

    async fn interrupt(&self) -> Result<()> {
        Ok(())
    }

    async fn set_option(&self, option_id: &str, value: &str) -> Result<Vec<ConfigOption>> {
        let mut options = self.options.lock().unwrap();
        for entry in options.iter_mut() {
            if entry.id == option_id {
                entry.current_value = value.to_owned();
            }
        }
        Ok(options.clone())
    }

    async fn respond(&self, _: &str, _: RequestResolution) -> Result<()> {
        Ok(())
    }

    async fn detach(&self) {}

    fn wire_log(&self) -> Arc<WireLog> {
        Arc::new(WireLog::new(4096))
    }
}

struct FakeAgent {
    id: &'static str,
    model: &'static str,
    effort: &'static str,
    shared: Arc<Shared>,
}

impl FakeAgent {
    fn info_value(&self) -> AgentInfo {
        let mut info = crate::registry::disabled_info(self.id);
        info.installed = true;
        info.auth.state = AuthState::Ok;
        info.capabilities.resume = true;
        info
    }

    fn session_options(&self, chosen: &BTreeMap<String, String>) -> Vec<ConfigOption> {
        let model = chosen
            .get("model")
            .cloned()
            .unwrap_or_else(|| self.model.to_owned());
        let effort = chosen
            .get("effort")
            .cloned()
            .unwrap_or_else(|| self.effort.to_owned());
        vec![
            option("model", ConfigCategory::Model, &model),
            option("effort", ConfigCategory::ThoughtLevel, &effort),
        ]
    }
}

#[lunee_agent_api::async_trait]
impl Agent for FakeAgent {
    fn id(&self) -> &str {
        self.id
    }

    fn snapshot(&self) -> Option<AgentInfo> {
        Some(self.info_value())
    }

    async fn info(&self) -> AgentInfo {
        self.info_value()
    }

    async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
        unreachable!()
    }

    async fn options(
        &self,
        _: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        Ok(AgentOptions {
            options: self.session_options(selected),
            commands: Vec::new(),
        })
    }

    async fn list(&self, _: Option<String>) -> Result<SessionPage> {
        let prefix = format!("{}-", self.id);
        let sessions = self.shared.sessions.lock().unwrap();
        let rows = sessions
            .keys()
            .filter(|native_id| native_id.starts_with(&prefix))
            .map(|native_id| SessionRecord {
                native_id: native_id.clone(),
                title: native_id.clone(),
                preview: None,
                cwd: None,
                created_at: Some(BASE_TS),
                updated_at: BASE_TS,
                source: ThreadSource::Lunee,
                origin: None,
                model: None,
                resumable: true,
                parent_native_id: None,
                internal: false,
            })
            .collect();
        Ok(SessionPage {
            sessions: rows,
            next_cursor: None,
            incomplete: false,
        })
    }

    async fn read(&self, native_id: &str, _: Option<&Path>) -> Result<Transcript> {
        let sessions = self.shared.sessions.lock().unwrap();
        let mut items = Vec::new();
        for (index, turn) in sessions
            .get(native_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .enumerate()
        {
            let turn_id = format!("{native_id}-t{index}");
            items.push(ItemDraft {
                id: format!("{turn_id}-u"),
                ts: turn.user_ts,
                turn_id: Some(turn_id.clone()),
                kind: ItemKind::UserMessage {
                    content: turn.content,
                },
            });
            items.push(ItemDraft {
                id: format!("{turn_id}-a"),
                ts: turn.end_ts.map(|ts| ts - 1_000),
                turn_id: Some(turn_id.clone()),
                kind: ItemKind::AgentMessage {
                    text: turn.answer,
                    streaming: false,
                },
            });
            items.push(
                ItemDraft::turn_end(
                    &turn_id,
                    StopReason::EndTurn,
                    turn.end_ts,
                    Some(4_000),
                    None,
                )
                .with_run(turn.run),
            );
        }
        Ok(Transcript {
            items,
            ..Default::default()
        })
    }

    async fn start(&self, req: StartRequest, sink: EventSink) -> Result<Arc<dyn Session>> {
        let native_id = self.shared.next_session_id(self.id);
        let options = self.session_options(&req.options);
        self.shared
            .sessions
            .lock()
            .unwrap()
            .entry(native_id.clone())
            .or_default();
        let session = Arc::new(FakeSession {
            native_id,
            sink,
            options: Mutex::new(options),
            shared: self.shared.clone(),
            turn_count: AtomicUsize::new(0),
        });
        session.emit_turn(req.content, Some(self.shared.next_end_ts()));
        Ok(session)
    }

    async fn attach(
        &self,
        native_id: &str,
        _: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let turns = self
            .shared
            .sessions
            .lock()
            .unwrap()
            .get(native_id)
            .map_or(0, Vec::len);
        Ok(Arc::new(FakeSession {
            native_id: native_id.to_owned(),
            sink,
            options: Mutex::new(self.session_options(&BTreeMap::new())),
            shared: self.shared.clone(),
            turn_count: AtomicUsize::new(turns),
        }))
    }

    async fn shutdown(&self) {}
}

fn enable(home: &Home, ids: &[&str]) {
    let agents: serde_json::Map<String, serde_json::Value> = ids
        .iter()
        .map(|id| ((*id).to_owned(), serde_json::json!({"enabled": true})))
        .collect();
    home.update_settings(serde_json::json!({"agents": agents}), |_, _| Ok(()))
        .unwrap();
}

async fn open_core(root: &Path, agents: Vec<Arc<FakeAgent>>) -> Arc<Core> {
    let home = Home::open(root.join(".lunee"), root.to_path_buf()).unwrap();
    enable(&home, &agents.iter().map(|a| a.id).collect::<Vec<_>>());
    let registry = Registry::new(
        agents
            .into_iter()
            .map(|agent| agent as Arc<dyn Agent>)
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let core = Core::new(home, registry);
    core.agents(true).await;
    core
}

async fn wait_for<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if check().await {
            return;
        }
        sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

fn turn_models(items: &[Item]) -> Vec<(Option<String>, Option<String>)> {
    items
        .iter()
        .filter_map(|item| match &item.kind {
            ItemKind::TurnEnd { run, .. } => Some((run.model.clone(), run.effort.clone())),
            _ => None,
        })
        .collect()
}

async fn start_fake_thread(core: &Arc<Core>, agent_id: &str, cwd: &Path) -> (String, Arc<Thread>) {
    let (summary, thread) = core
        .start_with(
            ThreadStartParams {
                agent_id: agent_id.into(),
                cwd: cwd.to_string_lossy().into_owned(),
                content: text("first prompt"),
                options: BTreeMap::new(),
                client_message_id: None,
                recover_only: None,
            },
            SendGate::default(),
            false,
        )
        .await
        .unwrap();
    (summary.id, thread)
}

fn indexed(core: &Core, id: &str) -> bool {
    core.store.get(id).unwrap().is_some()
}

#[tokio::test]
async fn turn_model_and_effort_survive_core_restart() {
    let root = tempfile::tempdir().unwrap();
    let shared = Shared::new();
    let agent = Arc::new(FakeAgent {
        id: "fake",
        model: "alpha",
        effort: "low",
        shared: shared.clone(),
    });
    let core = open_core(root.path(), vec![agent]).await;
    let (id, thread) = start_fake_thread(&core, "fake", root.path()).await;
    wait_for("first turn run", || async {
        core.store.turn_runs(&id).unwrap().len() == 1
            && thread.summary().status == ThreadStatus::Idle
    })
    .await;
    core.refresh_history().await;
    assert!(indexed(&core, &id));

    core.shutdown().await;
    drop(thread);
    drop(core);

    // Different current defaults prove the replayed values come from turn_runs, not live options.
    let agent = Arc::new(FakeAgent {
        id: "fake",
        model: "beta",
        effort: "high",
        shared,
    });
    let core = open_core(root.path(), vec![agent]).await;
    let opened = core.open_thread(&id, None).await.unwrap();
    assert_eq!(
        turn_models(&opened.items),
        vec![(Some("alpha".into()), Some("low".into()))]
    );
    core.shutdown().await;
}

#[tokio::test]
async fn model_switches_keep_each_turns_own_model_and_effort() {
    let root = tempfile::tempdir().unwrap();
    let shared = Shared::new();
    let agent = Arc::new(FakeAgent {
        id: "fake",
        model: "alpha",
        effort: "low",
        shared: shared.clone(),
    });
    let core = open_core(root.path(), vec![agent]).await;
    let (id, thread) = start_fake_thread(&core, "fake", root.path()).await;
    wait_for("first turn run", || async {
        core.store.turn_runs(&id).unwrap().len() == 1
            && thread.summary().status == ThreadStatus::Idle
    })
    .await;

    for (option_id, value) in [("model", "beta"), ("effort", "high")] {
        thread
            .set_option(ThreadSetOptionParams {
                thread_id: id.clone(),
                option_id: option_id.into(),
                value: value.into(),
                allow_background_release: None,
            })
            .await
            .unwrap();
    }
    thread
        .send(text("second prompt"), None, SendGate::default())
        .await
        .unwrap();
    wait_for("second turn run", || async {
        core.store.turn_runs(&id).unwrap().len() == 2
            && thread.summary().status == ThreadStatus::Idle
    })
    .await;

    core.refresh_history().await;
    assert!(indexed(&core, &id));
    core.shutdown().await;
    drop(thread);
    drop(core);

    let agent2 = Arc::new(FakeAgent {
        id: "fake",
        model: "other",
        effort: "other",
        shared,
    });
    let core = open_core(root.path(), vec![agent2]).await;
    let opened = core.open_thread(&id, None).await.unwrap();
    assert_eq!(
        turn_models(&opened.items),
        vec![
            (Some("alpha".into()), Some("low".into())),
            (Some("beta".into()), Some("high".into())),
        ]
    );
    core.shutdown().await;
}

#[tokio::test]
async fn agent_recorded_fields_win_and_only_blanks_are_filled() {
    let root = tempfile::tempdir().unwrap();
    let shared = Shared::new();
    let ts = BASE_TS;
    shared.sessions.lock().unwrap().insert(
        "manual-1".into(),
        vec![RecordedTurn {
            content: text("hi"),
            answer: "hello".into(),
            user_ts: Some(ts - 5_000),
            end_ts: Some(ts),
            run: TurnRun {
                model: Some("native-model".into()),
                effort: None,
                thinking_ms: Some(12),
            },
        }],
    );
    let agent = Arc::new(FakeAgent {
        id: "fake",
        model: "unused",
        effort: "unused",
        shared,
    });
    let core = open_core(root.path(), vec![agent]).await;
    core.store
        .set_turn_run(
            "fake:manual-1",
            ts,
            &TurnRun {
                model: Some("remembered-model".into()),
                effort: Some("remembered-effort".into()),
                thinking_ms: None,
            },
        )
        .unwrap();

    let opened = core.open_thread("fake:manual-1", None).await.unwrap();
    let ItemKind::TurnEnd { run, .. } = &opened.items.last().unwrap().kind else {
        panic!("expected a TurnEnd item");
    };
    assert_eq!(run.model.as_deref(), Some("native-model"));
    assert_eq!(run.effort.as_deref(), Some("remembered-effort"));
    assert_eq!(run.thinking_ms, Some(12));
    core.shutdown().await;
}

#[tokio::test]
async fn turns_beyond_30_seconds_without_time_or_reusing_a_record_stay_blank() {
    let root = tempfile::tempdir().unwrap();
    let shared = Shared::new();
    let ts = BASE_TS;
    let turns = |cases: Vec<Option<i64>>| {
        cases
            .into_iter()
            .map(|end_ts| RecordedTurn {
                content: text("hi"),
                answer: "a".into(),
                user_ts: end_ts.map(|t| t - 1_000),
                end_ts,
                run: TurnRun::default(),
            })
            .collect::<Vec<_>>()
    };
    {
        let mut sessions = shared.sessions.lock().unwrap();
        sessions.insert("edge-ok".into(), turns(vec![Some(ts + 30_000)]));
        sessions.insert("too-late".into(), turns(vec![Some(ts + 30_001)]));
        sessions.insert("too-early".into(), turns(vec![Some(ts - 30_001)]));
        sessions.insert("no-time".into(), turns(vec![None]));
        sessions.insert("single-use".into(), turns(vec![Some(ts), Some(ts)]));
        sessions.insert("nearest".into(), turns(vec![Some(ts)]));
    }
    let agent = Arc::new(FakeAgent {
        id: "fake",
        model: "unused",
        effort: "unused",
        shared,
    });
    let core = open_core(root.path(), vec![agent]).await;
    let stored = |model: &str| TurnRun {
        model: Some(model.into()),
        effort: Some("kept-effort".into()),
        thinking_ms: None,
    };
    for (thread, at, model) in [
        ("fake:edge-ok", ts, "edge"),
        ("fake:too-late", ts, "late"),
        ("fake:too-early", ts, "early"),
        ("fake:no-time", ts, "no-time"),
        ("fake:single-use", ts, "once"),
        ("fake:nearest", ts - 5_000, "far"),
        ("fake:nearest", ts + 2_000, "near"),
    ] {
        core.store.set_turn_run(thread, at, &stored(model)).unwrap();
    }

    let model_of = |opened: lunee_proto::rpc::ThreadOpenResult| {
        opened
            .items
            .into_iter()
            .filter_map(|item| match item.kind {
                ItemKind::TurnEnd { run, .. } => Some(run.model),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        model_of(core.open_thread("fake:edge-ok", None).await.unwrap()),
        vec![Some("edge".into())]
    );
    assert_eq!(
        model_of(core.open_thread("fake:too-late", None).await.unwrap()),
        vec![None]
    );
    assert_eq!(
        model_of(core.open_thread("fake:too-early", None).await.unwrap()),
        vec![None]
    );
    assert_eq!(
        model_of(core.open_thread("fake:no-time", None).await.unwrap()),
        vec![None]
    );
    assert_eq!(
        model_of(core.open_thread("fake:single-use", None).await.unwrap()),
        vec![Some("once".into()), None]
    );
    assert_eq!(
        model_of(core.open_thread("fake:nearest", None).await.unwrap()),
        vec![Some("near".into())]
    );
    let edge = core.open_thread("fake:edge-ok", None).await.unwrap();
    let ItemKind::TurnEnd { run, .. } = &edge.items.last().unwrap().kind else {
        panic!("expected TurnEnd");
    };
    assert_eq!(run.effort.as_deref(), Some("kept-effort"));
    core.shutdown().await;
}

#[tokio::test]
async fn turn_runs_are_cleared_on_remove_and_startup_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let shared = Shared::new();
    let agent = Arc::new(FakeAgent {
        id: "fake",
        model: "alpha",
        effort: "low",
        shared: shared.clone(),
    });
    let core = open_core(root.path(), vec![agent]).await;
    let (keep_id, keep_thread) = start_fake_thread(&core, "fake", root.path()).await;
    let (gone_id, gone_thread) = start_fake_thread(&core, "fake", root.path()).await;
    wait_for("both turn runs", || async {
        core.store.turn_runs(&keep_id).unwrap().len() == 1
            && core.store.turn_runs(&gone_id).unwrap().len() == 1
    })
    .await;
    core.refresh_history().await;
    assert!(indexed(&core, &keep_id) && indexed(&core, &gone_id));
    core.store
        .set_turn_run("fake:orphan", BASE_TS, &stored_run())
        .unwrap();

    gone_thread.detach(true).await.unwrap();
    assert!(core.store.get(&gone_id).unwrap().is_some_and(|s| !s.live));
    core.store.remove(vec![gone_id.clone()]).unwrap();
    assert!(core.store.turn_runs(&gone_id).unwrap().is_empty());

    core.shutdown().await;
    drop(keep_thread);
    drop(gone_thread);
    drop(core);

    {
        let home = Home::open(root.path().join(".lunee"), root.path().to_path_buf()).unwrap();
        let index = Index::open(home.root()).unwrap();
        assert_eq!(index.turn_runs("fake:orphan").unwrap().len(), 0);
        assert_eq!(index.turn_runs(&keep_id).unwrap().len(), 1);
        index
            .set_turn_run("fake:orphan2", BASE_TS, &stored_run())
            .unwrap();
        assert_eq!(index.turn_runs("fake:orphan2").unwrap().len(), 1);
    }

    let agent2 = Arc::new(FakeAgent {
        id: "fake",
        model: "alpha",
        effort: "low",
        shared,
    });
    let core = open_core(root.path(), vec![agent2]).await;
    assert!(core.store.turn_runs("fake:orphan2").unwrap().is_empty());
    assert_eq!(core.store.turn_runs(&keep_id).unwrap().len(), 1);
    core.shutdown().await;
}

fn stored_run() -> TurnRun {
    TurnRun {
        model: Some("m".into()),
        effort: None,
        thinking_ms: None,
    }
}

#[tokio::test]
async fn team_members_models_survive_restart() {
    let root = tempfile::tempdir().unwrap();
    let shared = Shared::new();
    let agent_a = Arc::new(FakeAgent {
        id: "one",
        model: "model-a",
        effort: "low",
        shared: shared.clone(),
    });
    let agent_b = Arc::new(FakeAgent {
        id: "two",
        model: "model-b",
        effort: "high",
        shared: shared.clone(),
    });
    let core = open_core(root.path(), vec![agent_a, agent_b]).await;
    core.enable_teams();
    let member = |role: &str, agent_id: &str| TeamMember {
        id: String::new(),
        role: role.into(),
        duty: format!("{role} duty"),
        agent_id: agent_id.into(),
        options: BTreeMap::new(),
        read_only: false,
        thread_id: None,
    };
    let setup = TeamSetup {
        members: vec![member("Alpha", "one"), member("Beta", "two")],
        rules: "Hand off with @role".into(),
        ask_each: false,
    };
    let team_id = core
        .start_team(
            setup,
            root.path().to_string_lossy().into_owned(),
            text("first task"),
            SendGate::default(),
        )
        .await
        .unwrap();
    let team = core.team(&team_id).unwrap();
    let member_a = team.members[0].thread_id.clone().unwrap();
    let team_thread = core.thread(&team_id).await.unwrap();
    wait_for("member A turn run and team idle", || async {
        core.store.turn_runs(&member_a).unwrap().len() == 1
            && team_thread.summary().status == ThreadStatus::Idle
            && team_thread.with_items(|items| {
                items
                    .iter()
                    .filter(|i| matches!(i.kind, ItemKind::TurnEnd { .. }))
                    .count()
                    == 1
            })
    })
    .await;

    team_thread
        .send(text("@Beta second task"), None, SendGate::default())
        .await
        .unwrap();
    let member_b = core.team(&team_id).unwrap().members[1]
        .thread_id
        .clone()
        .unwrap();
    wait_for("member B turn run and team idle", || async {
        core.store.turn_runs(&member_b).unwrap().len() == 1
            && team_thread.with_items(|items| {
                items
                    .iter()
                    .filter(|i| matches!(i.kind, ItemKind::TurnEnd { .. }))
                    .count()
                    == 2
            })
            && team_thread.summary().status == ThreadStatus::Idle
    })
    .await;
    assert!(core.store.turn_runs(&team_id).unwrap().is_empty());

    core.refresh_history().await;
    assert!(indexed(&core, &member_a) && indexed(&core, &member_b));
    core.shutdown().await;
    drop(team_thread);
    drop(core);

    let agent_a2 = Arc::new(FakeAgent {
        id: "one",
        model: "changed-a",
        effort: "changed",
        shared: shared.clone(),
    });
    let agent_b2 = Arc::new(FakeAgent {
        id: "two",
        model: "changed-b",
        effort: "changed",
        shared,
    });
    let core = open_core(root.path(), vec![agent_a2, agent_b2]).await;
    core.enable_teams();
    let opened = core.open_thread(&team_id, None).await.unwrap();
    assert_eq!(
        turn_models(&opened.items),
        vec![
            (Some("model-a".into()), Some("low".into())),
            (Some("model-b".into()), Some("high".into())),
        ]
    );
    core.shutdown().await;
}
