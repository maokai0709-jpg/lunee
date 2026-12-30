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

    // The first handoff to a member that may change files waits.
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
    let shown = rest(client, &id, 2).await;
    assert_eq!(shown.len(), 2, "{shown:?}");
    let waiting = team(client, &id).await;
    let handoff = waiting.waiting.clone().unwrap();
    assert_eq!(handoff.reason, TeamWait::Confirm);
    assert_eq!(handoff.to.as_ref(), Some(&waiting.members[1].id));
    assert_eq!(waiting.members[1].thread_id, None);
    let first = context(client, &id, 0).await;
    assert!(
        first.starts_with("You are 设计: 设计 duty\nOther members:\n- @开发: 开发 duty\n\nRULES"),
        "{first}"
    );

    // Approved once, work passes on by itself.
    let _: Value = client
        .call("teams.handoff", json!({"threadId": id}))
        .await
        .unwrap();
    let shown = rest(client, &id, 6).await;
    assert!(shown[2].starts_with("> Handoff from 设计:\n\n@开发 say: built"));
    let state = team(client, &id).await;
    assert_eq!(state.waiting, None);
    assert_eq!(state.trail.len(), 3, "{shown:?}");
    assert_eq!(state.current, state.members[0].id);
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
