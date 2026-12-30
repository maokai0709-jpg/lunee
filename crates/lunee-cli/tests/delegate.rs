#![cfg(all(unix, feature = "acp"))]

use std::{path::Path, process::Output, process::Stdio, time::Duration};

use lunee_core::server::LocalClient;
use lunee_proto::{
    rpc::{ErrorCode, ThreadOpenResult, ThreadResult, ThreadsListResult},
    ContentBlock, ItemKind, LinkConfidence,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};

fn lunee(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_lunee"));
    command
        .env("LUNEE_HOME", home)
        .env("HOME", home)
        .env_remove("LUNEE_WEB_DIR")
        .current_dir(home)
        .kill_on_drop(true);
    command
}

async fn call(home: &Path, args: &[&str]) -> Output {
    tokio::time::timeout(Duration::from_secs(30), lunee(home).args(args).output())
        .await
        .expect("the command did not finish")
        .unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

async fn serve(home: &Path) -> Child {
    let mut server = lunee(home)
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

async fn git(folder: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
        .args(args)
        .current_dir(folder)
        .output()
        .await
        .unwrap();
    assert!(output.status.success(), "{}", text(&output.stderr));
    text(&output.stdout).trim().to_owned()
}

async fn results_in(client: &mut LocalClient, id: &str) -> Vec<String> {
    let opened: ThreadOpenResult = client
        .call("threads.open", serde_json::json!({"threadId": id}))
        .await
        .unwrap();
    opened
        .items
        .into_iter()
        .filter_map(|item| match item.kind {
            ItemKind::UserMessage { content } => match content.into_iter().next() {
                Some(ContentBlock::Text { text }) if text.starts_with("Result from") => Some(text),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn agents_hand_work_to_each_other_through_the_running_core() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let agent = |id: &str| {
        serde_json::json!({
            "id": id, "name": id, "command": "python3",
            "args": [concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_acp.py")],
            "env": {"LUNEE_BIN": env!("CARGO_BIN_EXE_lunee"), "LUNEE_HOME": home},
        })
    };
    let settings = serde_json::json!({
        "customAcpAgents": [agent("lead"), agent("helper")],
        "agents": {"lead": {"enabled": true}, "helper": {"enabled": true}},
    });
    std::fs::write(home.join("config.json"), settings.to_string()).unwrap();

    let stopped = call(home, &["run", "helper", "hello"]).await;
    assert!(!stopped.status.success());
    assert!(text(&stopped.stderr).contains("Lunee is not running"));

    let mut server = serve(home).await;

    let run = call(home, &["run", "helper", "hello"]).await;
    assert!(run.status.success(), "{}", text(&run.stderr));
    assert_eq!(text(&run.stdout), "echo hello\n");

    let refused = call(home, &["run", "helper", "refuse"]).await;
    assert!(!refused.status.success());
    let unknown = call(home, &["run", "nobody", "hello"]).await;
    assert!(!unknown.status.success());

    let started = call(home, &["run", "helper", "first", "--no-wait"]).await;
    assert!(started.status.success(), "{}", text(&started.stderr));
    let thread = text(&started.stdout).trim().to_owned();
    assert!(thread.starts_with("helper:"));
    let attached = call(home, &["attach", &thread]).await;
    assert_eq!(text(&attached.stdout), "echo first\n");
    let sent = call(home, &["send", &thread, "second"]).await;
    assert!(sent.status.success(), "{}", text(&sent.stderr));
    assert_eq!(text(&sent.stdout), "echo second\n");

    let delegated = call(home, &["run", "lead", "delegate: count files"]).await;
    assert!(delegated.status.success(), "{}", text(&delegated.stderr));
    assert_eq!(text(&delegated.stdout), "Helper said: echo count files\n");

    std::env::set_var("LUNEE_HOME", home);
    let mut client = LocalClient::connect().await.unwrap();
    let children = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let page: ThreadsListResult = client
                .call("threads.list", serde_json::json!({"includeChildren": true}))
                .await
                .unwrap();
            let children: Vec<_> = page
                .threads
                .into_iter()
                .filter_map(|thread| Some((thread.agent_id, thread.parent?)))
                .collect();
            if !children.is_empty() {
                return children;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the delegated thread was not linked");
    assert_eq!(children.len(), 1, "{children:?}");
    assert_eq!(children[0].0, "helper");
    assert!(children[0].1.thread_id.starts_with("lead:"));
    assert_eq!(children[0].1.confidence, LinkConfidence::Exact);

    let lead = children[0].1.thread_id.clone();
    let params = serde_json::json!({
        "parentId": lead, "agentId": "helper", "clientMessageId": "delegated-1",
        "content": [{"type": "text", "text": "from the page"}],
    });
    let ThreadResult { thread: task } = client.call("threads.delegate", &params).await.unwrap();
    let parent = task.parent.expect("the answer carries the parent");
    assert_eq!(parent.thread_id, lead);
    assert_eq!(parent.call_id, None);
    assert_eq!(parent.confidence, LinkConfidence::Exact);
    let mut again = params.clone();
    again["recoverOnly"] = true.into();
    let recovered: ThreadResult = client.call("threads.delegate", again).await.unwrap();
    assert_eq!(recovered.thread.id, task.id);
    let page: ThreadsListResult = client
        .call("threads.list", serde_json::json!({"parentId": lead}))
        .await
        .unwrap();
    assert_eq!(page.threads.len(), 2);
    let opened: ThreadOpenResult = client
        .call("threads.open", serde_json::json!({"threadId": task.id}))
        .await
        .unwrap();
    let sent = opened.items.iter().find_map(|item| match &item.kind {
        ItemKind::UserMessage { content } => Some(content.clone()),
        _ => None,
    });
    assert_eq!(
        sent.unwrap(),
        [ContentBlock::Text {
            text: "from the page".into()
        }],
        "the task goes out as typed"
    );
    let mut results = Vec::new();
    for _ in 0..100 {
        results = results_in(&mut client, &lead).await;
        if !results.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let result = "Result from helper (from the page):\n\necho from the page";
    assert_eq!(results, [result]);
    let more = call(home, &["send", &task.id, "one more"]).await;
    assert_eq!(text(&more.stdout), "echo one more\n");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        results_in(&mut client, &lead).await,
        [result],
        "a follow-up in the delegated thread stays there"
    );
    let repo = home.join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]).await;
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]).await;
    let folder = repo.to_str().unwrap();
    let started = call(home, &["run", "lead", "hi", "--cwd", folder, "--no-wait"]).await;
    let lead = text(&started.stdout).trim().to_owned();
    call(home, &["attach", &lead]).await;
    let mut params = serde_json::json!({
        "parentId": lead, "agentId": "helper", "worktree": true,
        "content": [{"type": "text", "text": "apart"}],
    });
    let ThreadResult { thread: task } = client.call("threads.delegate", &params).await.unwrap();
    let cwd = task.cwd.unwrap();
    let root = home.canonicalize().unwrap().join("worktrees");
    assert!(Path::new(&cwd).starts_with(&root), "{cwd}");
    let branch = git(Path::new(&cwd), &["branch", "--show-current"]).await;
    let mut results = Vec::new();
    for _ in 0..100 {
        results = results_in(&mut client, &lead).await;
        if !results.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let result = format!("Result from helper (apart), in {cwd} on branch {branch}:\n\necho apart");
    assert_eq!(results, [result]);

    let before = git(&repo, &["worktree", "list"]).await;
    params["agentId"] = "nobody".into();
    assert!(client
        .call::<ThreadResult>("threads.delegate", &params)
        .await
        .is_err());
    assert_eq!(git(&repo, &["worktree", "list"]).await, before);
    let branches = git(&repo, &["branch", "--format=%(refname:short)"]).await;
    assert_eq!(branches.lines().count(), 2, "{branches}");

    let unknown = client
        .call::<ThreadResult>(
            "threads.delegate",
            serde_json::json!({"parentId": "lead:none", "agentId": "helper", "content": []}),
        )
        .await;
    assert_eq!(unknown.unwrap_err().code, ErrorCode::NotFound);
    client.close().await;

    let id = server.id().unwrap().to_string();
    assert!(Command::new("kill")
        .arg(id)
        .status()
        .await
        .unwrap()
        .success());
    server.wait().await.unwrap();

    let gone = call(home, &["attach", &thread]).await;
    assert!(!gone.status.success());
    assert!(text(&gone.stderr).contains("Could not reach Lunee"));
}
