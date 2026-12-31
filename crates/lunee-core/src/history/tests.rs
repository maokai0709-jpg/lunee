use std::{collections::BTreeMap, sync::Mutex};

use lunee_agent_api::{
    async_trait, AgentError, AgentOptions, EventSink, Session, SessionEvent, SessionPage,
    StartRequest, WireLog,
};
use lunee_proto::{
    rpc::{
        AgentOptionsParams, AuthenticateResult, SearchParams, ThreadStartParams, ThreadsListParams,
    },
    AgentInfo, AuthState, ConfigOption, ContentBlock, RateLimit, RequestResolution, ThreadSource,
    ThreadStatus, ThreadUsage,
};
use serde_json::json;

use super::*;
use crate::home::Home;

#[test]
fn renews_a_watch_when_the_directory_is_replaced_between_polls() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("sessions");
    let mut watcher = notify::NullWatcher;
    let mut watched = HashMap::new();
    let mut refresh = |enabled| {
        refresh_watches(
            &mut watcher,
            &mut watched,
            std::slice::from_ref(&path),
            enabled,
        )
    };
    assert!(!refresh(true));
    fs::create_dir(&path).unwrap();
    assert!(refresh(true));
    fs::write(path.join("old"), "first").unwrap();
    assert!(!refresh(true));
    fs::rename(&path, root.path().join("previous")).unwrap();
    fs::create_dir(&path).unwrap();
    fs::write(path.join("new"), "second").unwrap();
    assert!(refresh(true));
    assert!(!refresh(true));
    assert!(refresh(false));
    assert!(!refresh(false));
    assert!(refresh(true));
    fs::remove_file(path.join("new")).unwrap();
    fs::remove_dir(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(refresh(true));
    assert!(!refresh(true));
    fs::remove_dir(&path).unwrap();
    assert!(refresh(true));
    assert!(!refresh(true));
}

struct InventoryAgent {
    id: &'static str,
    auth: Mutex<Option<AuthState>>,
    listing: Mutex<Result<SessionPage>>,
    initial_usage: Option<ThreadUsage>,
}

#[async_trait]
impl Agent for InventoryAgent {
    fn id(&self) -> &str {
        self.id
    }

    async fn info(&self) -> AgentInfo {
        let mut info = crate::registry::disabled_info(self.id);
        info.installed = true;
        info.auth.state = self.process_auth().unwrap_or(AuthState::Ok);
        info
    }

    fn process_auth(&self) -> Option<AuthState> {
        *self.auth.lock().unwrap()
    }

    fn signing_in(&self) -> bool {
        self.process_auth() == Some(AuthState::Required)
    }

    async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
        unreachable!()
    }

    async fn options(
        &self,
        _: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        if self.id != "qwen" {
            return Err(AgentError::new(ErrorCode::AgentUnavailable, "no options"));
        }
        let model = selected.get("model").map_or("auto", String::as_str);
        let effort = if model == "max" { "high" } else { "low" };
        Ok(AgentOptions {
            options: serde_json::from_value(json!([{
                "id": "model", "name": "Model", "category": "model", "currentValue": model,
                "choices": [{"name": "Auto", "value": "auto"}, {"name": "Max", "value": "max"}]
            }, {
                "id": "effort", "name": "Effort", "category": "thought_level",
                "currentValue": effort, "choices": [{"name": effort, "value": effort}]
            }]))
            .unwrap(),
            commands: Vec::new(),
        })
    }

    async fn list(&self, _: Option<String>) -> Result<SessionPage> {
        self.listing.lock().unwrap().clone()
    }

    fn options_are_passive(&self) -> bool {
        self.id == "qwen"
    }

    async fn list_without_runtime(&self) -> Result<Option<SessionPage>> {
        Ok((self.id == "antigravity").then(SessionPage::default))
    }

    async fn read(&self, _: &str, _: Option<&Path>) -> Result<Transcript> {
        if self.id == "deepseek" {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "ACP agent does not support history replay",
            ));
        }
        Ok(Transcript::default())
    }

    async fn start(&self, _: StartRequest, sink: EventSink) -> Result<Arc<dyn Session>> {
        if let Some(usage) = &self.initial_usage {
            sink.send(SessionEvent::Usage(usage.clone())).unwrap();
        }
        let id = if self.id == "claude" {
            "00000000-0000-4000-8000-000000000001"
        } else {
            "in-memory"
        };
        Ok(Arc::new(LiveSession(id.into(), sink)))
    }

    async fn attach(
        &self,
        native_id: &str,
        _: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        assert_eq!(self.id, "deepseek");
        Ok(Arc::new(LiveSession(native_id.into(), sink)))
    }

    async fn shutdown(&self) {
        *self.auth.lock().unwrap() = None;
    }
}

fn enable(home: &Home, ids: &[&str]) {
    let agents: serde_json::Map<String, serde_json::Value> = ids
        .iter()
        .map(|id| ((*id).to_owned(), json!({"enabled": true})))
        .collect();
    home.update_settings(json!({"agents": agents}), |_, _| Ok(()))
        .unwrap();
}

struct LiveSession(String, EventSink);

#[async_trait]
impl Session for LiveSession {
    fn native_id(&self) -> &str {
        &self.0
    }

    async fn send(&self, _: Vec<ContentBlock>) -> Result<()> {
        self.1
            .send(SessionEvent::Status(ThreadStatus::Idle))
            .unwrap();
        Ok(())
    }

    async fn interrupt(&self) -> Result<()> {
        unreachable!()
    }

    async fn set_option(&self, _: &str, _: &str) -> Result<Vec<ConfigOption>> {
        unreachable!()
    }

    async fn respond(&self, _: &str, _: RequestResolution) -> Result<()> {
        unreachable!()
    }

    async fn detach(&self) {}

    fn wire_log(&self) -> Arc<WireLog> {
        Arc::new(WireLog::new(1024))
    }
}

fn record(id: &str) -> SessionRecord {
    SessionRecord {
        native_id: id.into(),
        title: id.into(),
        preview: None,
        cwd: None,
        created_at: None,
        updated_at: 1,
        source: ThreadSource::Cli,
        origin: None,
        model: None,
        resumable: true,
        parent_native_id: None,
        internal: false,
    }
}

#[cfg(feature = "acp")]
#[tokio::test]
async fn deepseek_history_search_and_archive_work_without_acp_replay() {
    const FIRST: &str = "session-00000000-0000-4000-8000-000000000001";
    const SECOND: &str = "session-00000000-0000-4000-8000-000000000002";
    const BROKEN: &str = "session-00000000-0000-4000-8000-000000000003";

    let root = tempfile::tempdir().unwrap();
    let dsh = root.path().join(".dsh");
    let workspace = dsh.join("storages/workspace.json");
    fs::create_dir_all(workspace.parent().unwrap()).unwrap();
    let project = root.path().join("workspace");
    fs::create_dir(&project).unwrap();

    let log = |id: &str| {
        let path = dsh
            .join("sessions/project")
            .join(id)
            .join("session.v4.jsonl.zstd");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        path
    };
    let rows = [
        json!({"type":"turn/start","time":1000,"data":{"turn":1}}),
        json!({"type":"user/message","time":1001,"data":{"id":"user-1","source":{"kind":"user"},"content":[{"type":"text","text":"A searchable question"}]}}),
        json!({"type":"user/message","time":1002,"data":{"source":{"kind":"runtime-context"},"content":[{"type":"text","text":"Private runtime snapshot"}]}}),
        json!({"type":"assistant/message","time":1003,"data":{"message":{"id":"assistant-1","content":[{"type":"reasoning","text":"A hidden thought"},{"type":"text","text":"A searchable answer"}]}}}),
        json!({"type":"session/title","time":1004,"data":{"title":"Native DSH title"}}),
        json!({"type":"turn/end","time":1005,"data":{"turn":1,"reason":{"kind":"completed"}}}),
    ];
    for id in [FIRST, SECOND] {
        let header = json!({"type":"session","version":4,"id":id,"cwd":project,"createdAt":999});
        let mut bytes = Vec::new();
        for row in std::iter::once(&header).chain(&rows) {
            let line = format!("{row}\n");
            if id == FIRST {
                bytes.extend(zstd::encode_all(line.as_bytes(), 1).unwrap());
            } else {
                bytes.extend_from_slice(line.as_bytes());
                if row["type"] == "user/message" {
                    bytes.extend_from_slice(b"corrupt row\n");
                }
            }
        }
        let path = log(id);
        if id == FIRST {
            let mut tail = zstd::encode_all(b"{\"type\":\"incomplete\"}\n".as_slice(), 1).unwrap();
            tail.truncate(tail.len() - 4);
            bytes.extend(tail);
            fs::write(path, bytes).unwrap();
        } else {
            bytes.extend_from_slice(b"{\"type\":\"torn row");
            fs::write(path.with_file_name("session.v4.jsonl"), bytes).unwrap();
        }
    }
    fs::write(log(BROKEN), b"bad compressed frame").unwrap();
    let set_archived = |ids: &[&str]| {
        fs::write(
            &workspace,
            json!({"global":{"archivedSessionIds":ids}}).to_string(),
        )
        .unwrap();
    };
    set_archived(&[SECOND]);
    let agent = Arc::new(InventoryAgent {
        id: "deepseek",
        auth: Mutex::new(None),
        listing: Mutex::new(Ok(SessionPage {
            sessions: [FIRST, SECOND, BROKEN]
                .into_iter()
                .map(|id| {
                    let mut entry = record(id);
                    entry.cwd = Some(project.clone());
                    entry
                })
                .collect(),
            ..SessionPage::default()
        })),
        initial_usage: None,
    });
    let registry = Registry::new([agent as Arc<dyn Agent>])
        .unwrap()
        .watch_history("deepseek", vec![dsh.clone()]);
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["deepseek"]);
    let core = Core::new(home, registry);
    core.refresh_history().await;
    let first = format!("deepseek:{FIRST}");
    let second = format!("deepseek:{SECOND}");
    let (snapshot, actor) = core.open(&first, None, false).await.unwrap();
    assert_eq!(snapshot.thread.title, "Native DSH title");
    assert_eq!(snapshot.thread.updated_at, 1005);
    assert!(snapshot.thread.resumable);
    assert_eq!(snapshot.items.len(), 5);
    assert_eq!(snapshot.items[1].id, "message:thought:assistant-1");
    assert_eq!(snapshot.items[2].id, "message:agent:assistant-1");
    assert!(matches!(
        snapshot.items[4].kind,
        lunee_proto::ItemKind::Notice { .. }
    ));
    let (plain, _) = core.open(&second, None, false).await.unwrap();
    assert_eq!(plain.items[2].id, "message:agent:assistant-1");
    assert!(matches!(
        plain.items[4].kind,
        lunee_proto::ItemKind::Notice { .. }
    ));
    let search = |query: &str| {
        core.search(SearchParams {
            query: query.into(),
            limit: None,
            include_hidden: None,
            include_internal: None,
        })
        .unwrap()
        .hits
    };
    assert_eq!(search("searchable answer")[0].thread.id, first);
    assert!(search("hidden thought").is_empty());
    assert!(search("Private runtime snapshot").is_empty());
    assert!(core.store.get(&second).unwrap().unwrap().archived);
    assert!(core
        .store
        .get(&format!("deepseek:{BROKEN}"))
        .unwrap()
        .is_some());

    let (broken, _) = core
        .open(&format!("deepseek:{BROKEN}"), None, false)
        .await
        .unwrap();
    assert!(matches!(
        broken.items[0].kind,
        lunee_proto::ItemKind::Notice { .. }
    ));
    assert!(broken.thread.resumable);

    fs::write(&workspace, b"invalid JSON").unwrap();
    core.refresh_history().await;
    assert!(core.store.get(&second).unwrap().unwrap().archived);

    core.update_thread(lunee_proto::rpc::ThreadUpdateParams {
        auto_deny: None,
        thread_id: first.clone(),
        title: Some("My title".into()),
        archived: Some(false),
        pinned: None,
    })
    .unwrap();
    set_archived(&[FIRST]);
    core.refresh_history().await;
    let thread = core.store.get(&first).unwrap().unwrap();
    assert!(thread.archived);
    let effective = core.overlay(thread);
    assert!(!effective.archived);
    assert_eq!(effective.title, "My title");
    assert!(!core.store.get(&second).unwrap().unwrap().archived);
    assert_eq!(search("searchable answer").len(), 2);

    actor
        .send(
            vec![ContentBlock::Text {
                text: "Continue".into(),
            }],
            None,
            Default::default(),
        )
        .await
        .unwrap();
    assert!(actor.is_live());
    let updated =
        json!({"type":"session/title","time":1006,"data":{"title":"Refreshed DSH title"}});
    let header = json!({"type":"session","version":4,"id":FIRST,"cwd":project,"createdAt":999});
    let updated_rows = std::iter::once(&header)
        .chain(&rows)
        .chain(std::iter::once(&updated))
        .map(|row| format!("{row}\n"))
        .collect::<String>();
    fs::write(
        log(FIRST),
        zstd::encode_all(updated_rows.as_bytes(), 1).unwrap(),
    )
    .unwrap();
    core.refresh_history().await;
    assert_eq!(
        core.store.get(&first).unwrap().unwrap().title,
        "Native DSH title"
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        while actor.snapshot(None, false).thread.status == ThreadStatus::Running {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    actor.detach(true).await.unwrap();
    core.refresh_history().await;
    assert_eq!(
        core.store.get(&first).unwrap().unwrap().title,
        "Refreshed DSH title"
    );

    fs::write(
        log(FIRST).with_file_name("session.v5.jsonl"),
        b"unsupported version",
    )
    .unwrap();
    core.refresh_history().await;
    assert_eq!(
        core.store.get(&first).unwrap().unwrap().title,
        "Refreshed DSH title"
    );
    assert_eq!(search("searchable answer").len(), 2);
}

#[cfg(feature = "claude")]
#[tokio::test]
async fn claude_titles_follow_the_file_while_attached_and_after_release() {
    let root = tempfile::tempdir().unwrap();
    let projects = root.path().join("projects");
    let project = projects.join("test");
    fs::create_dir_all(&project).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "claude",
        auth: Mutex::new(None),
        listing: Mutex::new(Ok(SessionPage::default())),
        initial_usage: None,
    });
    let registry = Registry::new([agent as Arc<dyn Agent>])
        .unwrap()
        .watch_history("claude", vec![projects]);
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["claude"]);
    let core = Core::new(home, registry);
    let (live, actor) = core
        .start(
            ThreadStartParams {
                agent_id: "claude".into(),
                cwd: project.to_string_lossy().into_owned(),
                options: BTreeMap::new(),
                content: vec![ContentBlock::Text {
                    text: "Opening".into(),
                }],
                client_message_id: None,
                recover_only: None,
            },
            Default::default(),
        )
        .await
        .unwrap();
    let path = project.join(format!("{}.jsonl", live.native_id));
    let mut rows = format!(
        "{}\n",
        json!({"type":"user","cwd":project,"message":{"content":"Opening"}})
    );
    let listed = || {
        core.threads(ThreadsListParams::default())
            .unwrap()
            .threads
            .remove(0)
    };
    for (row, title) in [
        (
            json!({"type":"last-prompt","lastPrompt":"Latest"}),
            "Latest",
        ),
        (
            json!({"type":"ai-title","aiTitle":"Generated"}),
            "Generated",
        ),
        (json!({"type":"ai-title","aiTitle":"Stale"}), "Mine"),
        (json!({"type":"custom-title","customTitle":"Mine"}), "Mine"),
        (json!({"type":"ai-title","aiTitle":"Late"}), "Mine"),
        (
            json!({"type":"custom-title","customTitle":"Renamed"}),
            "Renamed",
        ),
    ] {
        rows.push_str(&format!("{row}\n"));
        fs::write(&path, &rows).unwrap();
        core.refresh_history().await;
        let mut expected = live.clone();
        expected.title = title.into();
        assert_eq!(actor.summary(), expected);
        assert_eq!(listed(), expected);
        if title == "Generated" {
            actor.set_native_title("Mine".into());
            assert_eq!(listed().title, "Mine");
        }
    }
    actor.detach(true).await.unwrap();
    core.refresh_history().await;
    assert!(!listed().live);
    assert_eq!(listed().title, "Renamed");
    assert_eq!(fs::read_to_string(&path).unwrap(), rows);
    rows.push_str(r#"{"type":"custom-title","customTitle":"Offline"}"#);
    fs::write(path, rows).unwrap();
    core.refresh_history().await;
    assert_eq!(listed().title, "Offline");
    assert_eq!(actor.summary().title, "Offline");
}

#[tokio::test]
async fn live_status_survives_stale_index_rows_and_history_publication() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "kiro",
        auth: Mutex::new(None),
        listing: Mutex::new(Ok(SessionPage::default())),
        initial_usage: None,
    });
    enable(&home, &["kiro"]);
    let core = Core::new(home, Registry::new([agent as Arc<dyn Agent>]).unwrap());
    let (live, _actor) = core
        .start(
            ThreadStartParams {
                agent_id: "kiro".into(),
                cwd: root.path().to_string_lossy().into_owned(),
                options: BTreeMap::new(),
                content: Vec::new(),
                client_message_id: None,
                recover_only: None,
            },
            Default::default(),
        )
        .await
        .unwrap();
    let mut stale = summary("kiro", record("in-memory"));
    core.store.attached(&stale, &stale.title).unwrap();
    stale.title = "Indexed session".into();
    let changes = core
        .store
        .mark(&stale, None, "new history", &stale.title)
        .unwrap();
    let saved = core.store.get(&live.id).unwrap().unwrap();
    assert!(!saved.live);
    assert_eq!(saved.status, ThreadStatus::Idle);
    assert!(saved.updated_at < live.updated_at);

    let listed = core.threads(ThreadsListParams::default()).unwrap().threads;
    let indexed = core.indexed_thread(&live.id).unwrap().unwrap();
    let hits = core
        .search(SearchParams {
            query: stale.title.clone(),
            limit: None,
            include_hidden: None,
            include_internal: None,
        })
        .unwrap()
        .hits;
    let mut events = core.events.subscribe();
    core.publish_history(changes);
    let event = events.try_recv().unwrap();
    let ServerEvent::ThreadsUpserted { threads } = &*event else {
        panic!("Expected an upsert, got {event:?}");
    };
    for thread in [&listed[0], &indexed, &hits[0].thread, &threads[0]] {
        assert_eq!(thread.id, live.id);
        assert_eq!(thread.title, stale.title);
        assert_eq!(thread.updated_at, live.updated_at);
        assert_eq!(thread.status, ThreadStatus::Running);
        assert!(thread.live);
    }
}

#[cfg(feature = "codex")]
#[tokio::test]
async fn authoritative_codex_sync_prunes_legacy_catalog_stubs() {
    let root = tempfile::tempdir().unwrap();
    let native = root.path().join("codex");
    std::fs::create_dir(&native).unwrap();
    let state = rusqlite::Connection::open(native.join("state_1.sqlite")).unwrap();
    state
        .execute_batch(
            "CREATE TABLE threads(id, source); INSERT INTO threads VALUES ('local','cli');",
        )
        .unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "codex",
        auth: Mutex::new(None),
        initial_usage: None,
        listing: Mutex::new(Err(AgentError::new(
            ErrorCode::AgentUnavailable,
            "list failed",
        ))),
    });
    let registry = Registry::new([agent as Arc<dyn Agent>])
        .unwrap()
        .watch_history("codex", vec![native]);
    let core = Core::new(home, registry);

    for (id, source, origin) in [
        (
            "cloud",
            ThreadSource::Cloud,
            "Codex desktop catalog (cloud)",
        ),
        (
            "remote",
            ThreadSource::Desktop,
            "Codex desktop catalog (remote)",
        ),
    ] {
        let mut stale = record(id);
        stale.source = source;
        stale.origin = Some(origin.into());
        stale.resumable = false;
        let thread = crate::service::summary("codex", stale);
        core.store.mark(&thread, None, "legacy", id).unwrap();
    }
    assert_eq!(core.store.marks("codex").unwrap().len(), 2);
    core.refresh_history().await;
    let marks = core.store.marks("codex").unwrap();
    assert_eq!(marks.len(), 1);
    assert_eq!(marks[0].0, "codex:local");
}

#[tokio::test]
async fn prunes_only_after_complete_inventory_and_keeps_sessions_in_memory() {
    for id in ["kiro", "antigravity"] {
        let root = tempfile::tempdir().unwrap();
        let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
        let agent = Arc::new(InventoryAgent {
            id,
            auth: Mutex::new(None),
            initial_usage: None,
            listing: Mutex::new(Ok(SessionPage {
                sessions: ["deleted", "in-memory", "remaining"].map(record).to_vec(),
                ..Default::default()
            })),
        });
        let mut registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
        if id == "antigravity" {
            registry = registry.watch_history(id, vec![root.path().join("antigravity")]);
        }
        enable(&home, &[id]);
        let core = Core::new(home, registry);
        core.refresh_history().await;
        let deleted = format!("{id}:deleted");
        let in_memory = format!("{id}:in-memory");
        let (live, _actor) = core
            .start(
                ThreadStartParams {
                    agent_id: id.into(),
                    cwd: root.path().to_string_lossy().into_owned(),
                    options: BTreeMap::new(),
                    content: Vec::new(),
                    client_message_id: None,
                    recover_only: None,
                },
                Default::default(),
            )
            .await
            .unwrap();
        assert_eq!(live.id, in_memory);
        assert!(live.live);

        core.home
            .change_state(|state| {
                state.threads.entry(deleted.clone()).or_default().pinned = Some(true);
            })
            .unwrap();
        let wire = lunee_proto::RawEntry {
            ts: 0,
            direction: lunee_proto::RawDirection::Sent,
            text: "{}".into(),
        };
        core.home.write_raw(&deleted, &[wire]).unwrap();
        let kept = |core: &Core| {
            core.home
                .read_state(|state| state.threads.contains_key(&deleted))
                && !core.home.read_raw(&deleted).unwrap().is_empty()
        };
        *agent.listing.lock().unwrap() =
            Err(AgentError::new(ErrorCode::AgentUnavailable, "list failed"));
        core.refresh_history().await;
        assert!(core.store.get(&deleted).unwrap().is_some());
        assert!(kept(&core));

        *agent.listing.lock().unwrap() = Ok(SessionPage {
            incomplete: true,
            ..Default::default()
        });
        core.refresh_history().await;
        assert!(core.store.get(&deleted).unwrap().is_some());
        assert!(kept(&core));

        *agent.listing.lock().unwrap() = Ok(SessionPage {
            sessions: vec![record("remaining")],
            ..Default::default()
        });
        let mut events = core.events.subscribe();
        core.refresh_history().await;
        assert!(core.store.get(&deleted).unwrap().is_none());
        assert!(core
            .home
            .read_state(|state| !state.threads.contains_key(&deleted)));
        assert!(core.home.read_raw(&deleted).unwrap().is_empty());
        assert!(core.store.get(&in_memory).unwrap().is_some());
        assert!(core
            .store
            .get(&format!("{id}:remaining"))
            .unwrap()
            .is_some());
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
                matches!(&*event, ServerEvent::ThreadsRemoved { thread_ids } if thread_ids == std::slice::from_ref(&deleted))
            }));
    }
}

#[tokio::test]
async fn requested_release_keeps_other_sessions_and_active_calls() {
    let agent = Arc::new(InventoryAgent {
        id: "devin",
        auth: Mutex::new(Some(AuthState::Ok)),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage::default())),
    });
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let active_call = registry.enter("devin", true).await.unwrap();
    registry.request_release("devin");
    registry.release_requested("devin", || false).await;
    assert_eq!(agent.process_auth(), Some(AuthState::Ok));
    drop(active_call);
    registry.release_requested("devin", || true).await;
    assert_eq!(agent.process_auth(), Some(AuthState::Ok));
    registry.release_idle(|_| false, None).await;
    assert_eq!(agent.process_auth(), None);
}

#[tokio::test]
async fn release_waits_for_a_pending_sign_in() {
    let agent = Arc::new(InventoryAgent {
        id: "codex",
        auth: Mutex::new(Some(AuthState::Required)),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage::default())),
    });
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    drop(registry.enter("codex", true).await.unwrap());
    registry.request_release("codex");
    registry.release_requested("codex", || false).await;
    registry.release_idle(|_| false, Some(Duration::ZERO)).await;
    assert_eq!(agent.process_auth(), Some(AuthState::Required));
    *agent.auth.lock().unwrap() = Some(AuthState::Ok);
    registry.release_idle(|_| false, Some(Duration::ZERO)).await;
    assert_eq!(agent.process_auth(), None);
}

#[tokio::test]
async fn idle_release_preserves_vendor_sign_in_until_auth_error() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "devin",
        auth: Mutex::new(Some(AuthState::Ok)),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage::default())),
    });
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    enable(&home, &["devin"]);
    let core = Core::new(home, registry);
    assert_eq!(core.agents(false).await[0].auth.state, AuthState::Ok);
    core.registry()
        .release_idle(|_| false, Some(Duration::ZERO))
        .await;
    assert_eq!(agent.process_auth(), None);
    assert_eq!(core.agents(false).await[0].auth.state, AuthState::Ok);
    let error = AgentError::new(ErrorCode::AuthRequired, "sign-in needed");
    assert!(core.auth_result::<()>("devin", Err(error)).await.is_err());
    assert_eq!(core.agents(false).await[0].auth.state, AuthState::Required);
}

#[tokio::test]
async fn session_usage_persists_and_broadcasts_agent_rate_limits() {
    use lunee_proto::rpc::ServerEvent;

    let root = tempfile::tempdir().unwrap();
    let app_dir = root.path().join(".lunee");
    let home = Home::open(app_dir.clone(), root.path().into()).unwrap();
    let limits = vec![RateLimit {
        label: "five_hour".into(),
        used_percent: 42.0,
        resets_at: Some(1_795_392_000_000),
        detail: None,
    }];
    let agent = Arc::new(InventoryAgent {
        id: "claude",
        auth: Mutex::new(None),
        listing: Mutex::new(Ok(SessionPage::default())),
        initial_usage: Some(ThreadUsage {
            rate_limits: limits.clone(),
            ..Default::default()
        }),
    });
    enable(&home, &["claude"]);
    let core = Core::new(
        home,
        Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap(),
    );
    assert!(core
        .agent_info("claude")
        .await
        .unwrap()
        .rate_limits
        .is_empty());

    let mut events = core.events.subscribe();
    let (_, _thread) = core
        .start(
            ThreadStartParams {
                agent_id: "claude".into(),
                cwd: root.path().to_string_lossy().into_owned(),
                options: BTreeMap::new(),
                content: Vec::new(),
                client_message_id: None,
                recover_only: None,
            },
            Default::default(),
        )
        .await
        .unwrap();
    let updated = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let ServerEvent::AgentChanged { agent } = &*events.recv().await.unwrap() {
                break agent.clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(updated.id, "claude");
    assert_eq!(updated.rate_limits, limits);
    assert!(updated.rate_limits_updated_at.is_some_and(|ts| ts > 0));
    assert_eq!(core.agent_info("claude").await.unwrap(), updated);
    assert!(matches!(
        &*events.try_recv().unwrap(),
        ServerEvent::AgentsUpdated { agents } if agents == std::slice::from_ref(&updated)
    ));
    core.shutdown().await;
    drop(core);

    let home = Home::open(app_dir, root.path().into()).unwrap();
    let reloaded = Core::new(home, Registry::new([agent as Arc<dyn Agent>]).unwrap());
    assert_eq!(reloaded.agent_info("claude").await.unwrap(), updated);
}

#[tokio::test]
async fn external_rate_limits_feed_overrides_reloads_and_falls_back() {
    let root = tempfile::tempdir().unwrap();
    let app_dir = root.path().join(".lunee");
    let home = Home::open(app_dir.clone(), root.path().into()).unwrap();
    let codex = Arc::new(InventoryAgent {
        id: "codex",
        auth: Mutex::new(None),
        listing: Mutex::new(Ok(SessionPage::default())),
        initial_usage: None,
    });
    enable(&home, &["codex"]);
    let core = Core::new(home, Registry::new([codex as Arc<dyn Agent>]).unwrap());
    core.record_agent_rate_limits(
        "codex",
        vec![RateLimit {
            label: "codex (5h)".into(),
            used_percent: 40.0,
            resets_at: None,
            detail: None,
        }],
    );
    let initial = core.agents(false).await;
    assert_eq!(initial[0].rate_limits[0].used_percent, 40.0);
    assert!(!initial[0].rate_limits_external);

    let feed_path = app_dir.join("rate-limits.json");
    std::fs::write(
        &feed_path,
        serde_json::json!({
            "version": 1,
            "updatedAt": 1_796_250_000_000i64,
            "agents": {
                "codex": {
                    "source": "Magpie · 2 accounts",
                    "override": true,
                    "limits": [
                        {
                            "label": "5h",
                            "usedPercent": 8.5,
                            "resetsAt": 1_796_255_000_000i64,
                            "detail": "Plus 1: 94% · Plus 2: 89%"
                        }
                    ]
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    let mut events = core.events.subscribe();
    core.reload_external_rate_limits(crate::rate_limits::load(&app_dir).unwrap());
    let broadcasted = match &*events.try_recv().unwrap() {
        lunee_proto::rpc::ServerEvent::AgentsUpdated { agents } => agents[0].clone(),
        other => panic!("unexpected event: {other:?}"),
    };
    assert!(broadcasted.rate_limits_external);
    assert_eq!(
        broadcasted.rate_limits_source.as_deref(),
        Some("Magpie · 2 accounts")
    );
    assert_eq!(broadcasted.rate_limits[0].used_percent, 8.5);
    assert_eq!(
        broadcasted.rate_limits[0].detail.as_deref(),
        Some("Plus 1: 94% · Plus 2: 89%")
    );

    // Native updates keep persisting in state.json without clobbering the active override.
    core.record_agent_rate_limits(
        "codex",
        vec![RateLimit {
            label: "codex (5h)".into(),
            used_percent: 75.0,
            resets_at: None,
            detail: None,
        }],
    );
    let during_override = core.agents(false).await;
    assert_eq!(during_override[0].rate_limits[0].used_percent, 8.5);

    // Removing the external feed restores the persisted native snapshot cleanly.
    std::fs::remove_file(&feed_path).unwrap();
    core.reload_external_rate_limits(crate::rate_limits::load(&app_dir).unwrap());
    let after_remove = core.agents(false).await;
    assert!(!after_remove[0].rate_limits_external);
    assert_eq!(after_remove[0].rate_limits_source, None);
    assert_eq!(after_remove[0].rate_limits[0].used_percent, 75.0);
}

#[tokio::test]
async fn empty_rate_limit_probe_keeps_the_persisted_snapshot() {
    let root = tempfile::tempdir().unwrap();
    let app_dir = root.path().join(".lunee");
    let home = Home::open(app_dir.clone(), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "codex",
        auth: Mutex::new(None),
        listing: Mutex::new(Ok(SessionPage::default())),
        initial_usage: None,
    });
    enable(&home, &["codex"]);
    let core = Core::new(
        home,
        Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap(),
    );
    core.record_agent_rate_limits(
        "codex",
        vec![RateLimit {
            label: "codex (5h)".into(),
            used_percent: 25.0,
            resets_at: None,
            detail: None,
        }],
    );
    let mut events = core.events.subscribe();
    let before_refresh = core.agent_info("codex").await.unwrap();
    assert_eq!(before_refresh.rate_limits[0].used_percent, 25.0);
    assert!(matches!(
        &*events.try_recv().unwrap(),
        lunee_proto::rpc::ServerEvent::AgentChanged { agent } if agent == &before_refresh
    ));
    let state_path = app_dir.join("state.json");
    let before = std::fs::read(&state_path).unwrap();
    assert!(agent.info().await.rate_limits.is_empty());
    assert_eq!(core.agents(true).await, [before_refresh]);
    assert_eq!(std::fs::read(state_path).unwrap(), before);
}

#[tokio::test]
async fn cached_options_of_passive_agents_are_checked_again_in_the_background() {
    check_background_refresh(false).await;
    check_background_refresh(true).await;
}

async fn check_background_refresh(commands_only: bool) {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "qwen",
        auth: Mutex::new(None),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage::default())),
    });
    enable(&home, &["qwen"]);
    let core = Core::new(home, Registry::new([agent as Arc<dyn Agent>]).unwrap());
    let key = json!(["qwen", null, core.home.scratch_root().unwrap(), {}]).to_string();
    let mut stale: lunee_proto::rpc::AgentOptionsResult = serde_json::from_value(json!({
        "options": [{
            "id": "model", "name": "Model", "category": "model", "currentValue": "retired",
            "choices": [{"name": "Retired", "value": "retired"}]
        }],
        "commands": [],
        "needsSession": false
    }))
    .unwrap();
    if commands_only {
        let fresh = core
            .registry()
            .get("qwen")
            .unwrap()
            .options(None, &BTreeMap::new())
            .await
            .unwrap();
        stale.options = fresh.options;
        stale.commands.push(lunee_proto::SlashCommand {
            native: None,
            leaves_thread: None,
            name: "retired".into(),
            description: None,
            input_hint: None,
        });
    }
    core.home
        .change_state(|state| state.options.insert(key, stale))
        .unwrap();
    let params = || AgentOptionsParams {
        agent_id: "qwen".into(),
        cwd: None,
        selected: None,
        prepare: None,
    };
    let mut events = core.events.subscribe();
    let shown = core.agent_options(params()).await.unwrap();
    assert_eq!(
        shown.options[0].current_value,
        if commands_only { "auto" } else { "retired" }
    );
    assert_eq!(shown.commands.len(), usize::from(commands_only));
    let changed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let lunee_proto::rpc::ServerEvent::AgentOptionsChanged { agent_id } =
                &*events.recv().await.unwrap()
            {
                break agent_id.clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(changed, "qwen");
    let fresh = core.agent_options(params()).await.unwrap();
    assert_eq!(fresh.options[0].current_value, "auto");
    assert!(fresh.commands.is_empty());
}

#[tokio::test]
async fn old_state_options_are_normalized_in_agent_options_and_thread_open() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "kiro",
        auth: Mutex::new(None),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage {
            sessions: vec![record("cached")],
            ..Default::default()
        })),
    });
    let registry = Registry::new([agent as Arc<dyn Agent>]).unwrap();
    enable(&home, &["kiro"]);
    let core = Core::new(home, registry);
    let key = json!(["kiro", null, null, {}]).to_string();
    let cached = serde_json::from_value(json!({
        "options": [{
            "id": "mode", "name": "Mode", "category": "mode", "currentValue": "spec",
            "choices": [{"name": "Autonomous", "value": "autonomous"}]
        }],
        "commands": [],
        "needsSession": false
    }))
    .unwrap();
    core.home
        .change_state(|state| state.options.insert(key, cached))
        .unwrap();
    let options = core
        .agent_options(AgentOptionsParams {
            agent_id: "kiro".into(),
            cwd: None,
            selected: None,
            prepare: None,
        })
        .await
        .unwrap();
    assert!(options.options[0].choices[0].danger);
    core.refresh_history().await;
    let open = core.open_thread("kiro:cached", None).await.unwrap();
    assert!(open.options[0].choices[0].danger);
}

#[tokio::test]
async fn idle_threads_show_their_own_or_closest_cached_options() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(InventoryAgent {
        id: "kiro",
        auth: Mutex::new(None),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage {
            sessions: vec![record("idle")],
            ..Default::default()
        })),
    });
    let registry = Registry::new([agent as Arc<dyn Agent>]).unwrap();
    enable(&home, &["kiro"]);
    let core = Core::new(home, registry);
    core.agents(false).await;
    core.refresh_history().await;
    let model = |current: &str| {
        json!({
            "id": "model", "name": "Model", "category": "model", "currentValue": current,
            "choices": [{"name": "Auto", "value": "auto"}, {"name": "Opus", "value": "opus"}]
        })
    };
    let effort = json!({
        "id": "effortLevel", "name": "Effort", "category": "thought_level",
        "currentValue": "medium", "choices": [{"name": "Medium", "value": "medium"}]
    });
    let entry = |options: serde_json::Value| {
        serde_json::from_value::<lunee_proto::rpc::AgentOptionsResult>(
            json!({"options": options, "commands": [], "needsSession": false}),
        )
        .unwrap()
    };
    let ids = |core: &Arc<Core>| {
        let core = core.clone();
        async move {
            let open = core.open_thread("kiro:idle", None).await.unwrap();
            open.options
                .iter()
                .map(|option| format!("{}={}", option.id, option.current_value))
                .collect::<Vec<_>>()
        }
    };
    core.home
        .change_state(|state| {
            state.options.insert(
                json!(["kiro", null, null, {}]).to_string(),
                entry(json!([model("auto")])),
            );
            state.options.insert(
                json!(["kiro", null, "/elsewhere", {"model": "opus"}]).to_string(),
                entry(json!([model("opus"), effort])),
            );
            state
                .threads
                .entry("kiro:idle".into())
                .or_default()
                .options
                .insert("model".into(), "opus".into());
        })
        .unwrap();
    assert_eq!(ids(&core).await, ["model=opus", "effortLevel=medium"]);

    core.home
        .change_state(|state| {
            state.options.clear();
            state.options.insert(
                json!(["kiro", "an older build", null, {}]).to_string(),
                entry(json!([model("auto")])),
            );
        })
        .unwrap();
    assert_eq!(ids(&core).await, ["model=opus"]);

    let own: Vec<lunee_proto::ConfigOption> =
        serde_json::from_value(json!([model("opus"), effort])).unwrap();
    core.store.set_thread_options("kiro:idle", &own).unwrap();
    assert_eq!(ids(&core).await, ["model=opus", "effortLevel=medium"]);

    // The session's own report is shown as reported, even where a saved choice differs.
    core.home
        .change_state(|state| {
            let overlay = state.threads.entry("kiro:idle".into()).or_default();
            overlay.options.insert("effortLevel".into(), "high".into());
        })
        .unwrap();
    assert_eq!(ids(&core).await, ["model=opus", "effortLevel=medium"]);

    // A corrupted remembered option list with an unselectable empty-choices entry falls back
    // to the agent's cached options so threads recover without losing model/thinking pickers.
    let corrupted: Vec<lunee_proto::ConfigOption> = serde_json::from_value(json!([
        {
            "id": "workspace-dirs",
            "name": "Workspace Directories",
            "category": "other",
            "currentValue": "[]",
            "choices": []
        },
        {
            "id": "mode",
            "name": "Mode",
            "category": "mode",
            "currentValue": "bypass",
            "choices": [{ "value": "bypass", "name": "Bypass Permissions" }]
        }
    ]))
    .unwrap();
    core.store
        .set_thread_options("kiro:idle", &corrupted)
        .unwrap();
    assert_eq!(ids(&core).await, ["model=opus"]);

    // An agent that reports no options keeps showing none.
    core.store.set_thread_options("kiro:idle", &[]).unwrap();
    assert!(ids(&core).await.is_empty());

    // Remembered options outlive a restart, and go away with the thread.
    drop(core);
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let index = crate::storage::Index::open(home.root()).unwrap();
    assert_eq!(index.thread_options("kiro:idle").unwrap(), Some(Vec::new()));
    index.remove(vec!["kiro:idle".into()]).unwrap();
    assert_eq!(index.thread_options("kiro:idle").unwrap(), None);
}

#[tokio::test]
async fn idle_threads_with_nothing_cached_read_their_agent_options() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let mut idle = record("idle");
    idle.model = Some("max".into());
    let agent = Arc::new(InventoryAgent {
        id: "qwen",
        auth: Mutex::new(None),
        initial_usage: None,
        listing: Mutex::new(Ok(SessionPage {
            sessions: vec![record("plain"), idle],
            ..Default::default()
        })),
    });
    let registry = Registry::new([agent as Arc<dyn Agent>]).unwrap();
    enable(&home, &["qwen"]);
    let core = Core::new(home, registry);
    core.agents(false).await;
    core.refresh_history().await;
    let current = |options: &[ConfigOption]| {
        options
            .iter()
            .map(|option| format!("{}={}", option.id, option.current_value))
            .collect::<Vec<_>>()
    };
    let mut events = core.events.subscribe();
    async fn shown(
        events: &mut tokio::sync::broadcast::Receiver<Arc<lunee_proto::rpc::ServerEvent>>,
        id: &str,
    ) -> Vec<ConfigOption> {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let lunee_proto::rpc::ServerEvent::Thread {
                    thread_id,
                    event: lunee_proto::ThreadEvent::Options { options },
                    ..
                } = &*events.recv().await.unwrap()
                {
                    if thread_id == id {
                        break options.clone();
                    }
                }
            }
        })
        .await
        .unwrap()
    }

    let open = core.open_thread("qwen:plain", None).await.unwrap();
    assert!(open.options.is_empty());
    assert_eq!(
        current(&shown(&mut events, "qwen:plain").await),
        ["model=auto", "effort=low"]
    );

    let open = core.open_thread("qwen:idle", None).await.unwrap();
    assert_eq!(current(&open.options), ["model=max", "effort=low"]);
    assert_eq!(
        current(&shown(&mut events, "qwen:idle").await),
        ["model=max", "effort=high"],
        "the choices that go with the thread's own model"
    );
    let reopened = core.open_thread("qwen:idle", None).await.unwrap();
    assert_eq!(current(&reopened.options), ["model=max", "effort=high"]);
}

fn input() -> WatchInput {
    WatchInput {
        disk_store: false,
        installed: true,
        fully_watched: true,
        requested: false,
        explicit: false,
        runtime_running: false,
        visible: false,
        returned_at: None,
        has_open: false,
    }
}

#[test]
fn missing_binaries_are_never_asked_but_their_files_are_read() {
    let start = Instant::now();
    let state = WatchState::default();
    let missing = WatchInput {
        installed: false,
        explicit: true,
        requested: true,
        visible: true,
        runtime_running: true,
        ..input()
    };
    assert_eq!(state.step(&missing, start), Step::Idle);
    let on_disk = WatchInput {
        disk_store: true,
        ..missing
    };
    assert_eq!(state.step(&on_disk, start), Step::Scan { protocol: false });
}

#[test]
fn protocol_polls_wait_for_someone_looking() {
    let start = Instant::now();
    let at = |seconds: u64| start + Duration::from_secs(seconds);
    let mut state = WatchState::default();
    for disk_store in [false, true] {
        for runtime_running in [false, true] {
            let hidden = WatchInput {
                disk_store,
                runtime_running,
                requested: true,
                ..input()
            };
            assert!(
                !state.protocol_due(&hidden, start),
                "starting up hidden asks nobody"
            );
            let looking = WatchInput {
                visible: true,
                ..hidden
            };
            assert_eq!(
                state.protocol_due(&looking, start),
                !disk_store || runtime_running,
                "first look, unless the disk can answer"
            );
        }
    }
    state.last_protocol = Some(start);
    state.last_scan = Some(start);
    for disk_store in [false, true] {
        for runtime_running in [false, true] {
            let hidden = WatchInput {
                disk_store,
                runtime_running,
                has_open: true,
                returned_at: Some(at(1)),
                ..input()
            };
            assert!(!hidden.visible);
            assert!(!state.protocol_due(&hidden, at(24 * 3600)));
        }
    }
    let visible = WatchInput {
        visible: true,
        ..input()
    };
    assert!(!state.protocol_due(&visible, at(599)));
    assert!(state.protocol_due(&visible, at(600)), "slow revisit");
    let disk = WatchInput {
        disk_store: true,
        ..visible
    };
    assert!(
        !state.protocol_due(&disk, at(24 * 3600)),
        "disk stores list from disk"
    );
    let running = WatchInput {
        runtime_running: true,
        ..disk
    };
    assert!(!state.protocol_due(&running, at(59)));
    assert!(
        state.protocol_due(&running, at(60)),
        "a running agent is cheap to ask"
    );

    state.session_change = Some(at(10));
    assert!(!state.protocol_due(&visible, at(59)));
    assert!(
        state.protocol_due(&visible, at(60)),
        "its session folder changed"
    );
    state.session_change = Some(start - Duration::from_secs(1));
    assert!(
        !state.protocol_due(&visible, at(60)),
        "a change it already saw"
    );
    state.session_change = None;

    let open = WatchInput {
        has_open: true,
        ..visible
    };
    assert!(
        state.protocol_due(&open, at(60)),
        "an open thread stays fresh"
    );
    let returned = WatchInput {
        returned_at: Some(at(30)),
        ..visible
    };
    assert!(!state.protocol_due(&returned, at(119)));
    assert!(state.protocol_due(&returned, at(120)), "someone came back");
    let earlier = WatchInput {
        returned_at: Some(start - Duration::from_secs(1)),
        ..visible
    };
    assert!(!state.protocol_due(&earlier, at(120)));

    let explicit = WatchInput {
        explicit: true,
        ..input()
    };
    state.retry_at = Some(at(3600));
    assert!(state.protocol_due(&explicit, at(1)), "the user asked");
    assert!(!state.protocol_due(&visible, at(3599)), "backing off");
    assert!(state.protocol_due(&visible, at(3600)));
}

#[test]
fn scans_follow_changes_and_fall_back_slowly() {
    let start = Instant::now();
    let at = |seconds: u64| start + Duration::from_secs(seconds);
    let mut state = WatchState {
        last_protocol: Some(start),
        last_scan: Some(start),
        ..WatchState::default()
    };
    let protocol_only = input();
    assert_eq!(state.step(&protocol_only, at(3600)), Step::Idle);
    let changed = WatchInput {
        requested: true,
        visible: true,
        ..input()
    };
    assert_eq!(state.step(&changed, at(1)), Step::Scan { protocol: false });
    let watched = WatchInput {
        disk_store: true,
        ..input()
    };
    assert_eq!(state.step(&watched, at(59)), Step::Idle);
    assert_eq!(state.step(&watched, at(60)), Step::Scan { protocol: false });

    // Nobody looks: changes wait for the fallback scan instead of re-reading on every write.
    let written = WatchInput {
        requested: true,
        ..watched
    };
    assert_eq!(state.step(&written, at(5)), Step::Idle);
    assert_eq!(state.step(&written, at(60)), Step::Scan { protocol: false });
    let seen = WatchInput {
        visible: true,
        ..written
    };
    assert_eq!(state.step(&seen, at(5)), Step::Scan { protocol: false });
    let refreshed = WatchInput {
        explicit: true,
        ..written
    };
    assert_eq!(state.step(&refreshed, at(5)), Step::Scan { protocol: true });
    let first = WatchState::default();
    assert_eq!(
        first.step(
            &WatchInput {
                requested: true,
                ..protocol_only
            },
            at(0)
        ),
        Step::Scan { protocol: false },
        "the first scan reads what it can without asking"
    );
    let unwatched = WatchInput {
        fully_watched: false,
        ..watched
    };
    assert_eq!(
        state.step(&unwatched, at(5)),
        Step::Scan { protocol: false }
    );
    state
        .queue
        .push((summary("kiro", record("queued")), "mark".into()));
    assert_eq!(
        state.step(&protocol_only, at(1)),
        Step::Drain { protocol: false }
    );
    state.queue_protocol = true;
    let looking = WatchInput {
        visible: true,
        ..input()
    };
    assert_eq!(state.step(&looking, at(1)), Step::Drain { protocol: true });
    assert_eq!(
        state.step(&protocol_only, at(1)),
        Step::Drain { protocol: false },
        "nobody looks any more"
    );
    state.queue_protocol = false;
    assert_eq!(state.step(&changed, at(1)), Step::Scan { protocol: false });

    // Files changed that only the agent itself can list.
    let disk_changed = WatchInput {
        requested: true,
        visible: true,
        ..watched
    };
    state.queue.clear();
    assert_eq!(
        state.step(&disk_changed, at(1)),
        Step::Scan { protocol: false },
        "read from disk until the files turn out not to list everything"
    );
    state.offline = Some(false);
    assert_eq!(
        state.step(&disk_changed, at(1)),
        Step::Scan { protocol: true }
    );
    assert_eq!(
        state.step(
            &WatchInput {
                visible: false,
                ..disk_changed
            },
            at(1)
        ),
        Step::Idle,
        "nobody looks"
    );
    state.offline = Some(true);
    assert_eq!(
        state.step(&disk_changed, at(1)),
        Step::Scan { protocol: false }
    );
}

#[test]
fn failures_back_off_and_log_once() {
    let now = Instant::now();
    let mut state = WatchState::default();
    assert!(state.failed_with(true, "ACP binary not found", now));
    assert_eq!(state.retry_at, Some(now + RETRY_FIRST));
    assert!(!state.failed_with(true, "ACP binary not found", now));
    assert_eq!(state.retry_at, Some(now + RETRY_FIRST * 2));
    for _ in 0..10 {
        state.failed_with(true, "ACP binary not found", now);
    }
    assert_eq!(state.retry_at, Some(now + RETRY_MAX));
    assert!(
        state.failed_with(true, "signed out", now),
        "a different error is new"
    );
    state.succeeded(true);
    assert_eq!(state.retry_at, None);
    assert!(
        state.failed_with(true, "signed out", now),
        "logged again after recovering"
    );
    assert_eq!(state.retry_at, Some(now + RETRY_FIRST));
    assert!(state.failed_with(false, "inventory", now));
    assert_eq!(
        state.retry_at,
        Some(now + RETRY_FIRST),
        "disk errors do not delay asking"
    );
}

struct CountingAgent {
    id: &'static str,
    listing: Mutex<Vec<SessionRecord>>,
    listed: std::sync::atomic::AtomicUsize,
    reads: std::sync::atomic::AtomicUsize,
}

impl CountingAgent {
    fn new(id: &'static str, records: Vec<SessionRecord>) -> Arc<Self> {
        Arc::new(Self {
            id,
            listing: Mutex::new(records),
            listed: Default::default(),
            reads: Default::default(),
        })
    }

    fn listed(&self) -> usize {
        self.listed.load(Ordering::SeqCst)
    }

    fn reads(&self) -> usize {
        self.reads.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl Agent for CountingAgent {
    fn id(&self) -> &str {
        self.id
    }

    async fn info(&self) -> AgentInfo {
        let mut info = crate::registry::disabled_info(self.id);
        info.installed = true;
        info
    }

    async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
        unreachable!()
    }

    async fn options(
        &self,
        _: Option<&Path>,
        _: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        Err(AgentError::new(ErrorCode::AgentUnavailable, "no options"))
    }

    async fn list(&self, _: Option<String>) -> Result<SessionPage> {
        self.listed.fetch_add(1, Ordering::SeqCst);
        Ok(SessionPage {
            sessions: self.listing.lock().unwrap().clone(),
            ..SessionPage::default()
        })
    }

    async fn list_without_runtime(&self) -> Result<Option<SessionPage>> {
        Ok((self.id == "antigravity").then(|| SessionPage {
            sessions: self.listing.lock().unwrap().clone(),
            ..SessionPage::default()
        }))
    }

    async fn read(&self, id: &str, _: Option<&Path>) -> Result<Transcript> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        if id.starts_with("no-replay") {
            return Err(AgentError::new(ErrorCode::NotResumable, "no replay"));
        }
        if id.starts_with("missing") {
            return Err(AgentError::new(ErrorCode::NotFound, "session not found"));
        }
        Ok(Transcript::default())
    }

    async fn start(&self, _: StartRequest, _: EventSink) -> Result<Arc<dyn Session>> {
        unreachable!()
    }

    async fn attach(&self, _: &str, _: Option<&Path>, _: EventSink) -> Result<Arc<dyn Session>> {
        unreachable!()
    }

    async fn shutdown(&self) {}
}

#[tokio::test]
async fn an_agent_that_cannot_replay_history_shows_a_notice() {
    let root = tempfile::tempdir().unwrap();
    let mut untitled = record("no-replay-1");
    untitled.title = String::new();
    let agent = CountingAgent::new("kiro", vec![untitled]);
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["kiro"]);
    let core = Core::new(home, registry);
    core.refresh_history().await;
    let saved = core.store.get("kiro:no-replay-1").unwrap().unwrap();
    assert_eq!(saved.title, UNTITLED);
    let agent: Arc<dyn Agent> = agent;
    let (transcript, became_read_only) = core
        .read_history_for_view(&agent, &saved, true)
        .await
        .unwrap();
    assert!(!became_read_only);
    assert_eq!(
        core.read_history_items(&agent, &saved)
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotResumable,
        "indexing keeps what it has"
    );
    assert!(matches!(
        &transcript.items[..],
        [item] if matches!(&item.kind, ItemKind::Notice { text, .. }
            if text.contains("You can still continue"))
    ));
}

#[tokio::test]
async fn known_acp_thread_returning_not_found_opens_read_only_while_unknown_fails() {
    let root = tempfile::tempdir().unwrap();
    let agent = CountingAgent::new("kiro", vec![record("missing-1")]);
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["kiro"]);
    let core = Core::new(home, registry);
    core.refresh_history().await;

    let opened = core.open_thread("kiro:missing-1", None).await.unwrap();
    assert!(!opened.thread.resumable);
    assert!(matches!(
        &opened.items[..],
        [item] if matches!(&item.kind, ItemKind::Notice { text, .. }
            if !text.contains("You can still continue"))
    ));
    assert!(!core.store.get("kiro:missing-1").unwrap().unwrap().resumable);

    let unknown_err = core
        .open_thread("kiro:missing-unknown", None)
        .await
        .unwrap_err();
    assert_eq!(unknown_err.code, ErrorCode::NotFound);
}

#[cfg(feature = "antigravity-store")]
#[tokio::test]
async fn only_new_content_reindexes_a_transcript() {
    let root = tempfile::tempdir().unwrap();
    let store = root.path().join("antigravity-cli");
    fs::create_dir_all(store.join("conversations")).unwrap();
    let conversation = store.join("conversations/conversation.db");
    fs::write(&conversation, b"first").unwrap();
    let mut listed = record("conversation");
    listed.updated_at = 10;
    let agent = CountingAgent::new("antigravity", vec![listed.clone()]);
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>])
        .unwrap()
        .watch_history("antigravity", vec![store.clone()]);
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["antigravity"]);
    let core = Core::new(home, registry);
    core.refresh_history().await;
    assert_eq!(agent.reads(), 1);
    core.refresh_history().await;
    assert_eq!(agent.reads(), 1, "nothing changed");

    listed.title = "Renamed by the agent".into();
    listed.updated_at = 11;
    listed.preview = Some("A summary rewrite".into());
    *agent.listing.lock().unwrap() = vec![listed.clone()];
    core.refresh_history().await;
    assert_eq!(agent.reads(), 1, "metadata alone keeps the transcript");
    let saved = core.store.get("antigravity:conversation").unwrap().unwrap();
    assert_eq!(saved.title, "Renamed by the agent");

    fs::write(&conversation, b"first and second").unwrap();
    core.refresh_history().await;
    assert_eq!(agent.reads(), 2, "the conversation file changed");

    // An index written before content marks existed keeps its transcript too.
    core.store.execute_for_test(
        "UPDATE threads SET indexed = mark WHERE id = 'antigravity:conversation';
             UPDATE message_items SET mark = (SELECT mark FROM threads WHERE id = thread);",
    );
    core.refresh_history().await;
    assert_eq!(
        agent.reads(),
        2,
        "a legacy mark that holds the content is retagged"
    );
    let (_, _, indexed) = core
        .store
        .marks("antigravity")
        .unwrap()
        .into_iter()
        .map(|(id, mark, indexed)| (id, mark.unwrap(), indexed.unwrap()))
        .find(|(id, _, _)| id == "antigravity:conversation")
        .unwrap();
    assert!(indexed.starts_with("false:"), "{indexed}");

    let wal = conversation.with_extension("db-wal");
    fs::write(&wal, b"uncheckpointed data").unwrap();
    core.refresh_history().await;
    assert_eq!(agent.reads(), 3);
    core.store.execute_for_test(
        "UPDATE threads SET indexed = mark || '|lunee' WHERE id = 'antigravity:conversation';
             UPDATE message_items SET mark = (SELECT indexed FROM threads WHERE id = thread);",
    );
    fs::remove_file(wal).unwrap();
    core.refresh_history().await;
    assert_eq!(
        agent.reads(),
        4,
        "a missing WAL invalidates the legacy index"
    );
    core.refresh_history().await;
    assert_eq!(agent.reads(), 4, "the replacement index stays current");
}

#[cfg(feature = "antigravity-store")]
#[tokio::test(start_paused = true)]
async fn idle_history_work_stops_when_nothing_changes() {
    let root = tempfile::tempdir().unwrap();
    let store = root.path().join("antigravity-cli");
    fs::create_dir_all(store.join("conversations")).unwrap();
    fs::write(store.join("conversations/conversation.db"), b"db").unwrap();
    let disk = CountingAgent::new("antigravity", vec![record("conversation")]);
    let protocol = CountingAgent::new("kiro", vec![record("session")]);
    let registry = Registry::new([
        disk.clone() as Arc<dyn Agent>,
        protocol.clone() as Arc<dyn Agent>,
    ])
    .unwrap()
    .watch_history("antigravity", vec![store]);
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["antigravity", "kiro"]);
    let core = Core::new(home, registry);
    tokio::spawn(core.clone().history_worker());

    time::sleep(Duration::from_secs(2 * 3600)).await;
    assert_eq!(disk.listed(), 0, "read from disk");
    assert_eq!(protocol.listed(), 0, "nobody looks, so nobody is asked");
    assert!(core
        .store
        .get("antigravity:conversation")
        .unwrap()
        .is_some());
    assert_eq!(
        disk.reads() + protocol.reads(),
        0,
        "nothing started to read"
    );

    let window = core.presence_join("local");
    core.set_presence(window.id(), true);
    // The window's heartbeat keeps it counted as on screen.
    let on_screen = |seconds: u64| {
        let core = core.clone();
        let id = window.id();
        async move {
            for _ in 0..seconds / 5 {
                time::sleep(Duration::from_secs(5)).await;
                core.heard_from(id);
            }
        }
    };
    on_screen(10).await;
    assert_eq!(protocol.listed(), 1, "asked once a window is on screen");
    assert_eq!(protocol.reads(), 1);
    on_screen(9 * 60).await;
    assert_eq!(protocol.listed(), 1);
    on_screen(60).await;
    assert_eq!(protocol.listed(), 2, "slow revisit while visible");
    assert_eq!(disk.listed(), 0, "a disk store never needs the agent");

    core.set_presence(window.id(), false);
    time::sleep(Duration::from_secs(3600)).await;
    assert_eq!(protocol.listed(), 2);
    assert_eq!(disk.reads() + protocol.reads(), 1, "nothing indexed twice");

    core.request_history_refresh();
    time::sleep(Duration::from_secs(10)).await;
    assert_eq!(disk.listed(), 1, "an explicit refresh asks every agent");
    assert_eq!(protocol.listed(), 3);
}

#[tokio::test]
async fn reconciles_unique_offline_session_alias_and_rekeys_tab_groups() {
    let root = tempfile::tempdir().unwrap();
    let temp_record = SessionRecord {
        title: "Audit repo".into(),
        cwd: Some("/repo".into()),
        created_at: Some(1_000),
        updated_at: 2_000,
        model: Some("opus".into()),
        ..record("temp-id")
    };
    let real_record = SessionRecord {
        title: "Audit repo".into(),
        cwd: Some("/repo/".into()),
        created_at: None,
        updated_at: 0,
        model: None,
        ..record("real-id")
    };
    let agent = CountingAgent::new("kiro", vec![temp_record, real_record.clone()]);
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["kiro"]);
    home.change_state(|state| {
        let mut overlay = crate::home::ThreadOverlay {
            created_here: true,
            ..crate::home::ThreadOverlay::default()
        };
        overlay.options.insert("model".into(), "opus".into());
        state.threads.insert("kiro:temp-id".into(), overlay);
        let groups = serde_json::json!({
            "antigravity:root": {
                "tabs": ["antigravity:root", "kiro:temp-id"],
                "activeId": "kiro:temp-id"
            }
        });
        state.tab_groups = Some(groups.clone());
        state
            .prefs
            .insert("local".into(), serde_json::json!({ "tabGroups": groups }));
    })
    .unwrap();
    let core = Core::new(home, registry);
    let mut events = core.events.subscribe();

    // First scan indexes both rows (reproducing the existing duplicate DB state).
    core.refresh_history().await;
    assert!(core.store.get("kiro:temp-id").unwrap().is_some());
    assert!(core.store.get("kiro:real-id").unwrap().is_some());

    // Next scan only sees the canonical cloud id; temp-id must be re-keyed to real-id.
    *agent.listing.lock().unwrap() = vec![real_record];
    core.refresh_history().await;

    assert!(core.store.get("kiro:temp-id").unwrap().is_none());
    let saved = core.store.get("kiro:real-id").unwrap().unwrap();
    assert_eq!(saved.source, lunee_proto::ThreadSource::Lunee);
    assert_eq!(saved.created_at, Some(1_000));
    assert_eq!(saved.updated_at, 2_000);
    assert_eq!(saved.model.as_deref(), Some("opus"));
    assert_eq!(
        core.home.prefs("local")["tabGroups"],
        serde_json::json!({
            "antigravity:root": {
                "tabs": ["antigravity:root", "kiro:real-id"],
                "activeId": "kiro:real-id"
            }
        })
    );
    let mut saw_resync = false;
    while let Ok(event) = events.try_recv() {
        if matches!(&*event, ServerEvent::AppResync {}) {
            saw_resync = true;
        }
    }
    assert!(saw_resync, "expected AppResync after tab_groups rekey");
}

#[tokio::test]
async fn an_archived_session_stays_archived_when_a_listing_misses_it_once() {
    let root = tempfile::tempdir().unwrap();
    let agent = CountingAgent::new("kiro", vec![record("kept"), record("archived")]);
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["kiro"]);
    home.change_state(|state| {
        for (id, archived) in [("kiro:archived", Some(true)), ("kiro:kept", None)] {
            let overlay = crate::home::ThreadOverlay {
                archived,
                created_here: true,
                ..crate::home::ThreadOverlay::default()
            };
            state.threads.insert(id.into(), overlay);
        }
    })
    .unwrap();
    let core = Core::new(home, registry);
    core.refresh_history().await;

    *agent.listing.lock().unwrap() = Vec::new();
    core.refresh_history().await;
    assert!(core.store.get("kiro:archived").unwrap().is_none());
    assert!(core.store.get("kiro:kept").unwrap().is_none());

    *agent.listing.lock().unwrap() = vec![record("kept"), record("archived")];
    core.refresh_history().await;
    let archived = |id: &str| core.overlay(core.store.get(id).unwrap().unwrap()).archived;
    assert!(archived("kiro:archived"));
    assert!(!archived("kiro:kept"));
    assert!(!core.created_here("kiro:kept"));
}

#[tokio::test]
async fn archived_and_deleted_sessions_stay_away_when_their_agent_updates_them() {
    let root = tempfile::tempdir().unwrap();
    let ids = ["archived", "deleted"];
    let agent = CountingAgent::new("kiro", ids.map(record).to_vec());
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["kiro"]);
    let core = Core::new(home, registry);
    core.refresh_history().await;
    let archive = |archived| lunee_proto::rpc::ThreadUpdateParams {
        thread_id: "kiro:archived".into(),
        title: None,
        archived: Some(archived),
        pinned: None,
        auto_deny: None,
    };
    core.update_thread(archive(true)).unwrap();
    core.delete_thread("kiro:deleted", &[]).await.unwrap();

    let listed = |include_archived| {
        core.threads(lunee_proto::rpc::ThreadsListParams {
            include_archived: Some(include_archived),
            ..Default::default()
        })
        .unwrap()
        .threads
        .into_iter()
        .map(|thread| (thread.id, thread.archived))
        .collect::<Vec<_>>()
    };
    let updated = ids.map(|id| SessionRecord {
        updated_at: 9_000,
        ..record(id)
    });
    for listing in [updated.to_vec(), Vec::new(), updated.to_vec()] {
        let shown = !listing.is_empty();
        *agent.listing.lock().unwrap() = listing;
        core.refresh_history().await;
        assert_eq!(listed(false), []);
        let archived = shown.then(|| ("kiro:archived".to_owned(), true));
        assert_eq!(listed(true), archived.into_iter().collect::<Vec<_>>());
    }

    core.update_thread(archive(false)).unwrap();
    assert_eq!(listed(false), [("kiro:archived".to_owned(), false)]);
}

#[tokio::test]
async fn does_not_reconcile_ambiguous_session_aliases() {
    let root = tempfile::tempdir().unwrap();
    let temp_record = SessionRecord {
        title: "Same title".into(),
        cwd: Some("/repo".into()),
        created_at: Some(1_000),
        updated_at: 2_000,
        ..record("temp-id")
    };
    let real_a = SessionRecord {
        title: "Same title".into(),
        cwd: Some("/repo".into()),
        ..record("real-a")
    };
    let real_b = SessionRecord {
        title: "Same title".into(),
        cwd: Some("/repo".into()),
        ..record("real-b")
    };
    let agent = CountingAgent::new("kiro", vec![temp_record]);
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    enable(&home, &["kiro"]);
    home.change_state(|state| {
        state.threads.insert(
            "kiro:temp-id".into(),
            crate::home::ThreadOverlay {
                created_here: true,
                ..crate::home::ThreadOverlay::default()
            },
        );
        state.tab_groups = Some(serde_json::json!({
            "antigravity:root": {
                "tabs": ["antigravity:root", "kiro:temp-id"],
                "activeId": "kiro:temp-id"
            }
        }));
    })
    .unwrap();
    let core = Core::new(home, registry);
    core.refresh_history().await;

    *agent.listing.lock().unwrap() = vec![real_a, real_b];
    core.refresh_history().await;

    assert!(!core.created_here("kiro:real-a"));
    assert!(!core.created_here("kiro:real-b"));
    assert_eq!(
        core.home.prefs("local")["tabGroups"],
        serde_json::json!({
            "antigravity:root": {
                "tabs": ["antigravity:root", "kiro:temp-id"],
                "activeId": "kiro:temp-id"
            }
        })
    );
}
