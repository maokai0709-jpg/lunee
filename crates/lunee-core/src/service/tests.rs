use super::options::option_key;
use super::options::{cache_options, normalize_agent_options, options_version};
use super::*;
use serde_json::json;

#[test]
fn data_dir_matches_quick_chat_folders_when_reached_through_a_link() {
    let root = tempfile::tempdir().unwrap();
    let real = root.path().join("moved");
    let link = root.path().join(".lunee");
    std::fs::create_dir(&real).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real, &link).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd")
        .arg("/c")
        .arg("mklink")
        .arg("/J")
        .arg(&link)
        .arg(&real)
        .output()
        .unwrap()
        .status
        .success());
    let home = Home::open(link, root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let chat = core.home.create_scratch_dir("Quick question").unwrap();
    let data_dir = std::path::PathBuf::from(core.app_info(false).data_dir);
    assert_eq!(chat.parent(), Some(data_dir.join("scratch").as_path()));
    assert_eq!(data_dir, files::normalize(&real));
}

#[test]
fn only_reconfigured_agents_lose_their_cached_options() {
    let mut previous = Settings::default();
    previous.agents.insert(
        "codex".into(),
        AgentSettings {
            enabled: true,
            ..Default::default()
        },
    );
    previous
        .agents
        .insert("claude".into(), AgentSettings::default());
    let mut current = previous.clone();
    current
        .agents
        .get_mut("codex")
        .unwrap()
        .env
        .insert("EXAMPLE".into(), "1".into());
    current
        .agents
        .insert("kiro".into(), AgentSettings::default());
    assert_eq!(
        reconfigured_agents(&previous, &current),
        BTreeSet::from(["codex".to_owned(), "kiro".to_owned()])
    );
    let key = option_key("codex", Some("1.0"), None, &BTreeMap::new()).unwrap();
    assert_eq!(option_key_agent(&key).as_deref(), Some("codex"));
}

#[test]
fn models_an_agent_withdrew_leave_every_folder() {
    let mut state = crate::home::State::default();
    let offer = |models: &[&str]| AgentOptionsResult {
        options: serde_json::from_value(json!([{
            "id": "model", "name": "Model", "category": "model", "currentValue": models[0],
            "choices": models.iter().map(|model| json!({"name": model, "value": model}))
                .collect::<Vec<_>>(),
        }]))
        .unwrap(),
        commands: Vec::new(),
        needs_session: false,
    };
    let key = |agent: &str, cwd: &str, model: Option<&str>| {
        let selected = model
            .map(|model| BTreeMap::from([("model".to_owned(), model.to_owned())]))
            .unwrap_or_default();
        option_key(agent, Some("1"), Some(Path::new(cwd)), &selected).unwrap()
    };
    cache_options(
        &mut state,
        key("devin", "/a", None),
        offer(&["free", "pro"]),
    );
    cache_options(
        &mut state,
        key("devin", "/a", Some("pro")),
        offer(&["pro", "free"]),
    );
    cache_options(
        &mut state,
        key("devin", "/b", None),
        offer(&["free", "pro"]),
    );
    cache_options(
        &mut state,
        key("other", "/b", None),
        offer(&["free", "pro"]),
    );

    // Another folder may have models of its own, so a folder seen first withdraws nothing.
    cache_options(&mut state, key("devin", "/c", None), offer(&["free"]));
    assert_eq!(state.options.len(), 5);

    cache_options(&mut state, key("devin", "/a", None), offer(&["free"]));
    assert_eq!(
        state.options.keys().cloned().collect::<BTreeSet<_>>(),
        BTreeSet::from([
            key("devin", "/a", None),
            key("devin", "/c", None),
            key("other", "/b", None)
        ])
    );
}

#[test]
fn option_cache_keeps_the_current_agent_version_and_a_few_entries() {
    let mut state = crate::home::State::default();
    let empty = || AgentOptionsResult {
        options: Vec::new(),
        commands: Vec::new(),
        needs_session: false,
    };
    let key = |agent: &str, version: Option<&str>, cwd: &str, model: Option<&str>| {
        let selected = model
            .map(|model| BTreeMap::from([("model".to_owned(), model.to_owned())]))
            .unwrap_or_default();
        option_key(agent, version, Some(Path::new(cwd)), &selected).unwrap()
    };
    cache_options(&mut state, key("codex", Some("1"), "/a", None), empty());
    cache_options(&mut state, key("claude", Some("1"), "/a", None), empty());
    cache_options(&mut state, key("codex", Some("2"), "/a", None), empty());
    assert!(!state
        .options
        .contains_key(&key("codex", Some("1"), "/a", None)));
    assert!(state
        .options
        .contains_key(&key("claude", Some("1"), "/a", None)));
    cache_options(&mut state, key("codex", None, "/a", None), empty());
    assert!(state
        .options
        .contains_key(&key("codex", Some("2"), "/a", None)));

    for index in 0..29 {
        let cwd = format!("/folder{index}");
        cache_options(&mut state, key("codex", Some("2"), &cwd, None), empty());
    }
    for model in ["x", "y"] {
        cache_options(
            &mut state,
            key("codex", Some("2"), "/a", Some(model)),
            empty(),
        );
    }
    let codex = |state: &crate::home::State| {
        state
            .options
            .keys()
            .filter(|key| option_key_agent(key).as_deref() == Some("codex"))
            .count()
    };
    assert_eq!(codex(&state), 32);
    cache_options(&mut state, key("codex", Some("2"), "/b", None), empty());
    assert_eq!(codex(&state), 32);
    assert!(state
        .options
        .contains_key(&key("codex", Some("2"), "/b", None)));
    assert!(!state
        .options
        .contains_key(&key("codex", Some("2"), "/a", Some("y"))));
    assert!(state
        .options
        .contains_key(&key("codex", Some("2"), "/a", None)));
}

#[tokio::test]
async fn chosen_storage_folders_hold_new_quick_chats_and_the_voice_models() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let set = |kind, path: Option<&Path>| {
        core.set_storage(StorageSetParams {
            kind,
            path: path.map(|path| path.to_string_lossy().into_owned()),
        })
    };

    let earlier = core.home.create_scratch_dir("Earlier").unwrap();
    let chats = root.path().join("Chats");
    let status = set(StorageKind::QuickChats, Some(&chats)).await.unwrap();
    let chats = files::normalize(&chats);
    assert_eq!(status.quick_chats.path, chats.to_string_lossy());
    assert_eq!(status.earlier_quick_chats.len(), 1);
    let info = core.app_info(false);
    assert_eq!(info.quick_chat_dirs[0], chats.to_string_lossy());
    assert_eq!(info.quick_chat_dirs.len(), 2);
    let chat = core.home.create_scratch_dir("Later").unwrap();
    assert_eq!(chat.parent(), Some(chats.as_path()));
    assert_eq!(core.option_cache_cwd(Some(&chat)), Some(chats.clone()));
    assert_eq!(core.option_cache_cwd(Some(&earlier)), Some(chats.clone()));

    let default_voice = core.home.voice_root().unwrap();
    let model = Path::new("models").join("sense-voice").join("model.onnx");
    std::fs::create_dir_all(default_voice.join(&model).parent().unwrap()).unwrap();
    std::fs::write(default_voice.join(&model), b"weights").unwrap();
    let voice = root.path().join("Voice models");
    std::fs::create_dir(&voice).unwrap();
    assert!(set(StorageKind::Voice, Some(&chats)).await.is_err());
    let status = set(StorageKind::Voice, Some(&voice)).await.unwrap();
    assert!(status.voice.custom);
    assert_eq!(status.voice.bytes, 7);
    assert_eq!(core.home.voice_root().unwrap(), files::normalize(&voice));
    assert!(!default_voice.exists());
    assert_eq!(std::fs::read(voice.join(&model)).unwrap(), b"weights");

    let status = set(StorageKind::Voice, None).await.unwrap();
    assert!(!status.voice.custom);
    assert_eq!(
        std::fs::read(default_voice.join(&model)).unwrap(),
        b"weights"
    );
    assert!(!voice.exists());
    set(StorageKind::QuickChats, None).await.unwrap();
    assert_eq!(
        core.app_info(false).quick_chat_dirs,
        [
            core.home
                .default_dir("scratch")
                .to_string_lossy()
                .into_owned(),
            chats.to_string_lossy().into_owned()
        ]
    );
}

#[tokio::test]
async fn project_archive_only_changes_inactive_unpinned_roots_in_that_project() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("project");
    let other = root.path().join("other");
    for path in [&project, &other] {
        std::fs::create_dir(path).unwrap();
    }
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    for (native_id, cwd, live, pinned) in [
        ("first", &project, false, false),
        ("second", &project, false, false),
        ("active", &project, true, false),
        ("pinned", &project, false, true),
        ("elsewhere", &other, false, false),
    ] {
        let mut thread = summary(
            "deepseek",
            SessionRecord {
                native_id: native_id.into(),
                title: native_id.into(),
                preview: None,
                cwd: Some(cwd.clone()),
                created_at: None,
                updated_at: 1,
                source: ThreadSource::Cli,
                origin: None,
                model: None,
                resumable: true,
                parent_native_id: None,
                internal: false,
            },
        );
        thread.live = live;
        core.store.attached(&thread, &thread.title).unwrap();
        if pinned {
            core.update_thread(ThreadUpdateParams {
                auto_deny: None,
                thread_id: thread.id,
                pinned: Some(true),
                archived: None,
                title: None,
            })
            .unwrap();
        }
    }
    let archive = || async {
        core.archive_project_threads_everywhere(ProjectArchiveParams {
            thread_ids: None,
            path: project.to_string_lossy().into_owned(),
        })
        .await
        .unwrap()
        .archived_count
    };
    assert_eq!(archive().await, 2);
    assert_eq!(archive().await, 0);
    for (id, archived) in [
        ("first", true),
        ("second", true),
        ("active", false),
        ("pinned", false),
        ("elsewhere", false),
    ] {
        let thread = core.store.get(&format!("deepseek:{id}")).unwrap().unwrap();
        assert_eq!(core.overlay(thread).archived, archived);
    }
    let restored = core
        .update_thread(ThreadUpdateParams {
            auto_deny: None,
            thread_id: "deepseek:first".into(),
            pinned: None,
            archived: Some(false),
            title: None,
        })
        .unwrap();
    assert!(!restored.archived);
}

#[test]
fn theme_watch_tracks_only_local_preferences() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    home.change_state(|state| {
        state
            .prefs
            .insert("local".into(), json!({"theme":"dark", "themeBg":"#f5edd8"}))
    })
    .unwrap();
    let core = Core::new(home, Registry::default());
    let mut theme = core.theme_watch();
    assert_eq!(theme.borrow().theme.as_deref(), Some("dark"));
    assert_eq!(theme.borrow().background.as_deref(), Some("#f5edd8"));
    core.prefs_set("remote", json!({"theme":"light", "themeBg":"#ffffff"}))
        .unwrap();
    assert!(!theme.has_changed().unwrap());
    for expected in ["light", "system"] {
        core.prefs_set("local", json!({"theme":expected, "themeBg":"#f5edd8"}))
            .unwrap();
        assert!(theme.has_changed().unwrap());
        assert_eq!(theme.borrow_and_update().theme.as_deref(), Some(expected));
    }
    core.prefs_set("local", json!({"theme":"system", "themeBg":"#FEF9EF"}))
        .unwrap();
    assert!(theme.has_changed().unwrap());
    assert_eq!(
        theme.borrow_and_update().background.as_deref(),
        Some("#FEF9EF")
    );
    for (invalid, changed) in [("red", true), ("#12345", false)] {
        core.prefs_set("local", json!({"theme":"system", "themeBg":invalid}))
            .unwrap();
        assert_eq!(theme.has_changed().unwrap(), changed);
        assert_eq!(theme.borrow_and_update().background, None);
    }
    core.prefs_set("local", json!({})).unwrap();
    assert_eq!(*theme.borrow_and_update(), WindowTheme::default());
}

#[test]
fn thread_pin_persists_in_local_state_and_publishes() {
    let root = tempfile::tempdir().unwrap();
    let app_dir = root.path().join(".lunee");
    let home = Home::open(app_dir.clone(), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let thread = summary(
        "devin",
        SessionRecord {
            native_id: "stored".into(),
            title: "Original".into(),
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
        },
    );
    core.store.mark(&thread, None, "1", &thread.title).unwrap();
    let mut events = core.events.subscribe();
    let update = |core: &Core, pinned| {
        core.update_thread(ThreadUpdateParams {
            auto_deny: None,
            thread_id: thread.id.clone(),
            pinned,
            title: None,
            archived: None,
        })
        .unwrap()
    };
    assert!(update(&core, Some(true)).pinned);
    assert!(
        matches!(&*events.try_recv().unwrap(), ServerEvent::ThreadsUpserted { threads } if threads[0].pinned)
    );
    assert!(!core.store.get(&thread.id).unwrap().unwrap().pinned);
    let state: Value =
        serde_json::from_slice(&std::fs::read(app_dir.join("state.json")).unwrap()).unwrap();
    assert_eq!(state["threads"][&thread.id]["pinned"], true);
    drop(core);
    let home = Home::open(app_dir, root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    assert!(core.threads(ThreadsListParams::default()).unwrap().threads[0].pinned);
    assert!(update(&core, None).pinned);
    assert!(!update(&core, Some(false)).pinned);
}

#[cfg(feature = "acp")]
#[tokio::test]
async fn agents_missing_at_startup_are_found_again_without_a_restart() {
    // An entry that knows the full path sees the file itself; one that only knows a command
    // name, like a desktop app's bundled CLI, has to be located again.
    for (known_path, by_user) in [(true, false), (false, false), (false, true)] {
        let root = tempfile::tempdir().unwrap();
        let binary = root
            .path()
            .join(if cfg!(windows) { "late.exe" } else { "late" });
        let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
        let mut agents: serde_json::Map<_, _> = ["claude", "codex"]
            .into_iter()
            .chain(crate::registry::ACP_BUILTINS.iter().map(|preset| preset.id))
            .map(|id| (id.to_owned(), json!({"enabled": false})))
            .collect();
        agents.insert("late".into(), json!({"enabled": true}));
        let late = json!({
            "id": "late", "name": "Late", "command": binary, "args": [], "env": {}
        });
        home.update_settings(
            json!({"agents": agents, "customAcpAgents": [late]}),
            |_, _| Ok(()),
        )
        .unwrap();
        let mut at_startup = home.settings();
        if !known_path {
            at_startup.custom_acp_agents[0].command = "lunee-test-missing-agent".into();
        }
        let core = Core::new(home, Registry::from_settings(&at_startup).unwrap());
        let late = |agents: Vec<AgentInfo>| agents.into_iter().find(|a| a.id == "late").unwrap();
        assert!(!late(core.agents(false).await).installed);

        let _window = core.presence_join("local");
        let mut events = core.events.subscribe();
        core.refresh_binary_presence().await;
        assert!(events.try_recv().is_err());

        std::fs::write(&binary, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        if by_user {
            core.agents(true).await;
        } else {
            core.refresh_binary_presence().await;
            assert!(matches!(
                &*events.try_recv().unwrap(),
                ServerEvent::AgentChanged { agent } if agent.id == "late" && agent.installed
            ));
        }
        let found = late(core.agents(false).await);
        assert!(found.installed && found.path.is_some());
    }
}

#[tokio::test]
async fn desktop_notification_respects_settings_and_emits_navigation() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let mut notifications = core.notify_subscribe();
    let mut badge = core.badge_watch();
    let mut language = core.language_watch();
    assert_eq!(*badge.borrow(), BadgeParams::default());
    assert_eq!(*language.borrow(), None);
    let attention = BadgeParams {
        count: 3,
        tone: BadgeTone::Attention,
    };
    core.set_badge(attention);
    assert!(badge.has_changed().unwrap());
    assert_eq!(*badge.borrow_and_update(), attention);
    let input = BadgeParams {
        count: 3,
        tone: BadgeTone::Input,
    };
    core.set_badge(input);
    assert!(badge.has_changed().unwrap());
    assert_eq!(*badge.borrow_and_update(), input);
    core.prefs_set("local", json!({"language": "zh"})).unwrap();
    assert!(language.has_changed().unwrap());
    assert_eq!(language.borrow_and_update().as_deref(), Some("zh"));
    for expected in ["zh-Hant", "ja", "ko", "es", "de", "fr", "en", "system"] {
        core.prefs_set("local", json!({"language": expected}))
            .unwrap();
        assert!(language.has_changed().unwrap());
        assert_eq!(language.borrow_and_update().as_deref(), Some(expected));
    }
    for (invalid, changed) in [
        (json!({"language": 42}), true),
        (json!({"language": "pt"}), false),
    ] {
        core.prefs_set("local", invalid).unwrap();
        assert_eq!(language.has_changed().unwrap(), changed);
        assert_eq!(*language.borrow_and_update(), None);
    }
    let params = NotifyParams {
        title: "Finished".into(),
        body: "Done".into(),
        thread_id: Some("devin:stored".into()),
    };
    core.notify(params.clone());
    assert_eq!(
        notifications.try_recv().unwrap().thread_id,
        params.thread_id
    );
    core.update_settings(SettingsUpdateParams {
        patch: json!({"notifications": {"mode": "sound"}}),
    })
    .await
    .unwrap();
    assert!(core.home.settings().notifications_enabled);
    assert_eq!(
        core.home.settings().notifications.sound,
        NotificationSound::Glass
    );
    core.notify(params.clone());
    assert!(matches!(
        notifications.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    core.update_settings(SettingsUpdateParams {
        patch: json!({"notifications": {"mode": "notifications_and_sound", "sound": "marimba"}}),
    })
    .await
    .unwrap();
    assert_eq!(
        core.home.settings().notifications.sound,
        NotificationSound::Marimba
    );
    core.notify(params.clone());
    assert!(notifications.try_recv().is_ok());
    core.update_settings(SettingsUpdateParams {
        patch: json!({"notificationsEnabled": false}),
    })
    .await
    .unwrap();
    assert_eq!(
        core.home.settings().notifications.mode,
        NotificationMode::Off
    );
    core.notify(params);
    assert!(matches!(
        notifications.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    let mut events = core.events.subscribe();
    core.emit_navigate("devin:stored".into());
    assert!(
        matches!(&*events.try_recv().unwrap(), ServerEvent::AppNavigate { thread_id } if thread_id == "devin:stored")
    );
}

#[test]
fn thread_visibility_and_project_root_activity() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let records = [
        ("root", ThreadSource::Cli, None, "Root", None, None, false),
        ("exec", ThreadSource::Exec, None, "Exec", None, None, false),
        (
            "compact",
            ThreadSource::Unknown,
            Some("subAgentCompact"),
            "Compact",
            None,
            Some("codex:root"),
            false,
        ),
        (
            "lunee",
            ThreadSource::Lunee,
            None,
            "Lunee",
            None,
            None,
            false,
        ),
        (
            "projection",
            ThreadSource::Unknown,
            Some("history projection"),
            "Codex thread",
            None,
            None,
            false,
        ),
        (
            "child",
            ThreadSource::Cli,
            None,
            "Interactive child",
            None,
            Some("codex:root"),
            false,
        ),
        (
            "archived",
            ThreadSource::Cli,
            None,
            "Archived",
            None,
            None,
            true,
        ),
    ];
    for (position, (id, source, origin, title, preview, parent, archived)) in
        records.into_iter().enumerate()
    {
        let mut thread = summary(
            "codex",
            SessionRecord {
                native_id: id.into(),
                title: title.into(),
                preview: preview.map(str::to_owned),
                cwd: Some(root.path().into()),
                created_at: None,
                updated_at: position as i64 + 10,
                source,
                origin: origin.map(str::to_owned),
                model: None,
                resumable: true,
                parent_native_id: None,
                internal: false,
            },
        );
        thread.archived = archived;
        core.store.mark(&thread, parent, id, title).unwrap();
    }
    let list = |params| core.threads(params).unwrap().threads;
    let roots = list(ThreadsListParams::default());
    assert_eq!(
        roots
            .iter()
            .map(|thread| thread.native_id.as_str())
            .collect::<Vec<_>>(),
        ["lunee", "root"]
    );
    let all = list(ThreadsListParams {
        include_internal: Some(true),
        include_children: Some(true),
        ..Default::default()
    });
    let internal = all
        .iter()
        .filter(|thread| thread.internal)
        .map(|thread| thread.native_id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(internal, ["projection", "compact", "exec"]);
    let exec = list(ThreadsListParams {
        sources: Some(vec![ThreadSource::Exec]),
        ..Default::default()
    });
    assert_eq!(exec[0].native_id, "exec");
    let children = list(ThreadsListParams {
        parent_id: Some("codex:root".into()),
        ..Default::default()
    });
    assert_eq!(children.len(), 2);
    assert!(children[1].internal);
    assert_eq!(children[1].parent.as_ref().unwrap().thread_id, "codex:root");
    assert_eq!(core.links().unwrap().len(), 2);

    let project = core.projects().unwrap().pop().unwrap();
    assert_eq!(
        (project.thread_count, project.last_activity_at),
        (7, Some(16))
    );
    assert_eq!(
        (project.root_thread_count, project.last_root_activity_at),
        (2, Some(13))
    );
    core.update_thread(ThreadUpdateParams {
        auto_deny: None,
        thread_id: "codex:root".into(),
        title: None,
        archived: Some(true),
        pinned: None,
    })
    .unwrap();
    let project = core.projects().unwrap().pop().unwrap();
    assert_eq!(
        (project.root_thread_count, project.last_root_activity_at),
        (1, Some(13))
    );
}

#[cfg(feature = "acp")]
#[tokio::test]
async fn settings_add_and_remove_custom_agents_without_restart() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let mut events = core.events.subscribe();
    let command = root.path().join("missing-custom-agent");
    let patch = json!({
        "agents": {
            "codex": {"enabled": false}, "claude": {"enabled": false},
            "devin": {"enabled": false}, "antigravity": {"enabled": false},
            "kiro": {"enabled": false}
        },
        "customAcpAgents": [{"id": "custom", "name": "Custom", "command": command}]
    });
    core.update_settings(SettingsUpdateParams { patch })
        .await
        .unwrap();
    assert!(core.registry().get("custom").is_ok());
    let event = events.recv().await.unwrap();
    assert!(matches!(&*event, ServerEvent::AgentsUpdated { agents }
            if agents.iter().any(|agent| agent.id == "custom")));
    core.update_settings(SettingsUpdateParams {
        patch: json!({"customAcpAgents": []}),
    })
    .await
    .unwrap();
    assert!(core.registry().get("custom").is_err());
    let event = events.recv().await.unwrap();
    assert!(matches!(&*event, ServerEvent::AgentsUpdated { agents }
            if agents.iter().all(|agent| agent.id != "custom")));
}

#[cfg(feature = "acp")]
#[test]
fn normalize_agent_options_adds_antigravity_turbo_once() {
    let make_mode = || lunee_proto::ConfigOption {
        id: "mode".into(),
        name: "Mode".into(),
        description: None,
        category: lunee_proto::ConfigCategory::Mode,
        current_value: "auto".into(),
        choices: ["default", "accept-edits", "auto", "plan"]
            .into_iter()
            .map(|value| lunee_proto::ConfigChoice {
                value: value.into(),
                name: value.into(),
                description: None,
                group: None,
                danger: false,
            })
            .collect(),
    };

    let mut antigravity = vec![make_mode()];
    normalize_agent_options("antigravity", &mut antigravity);
    normalize_agent_options("antigravity", &mut antigravity);
    let turbo_choices: Vec<_> = antigravity[0]
        .choices
        .iter()
        .filter(|choice| choice.value == "turbo")
        .collect();
    assert_eq!(turbo_choices.len(), 1);
    assert!(turbo_choices[0].danger);

    for other in ["devin", "kiro"] {
        let mut options = vec![make_mode()];
        normalize_agent_options(other, &mut options);
        assert!(options[0]
            .choices
            .iter()
            .all(|choice| choice.value != "turbo"));
    }
}

#[tokio::test]
async fn archive_survives_new_activity_and_returns_archived_ids() {
    let root = tempfile::tempdir().unwrap();
    let project = files::normalize(root.path());
    let cwd = project.to_string_lossy().into_owned();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let make = |updated_at: i64| {
        summary(
            "claude",
            SessionRecord {
                native_id: "smart-archive".into(),
                title: "Smart archive".into(),
                preview: None,
                cwd: Some(project.clone()),
                created_at: Some(10),
                updated_at,
                source: ThreadSource::Cli,
                origin: None,
                model: None,
                resumable: true,
                parent_native_id: None,
                internal: false,
            },
        )
    };
    let initial = make(100);
    core.store
        .index(
            &initial,
            Some("m1"),
            &crate::links::Projection {
                messages: vec![crate::links::IndexedMessage {
                    item_id: "m1".into(),
                    text: "needleword".into(),
                }],
                prompt: Some("needleword".into()),
                calls: Vec::new(),
            },
            &initial.title,
        )
        .unwrap();

    let batch = core
        .archive_project_threads_everywhere(ProjectArchiveParams {
            thread_ids: None,
            path: cwd.clone(),
        })
        .await
        .unwrap();
    assert_eq!(batch.archived_count, 1);
    assert_eq!(batch.archived_thread_ids, vec![initial.id.clone()]);
    assert!(core.overlay(initial.clone()).archived);
    assert!(core
        .threads(ThreadsListParams::default())
        .unwrap()
        .threads
        .is_empty());
    let needle = || {
        core.search(lunee_proto::rpc::SearchParams {
            query: "needleword".into(),
            limit: None,
            include_hidden: None,
            include_internal: None,
        })
        .unwrap()
        .hits
        .into_iter()
        .map(|hit| hit.thread.archived)
        .collect::<Vec<_>>()
    };
    assert_eq!(needle(), vec![true]);

    let updated = make(200);
    core.store
        .mark(&updated, None, "m2", &updated.title)
        .unwrap();
    assert!(core.overlay(updated.clone()).archived);
    assert!(core
        .threads(ThreadsListParams::default())
        .unwrap()
        .threads
        .is_empty());
    assert_eq!(needle(), vec![true]);

    let rebatch = core
        .archive_project_threads_everywhere(ProjectArchiveParams {
            thread_ids: None,
            path: cwd,
        })
        .await
        .unwrap();
    assert_eq!(rebatch.archived_count, 0);
    assert!(core.overlay(updated).archived);
}

#[tokio::test]
async fn search_follows_list_visibility_and_weights_archived_down() {
    let root = tempfile::tempdir().unwrap();
    let folder = |name: &str| {
        let path = root.path().join(name);
        std::fs::create_dir_all(&path).unwrap();
        files::normalize(&path)
    };
    let project = folder("project");
    let nested = folder("project/nested");
    let shelf = folder("shelf");
    let automated = folder("automated");
    let faint = folder("faint");
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    let add = |native: &str, cwd: &std::path::PathBuf, internal: bool, text: &str| {
        let thread = summary(
            "claude",
            SessionRecord {
                native_id: native.into(),
                title: native.into(),
                preview: None,
                cwd: Some(cwd.clone()),
                created_at: Some(10),
                updated_at: 100,
                source: ThreadSource::Cli,
                origin: None,
                model: None,
                resumable: true,
                parent_native_id: None,
                internal,
            },
        );
        core.store
            .index(
                &thread,
                Some("m"),
                &crate::links::Projection {
                    messages: vec![crate::links::IndexedMessage {
                        item_id: format!("{native}:m"),
                        text: text.into(),
                    }],
                    prompt: Some(text.into()),
                    calls: Vec::new(),
                },
                &thread.title,
            )
            .unwrap();
    };
    let passing = format!("{} needleword", "filler ".repeat(60));
    add("shelved", &shelf, false, "needleword");
    add("top", &project, false, "needleword");
    add("nested", &nested, false, "needleword");
    add("automated", &automated, true, "needleword");
    add("faint", &faint, false, &passing);
    core.archive_project_threads_everywhere(ProjectArchiveParams {
        thread_ids: None,
        path: shelf.to_string_lossy().into_owned(),
    })
    .await
    .unwrap();
    let search = |include_hidden: bool, include_internal: bool| {
        core.search(lunee_proto::rpc::SearchParams {
            query: "needleword".into(),
            limit: None,
            include_hidden: Some(include_hidden),
            include_internal: Some(include_internal),
        })
        .unwrap()
        .hits
        .into_iter()
        .map(|hit| (hit.thread.native_id, hit.thread.archived))
        .collect::<Vec<_>>()
    };
    let hit = |native: &str, archived: bool| (native.to_owned(), archived);

    let found = search(false, false);
    assert_eq!(found.len(), 4, "{found:?}");
    assert!(found[..2].contains(&hit("top", false)) && found[..2].contains(&hit("nested", false)));
    assert_eq!(
        found[2..],
        [hit("shelved", true), hit("faint", false)],
        "an archived match ranks below an equal one but above a much weaker one"
    );
    assert!(search(false, true).contains(&hit("automated", false)));

    core.update_project(ProjectUpdateParams {
        path: project.to_string_lossy().into_owned(),
        name: None,
        pinned: None,
        hidden: Some(true),
    })
    .unwrap();
    let found = search(false, false);
    assert!(!found.contains(&hit("top", false)), "{found:?}");
    assert!(found.contains(&hit("nested", false)), "{found:?}");
    assert!(search(true, false).contains(&hit("top", false)));
}

struct StubUpdater;

impl UpdateDriver for StubUpdater {
    fn check(&self) -> crate::updater::UpdateFuture<'_, UpdateCheckResult> {
        Box::pin(async {
            Ok(UpdateCheckResult {
                current_version: "0.3.0".into(),
                latest_version: Some("0.3.1".into()),
                available: true,
                can_auto_install: true,
                release_url: None,
                notes: None,
                published_at: None,
            })
        })
    }

    fn install(
        &self,
        _publish: Arc<dyn Fn(ServerEvent) + Send + Sync>,
    ) -> crate::updater::UpdateFuture<'_, UpdateInstallResult> {
        Box::pin(async {
            Ok(UpdateInstallResult {
                restarting: true,
                opened_external: false,
            })
        })
    }
}

#[tokio::test]
async fn install_update_blocks_active_work_unless_forced() {
    let root = tempfile::tempdir().unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let core = Core::new(home, Registry::default());
    core.set_updater(Arc::new(StubUpdater));

    let idle_res = core
        .install_update(UpdateInstallParams::default())
        .await
        .unwrap();
    assert!(idle_res.restarting);

    core.sessions
        .insert_test_status(&core, "t-run", ThreadStatus::Running);
    let blocked = core
        .install_update(UpdateInstallParams::default())
        .await
        .unwrap_err();
    assert_eq!(blocked.code, ErrorCode::BackgroundWork);

    let forced = core
        .install_update(UpdateInstallParams { force: Some(true) })
        .await
        .unwrap();
    assert!(forced.restarting);
}

#[tokio::test]
async fn degraded_prepare_options_does_not_poison_cache_and_recovers() {
    use lunee_agent_api::{
        async_trait, Agent, AgentOptions, EventSink, Session, SessionPage, StartRequest, Transcript,
    };
    use lunee_proto::{
        rpc::AuthenticateResult, AgentAuth, AgentCapabilities, AgentInfo, AgentKind,
        ConfigCategory, ConfigChoice, ConfigOption,
    };

    struct ToggleAcpAgent {
        version: std::sync::Mutex<String>,
        prepared: std::sync::Mutex<Vec<ConfigOption>>,
    }

    #[async_trait]
    impl Agent for ToggleAcpAgent {
        fn id(&self) -> &str {
            "antigravity"
        }
        async fn info(&self) -> AgentInfo {
            AgentInfo {
                id: "antigravity".into(),
                name: "Antigravity".into(),
                kind: AgentKind::Acp,
                installed: true,
                path: Some("agy".into()),
                version: Some(self.version.lock().unwrap().clone()),
                auth: AgentAuth {
                    state: lunee_proto::AuthState::Ok,
                    methods: Vec::new(),
                    account: None,
                    provider: None,
                    endpoint: None,
                },
                capabilities: AgentCapabilities::default(),
                error: None,
                rate_limits: Vec::new(),
                rate_limits_updated_at: None,
                rate_limits_source: None,
                rate_limits_external: false,
            }
        }
        async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
            Ok(AuthenticateResult::default())
        }
        fn options_need_session(&self) -> bool {
            true
        }
        async fn options(
            &self,
            _: Option<&Path>,
            _: &BTreeMap<String, String>,
        ) -> Result<AgentOptions> {
            Ok(AgentOptions::default())
        }
        async fn prepare_options(
            &self,
            _: Option<&Path>,
            _: &BTreeMap<String, String>,
        ) -> Result<AgentOptions> {
            Ok(AgentOptions {
                options: self.prepared.lock().unwrap().clone(),
                commands: Vec::new(),
            })
        }
        async fn list(&self, _: Option<String>) -> Result<SessionPage> {
            Ok(SessionPage::default())
        }
        async fn read(&self, _: &str, _: Option<&Path>) -> Result<Transcript> {
            Ok(Transcript::default())
        }
        async fn start(&self, _: StartRequest, _: EventSink) -> Result<Arc<dyn Session>> {
            unreachable!()
        }
        async fn attach(
            &self,
            _: &str,
            _: Option<&Path>,
            _: EventSink,
        ) -> Result<Arc<dyn Session>> {
            unreachable!()
        }
        async fn shutdown(&self) {}
    }

    let mode_only = || {
        vec![ConfigOption {
            id: "mode".into(),
            name: "Mode".into(),
            description: None,
            category: ConfigCategory::Mode,
            current_value: "default".into(),
            choices: vec![ConfigChoice {
                value: "default".into(),
                name: "Default".into(),
                description: None,
                group: None,
                danger: false,
            }],
        }]
    };
    let full = || {
        let mut opts = vec![ConfigOption {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: ConfigCategory::Model,
            current_value: "gemini-4-neon".into(),
            choices: vec![ConfigChoice {
                value: "gemini-4-neon".into(),
                name: "Gemini Neon".into(),
                description: None,
                group: None,
                danger: false,
            }],
        }];
        opts.extend(mode_only());
        opts
    };

    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("project");
    std::fs::create_dir_all(&cwd).unwrap();
    let cwd_str = cwd.to_string_lossy().into_owned();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let agent = Arc::new(ToggleAcpAgent {
        version: std::sync::Mutex::new("1.6.3".into()),
        prepared: std::sync::Mutex::new(mode_only()),
    });
    let registry = Registry::new([agent.clone() as Arc<dyn Agent>]).unwrap();
    let core = Core::new(home, registry);
    core.home
        .update_settings(
            serde_json::json!({"agents": {"antigravity": {"enabled": true}}}),
            |_, _| Ok(()),
        )
        .unwrap();

    // 1. Fresh install: model-less prepare returns Ok (so model-less custom ACP works)
    //    without poisoning state.json.
    let first = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str.clone()),
            selected: None,
            prepare: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(first.options.len(), 1);
    assert!(core.home.read_state(|state| state.options.is_empty()));
    let after_fresh = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str.clone()),
            selected: None,
            prepare: None,
        })
        .await
        .unwrap();
    assert!(after_fresh.needs_session);

    // 2. Prior version cached full options: after upgrading to 1.6.3, a degraded 503
    //    response fails cleanly and preserves the earlier baseline instead of caching [mode].
    let old_key = option_key(
        "antigravity",
        options_version(Some("1.6.2")).as_deref(),
        Some(&files::normalize(&cwd)),
        &BTreeMap::new(),
    )
    .unwrap();
    core.home
        .change_state(|state| {
            cache_options(
                state,
                old_key.clone(),
                AgentOptionsResult {
                    options: full(),
                    commands: Vec::new(),
                    needs_session: false,
                },
            );
        })
        .unwrap();
    let err = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str.clone()),
            selected: None,
            prepare: Some(true),
        })
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::AgentUnavailable);
    assert!(core
        .home
        .read_state(|state| state.options.contains_key(&old_key) && state.options.len() == 1));

    // 2b. remember_initial_options and remember_refusal also hold back [mode] across upgrades.
    let held = core
        .remember_initial_options(
            "antigravity",
            &cwd,
            AgentOptions {
                options: mode_only(),
                commands: Vec::new(),
            },
        )
        .await
        .unwrap();
    assert!(held.is_some());
    let mut events = core.events.subscribe();
    core.remember_refusal("antigravity", &cwd, mode_only())
        .await;
    assert!(events.try_recv().is_err());
    assert!(core
        .home
        .read_state(|state| state.options.contains_key(&old_key) && state.options.len() == 1));

    // 3. Once the backend recovers, prepare_options succeeds and replaces the old version.
    *agent.prepared.lock().unwrap() = full();
    let recovered = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str.clone()),
            selected: None,
            prepare: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(recovered.options.len(), 2);

    // 4. Refreshing during a later outage fails cleanly and keeps the valid 1.6.3 cache.
    *agent.prepared.lock().unwrap() = mode_only();
    let refresh_err = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str.clone()),
            selected: None,
            prepare: Some(true),
        })
        .await
        .unwrap_err();
    assert_eq!(refresh_err.code, ErrorCode::AgentUnavailable);
    let cached = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str.clone()),
            selected: None,
            prepare: None,
        })
        .await
        .unwrap();
    assert!(!cached.needs_session);
    assert_eq!(cached.options.len(), 2);

    // 5. An already-poisoned [mode]-only cache entry is ignored when index.db has models.
    let current_key = option_key(
        "antigravity",
        options_version(Some("1.6.3")).as_deref(),
        Some(&files::normalize(&cwd)),
        &BTreeMap::new(),
    )
    .unwrap();
    core.store
        .set_thread_options("antigravity:t1", &full())
        .unwrap();
    core.home
        .change_state(|state| {
            state.options.clear();
            state.options.insert(
                current_key,
                AgentOptionsResult {
                    options: mode_only(),
                    commands: Vec::new(),
                    needs_session: false,
                },
            );
        })
        .unwrap();
    let reopened = core
        .agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd_str),
            selected: None,
            prepare: None,
        })
        .await
        .unwrap();
    assert!(reopened.needs_session);
}

#[tokio::test]
async fn cached_options_and_detection_do_not_block_on_slow_info_or_quota() {
    use lunee_agent_api::{
        async_trait, Agent, AgentOptions, EventSink, Session, SessionPage, StartRequest, Transcript,
    };
    use lunee_proto::{
        rpc::AuthenticateResult, AgentAuth, AgentCapabilities, AgentInfo, AgentKind,
        ConfigCategory, ConfigChoice, ConfigOption, RateLimit,
    };
    use tokio::sync::Notify;

    struct SlowAgent {
        info_gate: Arc<Notify>,
        quota_gate: Arc<Notify>,
    }

    #[async_trait]
    impl Agent for SlowAgent {
        fn id(&self) -> &str {
            "antigravity"
        }
        fn snapshot(&self) -> Option<AgentInfo> {
            Some(AgentInfo {
                id: "antigravity".into(),
                name: "Antigravity".into(),
                kind: AgentKind::Acp,
                installed: true,
                path: Some("agy".into()),
                version: None,
                auth: AgentAuth {
                    state: lunee_proto::AuthState::Unknown,
                    methods: Vec::new(),
                    account: None,
                    provider: None,
                    endpoint: None,
                },
                capabilities: AgentCapabilities::default(),
                error: None,
                rate_limits: Vec::new(),
                rate_limits_updated_at: None,
                rate_limits_source: None,
                rate_limits_external: false,
            })
        }
        async fn version(&self) -> Option<String> {
            Some("1.6.3".into())
        }
        async fn rate_limits(&self) -> Option<(Vec<RateLimit>, i64)> {
            self.quota_gate.notified().await;
            Some((
                vec![RateLimit {
                    label: "Gemini Models (5h)".into(),
                    used_percent: 23.0,
                    resets_at: None,
                    detail: None,
                }],
                now(),
            ))
        }
        async fn info(&self) -> AgentInfo {
            self.info_gate.notified().await;
            let mut info = self.snapshot().unwrap();
            info.version = Some("1.6.3".into());
            info.auth.state = lunee_proto::AuthState::Ok;
            info
        }
        async fn authenticate(&self, _: &str) -> Result<AuthenticateResult> {
            Ok(AuthenticateResult::default())
        }
        fn options_need_session(&self) -> bool {
            true
        }
        async fn options(
            &self,
            _: Option<&Path>,
            _: &BTreeMap<String, String>,
        ) -> Result<AgentOptions> {
            Ok(AgentOptions::default())
        }
        async fn list(&self, _: Option<String>) -> Result<SessionPage> {
            Ok(SessionPage::default())
        }
        async fn read(&self, _: &str, _: Option<&Path>) -> Result<Transcript> {
            Ok(Transcript::default())
        }
        async fn start(&self, _: StartRequest, _: EventSink) -> Result<Arc<dyn Session>> {
            unreachable!()
        }
        async fn attach(
            &self,
            _: &str,
            _: Option<&Path>,
            _: EventSink,
        ) -> Result<Arc<dyn Session>> {
            unreachable!()
        }
        async fn shutdown(&self) {}
    }

    let root = tempfile::tempdir().unwrap();
    let cwd = root.path().join("project");
    std::fs::create_dir_all(&cwd).unwrap();
    let home = Home::open(root.path().join(".lunee"), root.path().into()).unwrap();
    let info_gate = Arc::new(Notify::new());
    let quota_gate = Arc::new(Notify::new());
    let agent = Arc::new(SlowAgent {
        info_gate: info_gate.clone(),
        quota_gate: quota_gate.clone(),
    });
    let core = Core::new(home, Registry::new([agent as Arc<dyn Agent>]).unwrap());
    let key = option_key(
        "antigravity",
        options_version(Some("1.6.3")).as_deref(),
        Some(&files::normalize(&cwd)),
        &BTreeMap::new(),
    )
    .unwrap();
    let model = ConfigOption {
        id: "model".into(),
        name: "Model".into(),
        description: None,
        category: ConfigCategory::Model,
        current_value: "gemini-4-neon".into(),
        choices: vec![ConfigChoice {
            value: "gemini-4-neon".into(),
            name: "Gemini Neon".into(),
            description: None,
            group: None,
            danger: false,
        }],
    };
    core.home
        .change_state(|state| {
            cache_options(
                state,
                key,
                AgentOptionsResult {
                    options: vec![model.clone()],
                    commands: Vec::new(),
                    needs_session: false,
                },
            );
        })
        .unwrap();
    core.home
        .update_settings(
            serde_json::json!({"agents": {"antigravity": {"enabled": true}}}),
            |_, _| Ok(()),
        )
        .unwrap();

    // Reading cached options uses agent.version() and returns immediately even while info()
    // and rate_limits() are blocked.
    let fast = tokio::time::timeout(
        Duration::from_secs(2),
        core.agent_options(AgentOptionsParams {
            agent_id: "antigravity".into(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            selected: None,
            prepare: None,
        }),
    )
    .await
    .expect("cached agent_options must not wait for info()")
    .unwrap();
    assert!(!fast.needs_session);
    assert_eq!(fast.options, vec![model]);

    // Startup detection returns as soon as info() finishes, without waiting for rate_limits().
    let mut events = core.events.subscribe();
    let detect = tokio::spawn({
        let core = Arc::clone(&core);
        async move { core.agents(false).await }
    });
    tokio::task::yield_now().await;
    info_gate.notify_waiters();
    let agents = tokio::time::timeout(Duration::from_secs(2), detect)
        .await
        .expect("agents(false) must not wait for rate_limits()")
        .unwrap();
    assert_eq!(agents.len(), 1);
    assert!(agents[0].rate_limits.is_empty());

    // Once the background quota command finishes, it updates the agent and notifies clients.
    quota_gate.notify_waiters();
    let updated = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let ServerEvent::AgentChanged { agent } = &*events.recv().await.unwrap() {
                if !agent.rate_limits.is_empty() {
                    return agent.clone();
                }
            }
        }
    })
    .await
    .expect("background rate_limits must publish AgentChanged");
    assert_eq!(updated.rate_limits[0].used_percent, 23.0);
}

#[test]
fn update_restart_remembers_remote_access_once() {
    let root = tempfile::tempdir().unwrap();
    let open = || Home::open(root.path().join(".lunee"), root.path().into()).unwrap();

    let core = Core::new(open(), Registry::default());
    core.set_remote_on(true);
    core.expect_restart();
    drop(core);

    let core = Core::new(open(), Registry::default());
    assert!(core.remote_on_before_update());
    drop(core);

    let core = Core::new(open(), Registry::default());
    assert!(!core.remote_on_before_update());
}

#[test]
fn update_restart_marks_restarted_from_update_once() {
    let root = tempfile::tempdir().unwrap();
    let open = || Home::open(root.path().join(".lunee"), root.path().into()).unwrap();

    let core = Core::new(open(), Registry::default());
    core.expect_restart();
    drop(core);

    let core = Core::new(open(), Registry::default());
    assert!(core.restarted_from_update());
    drop(core);

    let core = Core::new(open(), Registry::default());
    assert!(!core.restarted_from_update());
}

#[test]
fn workspace_scripts_are_stored_on_the_host() {
    let root = tempfile::tempdir().unwrap();
    let core = Core::new(
        Home::open(root.path().join(".lunee"), root.path().into()).unwrap(),
        Registry::default(),
    );
    let repo = root.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let path = files::normalize(&repo).to_string_lossy().into_owned();
    core.add_project(ProjectAddParams { path: path.clone() })
        .unwrap();
    let saved = core
        .set_project_scripts(ProjectScriptsParams {
            path: path.clone(),
            scripts: vec![ProjectScript {
                id: "setup".into(),
                name: "Setup".into(),
                command: "npm install".into(),
                auto_run: true,
            }],
        })
        .unwrap();
    assert_eq!(saved.scripts.len(), 1);
    assert_eq!(saved.scripts[0].command, "npm install");
    assert!(saved.scripts[0].auto_run);
    let listed = core
        .projects()
        .unwrap()
        .into_iter()
        .find(|project| project.path == path)
        .unwrap();
    assert_eq!(listed.scripts, saved.scripts);
}

#[test]
fn usage_stats_sum_threads_by_agent() {
    let root = tempfile::tempdir().unwrap();
    let core = Core::new(
        Home::open(root.path().join(".lunee"), root.path().into()).unwrap(),
        Registry::default(),
    );
    let usage = |input, output, cost| TokenUsage {
        input: Some(input),
        output: Some(output),
        cost_usd: Some(cost),
        ..Default::default()
    };
    core.home
        .change_state(|state| {
            state.usage.insert(
                "t1".into(),
                crate::home::UsageRecord {
                    agent_id: "claude".into(),
                    title: "First".into(),
                    cwd: None,
                    updated_at: 1,
                    usage: usage(10, 5, 0.5),
                },
            );
            state.usage.insert(
                "t2".into(),
                crate::home::UsageRecord {
                    agent_id: "codex".into(),
                    title: "Second".into(),
                    cwd: None,
                    updated_at: 2,
                    usage: usage(20, 7, 0.25),
                },
            );
        })
        .unwrap();
    let stats = core.usage_stats().unwrap();
    assert_eq!(stats.usage.input, Some(30));
    assert_eq!(stats.usage.output, Some(12));
    assert_eq!(stats.usage.cost_usd, Some(0.75));
    assert_eq!(stats.threads[0].thread_id, "t2");
    assert_eq!(stats.agents.len(), 2);
    let claude = stats
        .agents
        .iter()
        .find(|agent| agent.agent_id == "claude")
        .unwrap();
    assert_eq!(claude.threads, 1);
    assert_eq!(claude.usage.input, Some(10));
}
