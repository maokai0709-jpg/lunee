//! Other machines running Lunee that this one is paired with. The core keeps the session and a
//! background connection for each host, so the window can show what is waiting elsewhere without
//! storing host credentials in a browser.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::http::{header, StatusCode};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::{SinkExt, StreamExt};
use lunee_agent_api::{AgentError, Result};
use lunee_proto::{
    rpc::{
        AppInfo, AuthSession, ErrorCode, HostActivity, HostAddParams, HostIdParams,
        HostRemoveResult, HostRenameParams, HostSessionResult, RpcResponse, SavedHost, ServerEvent,
        ThreadsListResult,
    },
    ThreadSummary, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use tokio_tungstenite::{
    tungstenite::{self, handshake::derive_accept_key, protocol::WebSocketConfig},
    WebSocketStream,
};

use super::{auth::ExternalOrigin, HttpState};
use crate::{
    bad_request,
    home::{secret, Home, Host},
    internal, not_found,
};

const MAX_HOSTS: usize = 16;
const MAX_NAME: usize = 60;
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_WS_MESSAGE: usize = 32 * 1024 * 1024;

pub(super) type HostSocket = WebSocketStream<reqwest::Upgraded>;

pub(super) struct Hosts {
    http: reqwest::Client,
    activity: Mutex<BTreeMap<String, HostActivity>>,
}

impl Hosts {
    pub(super) fn new() -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("lunee/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .http1_only()
            // Saved hosts are explicitly configured by the user and often use a machine-local CA.
            .danger_accept_invalid_certs(true)
            .build()
            .map_err(internal)?;
        Ok(Self {
            http,
            activity: Mutex::new(BTreeMap::new()),
        })
    }

    fn activity(&self, id: &str) -> HostActivity {
        self.activity
            .lock()
            .ok()
            .and_then(|activity| activity.get(id).cloned())
            .unwrap_or_default()
    }

    fn set_activity(&self, id: &str, activity: HostActivity) {
        if let Ok(mut map) = self.activity.lock() {
            map.insert(id.to_owned(), activity);
        }
    }

    fn set_online(&self, id: &str, online: bool) {
        let mut next = self.activity(id);
        next.online = online;
        if !online {
            next.awaiting = 0;
        }
        self.set_activity(id, next);
    }

    fn clear_activity(&self, id: &str) {
        if let Ok(mut map) = self.activity.lock() {
            map.remove(id);
        }
    }

    fn publish_activity(&self, id: &str, home: &Home, known: &BTreeMap<String, ThreadSummary>) {
        let (unread, exists) = home.read_state(|state| {
            (
                state
                    .hosts
                    .get(id)
                    .map(|host| host.unread.clone())
                    .unwrap_or_default(),
                state.hosts.contains_key(id),
            )
        });
        if !exists {
            return;
        }
        let awaiting: BTreeSet<String> = known
            .values()
            .filter(|thread| attention(thread) == Some("input"))
            .map(|thread| thread.id.clone())
            .collect();
        let next = HostActivity {
            online: true,
            awaiting: awaiting.len() as u32,
            unread: unread.iter().filter(|id| !awaiting.contains(*id)).count() as u32,
        };
        self.set_activity(id, next);
    }

    async fn pair(&self, address: &str, code: &str) -> Result<String> {
        let proposed = format!("{}.{}", secret(16)?, secret(32)?);
        let request = || {
            self.http
                .post(format!("{address}/api/auth/pair"))
                .timeout(REQUEST_TIMEOUT)
                .json(&json!({
                    "code": code,
                    "deviceName": crate::hostname::hostname().chars().take(100).collect::<String>(),
                    "proposedSession": proposed,
                }))
                .send()
        };
        let response = match request().await {
            Ok(response) => response,
            Err(_) => request().await.map_err(|error| internal(describe(error)))?,
        };
        match response.status() {
            status if status.is_success() => {
                let paired: AuthSession = response.json().await.map_err(internal)?;
                Ok(paired.session)
            }
            StatusCode::UNAUTHORIZED => Err(bad_request("Invalid or expired pairing code")),
            StatusCode::TOO_MANY_REQUESTS => Err(AgentError::new(
                ErrorCode::Busy,
                "Too many attempts. Create a new pairing code on the host.",
            )),
            status => Err(internal(format!("HTTP {}", status.as_u16()))),
        }
    }

    async fn connect(&self, host: &Host) -> Result<HostSocket> {
        open_socket(&self.http, &host.address).await
    }

    async fn call(&self, host: &Host, method: &str, params: Value) -> Result<(AppInfo, Value)> {
        let mut socket = self.connect(host).await?;
        let hello = json!({
            "clientName": "lunee-core",
            "protocolVersion": PROTOCOL_VERSION,
            "session": host.session,
        });
        let run = async {
            let info = request(&mut socket, 1, "app.hello", hello).await?;
            let info = serde_json::from_value(info).map_err(internal)?;
            Ok((info, request(&mut socket, 2, method, params).await?))
        };
        let result = tokio::time::timeout(REQUEST_TIMEOUT, run)
            .await
            .map_err(|_| internal("The host did not answer in time"))?;
        let _ = tokio::time::timeout(Duration::from_secs(1), socket.close(None)).await;
        result
    }
}

pub(super) async fn open_socket(http: &reqwest::Client, address: &str) -> Result<HostSocket> {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(internal)?;
    let key = BASE64.encode(nonce);
    let connect = async {
        let response = http
            .get(format!("{address}/api/ws"))
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, &key)
            .send()
            .await
            .map_err(|error| internal(describe(error)))?;
        if response.status() != StatusCode::SWITCHING_PROTOCOLS {
            return Err(internal(format!("HTTP {}", response.status().as_u16())));
        }
        let accepted = response
            .headers()
            .get(header::SEC_WEBSOCKET_ACCEPT)
            .is_some_and(|accept| {
                accept.as_bytes() == derive_accept_key(key.as_bytes()).as_bytes()
            });
        if !accepted {
            return Err(internal("The host did not accept the WebSocket"));
        }
        response.upgrade().await.map_err(internal)
    };
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, connect)
        .await
        .map_err(|_| internal("The host did not answer in time"))??;
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_WS_MESSAGE))
        .max_frame_size(Some(MAX_WS_MESSAGE));
    Ok(
        WebSocketStream::from_raw_socket(stream, tungstenite::protocol::Role::Client, Some(config))
            .await,
    )
}

pub(super) async fn request(
    socket: &mut HostSocket,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    let frame = json!({"id": id, "method": method, "params": params}).to_string();
    socket
        .send(tungstenite::Message::Text(frame.into()))
        .await
        .map_err(internal)?;
    while let Some(message) = socket.next().await {
        let tungstenite::Message::Text(text) = message.map_err(internal)? else {
            continue;
        };
        let Ok(response) = serde_json::from_str::<RpcResponse>(&text) else {
            continue;
        };
        if response.id != id {
            continue;
        }
        return match response.error {
            Some(error) => Err(AgentError::new(error.code, error.message)),
            None => Ok(response.result.unwrap_or_default()),
        };
    }
    Err(internal("The host closed the connection"))
}

fn describe(error: reqwest::Error) -> String {
    let mut cause: &dyn std::error::Error = &error;
    while let Some(source) = cause.source() {
        cause = source;
    }
    cause.to_string()
}

fn is_excluded(thread: &ThreadSummary) -> bool {
    crate::agent_traits::traits(&thread.agent_id).lists_foreign_threads
        && (thread.source == lunee_proto::ThreadSource::Cloud
            || matches!(
                thread.origin.as_deref(),
                Some("chatgpt")
                    | Some("Codex desktop catalog (cloud)")
                    | Some("Codex desktop catalog (remote)")
            ))
}

fn attention(thread: &ThreadSummary) -> Option<&'static str> {
    if thread.status == lunee_proto::ThreadStatus::AwaitingInput {
        return Some("input");
    }
    if thread.unseen_failure_id.is_some() {
        return Some("error");
    }
    if thread.status == lunee_proto::ThreadStatus::Running {
        return Some("running");
    }
    (thread.open_question && !thread.archived).then_some("input")
}

fn completion_counts(thread: &ThreadSummary) -> bool {
    thread.parent.is_none() && !thread.archived && !is_excluded(thread)
}

fn merge_thread(thread: ThreadSummary, known: &mut BTreeMap<String, ThreadSummary>) {
    if thread.parent.is_some() || thread.archived || is_excluded(&thread) {
        known.remove(&thread.id);
        return;
    }
    if attention(&thread).is_some() {
        known.insert(thread.id.clone(), thread);
    } else {
        known.remove(&thread.id);
    }
}

fn update_unread(home: &Home, id: &str, mutate: impl FnOnce(&mut BTreeSet<String>) -> bool) {
    let _ = home.change_state(|state| {
        let Some(host) = state.hosts.get_mut(id) else {
            return;
        };
        let mut next = host.unread.clone();
        if mutate(&mut next) {
            host.unread = next;
        }
    });
}

async fn watch_connection(state: &Arc<HttpState>, id: &str, host: &Host) -> Result<()> {
    let mut socket = state.hosts.connect(host).await?;
    let hello = json!({
        "clientName": "lunee-core",
        "protocolVersion": PROTOCOL_VERSION,
        "session": host.session,
    });
    let _: AppInfo = serde_json::from_value(request(&mut socket, 1, "app.hello", hello).await?)
        .map_err(internal)?;
    let _ = request(&mut socket, 2, "app.presence", json!({"visible": false})).await?;
    let active: ThreadsListResult =
        serde_json::from_value(request(&mut socket, 3, "threads.active", json!({})).await?)
            .map_err(internal)?;
    let mut known = BTreeMap::new();
    for thread in active.threads {
        merge_thread(thread, &mut known);
    }
    state.hosts.publish_activity(id, &state.core.home, &known);

    let mut stopping = state.stopping.clone();
    let mut interval = tokio::time::interval(Duration::from_secs(20));
    interval.tick().await;
    let mut last_heard = tokio::time::Instant::now();
    loop {
        if *stopping.borrow() {
            return Ok(());
        }
        tokio::select! {
            _ = stopping.changed() => return Ok(()),
            _ = interval.tick() => {
                if last_heard.elapsed() >= Duration::from_secs(60) {
                    return Ok(());
                }
                let exists = state.core.home.read_state(|state| state.hosts.contains_key(id));
                if !exists {
                    return Ok(());
                }
                let ping = json!({"id": 100, "method": "app.ping", "params": {}}).to_string();
                if socket.send(tungstenite::Message::Text(ping.into())).await.is_err() {
                    return Ok(());
                }
            }
            message = socket.next() => {
                let Some(message) = message else { return Ok(()); };
                let text = match message {
                    Ok(tungstenite::Message::Text(text)) => {
                        last_heard = tokio::time::Instant::now();
                        text
                    }
                    Ok(tungstenite::Message::Pong(_)) => {
                        last_heard = tokio::time::Instant::now();
                        continue;
                    }
                    Ok(tungstenite::Message::Close(_)) => return Ok(()),
                    Ok(_) => continue,
                    Err(_) => return Ok(()),
                };
                let Ok(value) = serde_json::from_str::<Value>(&text) else { continue; };
                if value.get("event").is_none() {
                    continue;
                }
                let Ok(event) = serde_json::from_value::<ServerEvent>(value) else { continue; };
                match event {
                    ServerEvent::ThreadsUpserted { threads } => {
                        let mut forget = Vec::new();
                        for thread in threads {
                            if thread.archived || thread.parent.is_some() || is_excluded(&thread) {
                                forget.push(thread.id.clone());
                            }
                            merge_thread(thread, &mut known);
                        }
                        if !forget.is_empty() {
                            update_unread(&state.core.home, id, |unread| {
                                let before = unread.len();
                                for thread_id in &forget {
                                    unread.remove(thread_id);
                                }
                                unread.len() != before
                            });
                        }
                        state.hosts.publish_activity(id, &state.core.home, &known);
                    }
                    ServerEvent::ThreadCompleted { thread } => {
                        if completion_counts(&thread) {
                            let completed_id = thread.id.clone();
                            update_unread(&state.core.home, id, |unread| unread.insert(completed_id));
                        }
                        merge_thread(thread, &mut known);
                        state.hosts.publish_activity(id, &state.core.home, &known);
                    }
                    ServerEvent::ThreadsRemoved { thread_ids } => {
                        for thread_id in &thread_ids {
                            known.remove(thread_id);
                        }
                        update_unread(&state.core.home, id, |unread| {
                            let before = unread.len();
                            for thread_id in &thread_ids {
                                unread.remove(thread_id);
                            }
                            unread.len() != before
                        });
                        state.hosts.publish_activity(id, &state.core.home, &known);
                    }
                    ServerEvent::AppResync {} => return Ok(()),
                    _ => {}
                }
            }
        }
    }
}

async fn watch_host(state: Arc<HttpState>, id: String) {
    let mut stopping = state.stopping.clone();
    let mut last_session: Option<String> = None;
    let mut unauthorized_logged = false;
    while let Some(host) = state
        .core
        .home
        .read_state(|state| state.hosts.get(&id).cloned())
    {
        if last_session.as_deref() != Some(host.session.as_str()) {
            last_session = Some(host.session.clone());
            unauthorized_logged = false;
        }
        let result = watch_connection(&state, &id, &host).await;
        state.hosts.set_online(&id, false);
        let delay = match &result {
            Err(error)
                if error.code == ErrorCode::Unauthorized
                    || error.message == "HTTP 401"
                    || error.message == "HTTP 403" =>
            {
                if !unauthorized_logged {
                    state.core.home.log(&format!(
                        "Saved host '{}' rejected authentication; re-pair it to resume activity updates",
                        host.name
                    ));
                    unauthorized_logged = true;
                }
                Duration::from_secs(60)
            }
            _ => Duration::from_secs(3),
        };
        if *stopping.borrow() {
            break;
        }
        tokio::select! {
            _ = stopping.changed() => break,
            _ = tokio::time::sleep(delay) => {}
        }
    }
    state.hosts.clear_activity(&id);
}

/// Starts one connection per saved host and adds new hosts as they are paired.
pub(super) async fn watch(state: Arc<HttpState>) {
    let mut started: BTreeSet<String> = BTreeSet::new();
    let mut stopping = state.stopping.clone();
    if *stopping.borrow() {
        return;
    }
    loop {
        let ids: Vec<String> = state
            .core
            .home
            .read_state(|state| state.hosts.keys().cloned().collect());
        for id in ids {
            if started.insert(id.clone()) {
                let state = state.clone();
                tokio::spawn(async move {
                    watch_host(state, id).await;
                });
            }
        }
        tokio::select! {
            _ = stopping.changed() => break,
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
    }
}

fn saved(id: &str, host: &Host, activity: HostActivity) -> SavedHost {
    SavedHost {
        id: id.to_owned(),
        name: host.name.clone(),
        address: host.address.clone(),
        activity,
    }
}

pub(super) fn list(state: &HttpState) -> Vec<SavedHost> {
    let entries: Vec<_> = state.core.home.read_state(|state| {
        state
            .hosts
            .iter()
            .map(|(id, host)| {
                (
                    id.clone(),
                    host.name.clone(),
                    host.address.clone(),
                    host.unread.len() as u32,
                )
            })
            .collect()
    });
    let mut hosts: Vec<_> = entries
        .into_iter()
        .map(|(id, name, address, unread)| {
            let mut activity = state.hosts.activity(&id);
            if activity == HostActivity::default() {
                activity.unread = unread;
            }
            SavedHost {
                activity,
                id,
                name,
                address,
            }
        })
        .collect();
    hosts.sort_by_key(|host| host.name.to_lowercase());
    hosts
}

fn find(home: &Home, id: &str) -> Result<Host> {
    home.read_state(|state| state.hosts.get(id).cloned())
        .ok_or_else(|| not_found("Unknown host"))
}

fn clean_name(name: &str) -> Option<String> {
    let name: String = name.trim().chars().take(MAX_NAME).collect();
    (!name.is_empty()).then_some(name)
}

fn address_label(address: &str) -> String {
    let authority = address.split_once("://").map_or(address, |(_, rest)| rest);
    authority.trim_end_matches('/').to_owned()
}

pub(super) async fn add(state: &HttpState, params: HostAddParams) -> Result<SavedHost> {
    let address = ExternalOrigin::parse(&params.address)?.url;
    let code = params.code.trim();
    if code.is_empty() {
        return Err(bad_request("Enter the pairing code the host shows"));
    }
    let home = &state.core.home;
    let (existing, full) = home.read_state(|state| {
        let existing = state
            .hosts
            .iter()
            .find(|(_, host)| host.address == address)
            .map(|(id, host)| (id.clone(), host.name.clone()));
        (existing, state.hosts.len() >= MAX_HOSTS)
    });
    if existing.is_none() && full {
        return Err(bad_request(format!(
            "At most {MAX_HOSTS} hosts can be saved"
        )));
    }
    let session = state.hosts.pair(&address, code).await?;
    let mut host = Host {
        name: String::new(),
        address,
        session,
        unread: BTreeSet::new(),
    };
    let (id, name) = match existing {
        Some((id, name)) => (
            id,
            params
                .name
                .and_then(|name| clean_name(&name))
                .unwrap_or(name),
        ),
        None => {
            let name = params
                .name
                .and_then(|name| clean_name(&name))
                .or_else(|| {
                    let name = address_label(&host.address);
                    clean_name(&name)
                })
                .unwrap_or_else(|| "Lunee host".into());
            (secret(8)?, name)
        }
    };
    host.name = name;
    let activity = state.hosts.activity(&id);
    home.change_state(|state| state.hosts.insert(id.clone(), host.clone()))?;
    let entry = saved(&id, &host, activity);
    Ok(entry)
}

pub(super) fn rename(state: &HttpState, params: HostRenameParams) -> Result<SavedHost> {
    let name = clean_name(&params.name).ok_or_else(|| bad_request("Enter a name"))?;
    find(&state.core.home, &params.id)?;
    let host = state
        .core
        .home
        .change_state(|state| {
            state.hosts.get_mut(&params.id).map(|host| {
                host.name = name;
                host.clone()
            })
        })?
        .ok_or_else(|| not_found("Unknown host"))?;
    Ok(saved(&params.id, &host, state.hosts.activity(&params.id)))
}

pub(super) async fn remove(state: &HttpState, params: HostIdParams) -> Result<HostRemoveResult> {
    let host = find(&state.core.home, &params.id)?;
    let device = host.session.split('.').next().unwrap_or_default();
    let revoked = match state
        .hosts
        .call(&host, "remote.revokeDevice", json!({"deviceId": device}))
        .await
    {
        Ok(_) => true,
        Err(error) => error.code == ErrorCode::Unauthorized,
    };
    state
        .core
        .home
        .change_state(|state| state.hosts.remove(&params.id))?;
    state.hosts.clear_activity(&params.id);
    Ok(HostRemoveResult { revoked })
}

pub(super) fn session(state: &HttpState, params: HostIdParams) -> Result<HostSessionResult> {
    let host = find(&state.core.home, &params.id)?;
    Ok(HostSessionResult {
        session: host.session,
    })
}

pub(super) fn mark_read(state: &HttpState, params: HostIdParams) -> Result<()> {
    find(&state.core.home, &params.id)?;
    state.core.home.change_state(|state| {
        if let Some(host) = state.hosts.get_mut(&params.id) {
            host.unread.clear();
        }
    })?;
    let mut activity = state.hosts.activity(&params.id);
    activity.unread = 0;
    state.hosts.set_activity(&params.id, activity);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{attention, completion_counts};
    use lunee_proto::{ThreadSource, ThreadStatus, ThreadSummary};

    fn thread(
        status: ThreadStatus,
        agent: &str,
        source: ThreadSource,
        origin: Option<&str>,
    ) -> ThreadSummary {
        ThreadSummary {
            id: "thread".into(),
            agent_id: agent.into(),
            native_id: "native".into(),
            title: "Title".into(),
            preview: None,
            cwd: None,
            created_at: None,
            updated_at: 0,
            source,
            origin: origin.map(str::to_owned),
            status,
            live: false,
            resumable: true,
            parent: None,
            child_count: 0,
            model: None,
            archived: false,
            pinned: false,
            internal: false,
            unseen_failure_id: None,
            open_question: false,
            auto_deny: false,
        }
    }

    #[test]
    fn activity_attention_matches_the_host_switcher() {
        assert_eq!(
            attention(&thread(
                ThreadStatus::AwaitingInput,
                "claude",
                ThreadSource::Lunee,
                None
            )),
            Some("input")
        );
        assert_eq!(
            attention(&thread(
                ThreadStatus::Running,
                "claude",
                ThreadSource::Lunee,
                None
            )),
            Some("running")
        );
        let mut waiting = thread(ThreadStatus::Idle, "claude", ThreadSource::Lunee, None);
        waiting.open_question = true;
        assert_eq!(attention(&waiting), Some("input"));
    }

    #[test]
    fn cloud_codex_sessions_do_not_count_as_local_completions() {
        assert!(!completion_counts(&thread(
            ThreadStatus::Idle,
            "codex",
            ThreadSource::Cloud,
            None
        )));
        assert!(completion_counts(&thread(
            ThreadStatus::Idle,
            "codex",
            ThreadSource::Cli,
            None
        )));
    }
}
