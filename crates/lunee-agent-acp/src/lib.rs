use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use lunee_agent_api::{
    async_trait, process::Process, Agent, AgentError, AgentOptions, EventSink, Result, Session,
    SessionPage, SessionWatch, StartRequest, Transcript, WireLog,
};
use lunee_proto::{
    rpc::{AuthenticateResult, ErrorCode},
    AgentAuth, AgentCapabilities, AgentInfo, AgentKind, AuthMethod, AuthState, ConfigCategory,
    ConfigChoice, ConfigOption,
};
use serde_json::{json, Value};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};

pub use commands::DeleteCommand;
pub use lunee_agent_api::process::SpawnSpec;
pub use mapping::ensure_antigravity_turbo_option;
pub use quota::QuotaCommand;

mod antigravity_history;
mod codebuddy_history;
mod commands;
mod devin_history;
mod interaction;
mod kiro_history;
mod mapping;
mod omp_history;
mod perplexity_history;
mod qoder_history;
mod quota;
mod qwen_history;
mod session;
pub use session::{omp_approval_option, OMP_APPROVAL};
mod wire;

use mapping::{array, string};
use session::AcpSession;
use wire::{agent_error, session_error, Connection};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RuntimeScope {
    /// One shared ACP process serves every workspace (default for multi-session daemons).
    #[default]
    Shared,
    /// One ACP process per workspace directory, launched with that directory as its OS cwd.
    PerWorkspace,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum RuntimeKey {
    Shared,
    /// Non-workspace control/probe process used in `PerWorkspace` mode (`info`, `authenticate`, `list`).
    Control,
    /// Dedicated process launched in a specific workspace directory.
    Workspace(PathBuf),
}

type RuntimeSlot = Arc<AsyncMutex<Option<Arc<Runtime>>>>;

pub struct AcpAgent {
    id: String,
    name: String,
    spec: SpawnSpec,
    runtime_scope: RuntimeScope,
    background_replay: bool,
    steering: bool,
    version: OnceCell<Option<String>>,
    runtimes: Mutex<HashMap<RuntimeKey, RuntimeSlot>>,
    directories: Mutex<HashMap<String, PathBuf>>,
    connections: Mutex<Vec<Weak<Connection>>>,
    /// Whether the last runtime that started can load or resume sessions; kept after it exits.
    resumes: Mutex<Option<bool>>,
    /// Whether the last runtime that started advertises `session/delete`; kept after it exits.
    deletes: Mutex<Option<bool>>,
    /// Sessions the agent listed but could not find when asked to continue them.
    refused: Mutex<HashSet<String>>,
    previous_method: Option<Arc<Mutex<Option<String>>>>,
    quota: Option<Arc<quota::QuotaReader>>,
    delete_command: Option<DeleteCommand>,
    resume_command: Option<Vec<String>>,
    system_prompt_flag: Option<&'static str>,
    text_gen_args: Option<&'static [&'static str]>,
    /// Whether `prepare_options_catalog` cycles through every model choice inside one probe
    /// session to cache per-model options (e.g. Antigravity thinking levels) up front.
    per_model_options: bool,
    /// Unused sessions Lunee opened to read options, deleted with `delete_command` once the
    /// agent process that holds them has stopped.
    unused: Arc<Mutex<Vec<String>>>,
    /// Started by a command the user wrote, whose program need not be the agent itself.
    custom_command: bool,
    /// Active sessions Lunee opened solely to read options via `prepare_options`.
    prepared_ids: Arc<Mutex<HashSet<String>>>,
}

struct Runtime {
    connection: Arc<Connection>,
    capabilities: Capabilities,
    methods: Vec<AuthMethod>,
    prepared: Mutex<Option<(Instant, Arc<AcpSession>)>>,
    /// Model list the agent reported in its `initialize` response (`_meta.modelState`), if any.
    initial_models: Option<ConfigOption>,
    auth_probe: OnceCell<()>,
    unused: Option<Arc<Mutex<Vec<String>>>>,
    prepared_ids: Arc<Mutex<HashSet<String>>>,
    last_used: Mutex<Instant>,
    system_prompt: Option<String>,
}

const PREPARED_TTL: Duration = Duration::from_secs(60);
/// Idle grace period before an unused per-workspace ACP process (or a redundant control
/// process while workspace processes are active) is released.
const PER_WORKSPACE_IDLE: Duration = Duration::from_secs(60);
/// Quota changes with each turn; reading it at most this often keeps the agent's command cheap.
pub(crate) const QUOTA_MAX_AGE: Duration = Duration::from_secs(30);
const KIRO_PERMISSIONS: &str = "permissionPreset";
const KIRO_DEFAULT_PERMISSIONS: &str = "native-default";
const KIRO_ALLOW_ALL: &str = "allow-all";
const KIRO_LIST_PRESETS: &str = "_kiro/permissions/presets/list";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ForkPointProtocol {
    /// Antigravity 1.5.28+ (and any ACP server advertising JetBrains Air fork metadata):
    /// `_meta.jetbrains.air.fork.messageId`.
    JetBrainsAir,
    /// Kiro 3.11+ (advertised via `sessionCapabilities.fork._meta.kiro.messageId`):
    /// `_meta.kiro.messageId`.
    Kiro,
}

#[derive(Default)]
pub(crate) struct Capabilities {
    image: bool,
    steering: bool,
    kiro_steering: bool,
    kiro_presets: bool,
    load: bool,
    resume: bool,
    list: bool,
    close: bool,
    delete: bool,
    fork: bool,
    fork_point: Option<ForkPointProtocol>,
    antigravity_system_prompt_append: bool,
    spec: Option<SpawnSpec>,
    quota: Option<(Arc<quota::QuotaReader>, SpawnSpec)>,
}

impl Capabilities {
    /// Whether an earlier session can be attached again.
    pub(crate) fn attachable(&self) -> bool {
        (self.resume && !self.kiro_presets) || self.load
    }
}

impl AcpAgent {
    pub fn new(id: impl Into<String>, name: impl Into<String>, spec: SpawnSpec) -> Self {
        let id = id.into();
        Self {
            steering: id == "antigravity",
            previous_method: (id == "devin").then(|| Arc::new(Mutex::new(None))),
            id,
            name: name.into(),
            spec,
            runtime_scope: RuntimeScope::Shared,
            background_replay: false,
            version: OnceCell::new(),
            runtimes: Mutex::new(HashMap::new()),
            directories: Mutex::new(HashMap::new()),
            connections: Mutex::new(Vec::new()),
            resumes: Mutex::new(None),
            deletes: Mutex::new(None),
            refused: Mutex::default(),
            quota: None,
            delete_command: None,
            resume_command: None,
            system_prompt_flag: None,
            text_gen_args: None,
            per_model_options: false,
            unused: Arc::default(),
            custom_command: false,
            prepared_ids: Arc::default(),
        }
    }

    pub fn with_system_prompt_flag(mut self, flag: &'static str) -> Self {
        self.system_prompt_flag = Some(flag);
        self
    }

    pub fn with_text_gen_args(mut self, args: &'static [&'static str]) -> Self {
        self.text_gen_args = Some(args);
        self
    }

    pub fn with_per_model_options(mut self, enabled: bool) -> Self {
        self.per_model_options = enabled;
        self
    }

    pub fn with_custom_command(mut self) -> Self {
        self.custom_command = true;
        self
    }

    /// A custom command with arguments may run an interpreter or launcher (`python3 agent.py`,
    /// `npx agent`), whose `--version` is not the agent's. Only the version the agent itself
    /// reports is shown then.
    fn launched_by_arguments(&self) -> bool {
        self.custom_command && !self.spec.args.is_empty()
    }

    pub fn with_background_replay(mut self) -> Self {
        self.background_replay = true;
        self
    }

    pub fn with_runtime_scope(mut self, scope: RuntimeScope) -> Self {
        self.runtime_scope = scope;
        self
    }

    pub fn antigravity() -> Self {
        Self::new("antigravity", "Antigravity", standard_spec("agy"))
            .with_quota(QuotaCommand::ANTIGRAVITY)
            .with_delete_command(DeleteCommand::ANTIGRAVITY)
            .with_resume_command(&["agy", "--conversation", "{id}"])
            .with_per_model_options(true)
    }

    pub fn devin() -> Self {
        let mut spec = standard_spec("devin");
        spec.args
            .extend(["--process-model".into(), "in-process".into()]);
        Self::new("devin", "Devin", spec)
    }

    pub fn with_mid_turn_input(mut self, enabled: bool) -> Self {
        self.steering = enabled;
        self
    }

    /// The agent reports account quota through its own command; ACP has no quota message.
    pub fn with_quota(mut self, command: QuotaCommand) -> Self {
        self.quota = Some(quota::QuotaReader::new(command));
        self
    }

    /// The agent deletes sessions with its own command; its ACP server offers no delete.
    pub fn with_delete_command(mut self, command: DeleteCommand) -> Self {
        self.delete_command = Some(command);
        self
    }

    /// The agent's own command that resumes a session in a terminal; `{id}` is the session ID.
    pub fn with_resume_command(mut self, command: &[&str]) -> Self {
        self.resume_command = Some(command.iter().map(|part| (*part).to_owned()).collect());
        self
    }

    fn session_management(&self, caps: Option<&Capabilities>) -> lunee_proto::SessionManagement {
        let delete = self.delete_command.is_some()
            || caps
                .map(|caps| caps.delete)
                .or_else(|| *self.deletes.lock().unwrap())
                .unwrap_or(false);
        lunee_proto::SessionManagement {
            delete,
            resume_command: self.resume_command.clone(),
            ..Default::default()
        }
    }

    fn apply_codebuddy_credits(&self, options: &mut [ConfigOption]) {
        if self.id != "codebuddy" {
            return;
        }
        let Ok(spec) = self.resolved_spec() else {
            return;
        };
        let credits = codebuddy_model_credits(&spec);
        if credits.is_empty() {
            return;
        }
        for option in options.iter_mut() {
            if option.category != ConfigCategory::Model {
                continue;
            }
            for choice in &mut option.choices {
                if let Some(multiplier) = credits.get(&choice.value) {
                    choice.description = Some(multiplier.clone());
                }
            }
        }
    }

    /// Whether `native_id` is a temporary session Lunee opened to read options (still prepared
    /// or waiting to be deleted), so disk-backed history listings hide it until a prompt is sent.
    pub fn is_hidden_probe(&self, native_id: &str) -> bool {
        self.prepared_ids.lock().unwrap().contains(native_id)
            || self.unused.lock().unwrap().iter().any(|id| id == native_id)
    }

    /// Deletes the unused sessions Lunee opened to read options. Their agent process has stopped.
    async fn delete_unused(&self) {
        let Some(command) = self.delete_command else {
            return;
        };
        let ids = std::mem::take(&mut *self.unused.lock().unwrap());
        let Ok(spec) = self.resolved_spec() else {
            return;
        };
        if command.run(&spec, &ids).await.is_err() {
            self.unused.lock().unwrap().extend(ids);
        }
    }

    pub async fn wire_log(&self) -> Option<Arc<WireLog>> {
        let connections = self.connections.lock().unwrap();
        connections
            .iter()
            .rev()
            .filter_map(Weak::upgrade)
            .find(|connection| connection.alive())
            .map(|connection| connection.log())
    }

    fn runtime_key(&self, cwd: Option<&Path>) -> RuntimeKey {
        match self.runtime_scope {
            RuntimeScope::Shared => RuntimeKey::Shared,
            RuntimeScope::PerWorkspace => match cwd {
                Some(path) => RuntimeKey::Workspace(workspace_key(path)),
                None => RuntimeKey::Control,
            },
        }
    }

    fn runtime_slot(&self, key: RuntimeKey) -> RuntimeSlot {
        Arc::clone(
            self.runtimes
                .lock()
                .unwrap()
                .entry(key)
                .or_insert_with(|| Arc::new(AsyncMutex::new(None))),
        )
    }

    fn record_connection(&self, connection: &Arc<Connection>) {
        let mut connections = self.connections.lock().unwrap();
        connections.retain(|entry| entry.upgrade().is_some_and(|conn| conn.alive()));
        connections.push(Arc::downgrade(connection));
    }

    async fn runtime(&self, cwd: Option<&Path>) -> Result<Arc<Runtime>> {
        self.runtime_with_prompt(cwd, None).await
    }

    async fn runtime_with_prompt(
        &self,
        cwd: Option<&Path>,
        system_prompt: Option<Option<&str>>,
    ) -> Result<Arc<Runtime>> {
        let key = self.runtime_key(cwd);
        let slot = self.runtime_slot(key.clone());
        let mut current = slot.lock().await;
        let desired_prompt = system_prompt.map(|prompt| prompt.map(str::to_owned));
        if let Some(runtime) = current.as_ref().filter(|runtime| {
            runtime.connection.alive()
                && match (&desired_prompt, self.system_prompt_flag) {
                    (Some(desired), Some(_)) => &runtime.system_prompt == desired,
                    _ => true,
                }
        }) {
            runtime.touch();
            return Ok(Arc::clone(runtime));
        }
        *current = None;
        let mut spec = self.resolved_spec()?;
        let spawned_prompt = desired_prompt.flatten();
        if let (Some(flag), Some(prompt)) = (self.system_prompt_flag, spawned_prompt.as_deref()) {
            spec.args.push(format!("{flag}={prompt}").into());
        }
        match (&key, cwd) {
            (RuntimeKey::Workspace(_), Some(cwd)) => {
                spec.cwd = Some(cwd.to_owned());
            }
            _ => {
                if spec.cwd.is_none() {
                    spec.cwd = cwd.map(Path::to_owned).or_else(neutral_cwd);
                }
            }
        }
        let connection = Connection::spawn(spec, self.previous_method.clone(), self.id.clone())?;
        let initial = connection
            .call(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        "elicitation": { "form": {} }
                    },
                    "clientInfo": { "name": "lunee", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await;
        let initial = match initial {
            Ok(initial) => initial,
            Err(error) => return Err(connection.startup_error(error).await),
        };
        if initial["protocolVersion"].as_u64() != Some(1) {
            return Err(AgentError::new(
                ErrorCode::AgentUnavailable,
                "Agent did not negotiate ACP v1",
            ));
        }
        if self.launched_by_arguments() {
            if let Some(version) = initial["agentInfo"]["version"].as_str() {
                let _ = self.version.set(Some(version.to_owned()));
            }
        }
        let agent = &initial["agentCapabilities"];
        let session = &agent["sessionCapabilities"];
        let supports = |key: &str| session[key].is_object() || session[key].as_bool() == Some(true);
        let kiro_steering = self.id == "kiro" && agent["_meta"]["kiro"].is_object();
        let kiro_presets = kiro_steering
            && array(&agent["_meta"]["kiro"]["extensionMethods"])
                .any(|method| method.as_str() == Some(KIRO_LIST_PRESETS));
        let fork = supports("fork");
        let fork_point = if !fork {
            None
        } else if session["fork"]["_meta"]["kiro"]["messageId"].as_bool() == Some(true) {
            Some(ForkPointProtocol::Kiro)
        } else if session["fork"]["_meta"]["jetbrains"]["air"]["fork"].is_object()
            || session["fork"]["_meta"]["jetbrains"]["air"]["fork"].as_bool() == Some(true)
            || (self.id == "antigravity"
                && initial["agentInfo"]["version"]
                    .as_str()
                    .is_some_and(|version| semver_at_least(version, (1, 5, 28))))
        {
            Some(ForkPointProtocol::JetBrainsAir)
        } else {
            None
        };
        let initial_models = model_state_option(&initial["_meta"]["modelState"]);
        let runtime = Arc::new(Runtime {
            connection,
            prepared: Mutex::new(None),
            initial_models,
            auth_probe: OnceCell::new(),
            unused: self
                .delete_command
                .is_some()
                .then(|| Arc::clone(&self.unused)),
            prepared_ids: Arc::clone(&self.prepared_ids),
            last_used: Mutex::new(Instant::now()),
            system_prompt: spawned_prompt,
            capabilities: Capabilities {
                image: agent["promptCapabilities"]["image"]
                    .as_bool()
                    .unwrap_or_default(),
                steering: self.steering
                    || agent["promptCapabilities"]["midTurnInput"]
                        .as_bool()
                        .unwrap_or_default()
                    || agent["_meta"]["cognition.ai/midTurnPrompts"].as_bool() == Some(true),
                kiro_steering,
                kiro_presets,
                load: agent["loadSession"].as_bool().unwrap_or_default(),
                resume: supports("resume"),
                list: supports("list"),
                close: supports("close"),
                delete: supports("delete"),
                fork,
                fork_point,
                antigravity_system_prompt_append: agent["_meta"]["antigravity"]["systemPrompt"]
                    ["append"]
                    .as_bool()
                    == Some(true),
                spec: self.resolved_spec().ok(),
                quota: self.quota.clone().zip(self.resolved_spec().ok()),
            },
            methods: array(&initial["authMethods"])
                .filter_map(|method| {
                    Some(AuthMethod {
                        id: string(method, "id")?,
                        name: string(method, "name")?,
                        description: string(method, "description"),
                    })
                })
                .collect(),
        });
        *self.resumes.lock().unwrap() = Some(runtime.capabilities.attachable());
        *self.deletes.lock().unwrap() = Some(runtime.capabilities.delete);
        self.record_connection(&runtime.connection);
        *current = Some(Arc::clone(&runtime));
        Ok(runtime)
    }

    async fn start_inner(
        &self,
        req: StartRequest,
        system_prompt: Option<Option<&str>>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let cwd = self.cwd(Some(&req.cwd))?;
        let runtime_prompt = if self.system_prompt_flag.is_some() {
            system_prompt
        } else {
            None
        };
        let runtime = self.runtime_with_prompt(Some(&cwd), runtime_prompt).await?;
        let session_prompt = system_prompt
            .flatten()
            .filter(|_| runtime.capabilities.antigravity_system_prompt_append);
        mapping::prompt(&req.content, &cwd, runtime.capabilities.image)?;
        let mut choices = req.options;
        let permissions = runtime
            .permission_preset(&cwd, choices.remove(KIRO_PERMISSIONS).as_deref())
            .await?;
        let uses_default_permissions = permissions
            .as_ref()
            .is_none_or(|option| option.current_value == KIRO_DEFAULT_PERMISSIONS);
        let (session, reused) = {
            let _lifecycle = runtime.connection.lifecycle.lock().await;
            let previous = runtime.prepared.lock().unwrap().take();
            match previous {
                Some((created, session))
                    if session.cwd == cwd
                        && created.elapsed() < PREPARED_TTL
                        && uses_default_permissions
                        && session_prompt.is_none() =>
                {
                    self.prepared_ids.lock().unwrap().remove(&session.id);
                    session.activate(&Value::Null, sink);
                    (session, true)
                }
                previous => {
                    if let Some((_, session)) = previous {
                        runtime.discard_prepared(session).await;
                    }
                    (
                        self.new_session(
                            &runtime,
                            cwd.clone(),
                            Some(sink),
                            permissions.as_ref(),
                            session_prompt,
                        )
                        .await?,
                        false,
                    )
                }
            }
        };
        session.capture_initial_options();
        self.remember(&session.id, &cwd);
        let applied = apply_options(&session, &choices, reused)
            .await
            .and_then(|()| {
                let current = session.options().options;
                if let Some((id, value)) = choices.iter().find(|(id, value)| {
                    !current
                        .iter()
                        .any(|option| option.id == **id && option.current_value == **value)
                }) {
                    return Err(AgentError::new(
                        ErrorCode::BadRequest,
                        format!("The agent did not apply {id}={value}. Load the available options and try again"),
                    ));
                }
                Ok(())
            });
        match applied {
            Ok(()) => {}
            Err(error) => {
                session.report_initial_options();
                // Prompt has not been sent yet; clean up the empty native session when supported.
                let _lifecycle = runtime.connection.lifecycle.lock().await;
                runtime.discard_prepared(session).await;
                return Err(error);
            }
        }
        if let Err(error) = session.send(req.content).await {
            session.detach().await;
            return Err(error);
        }
        Ok(session)
    }

    async fn runtime_for_session(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        check_cap: impl Fn(&Capabilities) -> Result<()>,
    ) -> Result<(Arc<Runtime>, PathBuf)> {
        let mut known = cwd
            .map(Path::to_owned)
            .filter(|cwd| !cwd.as_os_str().is_empty())
            .or_else(|| self.directories.lock().unwrap().get(native_id).cloned());
        if known.is_none() && self.id == "qoder-cn" {
            known = qoder_history::session_cwd(&self.spec, native_id).await;
        }
        if let Some(known) = known {
            let cwd = self.cwd(Some(&known))?;
            let runtime = self.runtime(Some(&cwd)).await?;
            check_cap(&runtime.capabilities)?;
            return Ok((runtime, cwd));
        }
        let probe = self.runtime(None).await?;
        check_cap(&probe.capabilities)?;
        let cwd = self.stored_cwd(&probe, native_id, None).await?;
        if self.runtime_scope == RuntimeScope::PerWorkspace {
            let runtime = self.runtime(Some(&cwd)).await?;
            check_cap(&runtime.capabilities)?;
            Ok((runtime, cwd))
        } else {
            Ok((probe, cwd))
        }
    }

    fn prune_empty_slots(&self) {
        self.runtimes.lock().unwrap().retain(|_, slot| {
            Arc::strong_count(slot) > 1 || slot.try_lock().map_or(true, |guard| guard.is_some())
        });
    }

    async fn live_runtimes(&self) -> Vec<(RuntimeKey, Arc<Runtime>)> {
        let slots: Vec<(RuntimeKey, RuntimeSlot)> = self
            .runtimes
            .lock()
            .unwrap()
            .iter()
            .map(|(key, slot)| (key.clone(), Arc::clone(slot)))
            .collect();
        let mut live = Vec::new();
        for (key, slot) in slots {
            let guard = slot.lock().await;
            if let Some(runtime) = guard.as_ref().filter(|runtime| runtime.connection.alive()) {
                live.push((key, Arc::clone(runtime)));
            }
        }
        live.sort_by(|left, right| left.0.cmp(&right.0));
        live
    }

    /// Whether the agent said it can continue earlier sessions, as of the last time it started.
    /// `None` until it has started in this process.
    pub fn can_resume(&self) -> Option<bool> {
        *self.resumes.lock().unwrap()
    }

    /// Whether the agent could not find this session when asked to continue it.
    pub fn refused(&self, native_id: &str) -> bool {
        self.refused.lock().unwrap().contains(native_id)
    }

    fn mark_refused(&self, page: &mut SessionPage) {
        let refused = self.refused.lock().unwrap();
        for record in &mut page.sessions {
            record.resumable &= !refused.contains(&record.native_id);
        }
    }

    fn resolved_spec(&self) -> Result<SpawnSpec> {
        let mut spec = self.spec.clone();
        spec.program = resolve(&self.spec.program).ok_or_else(|| {
            AgentError::new(
                ErrorCode::AgentUnavailable,
                format!("ACP binary not found: {}", self.spec.program.display()),
            )
        })?;
        Ok(spec)
    }

    fn cwd(&self, cwd: Option<&Path>) -> Result<PathBuf> {
        let cwd = match cwd.or(self.spec.cwd.as_deref()) {
            Some(cwd) => cwd,
            None if self.runtime_scope == RuntimeScope::PerWorkspace => {
                return Err(AgentError::new(
                    ErrorCode::BadRequest,
                    "A workspace directory is required for this agent",
                ));
            }
            None => Path::new("."),
        };
        std::path::absolute(cwd)
            .map_err(|error| AgentError::new(ErrorCode::BadRequest, error.to_string()))
    }

    fn remember(&self, id: &str, cwd: &Path) {
        self.directories
            .lock()
            .unwrap()
            .insert(id.to_owned(), cwd.to_owned());
    }

    async fn stored_cwd(&self, runtime: &Runtime, id: &str, cwd: Option<&Path>) -> Result<PathBuf> {
        if cwd.is_some() {
            return self.cwd(cwd);
        }
        let known = self.directories.lock().unwrap().get(id).cloned();
        if let Some(known) = known {
            return self.cwd(Some(&known));
        }
        if runtime.capabilities.list {
            let mut cursor = None;
            let mut visited = HashSet::new();
            loop {
                let page = self.list_on(runtime, cursor).await?;
                if let Some(record) = page
                    .sessions
                    .into_iter()
                    .find(|record| record.native_id == id)
                {
                    return self.cwd(record.cwd.as_deref());
                }
                cursor = page.next_cursor;
                if !cursor
                    .as_ref()
                    .is_some_and(|cursor| visited.insert(cursor.clone()))
                {
                    break;
                }
            }
        }
        self.cwd(None)
    }

    async fn list_on(&self, runtime: &Runtime, cursor: Option<String>) -> Result<SessionPage> {
        if !runtime.capabilities.list {
            return Ok(SessionPage {
                incomplete: true,
                ..Default::default()
            });
        }
        let params = cursor.map_or_else(|| json!({}), |cursor| json!({ "cursor": cursor }));
        let result = runtime.call("session/list", params).await?;
        let prepared = runtime
            .prepared
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, session)| session.id.clone());
        let mut sessions = array(&result["sessions"])
            .filter(|session| {
                session["sessionId"].as_str() != prepared.as_deref() || prepared.is_none()
            })
            .filter_map(|session| {
                mapping::record(&self.id, session, runtime.capabilities.attachable())
            })
            .collect::<Vec<_>>();
        if self.id == "kiro" {
            kiro_history::enrich_inventory(&self.spec, &mut sessions).await;
        }
        if self.id == "omp" {
            omp_history::enrich_inventory(&self.spec, &mut sessions).await;
        }
        if self.id == "qoder-cn" {
            qoder_history::enrich_inventory(&self.spec, &mut sessions).await;
        }
        for record in &sessions {
            if let Some(cwd) = &record.cwd {
                self.remember(&record.native_id, cwd);
            }
        }
        Ok(SessionPage {
            sessions,
            next_cursor: string(&result, "nextCursor").filter(|cursor| !cursor.is_empty()),
            incomplete: result["sessions"].as_array().is_none_or(|sessions| {
                sessions
                    .iter()
                    .any(|session| session["sessionId"].as_str().is_none_or(str::is_empty))
            }),
        })
    }

    async fn list_all_on(&self, runtime: &Runtime) -> Result<Vec<lunee_agent_api::SessionRecord>> {
        const MAX_PAGES: usize = 64;
        let mut sessions = Vec::new();
        let mut cursor = None;
        let mut visited = HashSet::new();
        for _ in 0..MAX_PAGES {
            let page = self.list_on(runtime, cursor).await?;
            sessions.extend(page.sessions);
            cursor = page.next_cursor;
            if !cursor
                .as_ref()
                .is_some_and(|next| visited.insert(next.clone()))
            {
                break;
            }
        }
        Ok(sessions)
    }

    async fn read_replay(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
    ) -> Result<(Transcript, Option<ForkPointProtocol>)> {
        let (runtime, cwd) = self
            .runtime_for_session(native_id, cwd, |caps| {
                if caps.load {
                    Ok(())
                } else {
                    Err(AgentError::new(
                        ErrorCode::NotResumable,
                        "ACP agent does not support history replay",
                    ))
                }
            })
            .await?;
        let fork_point = runtime.capabilities.fork_point;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            native_id.to_owned(),
            cwd.clone(),
            &runtime.capabilities,
            None,
            true,
        );
        runtime.connection.register(native_id, &session)?;
        let transcript = Arc::new(Mutex::new(None));
        let replay = Arc::clone(&transcript);
        let capture = Arc::downgrade(&session);
        let reply = runtime
            .connection
            .call_ordered(
                "session/load",
                session_params(native_id, &cwd),
                move |reply| {
                    if reply.is_ok() {
                        if let Some(session) = capture.upgrade() {
                            *replay.lock().unwrap() = Some(session.take_replay());
                        }
                    }
                },
            )
            .await;
        runtime.connection.observe_auth("session/load", &reply);
        if let Err(error) = reply {
            runtime.connection.unregister(native_id);
            let error = session_error(error, &self.id, native_id);
            if error.code == ErrorCode::NotFound {
                self.refused.lock().unwrap().insert(native_id.to_owned());
            }
            return Err(error);
        }
        self.refused.lock().unwrap().remove(native_id);
        runtime.close_session(native_id).await;
        let result = transcript.lock().unwrap().take().unwrap_or_default();
        Ok((result, fork_point))
    }

    async fn new_session(
        &self,
        runtime: &Runtime,
        cwd: PathBuf,
        sink: Option<EventSink>,
        permissions: Option<&ConfigOption>,
        system_prompt: Option<&str>,
    ) -> Result<Arc<AcpSession>> {
        let _capture = runtime.connection.capture_new();
        let mut params = with_permissions(json!({ "cwd": cwd, "mcpServers": [] }), permissions);
        if let Some(prompt) =
            system_prompt.filter(|_| runtime.capabilities.antigravity_system_prompt_append)
        {
            params["_meta"]["antigravity"]["systemPrompt"]["append"] = json!(prompt);
        }
        let result = runtime.call("session/new", params).await?;
        let id = string(&result, "sessionId").ok_or_else(|| {
            AgentError::new(ErrorCode::Internal, "ACP session/new omitted sessionId")
        })?;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            id.clone(),
            cwd,
            &runtime.capabilities,
            sink,
            false,
        );
        session.set_awaiting_first_prompt(true);
        session.set_permission_preset(permissions.cloned());
        session.initialize(&result);
        runtime.connection.register(&id, &session)?;
        session.capture_initial_options();
        Ok(session)
    }
}

impl Runtime {
    fn touch(&self) {
        *self.last_used.lock().unwrap() = Instant::now();
    }

    fn idle_elapsed(&self) -> Duration {
        self.last_used.lock().unwrap().elapsed()
    }

    async fn permission_preset(
        &self,
        cwd: &Path,
        selected: Option<&str>,
    ) -> Result<Option<ConfigOption>> {
        let selected = selected.unwrap_or(KIRO_DEFAULT_PERMISSIONS);
        let presets = if self.capabilities.kiro_presets {
            self.call(KIRO_LIST_PRESETS, json!({ "cwd": cwd }))
                .await
                .ok()
        } else {
            None
        };
        let Some(allow_all) = presets.as_ref().and_then(|presets| {
            array(&presets["presets"]).find(|preset| preset["id"].as_str() == Some(KIRO_ALLOW_ALL))
        }) else {
            return if selected == KIRO_DEFAULT_PERMISSIONS {
                Ok(None)
            } else {
                Err(AgentError::new(
                    ErrorCode::BadRequest,
                    "This Kiro runtime does not offer the selected permission preset",
                ))
            };
        };
        if !matches!(selected, KIRO_DEFAULT_PERMISSIONS | KIRO_ALLOW_ALL) {
            return Err(AgentError::new(
                ErrorCode::BadRequest,
                "Unknown Kiro permission preset",
            ));
        }
        Ok(Some(ConfigOption {
            id: KIRO_PERMISSIONS.into(),
            name: "Permissions".into(),
            description: Some("Tool approval policy for this Kiro session".into()),
            category: ConfigCategory::Mode,
            current_value: selected.to_owned(),
            choices: vec![
                ConfigChoice {
                    value: KIRO_DEFAULT_PERMISSIONS.into(),
                    name: "Kiro defaults".into(),
                    description: Some("Use Kiro's configured permission rules".into()),
                    group: None,
                    danger: false,
                },
                ConfigChoice {
                    value: KIRO_ALLOW_ALL.into(),
                    name: string(allow_all, "name").unwrap_or_else(|| "Allow all".into()),
                    description: string(allow_all, "description"),
                    group: None,
                    danger: true,
                },
            ],
        }))
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.touch();
        let result = self.connection.call(method, params).await;
        self.connection.observe_auth(method, &result);
        self.touch();
        result.map_err(agent_error)
    }

    async fn close_session(&self, id: &str) {
        if self.capabilities.close {
            let _ = self.call("session/close", json!({ "sessionId": id })).await;
        }
        self.connection.unregister(id);
        self.touch();
    }

    async fn discard_prepared(&self, session: Arc<AcpSession>) {
        self.close_session(&session.id).await;
        if self.capabilities.delete {
            let _ = self
                .call("session/delete", json!({ "sessionId": session.id }))
                .await;
        } else if let Some(unused) = &self.unused {
            unused.lock().unwrap().push(session.id.clone());
        }
        self.prepared_ids.lock().unwrap().remove(&session.id);
    }

    fn take_expired_prepared(&self) -> Option<Arc<AcpSession>> {
        let mut prepared = self.prepared.lock().unwrap();
        if prepared
            .as_ref()
            .is_some_and(|(created, _)| created.elapsed() >= PREPARED_TTL)
        {
            return prepared.take().map(|(_, session)| session);
        }
        None
    }
}

/// Grok reports its model catalogue in the `initialize` response under `_meta.modelState`,
/// in the same shape as the session `models` field.
fn model_state_option(state: &Value) -> Option<ConfigOption> {
    let choices: Vec<ConfigChoice> = array(&state["availableModels"])
        .filter_map(|model| {
            let value = string(model, "modelId")?;
            Some(ConfigChoice {
                name: string(model, "name").unwrap_or_else(|| value.clone()),
                description: string(model, "description"),
                value,
                group: None,
                danger: false,
            })
        })
        .collect();
    if choices.is_empty() {
        return None;
    }
    let current_value = string(state, "currentModelId")
        .filter(|current| choices.iter().any(|choice| choice.value == *current))
        .unwrap_or_else(|| choices[0].value.clone());
    Some(ConfigOption {
        id: "model".into(),
        name: "Model".into(),
        description: None,
        category: ConfigCategory::Model,
        current_value,
        choices,
    })
}

fn normalize_credit_multiplier(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    let token = lower
        .strip_prefix('x')
        .unwrap_or(&lower)
        .split_whitespace()
        .next()?
        .trim_end_matches('x');
    let parsed: f64 = token.parse().ok()?;
    if !parsed.is_finite() || parsed < 0.0 {
        return None;
    }
    if parsed == 0.0 {
        return Some("0x".into());
    }
    let formatted = format!("{parsed:.4}")
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_owned();
    Some(format!("{formatted}x"))
}

fn codebuddy_model_credits_in(dir: &Path) -> HashMap<String, String> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !name.starts_with("entry_") || !name.ends_with(".info") {
                return None;
            }
            let meta = entry.metadata().ok()?;
            if !meta.is_file() || meta.len() > 1_048_576 {
                return None;
            }
            Some((meta.modified().ok()?, path))
        })
        .collect();
    entries.sort_by_key(|a| std::cmp::Reverse(a.0));
    for (_, path) in entries {
        let Ok(data) = std::fs::read_to_string(&path) else {
            continue;
        };
        if !data.contains("\"credits\"") || !data.contains("\"models\"") {
            continue;
        }
        let Ok(json) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        let Some(items) = json.as_array() else {
            continue;
        };
        let mut map = HashMap::new();
        for item in items {
            let Some(models) = item["data"]["models"].as_array() else {
                continue;
            };
            for model in models {
                let Some(id) = model["id"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let Some(credits) = model["credits"].as_str() else {
                    continue;
                };
                if let Some(badge) = normalize_credit_multiplier(credits) {
                    map.insert(id.to_owned(), badge);
                }
            }
        }
        if !map.is_empty() {
            return map;
        }
    }
    HashMap::new()
}

fn codebuddy_model_credits(spec: &SpawnSpec) -> HashMap<String, String> {
    let home_key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let Some(home) = spec
        .env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(home_key))
        .map(|(_, value)| PathBuf::from(value))
        .or_else(std::env::home_dir)
        .filter(|path| path.is_absolute())
    else {
        return HashMap::new();
    };
    codebuddy_model_credits_in(&home.join(".codebuddy/local_storage"))
}

/// CodeBuddy names every model it accepts in `codebuddy --help`
/// (`--model <model> ... Currently supported: (a, b, c)`), so its list can be read without
/// opening a session, which CodeBuddy would keep on disk as an empty transcript.
async fn codebuddy_help_models(spec: &SpawnSpec) -> Option<ConfigOption> {
    let mut command = tokio::process::Command::new(&spec.program);
    command
        .arg("--help")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    for (key, value) in &spec.env {
        command.env(key, value);
    }
    let output = tokio::time::timeout(Duration::from_secs(20), command.output())
        .await
        .ok()?
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().find(|line| {
        line.trim_start().starts_with("--model ") && line.contains("Currently supported:")
    })?;
    let list = line.split("Currently supported:").nth(1)?;
    let list = list.trim().strip_prefix('(')?;
    let list = list.split(')').next()?;
    let credits = codebuddy_model_credits(spec);
    let choices: Vec<ConfigChoice> = list
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| ConfigChoice {
            value: id.to_owned(),
            name: id.to_owned(),
            description: credits.get(id).cloned(),
            group: None,
            danger: false,
        })
        .collect();
    let current_value = choices.first()?.value.clone();
    Some(ConfigOption {
        id: "model".into(),
        name: "Model".into(),
        description: None,
        category: ConfigCategory::Model,
        current_value,
        choices,
    })
}

/// omp lists its configured models (including custom providers such as magpie) via
/// `omp models --json` without opening an ACP session, which omp cannot delete.
async fn omp_models_option(spec: &SpawnSpec) -> Option<ConfigOption> {
    let mut command = tokio::process::Command::new(&spec.program);
    command
        .args(["models", "--json"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    for (key, value) in &spec.env {
        command.env(key, value);
    }
    let output = tokio::time::timeout(Duration::from_secs(20), command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_omp_models_json(&output.stdout)
}

fn parse_omp_models_json(stdout: &[u8]) -> Option<ConfigOption> {
    let data: Value = serde_json::from_slice(stdout).ok()?;
    let mut seen = std::collections::HashSet::new();
    let choices: Vec<ConfigChoice> = array(&data["models"])
        .filter(|model| model["kind"].as_str().is_none_or(|kind| kind == "chat"))
        .filter_map(|model| {
            let value = string(model, "selector").or_else(|| string(model, "id"))?;
            if value.is_empty() || !seen.insert(value.clone()) {
                return None;
            }
            let name = string(model, "name")
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| value.clone());
            Some(ConfigChoice {
                value,
                name,
                description: None,
                group: None,
                danger: false,
            })
        })
        .collect();
    let current_value = choices.first()?.value.clone();
    Some(ConfigOption {
        id: "model".into(),
        name: "Model".into(),
        description: None,
        category: ConfigCategory::Model,
        current_value,
        choices,
    })
}

#[async_trait]
impl Agent for AcpAgent {
    fn id(&self) -> &str {
        &self.id
    }

    fn snapshot(&self) -> Option<AgentInfo> {
        let spec = self.resolved_spec();
        let installed = spec.is_ok();
        let path = spec
            .ok()
            .map(|spec| spec.program.to_string_lossy().into_owned());
        Some(AgentInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: AgentKind::Acp,
            installed,
            path,
            version: self.version.get().cloned().flatten(),
            auth: AgentAuth {
                state: AuthState::Unknown,
                methods: Vec::new(),
                account: None,
                provider: None,
                endpoint: None,
            },
            capabilities: AgentCapabilities {
                auto_deny: true,
                commit_message: self.text_gen_args.is_some(),
                mid_turn_input: self.steering,
                history_edit: self.history_edit_capabilities(),
                session_management: self.session_management(None),
                ..AgentCapabilities::default()
            },
            error: (!installed)
                .then(|| format!("ACP binary not found: {}", self.spec.program.display())),
            rate_limits: Vec::new(),
            rate_limits_updated_at: None,
            rate_limits_source: None,
            rate_limits_external: false,
        })
    }

    async fn version(&self) -> Option<String> {
        let spec = self.resolved_spec().ok()?;
        if self.launched_by_arguments() {
            return self.version.get().cloned().flatten();
        }
        self.version.get_or_init(|| version(spec)).await.clone()
    }

    async fn rate_limits(&self) -> Option<(Vec<lunee_proto::RateLimit>, i64)> {
        let reader = self.quota.as_ref()?;
        let spec = self.resolved_spec().ok()?;
        reader.read(&spec, QUOTA_MAX_AGE).await
    }

    async fn generate_text(&self, prompt: &str) -> Result<String> {
        let Some(args) = self.text_gen_args else {
            return Err(AgentError::new(
                ErrorCode::BadRequest,
                format!(
                    "{} does not support isolated commit message generation",
                    self.name
                ),
            ));
        };
        let mut spec = self.resolved_spec()?;
        spec.args = args.iter().map(Into::into).collect();
        let (process, mut stdout) =
            Process::spawn(spec, Arc::new(WireLog::new(0))).map_err(|error| {
                AgentError::new(
                    ErrorCode::AgentUnavailable,
                    format!("Could not start {} for commit message: {error}", self.name),
                )
            })?;
        let mut collected = String::new();
        let outcome = tokio::time::timeout(Duration::from_secs(45), async {
            for line in prompt.lines() {
                process.send_line(line).await.map_err(|error| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        format!("Could not send prompt to {}: {error}", self.name),
                    )
                })?;
            }
            process.close_stdin();
            while let Some(line) = stdout.recv().await {
                let line = line.map_err(|error| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        format!("Failed reading {} output: {error}", self.name),
                    )
                })?;
                if collected.len() + line.len() > 64 * 1024 {
                    break;
                }
                if !collected.is_empty() {
                    collected.push('\n');
                }
                collected.push_str(&line);
            }
            let status = process.wait().await.map_err(|error| {
                AgentError::new(
                    ErrorCode::AgentUnavailable,
                    format!("{} process failed: {error}", self.name),
                )
            })?;
            if !status.success() {
                let detail = process.exit_detail().await;
                return Err(AgentError::new(
                    ErrorCode::AgentUnavailable,
                    format!("{} commit message request failed{detail}", self.name),
                ));
            }
            Ok(())
        })
        .await;
        match outcome {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                let _ = process.kill().await;
                return Err(error);
            }
            Err(_) => {
                let _ = process.kill().await;
                return Err(AgentError::new(
                    ErrorCode::AgentUnavailable,
                    format!("{} commit message request timed out", self.name),
                ));
            }
        }
        lunee_agent_api::clean_commit_message(&collected).ok_or_else(|| {
            AgentError::new(
                ErrorCode::AgentUnavailable,
                format!("{} returned an empty commit message", self.name),
            )
        })
    }

    async fn info(&self) -> AgentInfo {
        let spec = self.resolved_spec();
        let installed = spec.is_ok();
        let path = spec
            .as_ref()
            .ok()
            .map(|spec| spec.program.to_string_lossy().into_owned());
        let version = match &spec {
            Ok(spec) if !self.launched_by_arguments() => self
                .version
                .get_or_init(|| version(spec.clone()))
                .await
                .clone(),
            _ => None,
        };
        let (auth_state, account) = match &spec {
            Ok(spec) if self.id == "devin" => devin_auth_status(spec).await,
            _ => (AuthState::Unknown, None),
        };
        let quota = self
            .quota
            .as_ref()
            .and_then(|reader| reader.cached(QUOTA_MAX_AGE));
        let runtime = if self.runtime_scope == RuntimeScope::PerWorkspace {
            let live = self.live_runtimes().await;
            if let Some((_, existing)) = live.first() {
                existing.touch();
                Ok((Arc::clone(existing), live))
            } else {
                self.runtime(None)
                    .await
                    .map(|runtime| (Arc::clone(&runtime), vec![(RuntimeKey::Shared, runtime)]))
            }
        } else {
            self.runtime(None)
                .await
                .map(|runtime| (Arc::clone(&runtime), vec![(RuntimeKey::Shared, runtime)]))
        };
        let (rate_limits, rate_limits_updated_at) =
            quota.map_or((Vec::new(), None), |(limits, at)| (limits, Some(at)));
        let mut info = AgentInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: AgentKind::Acp,
            installed,
            path,
            version,
            auth: AgentAuth {
                state: auth_state,
                methods: Vec::new(),
                account,
                provider: None,
                endpoint: None,
            },
            capabilities: AgentCapabilities::default(),
            error: None,
            rate_limits,
            rate_limits_updated_at,
            rate_limits_source: None,
            rate_limits_external: false,
        };
        match runtime {
            Ok((runtime, live)) => {
                if self.launched_by_arguments() {
                    info.version = self.version.get().cloned().flatten();
                }
                let caps = &runtime.capabilities;
                info.capabilities = AgentCapabilities {
                    auto_deny: true,
                    commit_message: self.text_gen_args.is_some(),
                    image_input: caps.image,
                    mid_turn_input: caps.steering || caps.kiro_steering,
                    resume: caps.attachable(),
                    list_sessions: caps.list,
                    fork: lunee_proto::ForkCapabilities {
                        whole: caps.fork,
                        at_turn: caps.fork_point.is_some(),
                    },
                    history_edit: self.history_edit_capabilities(),
                    side_question: false,
                    side_question_history: false,
                    mention_targets: false,
                    session_management: self.session_management(Some(caps)),
                };
                info.auth.methods.clone_from(&runtime.methods);
                let mut process_auth = aggregate_auth(&live);
                if self.id != "devin" && caps.list && process_auth == AuthState::Unknown {
                    runtime
                        .auth_probe
                        .get_or_init(|| async {
                            let result = tokio::time::timeout(
                                Duration::from_secs(5),
                                runtime.connection.call("session/list", json!({})),
                            )
                            .await;
                            if let Ok(reply) = result {
                                runtime.connection.observe_auth("session/list", &reply);
                            }
                        })
                        .await;
                    process_auth = *runtime.connection.auth.lock().unwrap();
                }
                if process_auth != AuthState::Unknown {
                    info.auth.state = process_auth;
                }
            }
            Err(error) => info.error = Some(error.message),
        }
        info
    }

    async fn authenticate(&self, method_id: &str) -> Result<AuthenticateResult> {
        let target = if self.runtime_scope == RuntimeScope::PerWorkspace {
            self.live_runtimes()
                .await
                .into_iter()
                .find(|(_, runtime)| {
                    *runtime.connection.auth.lock().unwrap() == AuthState::Required
                })
                .map(|(_, runtime)| runtime)
        } else {
            None
        };
        let runtime = match target {
            Some(runtime) => runtime,
            None => self.runtime(None).await?,
        };
        runtime.connection.authenticate(method_id).await?;
        if self.runtime_scope == RuntimeScope::PerWorkspace {
            let slots: Vec<RuntimeSlot> = self.runtimes.lock().unwrap().values().cloned().collect();
            let mut stale = Vec::new();
            for slot in slots {
                let mut guard = slot.lock().await;
                let remove = guard.as_ref().is_some_and(|other| {
                    !Arc::ptr_eq(other, &runtime)
                        && *other.connection.auth.lock().unwrap() == AuthState::Required
                        && !other.connection.has_sessions()
                        && other.prepared.lock().unwrap().is_none()
                        && other.connection.background_processes() == 0
                });
                if remove {
                    if let Some(removed) = guard.take() {
                        stale.push(removed);
                    }
                }
            }
            for removed in stale {
                removed.connection.stop().await;
            }
            self.prune_empty_slots();
        }
        Ok(AuthenticateResult::default())
    }

    fn process_auth(&self) -> Option<AuthState> {
        self.previous_method.as_ref()?;
        self.connections
            .lock()
            .unwrap()
            .iter()
            .rev()
            .filter_map(Weak::upgrade)
            .find(|connection| connection.alive())
            .map(|connection| *connection.auth.lock().unwrap())
    }

    async fn recover_auth(&self) -> Result<bool> {
        let Some(previous_method) = &self.previous_method else {
            return Ok(false);
        };
        let Some((_, runtime)) = self.live_runtimes().await.into_iter().next() else {
            return Ok(false);
        };
        let needs_method = previous_method.lock().unwrap().is_none()
            && *runtime.connection.auth.lock().unwrap() == AuthState::Required;
        let fallback = if needs_method
            && runtime
                .methods
                .iter()
                .any(|method| method.id == "devin-browser")
        {
            match self.resolved_spec() {
                Ok(spec) if devin_auth_status(&spec).await.0 == AuthState::Ok => {
                    Some("devin-browser")
                }
                _ => None,
            }
        } else {
            None
        };
        runtime.connection.recover_auth(fallback).await
    }

    fn options_need_session(&self) -> bool {
        true
    }

    async fn options(
        &self,
        cwd: Option<&Path>,
        _selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        self.options_without_session(cwd).await
    }

    async fn options_without_session(&self, cwd: Option<&Path>) -> Result<AgentOptions> {
        // Grok and CodeBuddy cannot delete a temporary session, so the picker reads their
        // catalogues here instead of opening (and leaving behind) a probe session.
        if self.id == "grok" {
            let cwd = self.cwd(cwd)?;
            let runtime = self.runtime(Some(&cwd)).await?;
            return Ok(AgentOptions {
                options: runtime.initial_models.clone().into_iter().collect(),
                commands: Vec::new(),
            });
        }
        if self.id == "codebuddy" {
            let spec = self.resolved_spec()?;
            return Ok(AgentOptions {
                options: codebuddy_help_models(&spec).await.into_iter().collect(),
                commands: Vec::new(),
            });
        }
        if self.id == "omp" {
            let spec = self.resolved_spec()?;
            return Ok(AgentOptions {
                options: omp_models_option(&spec).await.into_iter().collect(),
                commands: Vec::new(),
            });
        }
        if self.id != "kiro" {
            return Ok(AgentOptions::default());
        }
        let cwd = self.cwd(cwd)?;
        let runtime = self.runtime(Some(&cwd)).await?;
        Ok(AgentOptions {
            options: runtime
                .permission_preset(&cwd, None)
                .await?
                .into_iter()
                .collect(),
            commands: Vec::new(),
        })
    }

    async fn prepare_options(
        &self,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        let cwd = self.cwd(cwd)?;
        let runtime = self.runtime(Some(&cwd)).await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let previous = runtime.prepared.lock().unwrap().take();
        let session = match previous {
            Some((created, session))
                if !selected.is_empty()
                    && session.cwd == cwd
                    && created.elapsed() < PREPARED_TTL =>
            {
                session
            }
            previous => {
                if let Some((_, session)) = previous {
                    runtime.discard_prepared(session).await;
                }
                let permissions = runtime.permission_preset(&cwd, None).await?;
                let session = self
                    .new_session(&runtime, cwd, None, permissions.as_ref(), None)
                    .await?;
                self.prepared_ids.lock().unwrap().insert(session.id.clone());
                session
            }
        };
        let mut selected = selected.clone();
        selected.remove(KIRO_PERMISSIONS);
        let applied = apply_options(&session, &selected, true).await;
        let mut options = session.options();
        if has_models(&options.options) {
            *runtime.prepared.lock().unwrap() = Some((Instant::now(), session));
        } else {
            // A session without models (for example during a transient backend outage) must not
            // be reused by a retry or the next message.
            runtime.discard_prepared(session).await;
        }
        applied?;
        self.apply_codebuddy_credits(&mut options.options);
        Ok(options)
    }

    async fn prepare_options_catalog(
        &self,
        cwd: Option<&Path>,
        selected: &BTreeMap<String, String>,
    ) -> Result<(AgentOptions, Vec<(BTreeMap<String, String>, AgentOptions)>)> {
        if !self.per_model_options {
            return Ok((self.prepare_options(cwd, selected).await?, Vec::new()));
        }
        let cwd = self.cwd(cwd)?;
        let runtime = self.runtime(Some(&cwd)).await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let previous = runtime.prepared.lock().unwrap().take();
        let session = match previous {
            Some((created, session))
                if !selected.is_empty()
                    && session.cwd == cwd
                    && created.elapsed() < PREPARED_TTL =>
            {
                session
            }
            previous => {
                if let Some((_, session)) = previous {
                    runtime.discard_prepared(session).await;
                }
                let permissions = runtime.permission_preset(&cwd, None).await?;
                let session = self
                    .new_session(&runtime, cwd, None, permissions.as_ref(), None)
                    .await?;
                self.prepared_ids.lock().unwrap().insert(session.id.clone());
                session
            }
        };
        let opening = session.options();
        let model_option = opening
            .options
            .iter()
            .find(|option| option.category == ConfigCategory::Model)
            .cloned();
        let mut catalog = Vec::new();
        if let Some(model_option) = &model_option {
            for choice in &model_option.choices {
                let mut model_selected = BTreeMap::new();
                model_selected.insert(model_option.id.clone(), choice.value.clone());
                if apply_options(&session, &model_selected, true).await.is_ok() {
                    let mut model_options = session.options();
                    self.apply_codebuddy_credits(&mut model_options.options);
                    catalog.push((model_selected, model_options));
                }
            }
        }
        let mut restore = selected.clone();
        restore.remove(KIRO_PERMISSIONS);
        if let Some(model_option) = &model_option {
            if !restore.contains_key(&model_option.id) {
                restore.insert(model_option.id.clone(), model_option.current_value.clone());
            }
        }
        let applied = apply_options(&session, &restore, true).await;
        let mut options = session.options();
        *runtime.prepared.lock().unwrap() = Some((Instant::now(), session));
        applied?;
        self.apply_codebuddy_credits(&mut options.options);
        Ok((options, catalog))
    }

    async fn list(&self, cursor: Option<String>) -> Result<SessionPage> {
        let local = if cursor.is_none() {
            self.list_without_runtime().await
        } else {
            Ok(None)
        };
        let mut page = match local {
            Ok(Some(page)) => {
                for record in &page.sessions {
                    if let Some(cwd) = &record.cwd {
                        self.remember(&record.native_id, cwd);
                    }
                }
                page
            }
            _ if self.runtime_scope == RuntimeScope::PerWorkspace && cursor.is_none() => {
                let live_workspaces: Vec<Arc<Runtime>> = self
                    .live_runtimes()
                    .await
                    .into_iter()
                    .filter_map(|(key, runtime)| {
                        matches!(key, RuntimeKey::Workspace(_)).then_some(runtime)
                    })
                    .collect();
                let targets = if live_workspaces.is_empty() {
                    vec![self.runtime(None).await?]
                } else {
                    live_workspaces
                };
                let mut merged = BTreeMap::new();
                let mut first_error = None;
                let mut any_ok = false;
                for runtime in targets {
                    match self.list_all_on(&runtime).await {
                        Ok(sessions) => {
                            any_ok = true;
                            for record in sessions {
                                merged
                                    .entry(record.native_id.clone())
                                    .and_modify(|existing: &mut lunee_agent_api::SessionRecord| {
                                        if record.updated_at >= existing.updated_at
                                            || (existing.cwd.is_none() && record.cwd.is_some())
                                        {
                                            *existing = record.clone();
                                        }
                                    })
                                    .or_insert(record);
                            }
                        }
                        Err(error) => {
                            if first_error.is_none() {
                                first_error = Some(error);
                            }
                        }
                    }
                }
                if !any_ok {
                    if let Some(error) = first_error {
                        return Err(error);
                    }
                }
                let mut sessions: Vec<_> = merged.into_values().collect();
                sessions.sort_by(|left, right| {
                    right
                        .updated_at
                        .cmp(&left.updated_at)
                        .then_with(|| left.native_id.cmp(&right.native_id))
                });
                // A single workspace process may only know sessions for its own directory, so never
                // mark the merged listing authoritative for pruning indexed sessions elsewhere.
                SessionPage {
                    sessions,
                    next_cursor: None,
                    incomplete: true,
                }
            }
            _ => {
                let runtime = self.runtime(None).await?;
                let mut page = self.list_on(&runtime, cursor).await?;
                if self.runtime_scope == RuntimeScope::PerWorkspace {
                    page.incomplete = true;
                }
                page
            }
        };
        self.mark_refused(&mut page);
        Ok(page)
    }

    async fn list_without_runtime(&self) -> Result<Option<SessionPage>> {
        if self.id != "devin" {
            return Ok(None);
        }
        let mut page = devin_history::list(&self.spec).await?;
        if let Some(page) = &mut page {
            self.mark_refused(page);
        }
        Ok(page)
    }

    fn background_replay(&self) -> bool {
        self.background_replay
    }

    async fn read_without_runtime(&self, native_id: &str) -> Result<Option<Transcript>> {
        if self.id == "devin" {
            return devin_history::read(&self.spec, native_id).await;
        }
        Ok(None)
    }

    async fn read(&self, native_id: &str, cwd: Option<&Path>) -> Result<Transcript> {
        let snapshot = self.read_without_runtime(native_id).await;
        if let Ok(Some(transcript)) = snapshot {
            return Ok(transcript);
        }
        let replay = self.read_replay(native_id, cwd).await;
        if let Some(model) = replay
            .as_ref()
            .err()
            .filter(|_| self.id == "omp")
            .and_then(omp_history::missing_model)
        {
            if let Some(transcript) =
                omp_history::read_without_model(&self.spec, native_id, model).await
            {
                return Ok(transcript);
            }
        }
        let (mut transcript, fork_point) = replay.map_err(|error| {
            if let Err(snapshot_error) = snapshot {
                return AgentError::new(
                    error.code,
                    format!("{}; local history: {snapshot_error}", error.message),
                );
            }
            error
        })?;
        match self.id.as_str() {
            "kiro" => {
                kiro_history::enrich_replay(
                    &self.spec,
                    native_id,
                    &mut transcript,
                    fork_point == Some(ForkPointProtocol::Kiro),
                )
                .await;
            }
            "omp" => omp_history::enrich_replay(&self.spec, native_id, &mut transcript).await,
            "codebuddy" => {
                codebuddy_history::enrich_replay(&self.spec, native_id, &mut transcript).await
            }
            "qoder-cn" => {
                qoder_history::enrich_replay(&self.spec, native_id, &mut transcript).await
            }
            "qwen-code" => {
                qwen_history::enrich_replay(&self.spec, native_id, &mut transcript).await
            }
            "antigravity" => {
                antigravity_history::enrich_replay(&self.spec, native_id, &mut transcript).await
            }
            _ => {
                if perplexity_history::is_perplexity(&self.spec) {
                    perplexity_history::enrich_replay(&self.spec, native_id, &mut transcript).await;
                }
            }
        }
        Ok(transcript)
    }

    async fn start_with_system_prompt(
        &self,
        req: StartRequest,
        system_prompt: Option<&str>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.start_inner(req, Some(system_prompt), sink).await
    }

    async fn start(&self, req: StartRequest, sink: EventSink) -> Result<Arc<dyn Session>> {
        self.start_inner(req, None, sink).await
    }

    async fn attach(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        self.attach_with_options(native_id, cwd, BTreeMap::new(), sink)
            .await
    }

    fn resume_option_at_launch(&self, id: &str) -> bool {
        self.id == "kiro" && id == KIRO_PERMISSIONS
    }

    fn resume_option_requires_detach(&self, id: &str) -> bool {
        self.resume_option_at_launch(id)
    }

    async fn attach_with_options(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        options: BTreeMap<String, String>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let (runtime, cwd) = self
            .runtime_for_session(native_id, cwd, |caps| {
                if caps.attachable() {
                    Ok(())
                } else {
                    Err(AgentError::new(
                        ErrorCode::NotResumable,
                        "ACP agent cannot attach sessions",
                    ))
                }
            })
            .await?;
        let method = if runtime.capabilities.resume && !runtime.capabilities.kiro_presets {
            "session/resume"
        } else {
            "session/load"
        };
        let permissions = runtime
            .permission_preset(&cwd, options.get(KIRO_PERMISSIONS).map(String::as_str))
            .await?;
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            native_id.to_owned(),
            cwd.clone(),
            &runtime.capabilities,
            None,
            false,
        );
        session.set_permission_preset(permissions.clone());
        runtime.connection.register(native_id, &session)?;
        let live = Arc::downgrade(&session);
        let reply = runtime
            .connection
            .call_ordered(
                method,
                with_permissions(session_params(native_id, &cwd), permissions.as_ref()),
                move |reply| {
                    if let (Ok(value), Some(session)) = (reply, live.upgrade()) {
                        session.activate(value, sink);
                    }
                },
            )
            .await;
        runtime.connection.observe_auth(method, &reply);
        if let Err(error) = reply {
            runtime.connection.unregister(native_id);
            let error = session_error(error, &self.id, native_id);
            if error.code != ErrorCode::NotFound {
                return Err(error);
            }
            self.refused.lock().unwrap().insert(native_id.to_owned());
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                format!(
                    "The agent cannot find this session to continue it: {}",
                    error.message
                ),
            ));
        }
        self.refused.lock().unwrap().remove(native_id);
        self.remember(native_id, &cwd);
        Ok(session)
    }

    async fn fork(
        &self,
        native_id: &str,
        cwd: Option<&Path>,
        turn_id: Option<&str>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        if let Some(target) = turn_id {
            if target.trim().is_empty()
                || target.starts_with("acp:")
                || target.starts_with("replay:")
            {
                return Err(AgentError::new(
                    ErrorCode::BadRequest,
                    "This turn has no native fork point",
                ));
            }
        }
        let (runtime, cwd) = self
            .runtime_for_session(native_id, cwd, |caps| {
                if !caps.fork {
                    Err(AgentError::new(
                        ErrorCode::NotResumable,
                        "ACP agent does not support native session forking",
                    ))
                } else if turn_id.is_some() && caps.fork_point.is_none() {
                    Err(AgentError::new(
                        ErrorCode::BadRequest,
                        "This ACP agent only supports forking the whole session",
                    ))
                } else {
                    Ok(())
                }
            })
            .await?;
        let mut params = session_params(native_id, &cwd);
        if let Some(target) = turn_id {
            let meta = match runtime.capabilities.fork_point {
                Some(ForkPointProtocol::JetBrainsAir) => json!({
                    "jetbrains": { "air": { "fork": { "messageId": target } } }
                }),
                Some(ForkPointProtocol::Kiro) => json!({
                    "kiro": { "messageId": target }
                }),
                None => {
                    return Err(AgentError::new(
                        ErrorCode::BadRequest,
                        "This ACP agent only supports forking the whole session",
                    ));
                }
            };
            params["_meta"] = meta;
        }
        let _lifecycle = runtime.connection.lifecycle.lock().await;
        let _capture = runtime.connection.capture_new();
        let result = runtime.call("session/fork", params).await?;
        let id = string(&result, "sessionId").ok_or_else(|| {
            AgentError::new(ErrorCode::Internal, "ACP session/fork omitted sessionId")
        })?;
        let session = AcpSession::new(
            Arc::clone(&runtime.connection),
            id.clone(),
            cwd.clone(),
            &runtime.capabilities,
            Some(sink),
            false,
        );
        session.initialize(&result);
        runtime.connection.register(&id, &session)?;
        session.capture_initial_options();
        self.remember(&id, &cwd);
        Ok(session)
    }

    async fn shutdown(&self) {
        let slots: Vec<RuntimeSlot> = self.runtimes.lock().unwrap().values().cloned().collect();
        let mut taken = Vec::new();
        for slot in slots {
            let mut current = slot.lock().await;
            if let Some(runtime) = current.take() {
                taken.push(runtime);
            }
        }
        let mut stopping = tokio::task::JoinSet::new();
        for runtime in taken {
            stopping.spawn(async move {
                let prepared = runtime.prepared.lock().unwrap().take();
                if let Some((_, session)) = prepared {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        runtime.discard_prepared(session),
                    )
                    .await;
                }
                runtime.connection.stop().await;
            });
        }
        while stopping.join_next().await.is_some() {}
        self.prune_empty_slots();
        self.connections.lock().unwrap().clear();
        self.delete_unused().await;
    }

    async fn delete(&self, native_id: &str, cwd: Option<&Path>) -> Result<()> {
        if let Some(command) = self.delete_command {
            let live = self.live_runtimes().await;
            if !live.is_empty() {
                let mut all_idle = true;
                for (_, runtime) in live {
                    let _lifecycle = runtime.connection.lifecycle.lock().await;
                    let prepared = runtime.prepared.lock().unwrap().take();
                    if let Some((_, session)) = prepared {
                        runtime.discard_prepared(session).await;
                    }
                    if runtime.connection.has_sessions() {
                        all_idle = false;
                    }
                }
                if all_idle {
                    self.shutdown().await;
                }
            }
            return command
                .run(&self.resolved_spec()?, &[native_id.to_owned()])
                .await;
        }
        let resolved_cwd = cwd
            .map(Path::to_owned)
            .or_else(|| self.directories.lock().unwrap().get(native_id).cloned());
        let runtime = self.runtime(resolved_cwd.as_deref()).await?;
        if !runtime.capabilities.delete {
            return Err(AgentError::new(
                ErrorCode::BadRequest,
                "This agent has no way to delete a session",
            ));
        }
        runtime.close_session(native_id).await;
        runtime
            .call("session/delete", json!({ "sessionId": native_id }))
            .await
            .map(|_| ())
    }

    async fn maintain(&self) {
        let slots: Vec<(RuntimeKey, RuntimeSlot)> = self
            .runtimes
            .lock()
            .unwrap()
            .iter()
            .map(|(key, slot)| (key.clone(), Arc::clone(slot)))
            .collect();
        let has_workspace = slots.iter().any(|(key, slot)| {
            matches!(key, RuntimeKey::Workspace(_))
                && slot.try_lock().map_or(true, |guard| {
                    guard
                        .as_ref()
                        .is_some_and(|runtime| runtime.connection.alive())
                })
        });
        for (key, slot) in slots {
            let Ok(mut guard) = slot.try_lock() else {
                continue;
            };
            let Some(runtime) = guard.clone() else {
                continue;
            };
            if !runtime.connection.alive() {
                guard.take();
                continue;
            }
            {
                let _lifecycle = runtime.connection.lifecycle.lock().await;
                if let Some(session) = runtime.take_expired_prepared() {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        runtime.discard_prepared(session),
                    )
                    .await;
                }
            }
            let reap_eligible = match key {
                RuntimeKey::Workspace(_) => true,
                RuntimeKey::Control => has_workspace,
                RuntimeKey::Shared => false,
            };
            if self.runtime_scope == RuntimeScope::PerWorkspace
                && reap_eligible
                && Arc::strong_count(&runtime) == 2
                && !runtime.connection.has_sessions()
                && runtime.prepared.lock().unwrap().is_none()
                && runtime.connection.background_processes() == 0
                && runtime.idle_elapsed() >= PER_WORKSPACE_IDLE
            {
                let removed = guard.take();
                drop(runtime);
                drop(guard);
                if let Some(removed) = removed {
                    removed.connection.stop().await;
                }
            }
        }
        self.prune_empty_slots();
        self.connections
            .lock()
            .unwrap()
            .retain(|entry| entry.upgrade().is_some_and(|conn| conn.alive()));
    }

    fn runtime_running(&self) -> bool {
        self.connections
            .lock()
            .unwrap()
            .iter()
            .any(|connection| connection.upgrade().is_some_and(|conn| conn.alive()))
    }

    fn session_watch(&self) -> Option<SessionWatch> {
        match self.id.as_str() {
            "kiro" => Some(SessionWatch {
                paths: vec![kiro_history::sessions_root(&self.spec)?],
                relevant: |name| name == "session.json",
            }),
            "devin" => Some(SessionWatch {
                paths: vec![devin_history::store_path(&self.spec)?.parent()?.to_owned()],
                relevant: |name| name.starts_with("sessions.db"),
            }),
            _ => None,
        }
    }
}

fn session_params(id: &str, cwd: &Path) -> Value {
    json!({ "sessionId": id, "cwd": cwd, "mcpServers": [] })
}

fn has_models(options: &[ConfigOption]) -> bool {
    options
        .iter()
        .any(|option| option.category == ConfigCategory::Model && !option.choices.is_empty())
}

fn workspace_key(path: &Path) -> PathBuf {
    let normalized = std::fs::canonicalize(path)
        .or_else(|_| std::path::absolute(path))
        .unwrap_or_else(|_| path.to_path_buf());
    let cleaned: PathBuf = normalized.components().collect();
    #[cfg(windows)]
    {
        PathBuf::from(cleaned.to_string_lossy().to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        cleaned
    }
}

fn aggregate_auth(live: &[(RuntimeKey, Arc<Runtime>)]) -> AuthState {
    let mut state = AuthState::Unknown;
    for (_, runtime) in live {
        match *runtime.connection.auth.lock().unwrap() {
            AuthState::Required => return AuthState::Required,
            AuthState::Ok => state = AuthState::Ok,
            AuthState::Unknown => {}
        }
    }
    state
}

fn neutral_cwd() -> Option<PathBuf> {
    let temp = std::env::temp_dir();
    temp.is_dir().then_some(temp)
}

fn with_permissions(mut params: Value, permissions: Option<&ConfigOption>) -> Value {
    if let Some(option) =
        permissions.filter(|option| option.current_value != KIRO_DEFAULT_PERMISSIONS)
    {
        params["_meta"] = json!({ "kiro": { "policyPreset": [option.current_value] } });
    }
    params
}

async fn apply_options(
    session: &AcpSession,
    desired: &BTreeMap<String, String>,
    reset_to_initial: bool,
) -> Result<()> {
    let mut target = BTreeMap::new();
    if reset_to_initial {
        if let Some(initial) = session.initial_options() {
            for option in initial.options {
                target.insert(option.id, option.current_value);
            }
        }
    }
    let offered = session.options().options;
    for (id, value) in desired {
        // A model that is gone leaves the initial one to be restored.
        let gone = offered.iter().any(|option| {
            option.id == *id
                && option.category == lunee_proto::ConfigCategory::Model
                && !option.choices.is_empty()
                && !option.choices.iter().any(|choice| choice.value == *value)
        });
        if !gone {
            target.insert(id.clone(), value.clone());
        }
    }
    if target.is_empty() {
        return Ok(());
    }
    let mut applied = Vec::new();
    // Apply Model first so dependent options (e.g. thought_level) update before validation,
    // then Mode, then remaining options.
    for pass in 0..3 {
        let current = session.options().options;
        let pending: Vec<(String, String)> = target
            .iter()
            .filter(|(id, _)| !applied.contains(*id))
            .filter_map(|(id, value)| {
                let option = current.iter().find(|option| option.id == *id)?;
                let bucket = match option.category {
                    lunee_proto::ConfigCategory::Model => 0,
                    lunee_proto::ConfigCategory::Mode => 1,
                    _ => 2,
                };
                if bucket != pass || option.current_value == *value {
                    return None;
                }
                (option.choices.is_empty()
                    || option.choices.iter().any(|choice| choice.value == *value))
                .then(|| (id.clone(), value.clone()))
            })
            .collect();
        for (id, value) in pending {
            session.set_option(&id, &value).await?;
            applied.push(id);
        }
    }
    Ok(())
}

fn standard_spec(program: &str) -> SpawnSpec {
    let mut spec = SpawnSpec::new(program);
    spec.args.push("acp".into());
    spec
}

fn resolve(program: &Path) -> Option<PathBuf> {
    let search = |path: PathBuf| {
        if path.is_file() && !lunee_agent_api::detection::launcher(&path) {
            return std::path::absolute(path).ok();
        }
        #[cfg(windows)]
        if path.extension().is_none() {
            let path = path.with_extension("exe");
            if path.is_file() && !lunee_agent_api::detection::launcher(&path) {
                return std::path::absolute(path).ok();
            }
        }
        None
    };
    if program.components().count() > 1 || program.is_absolute() {
        search(program.to_owned())
    } else {
        env::var_os("PATH")
            .and_then(|path| env::split_paths(&path).find_map(|dir| search(dir.join(program))))
    }
}

async fn version(mut spec: SpawnSpec) -> Option<String> {
    spec.args = vec!["--version".into()];
    let (process, mut stdout) = Process::spawn(spec, Arc::new(WireLog::new(0))).ok()?;
    let result = tokio::time::timeout(Duration::from_secs(5), async {
        let mut version = None;
        while let Some(Ok(line)) = stdout.recv().await {
            if version.is_none() && !line.trim().is_empty() {
                version = Some(line.trim().to_owned());
            }
        }
        process
            .wait()
            .await
            .ok()
            .filter(|status| status.success())?;
        version
    })
    .await
    .ok()
    .flatten();
    if result.is_none() {
        let _ = process.kill().await;
    }
    result
}

async fn devin_auth_status(spec: &SpawnSpec) -> (AuthState, Option<String>) {
    use std::process::Stdio;

    let mut command = tokio::process::Command::new(&spec.program);
    command
        .args(["auth", "status"])
        .envs(&spec.env)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(target_os = "linux")]
    lunee_agent_api::process::remove_appimage_environment(command.as_std_mut());
    match tokio::time::timeout(Duration::from_secs(5), command.output()).await {
        Ok(Ok(output)) => parse_devin_auth_status(&String::from_utf8_lossy(&output.stdout)),
        _ => (AuthState::Unknown, None),
    }
}

fn parse_devin_auth_status(output: &str) -> (AuthState, Option<String>) {
    let lower = output.to_ascii_lowercase();
    if [
        "not logged in",
        "not currently logged in",
        "not yet logged in",
        "not signed in",
        "not authenticated",
        "unauthenticated",
        "logged out",
        "login required",
        "sign in required",
    ]
    .iter()
    .any(|message| lower.contains(message))
    {
        return (AuthState::Required, None);
    }
    if lower.contains("logged in") {
        let tier = output.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            let value = value.trim();
            (key.trim().eq_ignore_ascii_case("tier") && !value.is_empty()).then(|| value.to_owned())
        });
        return (AuthState::Ok, tier);
    }
    (AuthState::Unknown, None)
}

fn semver_at_least(version: &str, min: (u64, u64, u64)) -> bool {
    let trimmed = version.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['+', ' ']).next().unwrap_or_default();
    let (numeric, prerelease) = match core.split_once('-') {
        Some((numeric, pre)) if !pre.is_empty() => (numeric, true),
        _ => (core, false),
    };
    let mut parts = numeric.split('.');
    let Some(major) = parts.next().and_then(|part| part.parse::<u64>().ok()) else {
        return false;
    };
    let Some(minor) = parts.next().and_then(|part| part.parse::<u64>().ok()) else {
        return false;
    };
    let patch = match parts.next() {
        Some(part) => match part.parse::<u64>() {
            Ok(patch) => patch,
            Err(_) => return false,
        },
        None => 0,
    };
    if parts.next().is_some() {
        return false;
    }
    let parsed = (major, minor, patch);
    parsed > min || (parsed == min && !prerelease)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_antigravity_fork_threshold() {
        assert!(!semver_at_least("1.5.27", (1, 5, 28)));
        assert!(!semver_at_least("1.5.28-alpha.1", (1, 5, 28)));
        assert!(semver_at_least("1.5.28", (1, 5, 28)));
        assert!(semver_at_least("1.5.32", (1, 5, 28)));
        assert!(semver_at_least("v1.6.0-rc.1", (1, 5, 28)));
        assert!(semver_at_least("2.0", (1, 5, 28)));
        assert!(!semver_at_least("1.6.bad", (1, 5, 28)));
        assert!(!semver_at_least("1.5.28.1", (1, 5, 28)));
        assert!(!semver_at_least("", (1, 5, 28)));
        assert!(!semver_at_least("dev", (1, 5, 28)));
    }

    #[test]
    fn devin_status_parses_login_and_optional_tier() {
        assert_eq!(
            parse_devin_auth_status("LOGGED IN\n Tier: Devin Max"),
            (AuthState::Ok, Some("Devin Max".into()))
        );
        assert_eq!(parse_devin_auth_status("Logged in"), (AuthState::Ok, None));
        assert_eq!(
            parse_devin_auth_status("Not logged in\nTier: none"),
            (AuthState::Required, None)
        );
        assert_eq!(
            parse_devin_auth_status("Not authenticated"),
            (AuthState::Required, None)
        );
        assert_eq!(
            parse_devin_auth_status("You are not currently logged in"),
            (AuthState::Required, None)
        );
        assert_eq!(
            parse_devin_auth_status("unexpected output"),
            (AuthState::Unknown, None)
        );
    }

    #[test]
    fn omp_models_json_parses_chat_models() {
        let json = serde_json::json!({
            "models": [
                {
                    "provider": "magpie",
                    "kind": "chat",
                    "id": "agnes-code/agnes-3.0-flash",
                    "selector": "magpie/agnes-code/agnes-3.0-flash",
                    "name": "Agnes 3.0 Flash"
                },
                {
                    "provider": "magpie",
                    "kind": "chat",
                    "id": "agnes-code/agnes-3.0-flash",
                    "selector": "magpie/agnes-code/agnes-3.0-flash",
                    "name": "Duplicate"
                },
                {
                    "provider": "magpie",
                    "kind": "embedding",
                    "id": "emb-1",
                    "selector": "magpie/emb-1",
                    "name": "Embedding"
                },
                {
                    "provider": "custom",
                    "id": "model-no-selector",
                    "name": ""
                }
            ]
        });
        let option = parse_omp_models_json(json.to_string().as_bytes()).expect("model option");
        assert_eq!(option.id, "model");
        assert_eq!(option.category, ConfigCategory::Model);
        assert_eq!(option.current_value, "magpie/agnes-code/agnes-3.0-flash");
        assert_eq!(option.choices.len(), 2);
        assert_eq!(option.choices[0].value, "magpie/agnes-code/agnes-3.0-flash");
        assert_eq!(option.choices[0].name, "Agnes 3.0 Flash");
        assert_eq!(option.choices[1].value, "model-no-selector");
        assert_eq!(option.choices[1].name, "model-no-selector");
        assert!(parse_omp_models_json(b"{}").is_none());
        assert!(parse_omp_models_json(b"not json").is_none());
    }

    #[test]
    fn codebuddy_model_credits_parses_local_storage_multipliers() {
        assert_eq!(
            normalize_credit_multiplier("x0.29 credits").as_deref(),
            Some("0.29x")
        );
        assert_eq!(
            normalize_credit_multiplier("x0.00 credits").as_deref(),
            Some("0x")
        );
        assert_eq!(
            normalize_credit_multiplier("x0.53").as_deref(),
            Some("0.53x")
        );
        assert_eq!(
            normalize_credit_multiplier("x0.7 credits").as_deref(),
            Some("0.7x")
        );
        assert_eq!(normalize_credit_multiplier("free"), None);

        let dir = tempfile::tempdir().unwrap();
        let entry = serde_json::json!([
            {
                "data": {
                    "models": [
                        { "id": "hy4std", "name": "Hy4", "credits": "x0.29 credits" },
                        { "id": "hy4.1-flash", "name": "Hy4.1 flash", "credits": "x0.00 credits" },
                        { "id": "qwen4-max", "name": "Qwen4-Max", "credits": "x0.53" }
                    ]
                }
            }
        ]);
        std::fs::write(dir.path().join("entry_test.info"), entry.to_string()).unwrap();
        let credits = codebuddy_model_credits_in(dir.path());
        assert_eq!(credits.get("hy4std").map(String::as_str), Some("0.29x"));
        assert_eq!(credits.get("hy4.1-flash").map(String::as_str), Some("0x"));
        assert_eq!(credits.get("qwen4-max").map(String::as_str), Some("0.53x"));
    }
}
