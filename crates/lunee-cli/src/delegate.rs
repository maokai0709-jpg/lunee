use std::{
    io::Write,
    path::{Path, PathBuf},
};

use clap::Args;
use lunee_core::server::LocalClient;
use lunee_proto::{
    rpc::{Empty, ServerEvent, ThreadOpenResult, ThreadResult},
    Item, ItemKind, NoticeLevel, StopReason, ThreadEvent, ThreadStatus, ThreadSummary,
};
use serde_json::json;

use crate::Result;

#[derive(Args)]
pub struct RunArgs {
    /// Agent to start, for example `codex` or `claude`.
    agent: String,
    prompt: String,
    /// Folder the agent works in. Defaults to the current one.
    #[arg(long)]
    cwd: Option<PathBuf>,
    /// Print the thread ID and leave the agent working in Lunee.
    #[arg(long)]
    no_wait: bool,
}

#[derive(Args)]
pub struct SendArgs {
    thread_id: String,
    prompt: String,
    /// Return once Lunee accepted the message.
    #[arg(long)]
    no_wait: bool,
}

#[derive(Args)]
pub struct AttachArgs {
    thread_id: String,
}

pub async fn run(args: RunArgs) -> Result<()> {
    let cwd = crate::cwd(args.cwd)?;
    if !Path::new(&cwd).is_dir() {
        return Err(format!("{} is not a folder", cwd.display()).into());
    }
    let mut client = LocalClient::connect().await?;
    let ThreadResult { thread } = client
        .call(
            "threads.start",
            json!({
                "agentId": args.agent,
                "cwd": cwd,
                "content": [{"type": "text", "text": args.prompt}],
            }),
        )
        .await?;
    eprintln!("session_id: {}", thread.native_id);
    if args.no_wait {
        println!("{}", thread.id);
        client.close().await;
        return Ok(());
    }
    eprintln!("thread: {}", thread.id);
    finish(client, &thread.id, 0, false).await
}

pub async fn send(args: SendArgs) -> Result<()> {
    let mut client = LocalClient::connect().await?;
    let before: ThreadOpenResult = client
        .call(
            "threads.open",
            json!({"threadId": args.thread_id, "limit": 1, "collapsed": true}),
        )
        .await?;
    let _: Empty = client
        .call(
            "threads.send",
            json!({
                "threadId": args.thread_id,
                "content": [{"type": "text", "text": args.prompt}],
            }),
        )
        .await?;
    if args.no_wait {
        client.close().await;
        return Ok(());
    }
    let seen = before.items.last().map_or(0, |item| item.ordinal + 1);
    finish(client, &args.thread_id, seen, false).await
}

pub async fn attach(args: AttachArgs) -> Result<()> {
    let client = LocalClient::connect().await?;
    finish(client, &args.thread_id, 0, true).await
}

/// Follows a thread until the agent is done. Items before `from` belong to earlier turns.
async fn finish(mut client: LocalClient, id: &str, from: u64, stream: bool) -> Result<()> {
    let mut follow = Follow::new(from, stream);
    let mut seq = follow.open(&mut client, id).await?;
    while !follow.done() {
        match client.event().await? {
            ServerEvent::Thread {
                thread_id,
                seq: next,
                event,
            } if thread_id == id => {
                if next <= seq {
                    continue;
                }
                if next > seq + 1 {
                    seq = follow.open(&mut client, id).await?;
                    continue;
                }
                seq = next;
                follow.apply(event);
            }
            ServerEvent::AppResync {} => seq = follow.open(&mut client, id).await?,
            ServerEvent::ThreadsRemoved { thread_ids } if thread_ids.iter().any(|it| it == id) => {
                return Err("The thread was removed".into());
            }
            _ => {}
        }
        std::io::stdout().flush()?;
    }
    client.close().await;
    follow.result()
}

struct Follow {
    from: u64,
    stream: bool,
    thread: Option<ThreadSummary>,
    queued: bool,
    items: Vec<Item>,
    /// How much of the item being streamed is on stdout.
    printed: (String, usize),
    asked: bool,
}

impl Follow {
    fn new(from: u64, stream: bool) -> Self {
        Self {
            from,
            stream,
            thread: None,
            queued: false,
            items: Vec::new(),
            printed: (String::new(), 0),
            asked: false,
        }
    }

    async fn open(&mut self, client: &mut LocalClient, id: &str) -> Result<u64> {
        let opened: ThreadOpenResult = client
            .call("threads.open", json!({"threadId": id, "collapsed": true}))
            .await?;
        self.load(opened.thread, opened.items, !opened.queue.is_empty());
        Ok(opened.seq)
    }

    fn load(&mut self, thread: ThreadSummary, items: Vec<Item>, queued: bool) {
        // Attaching shows the turn at hand, not the whole conversation.
        if self.stream && self.thread.is_none() {
            self.from = items
                .iter()
                .rfind(|item| matches!(item.kind, ItemKind::UserMessage { .. }))
                .map_or(0, |item| item.ordinal);
        }
        self.items = items
            .into_iter()
            .filter(|item| item.ordinal >= self.from)
            .collect();
        self.queued = queued;
        self.status(thread);
        let printed = self
            .items
            .iter()
            .position(|item| item.id == self.printed.0)
            .unwrap_or(0);
        for index in printed..self.items.len() {
            self.show(index);
        }
    }

    fn apply(&mut self, event: ThreadEvent) {
        match event {
            ThreadEvent::ItemAdded { item } | ThreadEvent::ItemUpdated { item } => {
                if item.ordinal < self.from {
                    return;
                }
                let index = match self.items.iter().position(|known| known.id == item.id) {
                    Some(index) => {
                        self.items[index] = item;
                        index
                    }
                    None => {
                        self.items.push(item);
                        self.items.len() - 1
                    }
                };
                self.show(index);
            }
            ThreadEvent::TextDelta { item_id, delta } => {
                let Some(index) = self.items.iter().position(|item| item.id == item_id) else {
                    return;
                };
                if let ItemKind::AgentMessage { text, .. } = &mut self.items[index].kind {
                    text.push_str(&delta);
                    self.show(index);
                }
            }
            ThreadEvent::Summary { thread } => self.status(thread),
            ThreadEvent::Queue { messages } => self.queued = !messages.is_empty(),
            _ => {}
        }
    }

    fn status(&mut self, thread: ThreadSummary) {
        let asking = thread.status == ThreadStatus::AwaitingInput;
        if asking && !self.asked {
            eprintln!("Waiting for the user to answer in Lunee: {}", thread.title);
        }
        self.asked = asking;
        self.thread = Some(thread);
    }

    fn show(&mut self, index: usize) {
        if !self.stream {
            return;
        }
        let item = &self.items[index];
        let ItemKind::AgentMessage { text, streaming } = &item.kind else {
            return;
        };
        if self.printed.0 != item.id {
            self.printed = (item.id.clone(), 0);
        }
        if let Some(rest) = text.get(self.printed.1..).filter(|rest| !rest.is_empty()) {
            print!("{rest}");
            self.printed.1 = text.len();
            if !streaming {
                if !text.ends_with('\n') {
                    println!();
                }
                self.printed.1 += 1;
            }
        } else if !streaming && self.printed.1 == text.len() && !text.is_empty() {
            println!();
            self.printed.1 += 1;
        }
    }

    fn done(&self) -> bool {
        let Some(thread) = &self.thread else {
            return false;
        };
        match thread.status {
            ThreadStatus::Running | ThreadStatus::AwaitingInput => false,
            ThreadStatus::Error => true,
            ThreadStatus::Idle => !self.queued || !thread.live,
        }
    }

    fn result(&self) -> Result<()> {
        if !self.stream {
            if let Some(answer) = self.answer() {
                println!("{answer}");
            }
        }
        if self.queued {
            return Err("The message is still queued. Open the thread in Lunee to send it.".into());
        }
        let stopped = self.items.iter().rev().find_map(|item| match &item.kind {
            ItemKind::TurnEnd { stop_reason, .. } => Some(*stop_reason),
            _ => None,
        });
        let failed = self
            .thread
            .as_ref()
            .is_some_and(|thread| thread.status == ThreadStatus::Error);
        if failed || stopped == Some(StopReason::Error) {
            let reason = self.items.iter().rev().find_map(|item| match &item.kind {
                ItemKind::Notice {
                    level: NoticeLevel::Error,
                    text,
                    ..
                } => Some(text.as_str()),
                _ => None,
            });
            return Err(reason.unwrap_or("The agent stopped with an error").into());
        }
        match stopped {
            Some(StopReason::Cancelled) => Err("The turn was stopped in Lunee".into()),
            Some(StopReason::Refusal) => Err("The agent refused the request".into()),
            Some(StopReason::MaxTokens) => Err("The agent reached its token limit".into()),
            _ => Ok(()),
        }
    }

    /// The agent's last message.
    fn answer(&self) -> Option<&str> {
        self.items.iter().rev().find_map(|item| match &item.kind {
            ItemKind::AgentMessage { text, .. } if !text.trim().is_empty() => Some(text.trim_end()),
            _ => None,
        })
    }
}
