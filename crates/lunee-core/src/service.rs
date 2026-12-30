use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    future::Future,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, RwLock,
    },
    time::Duration,
};

use lunee_agent_api::{AgentError, Result, SessionRecord};
use lunee_proto::{rpc::*, *};
use serde_json::Value;
use tokio::sync::{broadcast, watch, Mutex, Notify};

use crate::{
    bad_request, files, forge,
    home::{AgentState, Home},
    internal, not_found, now, page_limit, rate_limits,
    registry::Registry,
    sessions::Sessions,
    storage::{Filter, Index, SearchScope},
    updater::{GithubReleasesUpdater, UpdateDriver},
    voice::VoiceManager,
    workspace,
};

mod options;
use options::option_key_agent;
pub(crate) use options::{cache_options, CachedOptions};
mod agents;
mod projects;
mod threads;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WindowTheme {
    pub theme: Option<String>,
    pub background: Option<String>,
}

pub struct Core {
    registry: RwLock<Arc<Registry>>,
    pub(crate) registry_changed: watch::Sender<()>,
    theme: watch::Sender<WindowTheme>,
    badge: watch::Sender<BadgeParams>,
    language: watch::Sender<Option<String>>,
    notify_tx: broadcast::Sender<NotifyParams>,
    pub(crate) store: Arc<Index>,
    /// Why the index on disk could not open, so the one in use lives in memory.
    index_error: Option<String>,
    pub(crate) sessions: Sessions,
    pub(crate) history_edits: tokio::sync::RwLock<()>,
    /// Bumped whenever a native rename, archive, or delete updates the store so an in-flight
    /// background scan does not write a stale snapshot over it.
    pub(crate) session_change_gen: AtomicU64,
    pub(crate) events: broadcast::Sender<Arc<ServerEvent>>,
    detection: RwLock<Detection>,
    detection_refresh: Mutex<()>,
    pub(crate) history_requested: Notify,
    /// Bumped when the user asks for fresh history; watchers then also ask the agents themselves.
    pub(crate) history_epoch: AtomicU64,
    pub(crate) presence: crate::presence::Presence,
    pub(crate) push: crate::push::PushState,
    pub(crate) project_refresh_requested: AtomicBool,
    shutting_down: AtomicBool,
    voice: VoiceManager,
    storage_change: Mutex<()>,
    pub(crate) idle_options: std::sync::Mutex<crate::sessions::IdleOptionReads>,
    agent_config_epochs: std::sync::Mutex<HashMap<String, u64>>,
    /// When cached options were last checked against their agent, by `option_key`.
    options_checked: std::sync::Mutex<HashMap<String, std::time::Instant>>,
    /// When each thread's token usage was last persisted, to avoid rewriting `state.json` on every streaming tick.
    usage_written: std::sync::Mutex<HashMap<String, (std::time::Instant, TokenUsage)>>,
    updater: RwLock<Arc<dyn UpdateDriver>>,
    /// Remote access was turned on from Settings and still is.
    remote_on: AtomicBool,
    /// The last restart was an update that should bring remote access back.
    restarted_remote: AtomicBool,
    /// The last restart was triggered by the in-app updater.
    restarted_from_update: AtomicBool,
    system_metrics: crate::system_metrics::SystemMetricsCollector,
    pub home: Home,
}

#[derive(Default)]
struct Detection {
    agents: Option<Vec<AgentInfo>>,
    pending_rate_limits: BTreeSet<String>,
    external_rate_limits: rate_limits::Feed,
}

impl Core {
    pub fn new(home: Home, registry: Registry) -> Arc<Self> {
        let (store, index_error) = match Index::open(home.root()) {
            Ok(store) => (store, None),
            Err(error) => {
                home.log(&format!("Index unavailable: {error}"));
                (Index::temporary(), Some(error.message))
            }
        };
        let local_prefs = home.prefs("local");
        let theme = watch::channel(window_theme(&local_prefs)).0;
        let language = watch::channel(window_language(&local_prefs)).0;
        let badge = watch::channel(BadgeParams::default()).0;
        match store.created_in_lunee() {
            Ok(ids) if !ids.is_empty() => {
                if let Err(error) = home.change_state(|state| {
                    for id in ids {
                        state.threads.entry(id).or_default().created_here = true;
                    }
                }) {
                    home.log(&format!("Could not keep Lunee session origins: {error}"));
                }
            }
            Ok(_) => {}
            Err(error) => home.log(&format!("Could not read Lunee session origins: {error}")),
        }
        if let Err(error) = crate::locations::settle_voice_move(&home) {
            home.log(&format!(
                "Could not settle the last voice folder move: {error}"
            ));
        }
        if let Ok(voice_root) = home.voice_root() {
            if voice_root.is_dir() {
                crate::voice::cleanup_stale_temp(&voice_root, Some(Duration::from_secs(1800)));
            }
        }
        let external_rate_limits = rate_limits::load(home.root()).unwrap_or_default();
        let restarted = home
            .change_state(|state| state.restart.take())
            .ok()
            .flatten();
        let mut restarted_remote = false;
        let mut restarted_from_update = false;
        if let Some(restart) = restarted {
            if (0..crate::updater::RESTART_WITHIN_MS).contains(&(now() - restart.at)) {
                home.log(&format!("Restarted as {}", env!("CARGO_PKG_VERSION")));
                restarted_remote = restart.remote;
                restarted_from_update = true;
            }
        }
        Arc::new(Self {
            home,
            registry: RwLock::new(Arc::new(registry)),
            registry_changed: watch::channel(()).0,
            theme,
            badge,
            language,
            notify_tx: broadcast::channel(64).0,
            store: Arc::new(store),
            index_error,
            sessions: Sessions::default(),
            history_edits: tokio::sync::RwLock::default(),
            session_change_gen: AtomicU64::new(0),
            events: broadcast::channel(1024).0,
            detection: RwLock::new(Detection {
                external_rate_limits,
                ..Detection::default()
            }),
            detection_refresh: Mutex::new(()),
            history_requested: Notify::new(),
            history_epoch: AtomicU64::new(0),
            presence: crate::presence::Presence::default(),
            push: crate::push::PushState::default(),
            project_refresh_requested: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            voice: VoiceManager::default(),
            storage_change: Mutex::new(()),
            idle_options: Default::default(),
            agent_config_epochs: Default::default(),
            options_checked: Default::default(),
            usage_written: Default::default(),
            updater: RwLock::new(Arc::new(GithubReleasesUpdater)),
            remote_on: AtomicBool::new(false),
            restarted_remote: AtomicBool::new(restarted_remote),
            restarted_from_update: AtomicBool::new(restarted_from_update),
            system_metrics: crate::system_metrics::SystemMetricsCollector::new(),
        })
    }

    pub(crate) fn agent_config_epoch(&self, agent_id: &str) -> u64 {
        self.agent_config_epochs
            .lock()
            .unwrap()
            .get(agent_id)
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }

    pub fn theme_watch(&self) -> watch::Receiver<WindowTheme> {
        self.theme.subscribe()
    }

    pub fn badge_watch(&self) -> watch::Receiver<BadgeParams> {
        self.badge.subscribe()
    }

    pub fn language_watch(&self) -> watch::Receiver<Option<String>> {
        self.language.subscribe()
    }

    pub fn notify_subscribe(&self) -> broadcast::Receiver<NotifyParams> {
        self.notify_tx.subscribe()
    }

    pub fn emit_navigate(&self, thread_id: String) {
        self.publish(ServerEvent::AppNavigate { thread_id });
    }

    pub(crate) fn set_badge(&self, params: BadgeParams) {
        self.badge.send_if_modified(|current| {
            if *current == params {
                return false;
            }
            *current = params;
            true
        });
    }

    pub(crate) fn notify(&self, mut params: NotifyParams) {
        let settings = self.home.settings();
        if settings.notifications_enabled
            && matches!(
                settings.notifications.mode,
                NotificationMode::Notifications | NotificationMode::NotificationsAndSound
            )
        {
            if settings.notifications.hide_preview {
                params.title = "Lunee".to_owned();
                params.body = "New activity".to_owned();
            }
            let _ = self.notify_tx.send(params);
        }
    }

    pub(crate) async fn git_status(&self, cwd: &Path) -> Result<GitStatusResult> {
        crate::workspace_git::status_rich(cwd).await
    }

    pub(crate) async fn git_diff(&self, cwd: &Path, path: &str) -> Result<GitDiffResult> {
        workspace::git_diff(cwd, path).await
    }

    pub(crate) async fn worktrees(&self, cwd: &Path) -> Result<WorktreesResult> {
        let Some(repo) = workspace::Repository::discover_worktrees(cwd).await? else {
            return Ok(WorktreesResult::default());
        };
        repo.worktrees().await
    }

    pub(crate) async fn create_worktree(
        &self,
        cwd: &Path,
        branch: Option<String>,
        base_ref: Option<String>,
    ) -> Result<CreateWorktreeResult> {
        let Some(repo) = workspace::Repository::discover_worktrees(cwd).await? else {
            return Err(bad_request("Workspace is not inside a Git repository"));
        };
        repo.create_worktree(
            &self.home.worktrees_root(),
            branch.as_deref(),
            base_ref.as_deref(),
        )
        .await
    }

    pub(crate) async fn branches(&self, cwd: &Path) -> Result<BranchesResult> {
        let Some(repo) = workspace::Repository::discover(cwd).await? else {
            return Err(bad_request("Workspace is not inside a Git work tree"));
        };
        repo.branches().await
    }

    pub(crate) async fn switch_branch(
        &self,
        cwd: &Path,
        branch: String,
        create: bool,
    ) -> Result<SwitchBranchResult> {
        let Some(repo) = workspace::Repository::discover(cwd).await? else {
            return Err(bad_request("Workspace is not inside a Git work tree"));
        };
        repo.switch_branch(&branch, create).await
    }

    pub(crate) async fn read_workspace_file(
        &self,
        params: WorkspaceFileParams,
    ) -> Result<WorkspaceFileResult> {
        tokio::task::spawn_blocking(move || {
            let raw_cwd = params.cwd.trim();
            let cwd = if raw_cwd.is_empty() {
                None
            } else {
                Some(files::directory(Path::new(raw_cwd))?)
            };
            workspace::read_file(
                cwd.as_deref(),
                &params.path,
                params.workspace_only == Some(true),
            )
        })
        .await
        .map_err(internal)?
    }

    pub(crate) async fn open_workspace_pdf(
        &self,
        params: WorkspaceFileParams,
    ) -> Result<(std::fs::File, u64, String)> {
        tokio::task::spawn_blocking(move || {
            let raw_cwd = params.cwd.trim();
            let cwd = if raw_cwd.is_empty() {
                None
            } else {
                Some(files::directory(Path::new(raw_cwd))?)
            };
            workspace::open_pdf(cwd.as_deref(), &params.path)
        })
        .await
        .map_err(internal)?
    }

    pub(crate) async fn open_workspace_download(
        &self,
        params: WorkspaceFileParams,
    ) -> Result<(std::fs::File, u64, String)> {
        tokio::task::spawn_blocking(move || {
            let raw_cwd = params.cwd.trim();
            let cwd = if raw_cwd.is_empty() {
                None
            } else {
                Some(files::directory(Path::new(raw_cwd))?)
            };
            workspace::open_download(cwd.as_deref(), &params.path)
        })
        .await
        .map_err(internal)?
    }

    pub(crate) async fn rollback_thread(
        self: &Arc<Self>,
        params: ThreadRollbackParams,
    ) -> Result<(ThreadOpenResult, Arc<crate::sessions::Thread>)> {
        if params.before_turn_id.trim().is_empty() {
            return Err(bad_request("Rollback requires a turn ID"));
        }
        let core = self.clone();
        tokio::spawn(async move {
            let thread = core.thread(&params.thread_id).await?;
            let snapshot = thread.rollback(&params).await?;
            Ok((snapshot, thread))
        })
        .await
        .map_err(internal)?
    }

    pub(crate) async fn side_question(
        self: &Arc<Self>,
        params: ThreadSideQuestionParams,
    ) -> Result<ThreadSideQuestionResult> {
        if params.question.trim().is_empty() {
            return Err(bad_request("Side question is empty"));
        }
        let core = self.clone();
        // The answer is kept even when the client that asked is gone by then.
        tokio::spawn(async move {
            let answer = core
                .thread(&params.thread_id)
                .await?
                .side_question(&params.question)
                .await?;
            Ok(ThreadSideQuestionResult { answer })
        })
        .await
        .map_err(internal)?
    }

    pub(crate) async fn rewind_thread_files(
        self: &Arc<Self>,
        params: ThreadRewindFilesParams,
    ) -> Result<RewindFilesResult> {
        let core = self.clone();
        tokio::spawn(async move {
            core.thread(&params.thread_id)
                .await?
                .rewind_files(&params.user_message_id, params.dry_run)
                .await
        })
        .await
        .map_err(internal)?
    }

    pub(crate) async fn open_external(&self, params: OpenExternalParams) -> Result<()> {
        let editor = self.home.settings().external_editor;
        tokio::task::spawn_blocking(move || workspace::open_external(params, editor.as_deref()))
            .await
            .map_err(internal)?
    }

    pub(crate) fn prefs_set(&self, device_id: &str, prefs: Value) -> Result<()> {
        self.home.set_prefs(device_id, prefs)?;
        if device_id == "local" {
            self.home.read_state(|state| {
                let local = &state.prefs["local"];
                let theme = window_theme(local);
                self.theme.send_if_modified(|current| {
                    if *current == theme {
                        return false;
                    }
                    *current = theme;
                    true
                });
                let language = window_language(local);
                self.language.send_if_modified(|current| {
                    if *current == language {
                        return false;
                    }
                    *current = language;
                    true
                });
            });
        }
        Ok(())
    }

    pub(crate) fn request_history_refresh(&self) {
        self.history_epoch.fetch_add(1, Ordering::AcqRel);
        self.history_requested.notify_waiters();
    }

    pub fn registry(&self) -> Arc<Registry> {
        self.registry.read().unwrap().clone()
    }

    pub(crate) async fn session_worker(self: Arc<Self>) {
        let mut last_check = std::time::Instant::now();
        let started = std::time::Instant::now();
        let mut last_upkeep = None::<std::time::Instant>;
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let minutes = self.home.settings().idle_release_minutes;
            let idle = (minutes != 0).then(|| Duration::from_secs(u64::from(minutes) * 60));
            self.sessions.maintenance(idle).await;
            self.registry()
                .release_idle(|id| self.sessions.has_live(id), idle)
                .await;
            self.voice.evict_idle(Duration::from_secs(120)).await;
            self.log_native_drift();
            if last_check.elapsed() >= Duration::from_secs(60) {
                last_check = std::time::Instant::now();
                self.refresh_binary_presence().await;
                #[cfg(all(target_os = "linux", target_env = "gnu"))]
                let _ = tokio::task::spawn_blocking(|| unsafe { libc::malloc_trim(0) }).await;
            }
            if started.elapsed() >= Duration::from_secs(60)
                && last_upkeep.is_none_or(|at| at.elapsed() >= Duration::from_secs(3600))
            {
                last_upkeep = Some(std::time::Instant::now());
                self.housekeeping().await;
            }
        }
    }

    pub async fn prepare_for_update(&self) {
        let mut tasks = tokio::task::JoinSet::new();
        for thread in self.sessions.snapshot() {
            tasks.spawn(async move { thread.shutdown().await });
        }
        while tasks.join_next().await.is_some() {}
        self.voice.unload().await;
        self.registry().shutdown().await;
        self.log_native_drift();
    }

    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::Release);
        self.prepare_for_update().await;
    }

    pub(crate) fn log_native_drift(&self) {
        for message in lunee_agent_api::drift::drain() {
            self.home.log(&message);
        }
    }

    pub(crate) fn broadcast(&self, event: Arc<ServerEvent>) {
        let _ = self.events.send(event);
    }

    pub(crate) fn publish(&self, event: ServerEvent) {
        self.broadcast(Arc::new(event));
    }

    pub fn app_info(&self, remote_client: bool) -> AppInfo {
        AppInfo {
            version: env!("CARGO_PKG_VERSION").into(),
            protocol_version: PROTOCOL_VERSION,
            platform: std::env::consts::OS.into(),
            hostname: std::env::var("COMPUTERNAME")
                .or_else(|_| std::env::var("HOSTNAME"))
                .unwrap_or_else(|_| "localhost".into()),
            home_dir: self.home.user_home().to_string_lossy().into_owned(),
            data_dir: files::normalize(self.home.root())
                .to_string_lossy()
                .into_owned(),
            quick_chat_dirs: self
                .home
                .quick_chat_dirs()
                .iter()
                .map(|dir| dir.to_string_lossy().into_owned())
                .collect(),
            manage_host: !remote_client,
            builtin_agent_ids: {
                let ids = ["claude", "codex"].into_iter();
                #[cfg(feature = "acp")]
                let ids = ids.chain(crate::registry::ACP_BUILTINS.iter().map(|preset| preset.id));
                ids.map(str::to_owned).collect()
            },
            remote_client,
            index_error: self.index_error.clone(),
        }
    }

    pub(crate) async fn update_settings(
        self: &Arc<Self>,
        params: SettingsUpdateParams,
    ) -> Result<Settings> {
        let agents_changed =
            params.patch.get("agents").is_some() || params.patch.get("customAcpAgents").is_some();
        let refresh = self.detection_refresh.lock().await;
        let (updated, (voice_changed, replacement, reconfigured)) =
            self.home
                .update_settings(params.patch, |previous, current| {
                    validate_custom_agents(&current.custom_acp_agents)?;
                    crate::voice::validate_settings(&previous.voice, &current.voice)?;
                    let voice_changed =
                        crate::voice::engine_changed(&previous.voice, &current.voice);
                    let replacement = agents_changed
                        .then(|| self.registry().reconfigure(previous, current))
                        .transpose()?;
                    Ok((
                        voice_changed,
                        replacement,
                        reconfigured_agents(previous, current),
                    ))
                })?;
        if voice_changed {
            self.voice.unload().await;
        }
        if let Some((next, retired)) = replacement {
            let prior_agents = self.detection.read().unwrap().agents.clone();
            retired.retire();
            {
                let mut epochs = self.agent_config_epochs.lock().unwrap();
                for agent_id in &reconfigured {
                    *epochs.entry(agent_id.clone()).or_default() += 1;
                }
                self.home.change_state(|state| {
                    state.options.retain(|key, _| {
                        option_key_agent(key).is_none_or(|agent| !reconfigured.contains(&agent))
                    })
                })?;
            }
            {
                let mut reads = self.idle_options.lock().unwrap();
                reads
                    .retry
                    .retain(|(agent_id, _), _| !reconfigured.contains(agent_id));
            }
            *self.registry.write().unwrap() = Arc::new(next);
            for thread in self.sessions.snapshot() {
                thread.invalidate_idle_options(self, &reconfigured);
            }
            {
                let mut detection = self.detection.write().unwrap();
                *detection = Detection {
                    agents: prior_agents,
                    external_rate_limits: std::mem::take(&mut detection.external_rate_limits),
                    ..Detection::default()
                };
            }
            self.registry_changed.send_replace(());
            tokio::spawn(async move { retired.shutdown().await });
            drop(refresh);
            self.agents(true).await;
        }
        Ok(updated)
    }

    pub(crate) fn record_usage(&self, summary: &ThreadSummary, usage: &ThreadUsage, force: bool) {
        const USAGE_FLUSH_INTERVAL: Duration = Duration::from_secs(5);
        // The threads of the members already count it.
        if summary.agent_id == crate::team::AGENT_ID {
            return;
        }
        let Some(effective) = usage.total.clone().or_else(|| usage.last_turn.clone()) else {
            return;
        };
        {
            let mut written = self.usage_written.lock().unwrap();
            if let Some((at, previous)) = written.get(&summary.id) {
                if previous == &effective {
                    return;
                }
                if !force && at.elapsed() < USAGE_FLUSH_INTERVAL {
                    return;
                }
            }
            written.insert(
                summary.id.clone(),
                (std::time::Instant::now(), effective.clone()),
            );
        }
        let updated_at = now();
        let _ = self.home.change_state(|state| {
            state.usage.insert(
                summary.id.clone(),
                crate::home::UsageRecord {
                    agent_id: summary.agent_id.clone(),
                    title: summary.title.clone(),
                    cwd: summary.cwd.clone(),
                    updated_at,
                    usage: effective,
                },
            );
            while state.usage.len() > 2000 {
                let Some(oldest) = state
                    .usage
                    .iter()
                    .min_by_key(|(_, record)| record.updated_at)
                    .map(|(id, _)| id.clone())
                else {
                    break;
                };
                state.usage.remove(&oldest);
            }
        });
    }

    pub(crate) fn usage_stats(&self) -> Result<UsageStatsResult> {
        let mut records: Vec<_> = self.home.read_state(|state| {
            state
                .usage
                .iter()
                .map(|(thread_id, record)| (thread_id.clone(), record.clone()))
                .collect()
        });
        let mut total = TokenUsage::default();
        let mut agents: BTreeMap<String, (u32, TokenUsage)> = BTreeMap::new();
        for (_, record) in &records {
            add_token_usage(&mut total, &record.usage);
            let entry = agents.entry(record.agent_id.clone()).or_default();
            entry.0 += 1;
            add_token_usage(&mut entry.1, &record.usage);
        }
        let mut agents: Vec<_> = agents
            .into_iter()
            .map(|(agent_id, (threads, usage))| UsageAgent {
                agent_id,
                threads,
                usage,
            })
            .collect();
        agents.sort_by(|left, right| {
            right
                .usage
                .cost_usd
                .unwrap_or_default()
                .total_cmp(&left.usage.cost_usd.unwrap_or_default())
                .then_with(|| token_count(&right.usage).cmp(&token_count(&left.usage)))
        });
        records.sort_by_key(|left| std::cmp::Reverse(left.1.updated_at));
        let threads = records
            .into_iter()
            .take(100)
            .map(|(thread_id, record)| UsageThread {
                thread_id,
                agent_id: record.agent_id,
                title: record.title,
                cwd: record.cwd,
                updated_at: record.updated_at,
                usage: record.usage,
            })
            .collect();
        Ok(UsageStatsResult {
            usage: total,
            agents,
            threads,
        })
    }

    pub(crate) fn voice_status(&self) -> Result<VoiceStatus> {
        let root = self.home.voice_root()?;
        let settings = self.home.settings();
        Ok(self.voice.status(&root, &settings.voice))
    }

    pub(crate) async fn voice_install(
        self: &Arc<Self>,
        params: VoiceModelParams,
    ) -> Result<VoiceStatus> {
        let settings = self.home.settings();
        let core = Arc::clone(self);
        let publisher = Arc::clone(self);
        self.voice
            .install(
                move || core.home.voice_root(),
                &settings.voice,
                params.model_id.as_deref(),
                move |event| publisher.publish(event),
            )
            .await
    }

    pub(crate) async fn voice_uninstall(&self, params: VoiceModelParams) -> Result<VoiceStatus> {
        let settings = self.home.settings();
        self.voice
            .uninstall(
                || self.home.voice_root(),
                &settings.voice,
                params.model_id.as_deref(),
            )
            .await
    }

    pub(crate) async fn voice_transcribe(
        &self,
        params: VoiceTranscribeParams,
    ) -> Result<VoiceTranscribeResult> {
        let settings = self.home.settings();
        let level = crate::voice::audio_level(&params.audio_base64);
        let engine = crate::voice::engine_name(&settings.voice);
        let result = self
            .voice
            .transcribe(|| self.home.voice_root(), &settings.voice, params)
            .await;
        let audio = level.map_or_else(
            || "unreadable audio".to_owned(),
            |(ms, peak)| format!("{:.1} s audio, peak {peak:.2}", ms as f64 / 1000.0),
        );
        self.home.log(&match &result {
            Ok(result) => format!(
                "voice: {audio}, {engine}, {} ms, {} chars",
                result.duration_ms,
                result.text.chars().count()
            ),
            Err(error) => format!("voice: {audio}, {engine}, failed ({:?})", error.code),
        });
        result
    }

    pub(crate) async fn voice_cleanup(
        &self,
        params: VoiceCleanupParams,
    ) -> Result<VoiceCleanupResult> {
        let started = std::time::Instant::now();
        let settings = self.home.settings();
        let in_chars = params.text.chars().count();
        let mode = params
            .mode
            .as_deref()
            .or(settings.voice.cleanup_mode.as_deref())
            .unwrap_or("auto")
            .to_owned();
        let provider = settings
            .voice
            .cleanup_provider
            .as_deref()
            .unwrap_or(if settings.voice.cleanup_url.is_some() {
                "endpoint"
            } else {
                "local"
            })
            .to_owned();
        let result = self
            .voice
            .cleanup(|| self.home.voice_root(), &settings.voice, params)
            .await;
        let elapsed_ms = started.elapsed().as_millis();
        self.home.log(&match &result {
            Ok(out) => format!(
                "voice cleanup: {provider} {mode}, {elapsed_ms} ms, {in_chars} -> {} chars, changed={}, fallback={}",
                out.text.chars().count(),
                out.changed,
                out.fallback_reason.as_deref().unwrap_or("none")
            ),
            Err(error) => format!(
                "voice cleanup: {provider} {mode}, {elapsed_ms} ms, failed ({:?})",
                error.code
            ),
        });
        result
    }

    pub fn voice_warmup(&self, params: VoiceWarmupParams) {
        if let Ok(root) = self.home.voice_root() {
            let settings = self.home.settings();
            self.voice
                .warmup(root, settings.voice, params.context_terms);
        }
    }

    pub fn system_metrics(&self) -> SystemMetrics {
        self.system_metrics.snapshot()
    }

    pub(crate) async fn storage_status(self: &Arc<Self>) -> Result<StorageStatus> {
        let core = Arc::clone(self);
        tokio::task::spawn_blocking(move || crate::locations::status(&core.home))
            .await
            .map_err(internal)?
    }

    pub(crate) async fn clear_diagnostics(self: &Arc<Self>) -> Result<StorageStatus> {
        let core = Arc::clone(self);
        tokio::task::spawn_blocking(move || core.home.clear_diagnostics())
            .await
            .map_err(internal)??;
        self.storage_status().await
    }

    /// Hourly upkeep of what Lunee keeps for itself, so none of it grows without limit.
    async fn housekeeping(self: &Arc<Self>) {
        let core = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || {
            core.record_title_bases();
            core.home.prune_raw();
            crate::attachments::prune(&core.home);
            match core.store.compact_if_wasteful() {
                Ok(0) => {}
                Ok(bytes) => core
                    .home
                    .log(&format!("Compacted the index, {bytes} bytes given back")),
                Err(error) => core
                    .home
                    .log(&format!("Could not compact the index: {error}")),
            }
        })
        .await;
    }

    /// Changes where quick chats or voice models are kept. Voice models move with the folder;
    /// quick chats already started stay where they are, because each agent resumes a session in
    /// the folder it started in.
    pub(crate) async fn set_storage(
        self: &Arc<Self>,
        params: StorageSetParams,
    ) -> Result<StorageStatus> {
        let _change = self.storage_change.lock().await;
        let dir = crate::locations::chosen(&self.home, params.kind, params.path.as_deref())?;

        match params.kind {
            StorageKind::QuickChats => self.home.set_quick_chat_dir(dir)?,
            StorageKind::Voice => {
                let from = self.home.voice_root()?;
                let to = dir
                    .clone()
                    .unwrap_or_else(|| self.home.default_dir("voice"));
                if from != to {
                    let core = Arc::clone(self);
                    let publisher = Arc::clone(self);
                    self.voice
                        .relocate(
                            move |progress| {
                                crate::locations::move_voice(&core.home, &from, &to, progress)
                            },
                            move |event| publisher.publish(event),
                        )
                        .await?;
                }
            }
        }
        let status = self.storage_status().await?;
        self.publish(ServerEvent::StorageUpdated {
            status: status.clone(),
        });
        Ok(status)
    }

    pub fn set_updater(&self, driver: Arc<dyn UpdateDriver>) {
        *self.updater.write().unwrap() = driver;
    }

    pub(crate) fn set_remote_on(&self, on: bool) {
        self.remote_on.store(on, Ordering::Release);
    }

    pub(crate) fn remote_on_before_update(&self) -> bool {
        self.restarted_remote.load(Ordering::Acquire)
    }

    pub fn restarted_from_update(&self) -> bool {
        self.restarted_from_update.load(Ordering::Acquire)
    }

    /// Called right before an update restarts Lunee, so remote access comes back with it.
    pub fn expect_restart(&self) {
        let restart = crate::updater::Restart {
            at: now(),
            remote: self.remote_on.load(Ordering::Acquire),
        };
        if let Err(error) = self
            .home
            .change_state(|state| state.restart = Some(restart))
        {
            self.home
                .log(&format!("Could not prepare the restart: {error}"));
        }
    }

    pub(crate) async fn check_update(&self, remote_client: bool) -> Result<UpdateCheckResult> {
        let driver = self.updater.read().unwrap().clone();
        let mut result = driver.check().await?;
        if remote_client {
            result.can_auto_install = false;
        }
        Ok(result)
    }

    pub(crate) async fn install_update(
        self: &Arc<Self>,
        params: UpdateInstallParams,
    ) -> Result<UpdateInstallResult> {
        if !params.force.unwrap_or(false) && self.sessions.has_active_work() {
            return Err(AgentError::new(
                ErrorCode::BackgroundWork,
                "Active sessions or background processes are still running",
            ));
        }
        let driver = self.updater.read().unwrap().clone();
        let core = Arc::clone(self);
        driver
            .install(Arc::new(move |event| core.publish(event)))
            .await
    }
}

type OptionKey = (
    String,
    Option<String>,
    Option<String>,
    BTreeMap<String, String>,
);

const MAX_AGENT_ICON_CHARS: usize = 96 * 1024;
const ALLOWED_AGENT_ICON_PREFIXES: &[&str] = &[
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/webp;base64,",
    "data:image/svg+xml;base64,",
];

fn validate_custom_agents(agents: &[lunee_proto::rpc::CustomAcpAgent]) -> Result<()> {
    for agent in agents {
        if let Some(icon) = agent.icon.as_deref() {
            if icon.len() > MAX_AGENT_ICON_CHARS
                || !ALLOWED_AGENT_ICON_PREFIXES
                    .iter()
                    .any(|prefix| icon.starts_with(prefix))
            {
                return Err(bad_request("Invalid custom agent icon"));
            }
        }
    }
    Ok(())
}

/// Agents whose launch settings differ between the two, built in or custom.
fn reconfigured_agents(previous: &Settings, current: &Settings) -> BTreeSet<String> {
    let mut changed: BTreeSet<String> = previous
        .agents
        .keys()
        .chain(current.agents.keys())
        .filter(|id| previous.agents.get(*id) != current.agents.get(*id))
        .cloned()
        .collect();
    let custom = |settings: &Settings, id: &str| {
        settings
            .custom_acp_agents
            .iter()
            .find(|agent| agent.id == id)
            .cloned()
    };
    for agent in previous
        .custom_acp_agents
        .iter()
        .chain(&current.custom_acp_agents)
    {
        if custom(previous, &agent.id) != custom(current, &agent.id) {
            changed.insert(agent.id.clone());
        }
    }
    changed
}

pub(crate) fn summary(agent_id: &str, record: SessionRecord) -> ThreadSummary {
    let record = record.classify(agent_id);
    ThreadSummary {
        id: format!("{agent_id}:{}", record.native_id),
        agent_id: agent_id.into(),
        native_id: record.native_id,
        title: record.title,
        preview: record.preview,
        cwd: record
            .cwd
            .map(|path| files::normalize(&path).to_string_lossy().into_owned()),
        created_at: record.created_at,
        updated_at: record.updated_at,
        source: record.source,
        origin: record.origin,
        status: ThreadStatus::Idle,
        unseen_failure_id: None,
        auto_deny: false,
        open_question: false,
        live: false,
        resumable: record.resumable,
        parent: None,
        child_count: 0,
        model: record.model,
        archived: false,
        pinned: false,
        internal: record.internal,
    }
}

fn add_optional_u64(target: &mut Option<u64>, value: Option<u64>) {
    if let Some(value) = value {
        *target = Some(target.unwrap_or_default().saturating_add(value));
    }
}

fn add_optional_f64(target: &mut Option<f64>, value: Option<f64>) {
    if let Some(value) = value {
        *target = Some(target.unwrap_or_default() + value);
    }
}

fn add_token_usage(target: &mut TokenUsage, value: &TokenUsage) {
    add_optional_u64(&mut target.input, value.input);
    add_optional_u64(&mut target.cached_input, value.cached_input);
    add_optional_u64(&mut target.output, value.output);
    add_optional_u64(&mut target.reasoning, value.reasoning);
    add_optional_f64(&mut target.cost_usd, value.cost_usd);
    add_optional_f64(&mut target.credits, value.credits);
}

fn token_count(usage: &TokenUsage) -> u64 {
    usage
        .input
        .unwrap_or_default()
        .saturating_add(usage.output.unwrap_or_default())
}

fn project_at(path: String) -> Project {
    let folder = Path::new(&path);
    Project {
        name: folder
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone()),
        exists: folder.is_dir(),
        path,
        pinned: false,
        hidden: false,
        added: false,
        thread_count: 0,
        last_activity_at: None,
        root_thread_count: 0,
        last_root_activity_at: None,
        scripts: Vec::new(),
    }
}

fn window_language(prefs: &Value) -> Option<String> {
    let lang = prefs.get("language").and_then(Value::as_str)?;
    matches!(
        lang,
        "en" | "zh" | "zh-Hant" | "ja" | "ko" | "es" | "de" | "fr" | "system"
    )
    .then(|| lang.to_owned())
}

fn window_theme(prefs: &Value) -> WindowTheme {
    WindowTheme {
        theme: prefs
            .get("theme")
            .and_then(Value::as_str)
            .map(str::to_owned),
        background: prefs
            .get("themeBg")
            .and_then(Value::as_str)
            .filter(|color| {
                color.strip_prefix('#').is_some_and(|hex| {
                    hex.len() == 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
            })
            .map(str::to_owned),
    }
}

#[cfg(test)]
mod tests;
