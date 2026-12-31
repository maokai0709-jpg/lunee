#![cfg(all(unix, feature = "acp"))]

use std::{
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};

use lunee_core::server::LocalClient;
use lunee_proto::{
    rpc::{
        ErrorCode, Team, TeamWait, TeamsResult, ThreadOpenResult, ThreadResult, ThreadsListResult,
    },
    ContentBlock, ItemKind, ThreadStatus,
};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};

/// Tests in this file set `LUNEE_HOME` for `LocalClient::connect()`, so they run one at a time.
static HOME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn serve(home: &Path) -> Child {
    let mut server = Command::new(env!("CARGO_BIN_EXE_lunee"))
        .env("LUNEE_HOME", home)
        .env("HOME", home)
        .env_remove("LUNEE_WEB_DIR")
        .current_dir(home)
        .kill_on_drop(true)
        .args(["serve", "--port", "0"])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut url = String::new();
    BufReader::new(server.stdout.take().unwrap())
        .read_line(&mut url)
        .await
        .unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));
    server
}

async fn stop(mut server: Child) {
    let id = server.id().unwrap().to_string();
    assert!(Command::new("kill")
        .arg(id)
        .status()
        .await
        .unwrap()
        .success());
    server.wait().await.unwrap();
}

fn member(role: &str, agent: &str) -> Value {
    json!({"role": role, "duty": format!("{role} duty"), "agentId": agent})
}

fn says(text: &str) -> Value {
    json!([{"type": "text", "text": text}])
}

async fn team(client: &mut LocalClient, id: &str) -> Team {
    let TeamsResult { teams } = client.call("teams.list", json!({})).await.unwrap();
    teams.into_iter().find(|it| it.thread_id == id).unwrap()
}

/// Every message, `>` before those that went to a member, without what Lunee added.
async fn lines(client: &mut LocalClient, id: &str) -> Vec<String> {
    let opened: ThreadOpenResult = client
        .call("threads.open", json!({"threadId": id}))
        .await
        .unwrap();
    opened
        .items
        .into_iter()
        .filter_map(|item| match item.kind {
            ItemKind::UserMessage { content } => match content.into_iter().next() {
                Some(ContentBlock::Text { text }) => {
                    let text = text.split("\n\n[Lunee team context]").next().unwrap();
                    Some(format!("> {text}"))
                }
                _ => None,
            },
            ItemKind::AgentMessage { text, .. } => Some(text),
            ItemKind::Notice { text, .. } => Some(format!("! {text}")),
            _ => None,
        })
        .collect()
}

async fn context(client: &mut LocalClient, id: &str, index: usize) -> String {
    let opened: ThreadOpenResult = client
        .call("threads.open", json!({"threadId": id}))
        .await
        .unwrap();
    let mut sent = opened.items.into_iter().filter_map(|item| match item.kind {
        ItemKind::UserMessage { content } => match content.into_iter().next() {
            Some(ContentBlock::Text { text }) => Some(text),
            _ => None,
        },
        _ => None,
    });
    sent.nth(index)
        .unwrap()
        .split_once("[Lunee team context]\n")
        .unwrap()
        .1
        .to_owned()
}

/// Waits until the session rests with at least `count` messages.
async fn rest(client: &mut LocalClient, id: &str, count: usize) -> Vec<String> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let opened: ThreadOpenResult = client
            .call("threads.open", json!({"threadId": id}))
            .await
            .unwrap();
        let shown = lines(client, id).await;
        if opened.thread.status == ThreadStatus::Idle && shown.len() >= count {
            return shown;
        }
        assert!(
            Instant::now() < deadline,
            "{:?} with {shown:?}",
            opened.thread.status
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn send(client: &mut LocalClient, id: &str, text: &str) {
    let _: Value = client
        .call(
            "threads.send",
            json!({"threadId": id, "content": says(text)}),
        )
        .await
        .unwrap();
}

/// A message to the first member that both keep handing back and forth.
fn nested(handoffs: u32) -> String {
    let answer = (0..handoffs).fold("end".to_owned(), |answer, index| {
        let role = if (handoffs - index) % 2 == 1 {
            "开发"
        } else {
            "设计"
        };
        format!(r"\a{role} say: {}", answer.replace('\\', r"\\"))
    });
    format!("@设计 say: {answer}")
}

#[tokio::test]
async fn members_of_a_team_hand_work_to_each_other_in_one_thread() {
    let _home = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp.py")],
            "env": {"FAKE_ACP_STORE": home.join("store")},
        })
    };
    let settings = json!({
        "customAcpAgents": [agent("one"), agent("two")],
        "agents": {"one": {"enabled": true}, "two": {"enabled": true}},
    });
    std::fs::create_dir(home.join("store")).unwrap();
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();
    let server = serve(home).await;
    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;

    for (members, code) in [
        (vec![member("A", "one")], ErrorCode::BadRequest),
        (
            vec![member("A", "one"), member("a", "two")],
            ErrorCode::BadRequest,
        ),
        (
            vec![member("A", "one"), member("B c", "two")],
            ErrorCode::BadRequest,
        ),
        (
            vec![member("A", "one"), member("B", "team")],
            ErrorCode::BadRequest,
        ),
    ] {
        let params =
            json!({"team": {"members": members, "rules": ""}, "cwd": home, "content": says("x")});
        let refused = client.call::<ThreadResult>("teams.start", params).await;
        assert_eq!(refused.unwrap_err().code, code);
    }
    let TeamsResult { teams } = client.call("teams.list", json!({})).await.unwrap();
    assert!(teams.is_empty(), "a refused start leaves nothing");

    // The first handoff passes on by itself.
    let params = json!({
        "team": {"members": [member("设计", "one"), member("开发", "two")], "rules": "RULES"},
        "cwd": home, "clientMessageId": "start-1",
        "content": says(r"say: plan\n\n@开发 say: built\\n\\n@设计 thanks"),
    });
    let ThreadResult { thread } = client.call("teams.start", &params).await.unwrap();
    let id = thread.id;
    assert!(id.starts_with("team:"));
    let mut again = params.clone();
    again["recoverOnly"] = true.into();
    let recovered: ThreadResult = client.call("teams.start", again).await.unwrap();
    assert_eq!(recovered.thread.id, id);
    let shown = rest(client, &id, 6).await;
    assert_eq!(shown.len(), 6, "{shown:?}");
    assert!(shown[2].starts_with("> Handoff from 设计:\n\n@开发 say: built"));
    let state = team(client, &id).await;
    assert_eq!(state.waiting, None);
    assert_eq!(state.trail.len(), 3, "{shown:?}");
    assert_eq!(state.current, state.members[0].id);
    let first = context(client, &id, 0).await;
    assert!(
        first.starts_with("You are 设计: 设计 duty\nOther members:\n- @开发: 开发 duty\n\nRULES"),
        "{first}"
    );
    let second = context(client, &id, 1).await;
    assert!(second.contains("User to 设计: say: plan"), "{second}");
    let back = context(client, &id, 2).await;
    assert!(!back.contains("RULES"), "{back}");

    // Only the session itself is listed.
    let page: ThreadsListResult = client.call("threads.list", json!({})).await.unwrap();
    let listed: Vec<_> = page.threads.iter().map(|it| it.id.as_str()).collect();
    assert_eq!(listed, [id.as_str()]);

    // An unknown name waits for a choice, and dropping it hands nothing on.
    send(client, &id, r"@开发 say: ok\n\n@测试 run it").await;
    let shown = rest(client, &id, 8).await;
    assert_eq!(shown.len(), 8, "{shown:?}");
    let handoff = team(client, &id).await.waiting.unwrap();
    assert_eq!((handoff.reason, handoff.to), (TeamWait::Unclear, None));
    let unchosen = client
        .call::<Value>("teams.handoff", json!({"threadId": id}))
        .await;
    assert_eq!(unchosen.unwrap_err().code, ErrorCode::BadRequest);
    let _: Value = client
        .call("teams.handoff", json!({"threadId": id, "dismiss": true}))
        .await
        .unwrap();
    assert_eq!(team(client, &id).await.waiting, None);

    let two = client
        .call::<Value>(
            "threads.send",
            json!({"threadId": id, "content": says("@设计 @开发 go")}),
        )
        .await;
    assert_eq!(two.unwrap_err().code, ErrorCode::BadRequest);

    // A message to the other member waits for the running one and goes before its handoff.
    send(client, &id, r"@设计 slow: \a开发 never").await;
    send(client, &id, "@开发 say: mine").await;
    let shown = rest(client, &id, 14).await;
    assert_eq!(shown.len(), 14, "{shown:?}");
    assert!(shown
        .iter()
        .any(|line| line.starts_with("! The handoff of 设计 was dropped")));
    assert_eq!(shown.last().unwrap(), "mine");

    // Asking each time.
    let mut setup = team(client, &id).await;
    setup.ask_each = true;
    let update = |setup: &Team| {
        json!({"threadId": id, "team": {
            "members": setup.members, "rules": setup.rules, "askEach": setup.ask_each,
        }})
    };
    let _: Team = client.call("teams.update", update(&setup)).await.unwrap();
    send(client, &id, r"@设计 say: \a开发 say: asked").await;
    rest(client, &id, 16).await;
    let handoff = team(client, &id).await.waiting.unwrap();
    assert_eq!(handoff.reason, TeamWait::Ask);

    // Replacing the agent keeps what the old one said.
    setup.ask_each = false;
    let old = setup.members[1].thread_id.clone().unwrap();
    setup.members[1].agent_id = "one".into();
    let changed: Team = client.call("teams.update", update(&setup)).await.unwrap();
    assert_eq!(changed.members[1].thread_id, None);
    assert_eq!(changed.former[0].thread_id, old);
    send(client, &id, "@开发 say: new here").await;
    let shown = rest(client, &id, 18).await;
    assert_eq!(shown.last().unwrap(), "new here");
    let caught_up = context(client, &id, 7).await;
    assert!(caught_up.contains("RULES") && caught_up.contains("开发: mine"));

    // Endless handoffs stop.
    send(client, &id, &nested(12)).await;
    let shown = rest(client, &id, 32).await;
    assert_eq!(shown.len(), 32, "{shown:?}");
    let state = team(client, &id).await;
    assert_eq!(state.waiting.unwrap().reason, TeamWait::Limit);
    assert_eq!(state.trail.len(), 7);

    client_stop_and_restart(home, client, server, &id, &shown).await;
}

async fn client_stop_and_restart(
    home: &Path,
    client: &mut LocalClient,
    server: Child,
    id: &str,
    shown: &[String],
) {
    let before = team(client, id).await;
    stop(server).await;
    let server = serve(home).await;
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;
    let after = team(client, id).await;
    assert_eq!(after, before);
    let page: ThreadsListResult = client.call("threads.list", json!({})).await.unwrap();
    assert!(page.threads.iter().any(|it| it.id == id));
    let spoken = |lines: &[String]| -> Vec<String> {
        let lines = lines.iter().filter(|line| !line.starts_with("! "));
        lines.cloned().collect()
    };
    let read = lines(client, id).await;
    assert_eq!(spoken(&read), spoken(shown), "read again in the same order");
    send(client, id, "@设计 say: back").await;
    assert_eq!(
        rest(client, id, read.len() + 2).await.last().unwrap(),
        "back"
    );

    // Stopping also stops the handoff the reply still asks for.
    send(client, id, r"@设计 slow: \a开发 say: no").await;
    let _: Value = client
        .call("threads.interrupt", json!({"threadId": id}))
        .await
        .unwrap();
    let stopped = rest(client, id, read.len() + 4).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rest(client, id, 0).await, stopped);
    assert_eq!(team(client, id).await.waiting, None);

    // Archiving releases every member.
    let _: Value = client
        .call("threads.update", json!({"threadId": id, "archived": true}))
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let page: ThreadsListResult = client
            .call(
                "threads.list",
                json!({"includeChildren": true, "includeArchived": true}),
            )
            .await
            .unwrap();
        if page.threads.iter().all(|it| !it.live) {
            break;
        }
        assert!(Instant::now() < deadline, "a member stays live");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // A single thread becomes the first member of a team.
    let ThreadResult { thread: single } = client
        .call(
            "threads.start",
            json!({"agentId": "one", "cwd": home, "content": says("say: alone")}),
        )
        .await
        .unwrap();
    rest(client, &single.id, 2).await;
    let params = json!({
        "threadId": single.id,
        "team": {"members": [member("A", "one"), member("B", "two")], "rules": "R"},
    });
    let ThreadResult { thread } = client.call("teams.create", &params).await.unwrap();
    assert_eq!(thread.title, single.title);
    assert_eq!(rest(client, &thread.id, 2).await, ["> say: alone", "alone"]);
    assert!(client
        .call::<ThreadResult>("teams.create", &params)
        .await
        .is_err());
    send(client, &thread.id, "@B say: hi").await;
    assert_eq!(rest(client, &thread.id, 4).await[3], "hi");
    assert!(context(client, &thread.id, 1)
        .await
        .contains("User to A: say: alone\n\nA: alone"));

    // Deleting names every session that goes.
    let members: Vec<_> = team(client, &thread.id)
        .await
        .members
        .into_iter()
        .map(|it| it.thread_id.unwrap())
        .collect();
    let refused = client
        .call::<Value>("threads.delete", json!({"threadId": thread.id}))
        .await;
    assert!(refused.is_err());
    let _: Value = client
        .call(
            "threads.delete",
            json!({"threadId": thread.id, "childIds": members}),
        )
        .await
        .unwrap();
    let TeamsResult { teams } = client.call("teams.list", json!({})).await.unwrap();
    assert!(teams.iter().all(|it| it.thread_id != thread.id));
    let page: ThreadsListResult = client
        .call("threads.list", json!({"includeChildren": true}))
        .await
        .unwrap();
    assert!(page
        .threads
        .iter()
        .all(|it| it.id != thread.id && !members.contains(&it.id)));
    stop(server).await;
}
/// Waits for a normal thread to be idle with at least `count` messages.
async fn settled(client: &mut LocalClient, id: &str, count: usize) -> Vec<String> {
    for _ in 0..200 {
        let ThreadOpenResult { thread, .. } = client
            .call("threads.open", json!({"threadId": id}))
            .await
            .unwrap();
        let shown = lines(client, id).await;
        if shown.len() >= count && thread.status == ThreadStatus::Idle {
            return shown;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the thread did not settle: {id}");
}

#[tokio::test]
async fn dissolving_a_team_keeps_the_chosen_member() {
    let _home = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp.py")],
            "env": {"FAKE_ACP_STORE": home.join("store")},
        })
    };
    let settings = json!({
        "customAcpAgents": [agent("one"), agent("two")],
        "agents": {"one": {"enabled": true}, "two": {"enabled": true}},
    });
    std::fs::create_dir(home.join("store")).unwrap();
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();
    let server = serve(home).await;
    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;

    // Both members work, so both have sessions.
    let params = json!({
        "team": {"members": [member("设计", "one"), member("开发", "two")], "rules": "RULES"},
        "cwd": home, "content": says(r"say: plan\n\n@开发 say: built"),
    });
    let ThreadResult { thread } = client.call("teams.start", &params).await.unwrap();
    let id = thread.id;
    let title = thread.title.clone();
    let shown = rest(client, &id, 4).await;
    assert_eq!(shown.len(), 4, "{shown:?}");
    let before = team(client, &id).await;
    let first = before.members[0].thread_id.clone().unwrap();
    let second = before.members[1].thread_id.clone().unwrap();
    assert_ne!(first, second);

    // Pin the team, then replace the first member's agent so its session becomes a former one.
    let _: Value = client
        .call("threads.update", json!({"threadId": id, "pinned": true}))
        .await
        .unwrap();
    let mut setup = before.clone();
    setup.members[0].agent_id = "two".into();
    let changed: Team = client
        .call(
            "teams.update",
            json!({"threadId": id, "team": {
                "members": setup.members, "rules": setup.rules, "askEach": setup.ask_each,
            }}),
        )
        .await
        .unwrap();
    assert_eq!(changed.former[0].thread_id, first);
    let keep = changed.members[1].id.clone();
    let keep_thread = changed.members[1].thread_id.clone().unwrap();
    assert_eq!(keep_thread, second);

    // Dissolve, keeping the second member.
    let ThreadResult { thread: kept } = client
        .call("teams.dissolve", json!({"threadId": id, "memberId": keep}))
        .await
        .unwrap();
    assert_eq!(kept.id, keep_thread);
    assert_eq!(kept.title, title);
    assert!(kept.pinned);
    assert_eq!(kept.parent, None);

    // The other sessions are still there, under the kept one.
    let page: ThreadsListResult = client
        .call(
            "threads.list",
            json!({"includeChildren": true, "includeArchived": true}),
        )
        .await
        .unwrap();
    let former = page.threads.iter().find(|it| it.id == first).unwrap();
    assert_eq!(
        former
            .parent
            .as_ref()
            .map(|parent| parent.thread_id.as_str()),
        Some(keep_thread.as_str())
    );
    let TeamsResult { teams } = client.call("teams.list", json!({})).await.unwrap();
    assert!(teams.is_empty());

    // The kept member still answers.
    let before_send = lines(client, &keep_thread).await.len();
    send(client, &keep_thread, "say: again").await;
    let shown = settled(client, &keep_thread, before_send + 1).await;
    assert_eq!(shown.last().unwrap(), "again");

    // A restart keeps the result.
    stop(server).await;
    let server = serve(home).await;
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;
    let page: ThreadsListResult = client
        .call(
            "threads.list",
            json!({"includeChildren": true, "includeArchived": true}),
        )
        .await
        .unwrap();
    let kept = page.threads.iter().find(|it| it.id == keep_thread).unwrap();
    assert_eq!(kept.title, title);
    assert!(kept.pinned);
    assert_eq!(kept.parent, None);
    let former = page.threads.iter().find(|it| it.id == first).unwrap();
    assert_eq!(
        former
            .parent
            .as_ref()
            .map(|parent| parent.thread_id.as_str()),
        Some(keep_thread.as_str())
    );
    let TeamsResult { teams } = client.call("teams.list", json!({})).await.unwrap();
    assert!(teams.is_empty());
    stop(server).await;
}

#[tokio::test]
async fn dissolving_a_team_refuses_while_it_cannot() {
    let _home = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp.py")],
            "env": {"FAKE_ACP_STORE": home.join("store")},
        })
    };
    let settings = json!({
        "customAcpAgents": [agent("one"), agent("two")],
        "agents": {"one": {"enabled": true}, "two": {"enabled": true}},
    });
    std::fs::create_dir(home.join("store")).unwrap();
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();
    let server = serve(home).await;
    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;

    // Only the first member has worked.
    let params = json!({
        "team": {"members": [member("设计", "one"), member("开发", "two")], "rules": "RULES"},
        "cwd": home, "content": says("say: alone"),
    });
    let ThreadResult { thread } = client.call("teams.start", &params).await.unwrap();
    let id = thread.id;
    rest(client, &id, 2).await;
    let before = team(client, &id).await;
    let started = before.members[0].id.clone();
    let unstarted = before.members[1].id.clone();

    // A member that never started is refused.
    let refused = client
        .call::<Value>(
            "teams.dissolve",
            json!({"threadId": id, "memberId": unstarted}),
        )
        .await;
    assert_eq!(refused.unwrap_err().code, ErrorCode::BadRequest);
    // An unknown member is refused.
    let refused = client
        .call::<Value>(
            "teams.dissolve",
            json!({"threadId": id, "memberId": "nope"}),
        )
        .await;
    assert_eq!(refused.unwrap_err().code, ErrorCode::BadRequest);
    // An unknown team is refused.
    let refused = client
        .call::<Value>(
            "teams.dissolve",
            json!({"threadId": "team:nope", "memberId": started}),
        )
        .await;
    assert_eq!(refused.unwrap_err().code, ErrorCode::NotFound);

    // Busy: a running turn is refused and changes nothing.
    send(client, &id, "@设计 slow: later").await;
    let during = team(client, &id).await;
    let busy = client
        .call::<Value>(
            "teams.dissolve",
            json!({"threadId": id, "memberId": started}),
        )
        .await;
    assert_eq!(busy.unwrap_err().code, ErrorCode::Busy);
    assert_eq!(team(client, &id).await, during);
    rest(client, &id, 4).await;

    // A waiting handoff is refused.
    let mut setup = team(client, &id).await;
    setup.ask_each = true;
    let _: Team = client
        .call(
            "teams.update",
            json!({"threadId": id, "team": {
                "members": setup.members, "rules": setup.rules, "askEach": setup.ask_each,
            }}),
        )
        .await
        .unwrap();
    send(client, &id, r"@设计 say: \a开发 go").await;
    rest(client, &id, 6).await;
    let waiting = team(client, &id).await;
    assert_eq!(
        waiting.waiting.as_ref().map(|it| it.reason),
        Some(TeamWait::Ask)
    );
    let refused = client
        .call::<Value>(
            "teams.dissolve",
            json!({"threadId": id, "memberId": started}),
        )
        .await;
    assert_eq!(refused.unwrap_err().code, ErrorCode::Busy);
    assert_eq!(team(client, &id).await, waiting);
    // Dismiss the handoff so the server can stop.
    let _: Value = client
        .call("teams.handoff", json!({"threadId": id, "dismiss": true}))
        .await
        .unwrap();
    stop(server).await;
}

#[tokio::test]
async fn a_short_follow_up_keeps_the_handoff() {
    let _home = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp.py")],
            "env": {"FAKE_ACP_STORE": home.join("store")},
        })
    };
    let settings = json!({
        "customAcpAgents": [agent("one"), agent("two")],
        "agents": {"one": {"enabled": true}, "two": {"enabled": true}},
    });
    std::fs::create_dir(home.join("store")).unwrap();
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();
    let server = serve(home).await;
    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;

    let params = json!({
        "team": {"members": [member("设计", "one"), member("开发", "two")], "rules": "RULES"},
        "cwd": home, "content": says("say: plan"),
    });
    let ThreadResult { thread } = client.call("teams.start", &params).await.unwrap();
    let id = thread.id;
    rest(client, &id, 2).await;

    // The handoff is in the first reply of the turn; the second short reply must not hide it.
    send(client, &id, r"@设计 split: \a开发 say: built|All done.").await;
    let shown = rest(client, &id, 7).await;
    assert_eq!(shown[3], "@开发 say: built", "{shown:?}");
    assert_eq!(shown[4], "All done.", "{shown:?}");
    assert_eq!(shown[6], "built", "{shown:?}");
    let state = team(client, &id).await;
    assert_eq!(state.waiting, None);
    assert_eq!(state.current, state.members[1].id);
    stop(server).await;
}

#[tokio::test]
async fn an_archived_team_hands_nothing_on_until_it_is_restored() {
    let _home = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp.py")],
            "env": {"FAKE_ACP_STORE": home.join("store")},
        })
    };
    let settings = json!({
        "customAcpAgents": [agent("one"), agent("two")],
        "agents": {"one": {"enabled": true}, "two": {"enabled": true}},
    });
    std::fs::create_dir(home.join("store")).unwrap();
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();
    let server = serve(home).await;
    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;

    let params = json!({
        "team": {"members": [member("设计", "one"), member("开发", "two")], "rules": "RULES"},
        "cwd": home, "content": says("say: plan"),
    });
    let ThreadResult { thread } = client.call("teams.start", &params).await.unwrap();
    let id = thread.id;
    rest(client, &id, 2).await;

    send(client, &id, r"@设计 slow: \a开发 say: built").await;
    let archive = |archived: bool| json!({"threadId": id, "archived": archived});
    let _: Value = client.call("threads.update", archive(true)).await.unwrap();
    let shown = rest(client, &id, 4).await;
    assert_eq!(shown.len(), 4, "{shown:?}");
    let waiting = team(client, &id).await.waiting.unwrap();
    assert_eq!(waiting.reason, TeamWait::Ask);

    let handoff = json!({"threadId": id});
    let message = json!({"threadId": id, "content": says("say: no")});
    for (method, params) in [("teams.handoff", &handoff), ("threads.send", &message)] {
        assert!(client.call::<Value>(method, params).await.is_err());
    }
    assert_eq!(lines(client, &id).await, shown);
    assert!(team(client, &id).await.waiting.is_some());

    let _: Value = client.call("threads.update", archive(false)).await.unwrap();
    let _: Value = client.call("teams.handoff", &handoff).await.unwrap();
    let shown = rest(client, &id, 6).await;
    assert_eq!(shown[5], "built", "{shown:?}");
    stop(server).await;
}

#[tokio::test]
async fn a_member_switches_its_model_before_its_thinking_level() {
    let _home = HOME.lock().await;
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp_options.py")],
        })
    };
    let settings = json!({
        "customAcpAgents": [agent("one"), agent("two")],
        "agents": {"one": {"enabled": true}, "two": {"enabled": true}},
    });
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();
    let server = serve(home).await;
    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let client = &mut client;

    let params = json!({
        "team": {"members": [member("设计", "one"), member("开发", "two")], "rules": "RULES"},
        "cwd": home, "content": says("say: plan"),
    });
    let ThreadResult { thread } = client.call("teams.start", &params).await.unwrap();
    let id = thread.id;
    rest(client, &id, 2).await;
    let mut setup = team(client, &id).await;
    let member_thread = setup.members[0].thread_id.clone().unwrap();
    setup.members[0].options = [
        ("model".to_owned(), "pro".to_owned()),
        ("effortLevel".to_owned(), "high".to_owned()),
    ]
    .into_iter()
    .collect();
    let changed: Team = client
        .call(
            "teams.update",
            json!({"threadId": id, "team": {
                "members": setup.members, "rules": setup.rules, "askEach": setup.ask_each,
            }}),
        )
        .await
        .unwrap();
    assert_eq!(changed.members[0].options, setup.members[0].options);
    let opened: ThreadOpenResult = client
        .call("threads.open", json!({"threadId": member_thread}))
        .await
        .unwrap();
    let value = |option_id: &str| {
        opened
            .options
            .iter()
            .find(|option| option.id == option_id)
            .map(|option| option.current_value.as_str())
    };
    assert_eq!(value("model"), Some("pro"));
    assert_eq!(value("effortLevel"), Some("high"));
    stop(server).await;
}
