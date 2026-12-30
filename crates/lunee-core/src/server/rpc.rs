use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use lunee_agent_api::{AgentError, Result, SendGate};
use lunee_proto::{rpc::*, ContentBlock, ThreadSummary, PROTOCOL_VERSION};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use tokio::sync::watch;

use super::{
    auth::{self, Client},
    hosts, HttpState,
};
use crate::{attachments, bad_request, files, internal, sessions::Thread, Core};

#[derive(Default)]
pub(super) struct Connection {
    pub(super) hello: bool,
    /// Set on the socket's own connection, so `app.presence` knows which client it describes.
    pub(super) presence: Option<u64>,
    /// A paired device does not follow the desktop shell to the thread of a clicked notification.
    pub(super) remote: bool,
    /// Client declared `"gzip"` support in `app.hello`, so large outbound JSON frames may be sent
    /// as gzip-compressed binary WebSocket frames.
    pub(super) gzip: bool,
    subscriptions: HashMap<String, Subscription>,
}

struct Subscription {
    thread: Arc<Thread>,
    seq: u64,
}

type MessageKey = (String, String);
type StartOutcome = Option<Result<String>>;
type StartReceipt = watch::Receiver<StartOutcome>;

#[derive(Default)]
pub(super) struct StartReceipts(Mutex<VecDeque<(MessageKey, StartReceipt)>>);

impl StartReceipts {
    fn reserve(
        &self,
        key: MessageKey,
        recover_only: bool,
    ) -> Result<(StartReceipt, Option<watch::Sender<StartOutcome>>)> {
        const MAX_RECEIPTS: usize = 256;
        let mut receipts = self.0.lock().unwrap();
        if let Some((_, receipt)) = receipts.iter().find(|(existing, _)| existing == &key) {
            return Ok((receipt.clone(), None));
        }
        if recover_only {
            return Err(delivery_unknown());
        }
        if receipts.len() == MAX_RECEIPTS {
            let finished = receipts
                .iter()
                .position(|(_, receipt)| {
                    receipt.borrow().is_some() || receipt.has_changed().is_err()
                })
                .ok_or_else(|| {
                    AgentError::new(ErrorCode::Busy, "Too many pending thread starts")
                })?;
            receipts.remove(finished);
        }
        let (sender, receipt) = watch::channel(None);
        receipts.push_back((key, receipt.clone()));
        Ok((receipt, Some(sender)))
    }
}

/// Messages on their way to an agent, so that the client that sent one can take it back.
#[derive(Default)]
pub(super) struct Sending(Mutex<HashMap<MessageKey, SendGate>>);

struct SendingMessage {
    sending: Arc<Sending>,
    key: Option<MessageKey>,
    gate: SendGate,
    since: Instant,
}

impl Sending {
    fn begin(self: &Arc<Self>, key: Option<MessageKey>) -> SendingMessage {
        let gate = key.clone().map_or_else(SendGate::default, |key| {
            self.0.lock().unwrap().entry(key).or_default().clone()
        });
        SendingMessage {
            sending: self.clone(),
            key,
            gate,
            since: Instant::now(),
        }
    }

    fn cancel(&self, key: &MessageKey) -> bool {
        let gate = self.0.lock().unwrap().get(key).cloned();
        gate.is_some_and(|gate| gate.cancel())
    }
}

impl SendingMessage {
    /// Records why a message took long or failed, never what it said.
    fn log<T>(&self, core: &Core, target: &str, result: &Result<T>) {
        const SLOW: Duration = Duration::from_secs(5);
        let elapsed = self.since.elapsed();
        let ms = elapsed.as_millis();
        match result {
            Err(error) => core.home.log(&format!(
                "Sending to {target} failed after {ms} ms: {:?}: {error}",
                error.code
            )),
            Ok(_) if elapsed >= SLOW => core.home.log(&format!("Sending to {target} took {ms} ms")),
            Ok(_) => {}
        }
    }
}

impl Drop for SendingMessage {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            self.sending.0.lock().unwrap().remove(key);
        }
    }
}

fn delivery_unknown() -> AgentError {
    AgentError::new(
        ErrorCode::DeliveryUnknown,
        "Lunee could not confirm delivery. Check the thread history before sending again.",
    )
}

async fn with_attachments(
    core: &Arc<Core>,
    client: &Client,
    mut content: Vec<ContentBlock>,
) -> Result<Vec<ContentBlock>> {
    let core = core.clone();
    let device = client.device_key().to_owned();
    tokio::task::spawn_blocking(move || {
        attachments::resolve(&core.home, &device, &mut content).map(|()| content)
    })
    .await
    .map_err(internal)?
}

fn client_message_key(
    client: &Client,
    id: Option<String>,
    recover_only: bool,
) -> Result<Option<MessageKey>> {
    let id = id.filter(|id| !id.is_empty());
    if id.as_ref().is_some_and(|id| id.len() > 128) {
        return Err(bad_request("Client message ID is too long"));
    }
    if recover_only && id.is_none() {
        return Err(bad_request(
            "A client message ID is required to recover delivery",
        ));
    }
    Ok(id.map(|id| (client.device_key().to_owned(), id)))
}

impl Connection {
    pub(super) fn accepts(&mut self, event: &ServerEvent) -> bool {
        if !self.hello || (self.remote && matches!(event, ServerEvent::AppNavigate { .. })) {
            return false;
        }
        if let ServerEvent::Thread { thread_id, seq, .. } = event {
            let Some(subscription) = self.subscriptions.get_mut(thread_id) else {
                return false;
            };
            if *seq <= subscription.seq {
                return false;
            }
            subscription.seq = *seq;
        }
        true
    }

    /// The threads this connection follows.
    pub(super) fn open_threads(&self) -> impl Iterator<Item = &String> {
        self.subscriptions.keys()
    }

    fn subscribe(&mut self, id: String, thread: Arc<Thread>, seq: u64) {
        self.subscriptions.insert(id, Subscription { thread, seq });
    }

    pub(super) fn merge(&mut self, completed: Self) -> Option<Vec<Arc<ServerEvent>>> {
        let mut replay = Some(Vec::new());
        for (id, subscription) in completed.subscriptions {
            match subscription.thread.events_after(subscription.seq) {
                Some(events) => {
                    if let Some(replay) = &mut replay {
                        replay.extend(events);
                    }
                }
                None => replay = None,
            }
            self.subscriptions.insert(id, subscription);
        }
        replay
    }
}

struct Delegation {
    parent: String,
    worktree: bool,
}

async fn start(
    core: &Arc<Core>,
    mut params: ThreadStartParams,
    delegation: Option<&Delegation>,
    sending: &SendingMessage,
) -> Result<(ThreadSummary, Arc<Thread>)> {
    let agent = params.agent_id.clone();
    let folder = PathBuf::from(&params.cwd);
    let mut branch = None;
    if delegation.is_some_and(|it| it.worktree) {
        let created = core.create_worktree(&folder, None, None).await?;
        params.cwd = created.worktree.path;
        branch = created.worktree.branch;
    }
    let result = core.start(params, sending.gate.clone()).await;
    sending.log(core, &agent, &result);
    if let (Err(_), Some(branch)) = (&result, branch) {
        // Git keeps a worktree that has changes.
        if let Err(error) = crate::workspace_git::delete_branch(&folder, &branch).await {
            core.home.log(&format!(
                "Could not remove the unused worktree {branch}: {error}"
            ));
        }
    }
    let (mut summary, thread) = result?;
    if let Some(delegation) = delegation {
        core.set_parent(&summary.id, Some(&delegation.parent), true);
        // A quick agent can be done before the link it reports through exists.
        if thread.finished() {
            core.report_to_parent(thread.clone());
        }
        summary = core.overlay(thread.summary());
    }
    Ok((summary, thread))
}

/// Runs `start` to its end even when the client that asked for it goes away, and once per key.
async fn started<F>(
    state: &HttpState,
    key: Option<MessageKey>,
    recover_only: bool,
    start: impl FnOnce(Arc<Core>, SendingMessage) -> F,
) -> Result<String>
where
    F: Future<Output = Result<String>> + Send + 'static,
{
    let Some(key) = key else {
        return start(state.core.clone(), state.sending.begin(None)).await;
    };
    let (mut receipt, sender) = state.starts.reserve(key.clone(), recover_only)?;
    let mut gate = SendGate::default();
    if let Some(sender) = sender {
        let sending = state.sending.begin(Some(key));
        gate = sending.gate.clone();
        let mut stopping = state.stopping.clone();
        let started = start(state.core.clone(), sending);
        tokio::spawn(async move {
            let result = tokio::select! {
                biased;
                _ = stopping.wait_for(|stopping| *stopping) => {
                    Err(AgentError::new(ErrorCode::Busy, "Lunee is shutting down"))
                }
                result = started => result,
            };
            sender.send_replace(Some(result));
        });
    }
    let outcome = gate
        .unless_cancelled(async {
            receipt
                .wait_for(Option::is_some)
                .await
                .map(|outcome| outcome.clone())
                .map_err(|_| delivery_unknown())
        })
        .await?;
    outcome.ok_or_else(delivery_unknown)?
}

fn delegated(
    core: &Core,
    params: ThreadDelegateParams,
) -> Result<(ThreadStartParams, Option<Delegation>)> {
    let parent = core
        .indexed_thread(&params.parent_id)?
        .ok_or_else(|| crate::not_found("Unknown thread"))?;
    Ok((
        ThreadStartParams {
            agent_id: params.agent_id,
            cwd: parent.cwd.unwrap_or_default(),
            content: params.content,
            options: params.options,
            client_message_id: params.client_message_id,
            recover_only: params.recover_only,
        },
        Some(Delegation {
            parent: parent.id,
            worktree: params.worktree.unwrap_or_default(),
        }),
    ))
}

async fn send(
    core: &Core,
    thread: &Arc<Thread>,
    content: Vec<ContentBlock>,
    attempt: Option<MessageKey>,
    sending: &SendingMessage,
) -> Result<bool> {
    let result = thread.send(content, attempt, sending.gate.clone()).await;
    sending.log(core, &thread.summary().id, &result);
    result
}

pub(super) async fn dispatch(
    state: &HttpState,
    client: &Client,
    connection: &mut Connection,
    request: RpcRequest,
) -> RpcResponse {
    let id = request.id;
    match call(state, client, connection, request).await {
        Ok(result) => RpcResponse {
            id,
            result: Some(result),
            error: None,
        },
        Err(error) => RpcResponse {
            id,
            result: None,
            error: Some(error.into()),
        },
    }
}

async fn call(
    state: &HttpState,
    client: &Client,
    connection: &mut Connection,
    request: RpcRequest,
) -> Result<Value> {
    let core = &state.core;
    let params = request.params;
    let method = request.method.as_str();
    if !connection.hello && method != "app.hello" {
        return Err(bad_request("Call app.hello first"));
    }
    match method {
        "app.hello" => {
            if connection.hello {
                return Err(bad_request("app.hello already completed"));
            }
            let params: HelloParams = parse(params)?;
            if params.protocol_version != PROTOCOL_VERSION {
                return Err(bad_request(format!(
                    "Expected protocol version {PROTOCOL_VERSION}"
                )));
            }
            connection.hello = true;
            connection.gzip = client.remote()
                && params
                    .compression
                    .as_deref()
                    .is_some_and(|encodings| encodings.iter().any(|encoding| encoding == "gzip"));
            let mut info = core.app_info(client.remote());
            info.manage_host = true;
            output(info)
        }
        "app.ping" => empty(),
        "hosts.list" => output(HostsResult {
            hosts: hosts::list(state),
        }),
        "hosts.add" => output(hosts::add(state, parse(params)?).await?),
        "hosts.rename" => output(hosts::rename(state, parse(params)?)?),
        "hosts.remove" => output(hosts::remove(state, parse(params)?).await?),
        "hosts.session" => output(hosts::session(state, parse(params)?)?),
        "hosts.markRead" => {
            hosts::mark_read(state, parse(params)?)?;
            empty()
        }
        "agents.list" => output(AgentsResult {
            agents: core.agents(false).await,
        }),
        "agents.refresh" => {
            let agents = core.agents(true).await;
            core.request_history_refresh();
            output(AgentsResult { agents })
        }
        "agents.authenticate" => output(core.authenticate(parse(params)?).await?),
        "agents.options" => output(core.agent_options(parse(params)?).await?),
        "agents.mentions" => output(core.agent_mentions(parse(params)?).await?),
        "projects.list" => output(ProjectsResult {
            projects: core.projects()?,
        }),
        "projects.add" => output(core.add_project(parse(params)?)?),
        "projects.remove" => {
            core.remove_project(parse(params)?)?;
            empty()
        }
        "projects.update" => output(core.update_project(parse(params)?)?),
        "projects.setScripts" => output(core.set_project_scripts(parse(params)?)?),
        "threads.list" => output(core.threads(parse(params)?)?),
        "threads.active" => output(core.active_threads()?),
        "threads.issues" => {
            let params: ThreadIdParams = parse(params)?;
            output(core.thread_issues(&params.thread_id)?)
        }
        "threads.linkIssue" => output(core.link_issue(parse(params)?).await?),
        "threads.unlinkIssue" => output(core.unlink_issue(parse(params)?)?),
        "threads.open" => {
            let params: ThreadOpenParams = parse(params)?;
            let (snapshot, thread) = core
                .open(
                    &params.thread_id,
                    params.limit,
                    params.collapsed.unwrap_or(false),
                )
                .await?;
            connection.subscribe(params.thread_id, thread, snapshot.seq);
            output(snapshot)
        }
        "threads.close" => {
            let params: ThreadIdParams = parse(params)?;
            connection.subscriptions.remove(&params.thread_id);
            empty()
        }
        "threads.items" => {
            let params: ThreadItemsParams = parse(params)?;
            let thread = core.thread(&params.thread_id).await?;
            output(thread.items(
                params.before,
                params.after,
                params.limit,
                params.collapsed.unwrap_or(false),
            ))
        }
        "threads.item" => {
            let params: ThreadItemParams = parse(params)?;
            let thread = core.thread(&params.thread_id).await?;
            output(ThreadItemResult {
                item: thread.full_item(&params.item_id)?,
            })
        }
        "threads.find" => {
            let params: ThreadFindParams = parse(params)?;
            if params.query.trim().is_empty() {
                output(ThreadFindResult {
                    matches: Vec::new(),
                })
            } else {
                output(core.thread(&params.thread_id).await?.find(&params.query))
            }
        }
        "threads.turns" => {
            let params: ThreadIdParams = parse(params)?;
            output(core.thread(&params.thread_id).await?.turns())
        }
        "threads.start" | "threads.delegate" => {
            let (mut params, delegation) = if request.method == "threads.delegate" {
                delegated(core, parse(params)?)?
            } else {
                (parse::<ThreadStartParams>(params)?, None)
            };
            let recover_only = params.recover_only.unwrap_or_default();
            let key = client_message_key(client, params.client_message_id.take(), recover_only)?;
            if !recover_only {
                params.content = with_attachments(core, client, params.content).await?;
            }
            let id = started(state, key, recover_only, |core, sending| async move {
                let started = start(&core, params, delegation.as_ref(), &sending).await;
                started.map(|(summary, _)| summary.id)
            })
            .await?;
            let thread = core.thread(&id).await?;
            let summary = thread.snapshot(Some(1), false).thread;
            connection.subscribe(summary.id.clone(), thread, 0);
            output(ThreadResult { thread: summary })
        }
        "teams.list" => output(core.teams()),
        "teams.start" => {
            let mut params: TeamStartParams = parse(params)?;
            let recover_only = params.recover_only.unwrap_or_default();
            let key = client_message_key(client, params.client_message_id.take(), recover_only)?;
            if !recover_only {
                params.content = with_attachments(core, client, params.content).await?;
            }
            let id = started(state, key, recover_only, |core, sending| async move {
                let TeamStartParams {
                    team, cwd, content, ..
                } = params;
                let result = core
                    .start_team(team, cwd, content, sending.gate.clone())
                    .await;
                sending.log(&core, crate::team::AGENT_ID, &result);
                result
            })
            .await?;
            let thread = core.thread(&id).await?;
            let summary = thread.snapshot(Some(1), false).thread;
            connection.subscribe(id, thread, 0);
            output(ThreadResult { thread: summary })
        }
        "teams.create" => {
            let params: TeamSetupParams = parse(params)?;
            output(ThreadResult {
                thread: core.create_team(&params.thread_id, params.team)?,
            })
        }
        "teams.update" => {
            let params: TeamSetupParams = parse(params)?;
            output(core.update_team(&params.thread_id, params.team).await?)
        }
        "teams.handoff" => {
            core.decide_handoff(parse(params)?).await?;
            empty()
        }
        "teams.dissolve" => {
            let params: TeamDissolveParams = parse(params)?;
            let thread = core
                .dissolve_team(&params.thread_id, &params.member_id)
                .await?;
            output(ThreadResult { thread })
        }
        "threads.handoff" => {
            let mut params: ThreadHandoffParams = parse(params)?;
            let recover_only = params.recover_only.unwrap_or_default();
            let key = client_message_key(client, params.client_message_id.take(), recover_only)?;
            let (summary, thread) = if let Some(key) = key {
                let (mut receipt, sender) = state.starts.reserve(key, recover_only)?;
                if let Some(sender) = sender {
                    let core = core.clone();
                    let mut stopping = state.stopping.clone();
                    tokio::spawn(async move {
                        let result = tokio::select! {
                            biased;
                            _ = stopping.wait_for(|stopping| *stopping) => {
                                Err(AgentError::new(ErrorCode::Busy, "Lunee is shutting down"))
                            }
                            result = core.handoff_thread(params) => result.map(|(summary, _)| summary.id),
                        };
                        sender.send_replace(Some(result));
                    });
                }
                let outcome = receipt
                    .wait_for(Option::is_some)
                    .await
                    .map_err(|_| delivery_unknown())?
                    .clone();
                let id = outcome.ok_or_else(delivery_unknown)??;
                let thread = core.thread(&id).await?;
                (thread.snapshot(Some(1), false).thread, thread)
            } else {
                core.handoff_thread(params).await?
            };
            connection.subscribe(summary.id.clone(), thread, 0);
            output(ThreadResult { thread: summary })
        }
        "threads.fork" => {
            let params: ThreadForkParams = parse(params)?;
            let (summary, thread) = core.fork_thread(params).await?;
            let seq = thread.snapshot(Some(1), false).seq;
            connection.subscribe(summary.id.clone(), thread, seq);
            output(ThreadResult { thread: summary })
        }
        "threads.rollback" => {
            let (snapshot, thread) = core.rollback_thread(parse(params)?).await?;
            connection.subscribe(snapshot.thread.id.clone(), thread, snapshot.seq);
            output(snapshot)
        }
        "threads.rewindFiles" => output(core.rewind_thread_files(parse(params)?).await?),
        "threads.sideQuestion" => output(core.side_question(parse(params)?).await?),
        "threads.clearSideAnswers" => {
            let params: ThreadIdParams = parse(params)?;
            core.thread(&params.thread_id).await?.clear_side_answers();
            empty()
        }
        "threads.send" => {
            let mut params: ThreadSendParams = parse(params)?;
            let recover_only = params.recover_only.unwrap_or_default();
            let key = client_message_key(client, params.client_message_id, recover_only)?;
            if recover_only {
                let thread = core
                    .sessions
                    .get(&params.thread_id)
                    .ok_or_else(delivery_unknown)?;
                let key = key.ok_or_else(delivery_unknown)?;
                return if thread.confirm_send(&key).await {
                    empty()
                } else {
                    Err(delivery_unknown())
                };
            }
            let sending = state.sending.begin(key.clone());
            params.content = with_attachments(core, client, params.content).await?;
            let thread = core.thread(&params.thread_id).await?;
            let sent = if let Some(key) = key {
                let core = core.clone();
                let mut stopping = state.stopping.clone();
                tokio::spawn(async move {
                    tokio::select! {
                        biased;
                        _ = stopping.wait_for(|stopping| *stopping) => {
                            Err(AgentError::new(ErrorCode::Busy, "Lunee is shutting down"))
                        }
                        result = send(&core, &thread, params.content, Some(key), &sending) => result,
                    }
                })
                .await
                .map_err(internal)??
            } else {
                send(core, &thread, params.content, None, &sending).await?
            };
            if sent {
                core.wake_archived_thread(&params.thread_id);
            }
            empty()
        }
        "threads.cancelSend" => {
            let params: ThreadCancelSendParams = parse(params)?;
            let key = (client.device_key().to_owned(), params.client_message_id);
            output(ThreadCancelSendResult {
                cancelled: state.sending.cancel(&key),
            })
        }
        "threads.cancelQueued" => {
            let params: ThreadQueueCancelParams = parse(params)?;
            let cancelled = core
                .thread(&params.thread_id)
                .await?
                .cancel_queued(&params.queue_id);
            output(ThreadQueueCancelResult { cancelled })
        }
        "threads.interrupt" => {
            let params: ThreadIdParams = parse(params)?;
            core.thread(&params.thread_id).await?.interrupt().await?;
            empty()
        }
        "threads.setOption" => {
            let params: ThreadSetOptionParams = parse(params)?;
            output(
                core.thread(&params.thread_id)
                    .await?
                    .set_option(params)
                    .await?,
            )
        }
        "threads.respond" => {
            let params: ThreadRespondParams = parse(params)?;
            core.thread(&params.thread_id)
                .await?
                .respond(params)
                .await?;
            empty()
        }
        "projects.archiveThreads" => output(
            core.archive_project_threads_everywhere(parse(params)?)
                .await?,
        ),
        "threads.update" => output(ThreadResult {
            thread: core.update_thread_everywhere(parse(params)?).await?,
        }),
        method @ ("threads.delete" | "threads.deletePreview") => {
            if method == "threads.deletePreview" {
                let params: ThreadIdParams = parse(params)?;
                return output(core.delete_children(&params.thread_id)?);
            }
            let params: ThreadDeleteParams = parse(params)?;
            core.delete_thread(&params.thread_id, &params.child_ids)
                .await?;
            empty()
        }
        "threads.acknowledgeFailure" => output(ThreadResult {
            thread: core.acknowledge_failure(parse(params)?)?,
        }),
        "threads.attach" => {
            let params: ThreadIdParams = parse(params)?;
            core.thread(&params.thread_id).await?.resume().await?;
            empty()
        }
        "threads.detach" => {
            let params: ThreadDetachParams = parse(params)?;
            core.thread(&params.thread_id)
                .await?
                .detach(params.force.unwrap_or(false))
                .await?;
            empty()
        }
        "threads.raw" => {
            let params: ThreadRawParams = parse(params)?;
            output(core.thread(&params.thread_id).await?.raw(params)?)
        }
        "search.threads" => output(core.search(parse(params)?)?),
        "fs.list" => {
            let params: FsListParams = parse(params)?;
            let path = params
                .path
                .map(PathBuf::from)
                .unwrap_or_else(|| core.home.user_home().to_owned());
            output(
                tokio::task::spawn_blocking(move || files::list(&path))
                    .await
                    .map_err(internal)??,
            )
        }
        "fs.find" => {
            let params: FsFindParams = parse(params)?;
            output(
                tokio::task::spawn_blocking(move || files::find(params))
                    .await
                    .map_err(internal)??,
            )
        }
        "workspace.gitStatus" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(core.git_status(&cwd).await?)
        }
        "workspace.gitChanges" => {
            let params: GitChangesParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::list_changes(&cwd, &params).await?)
        }
        "workspace.gitDiff" => {
            let params: GitDiffParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            if params.mode.is_none()
                && params.base_ref.is_none()
                && params.commit_sha.is_none()
                && !params.hide_whitespace.unwrap_or(false)
                && !params.staged_only.unwrap_or(false)
            {
                output(core.git_diff(&cwd, &params.path).await?)
            } else {
                output(crate::workspace_git::diff_extended(&cwd, &params).await?)
            }
        }
        "workspace.gitCommits" => {
            let params: GitChangesParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                crate::workspace_git::commits(
                    &cwd,
                    params.base_ref.as_deref(),
                    params.all_refs.unwrap_or(false),
                )
                .await?,
            )
        }
        "workspace.gitDeleteBranch" => {
            let params: GitRenameBranchParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::delete_branch(&cwd, &params.branch).await?)
        }
        "workspace.gitCommitFiles" => {
            let params: GitCommitDiffParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                crate::workspace_git::commit_files(
                    &cwd,
                    &params.sha,
                    params.compare_head.unwrap_or(false),
                )
                .await?,
            )
        }
        "workspace.gitStage" => {
            let params: GitStageParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::stage(&cwd, &params).await?)
        }
        "workspace.gitCommit" => {
            let params: GitCommitParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::commit(&cwd, &params).await?)
        }
        "workspace.gitGenerateCommitMessage" => {
            let params: GitGenerateCommitMessageParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            let core = &state.core;
            let settings = core.home.settings();
            let agent_id = settings
                .commit_message_agent
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    params
                        .agent_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .ok_or_else(|| bad_request("No agent configured for commit message generation"))?;
            if !settings.agents.get(agent_id).is_some_and(|cfg| cfg.enabled) {
                return Err(bad_request(format!("Agent is disabled: {agent_id}")));
            }
            let agent = core
                .registry()
                .get(agent_id)
                .map_err(|_| bad_request(format!("Agent is unavailable: {agent_id}")))?;
            let ctx = crate::workspace_git::commit_context(&cwd).await?;
            let prompt = lunee_agent_api::commit_message_prompt(
                ctx.staged,
                &ctx.diff_stat,
                &ctx.diff,
                &ctx.recent_subjects,
                &ctx.untracked,
                params.language.as_deref(),
            )
            .ok_or_else(|| bad_request("No changes to summarize"))?;
            let message = agent.generate_text(&prompt).await?;
            output(GitGenerateCommitMessageResult {
                message,
                agent_id: agent_id.to_owned(),
            })
        }
        "workspace.gitPull" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::pull(&cwd).await?)
        }
        "workspace.gitPush" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::push(&cwd).await?)
        }
        "workspace.gitPullAndPush" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::pull_and_push(&cwd).await?)
        }
        "workspace.gitDiscard" => {
            let params: GitDiscardParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::discard(&cwd, &params).await?)
        }
        "workspace.gitStashList" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::stash_list(&cwd).await?)
        }
        "workspace.gitStashSave" => {
            let params: GitStashSaveParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::stash_save(&cwd, &params).await?)
        }
        "workspace.gitStashPop" => {
            let params: GitStashPopParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::stash_pop(&cwd, &params).await?)
        }
        "workspace.gitRenameBranch" => {
            let params: GitRenameBranchParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::rename_branch(&cwd, &params).await?)
        }
        "workspace.gitMerge" => {
            let params: GitMergeParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::merge(&cwd, &params).await?)
        }
        "workspace.gitCommitAction" => {
            let params: GitCommitActionParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::workspace_git::commit_action(&cwd, &params).await?)
        }
        "workspace.listDir" => {
            let params: WorkspaceDirParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                tokio::task::spawn_blocking(move || {
                    crate::workspace_files::list_dir(&cwd, &params)
                })
                .await
                .map_err(internal)??,
            )
        }
        "workspace.writeFile" => {
            let params: WorkspaceWriteParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                tokio::task::spawn_blocking(move || {
                    crate::workspace_files::write_file(&cwd, &params)
                })
                .await
                .map_err(internal)??,
            )
        }
        "workspace.createEntry" => {
            let params: WorkspaceCreateEntryParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                tokio::task::spawn_blocking(move || {
                    crate::workspace_files::create_entry(&cwd, &params)
                })
                .await
                .map_err(internal)??,
            )
        }
        "workspace.renameEntry" => {
            let params: WorkspaceRenameEntryParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                tokio::task::spawn_blocking(move || {
                    crate::workspace_files::rename_entry(&cwd, &params)
                })
                .await
                .map_err(internal)??,
            )
        }
        "workspace.duplicateEntry" => {
            let params: WorkspaceDuplicateEntryParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                tokio::task::spawn_blocking(move || {
                    crate::workspace_files::duplicate_entry(&cwd, &params)
                })
                .await
                .map_err(internal)??,
            )
        }
        "workspace.deleteEntry" => {
            let params: WorkspaceDeleteEntryParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                tokio::task::spawn_blocking(move || {
                    crate::workspace_files::delete_entry(&cwd, &params)
                })
                .await
                .map_err(internal)??,
            )
        }
        "forge.prStatus" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::forge::pr_status(&cwd).await?)
        }
        "forge.createPr" => {
            let params: ForgePrCreateParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::forge::create_pr(&cwd, &params).await?)
        }
        "forge.mergePr" => {
            let params: ForgePrMergeParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(crate::forge::merge_pr(&cwd, &params).await?)
        }
        "terminal.profiles" => output(crate::terminal::TerminalManager::profiles()),
        "terminal.list" => output(state.terminals.list()?),
        "terminal.create" => {
            let params: TerminalCreateParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            let events = core.events.clone();
            output(state.terminals.create(&cwd, &params, events)?)
        }
        "terminal.input" => {
            let params: TerminalInputParams = parse(params)?;
            state.terminals.write(&params.id, &params.data)?;
            empty()
        }
        "terminal.resize" => {
            let params: TerminalResizeParams = parse(params)?;
            state
                .terminals
                .resize(&params.id, params.cols, params.rows)?;
            empty()
        }
        "terminal.close" => {
            let params: TerminalCloseParams = parse(params)?;
            state
                .terminals
                .close(&params.id, params.kill.unwrap_or(true));
            empty()
        }
        "lsp.servers" => {
            let _: LspServersParams = parse(params)?;
            output(state.lsp.servers())
        }
        "lsp.install" => {
            let params: LspInstallParams = parse(params)?;
            let lsp = state.lsp.clone();
            let language = params.language;
            output(
                tokio::spawn(async move { lsp.install(&language).await })
                    .await
                    .map_err(internal)??,
            )
        }
        "lsp.uninstall" => {
            let params: LspUninstallParams = parse(params)?;
            let lsp = state.lsp.clone();
            let language = params.language;
            output(
                tokio::spawn(async move { lsp.uninstall(&language).await })
                    .await
                    .map_err(internal)??,
            )
        }
        "lsp.start" => {
            let params: LspStartParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            let events = core.events.clone();
            output(state.lsp.start(&cwd, &params.language, events)?)
        }
        "lsp.send" => {
            let params: LspSendParams = parse(params)?;
            state.lsp.send(&params.id, &params.message)?;
            empty()
        }
        "lsp.close" => {
            let params: LspCloseParams = parse(params)?;
            state.lsp.close(&params.id);
            empty()
        }
        "workspace.readFile" => output(core.read_workspace_file(parse(params)?).await?),
        "workspace.worktrees" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(core.worktrees(&cwd).await?)
        }
        "workspace.createWorktree" => {
            let params: CreateWorktreeParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                core.create_worktree(&cwd, params.branch, params.base_ref)
                    .await?,
            )
        }
        "workspace.branches" => {
            let params: WorkspacePathParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(core.branches(&cwd).await?)
        }
        "workspace.switchBranch" => {
            let params: SwitchBranchParams = parse(params)?;
            let cwd = PathBuf::from(&params.cwd);
            output(
                core.switch_branch(&cwd, params.branch, params.create)
                    .await?,
            )
        }
        "workspace.openExternal" => {
            core.open_external(parse(params)?).await?;
            empty()
        }
        "app.notify" => {
            core.notify(parse(params)?);
            empty()
        }
        "app.setBadge" => {
            let params: BadgeParams = parse(params)?;
            core.set_badge(params);
            empty()
        }
        "app.checkUpdate" => output(core.check_update(client.remote()).await?),
        "app.installUpdate" => output(core.install_update(parse(params)?).await?),
        "settings.get" => output(core.home.settings()),
        "prefs.get" => output(Prefs {
            prefs: core.home.prefs(client.device_key()),
        }),
        "prefs.set" => {
            let params: Prefs = parse(params)?;
            core.prefs_set(client.device_key(), params.prefs)?;
            empty()
        }
        "app.presence" => {
            let params: PresenceParams = parse(params)?;
            if let Some(id) = connection.presence {
                core.set_presence(id, params.visible);
            }
            empty()
        }
        "push.status" => output(core.push_status(client.device_key(), client.can_push())?),
        "push.subscribe" => {
            if !client.can_push() {
                return Err(AgentError::new(
                    ErrorCode::Unauthorized,
                    "Push notifications need a paired device on an HTTPS connection",
                ));
            }
            output(core.push_subscribe(client.device_key(), parse(params)?)?)
        }
        "push.unsubscribe" => {
            if !client.can_push() {
                return output(PushStatus::default());
            }
            output(core.push_unsubscribe(client.device_key())?)
        }
        "settings.update" => {
            let params: SettingsUpdateParams = parse(params)?;
            let resume_changed = params.patch.get("remoteResume").is_some();
            let settings = core.update_settings(params).await?;
            if resume_changed {
                state.auth.changed();
            }
            output(settings)
        }
        "remote.status" => {
            state.auth.refresh(state).await;
            output(auth::status(state, Some(client)))
        }
        "remote.set" => {
            state.auth.change(state, parse(params)?).await?;
            let status = auth::status(state, Some(client));
            core.publish(ServerEvent::RemoteUpdated {
                status: status.clone(),
            });
            output(status)
        }
        "remote.createPairing" => {
            let params: PairingParams = parse(params)?;
            let pairing = state
                .auth
                .create_pairing(params.manage_host.unwrap_or(false))?;
            core.publish(ServerEvent::RemoteUpdated {
                status: auth::status(state, None),
            });
            output(pairing)
        }
        "remote.revokeDevice" => {
            let params: RemoteRevokeParams = parse(params)?;
            output(auth::revoke(state, client, &params.device_id)?)
        }
        "usage.stats" => output(core.usage_stats()?),
        "voice.status" => output(core.voice_status()?),
        "voice.install" => output(core.voice_install(parse(params)?).await?),
        "voice.uninstall" => output(core.voice_uninstall(parse(params)?).await?),
        "voice.transcribe" => output(core.voice_transcribe(parse(params)?).await?),
        "voice.cleanup" => output(core.voice_cleanup(parse(params)?).await?),
        "voice.warmup" => {
            let warmup: VoiceWarmupParams = if params.is_null() {
                VoiceWarmupParams::default()
            } else {
                parse(params)?
            };
            core.voice_warmup(warmup);
            empty()
        }
        "system.metrics" => output(core.system_metrics()),
        "storage.status" => output(core.storage_status().await?),
        "storage.clearDiagnostics" => output(core.clear_diagnostics().await?),
        "storage.set" => {
            let params: StorageSetParams = parse(params)?;
            let core = core.clone();
            // Finishes even if this connection drops, so a move is never left half recorded.
            output(
                tokio::spawn(async move { core.set_storage(params).await })
                    .await
                    .map_err(internal)??,
            )
        }
        _ => Err(AgentError::new(
            ErrorCode::NotFound,
            format!("Unknown RPC method: {method}"),
        )),
    }
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T> {
    let params = if params.is_null() {
        Value::Object(Default::default())
    } else {
        params
    };
    serde_json::from_value(params)
        .map_err(|error| bad_request(format!("Invalid parameters: {error}")))
}

#[cfg(test)]
#[test]
fn voice_model_params_allow_legacy_and_targeted_requests() {
    use serde_json::json;

    for params in [Value::Null, json!({}), json!({"modelId": null})] {
        assert!(parse::<VoiceModelParams>(params)
            .unwrap()
            .model_id
            .is_none());
    }
    let params = parse::<VoiceModelParams>(json!({"modelId": "qwen3-asr"})).unwrap();
    assert_eq!(params.model_id.as_deref(), Some("qwen3-asr"));
}

fn output(value: impl Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(internal)
}

fn empty() -> Result<Value> {
    output(Empty::default())
}
