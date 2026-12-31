use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::{Duration, UNIX_EPOCH},
};

use lunee_agent_api::{Agent, ItemDraft, Result, SessionRecord, Transcript};
use lunee_proto::{
    rpc::{ErrorCode, ServerEvent},
    ItemKind, NoticeLevel, ThreadSummary,
};
use notify::{EventKind, RecursiveMode, Watcher};
use tokio::{
    sync::mpsc,
    task::JoinSet,
    time::{self, Instant},
};

use crate::{
    agent_traits::traits, internal, links::Projection, now, registry::Registry, service::summary,
    storage::Changes, Core,
};

mod native;

#[cfg(all(
    test,
    feature = "claude",
    feature = "codex",
    feature = "antigravity-store"
))]
mod corpus;

pub(crate) type Mark = (String, Option<String>, Option<String>);

struct Entry {
    thread: ThreadSummary,
    hint: Option<String>,
    mark: String,
    /// What the transcript was read from. Metadata in `mark` can change without it, for example
    /// when an agent rewrites its summary database; only a new content mark means re-indexing.
    content: Option<String>,
}

/// Leaving a protocol-only agent alone while nobody looks at Lunee is the point: a listing can
/// launch the agent, and agents write their own logs and caches when they start.
const FALLBACK_SCAN: Duration = Duration::from_secs(60);
const UNTITLED: &str = "Untitled conversation";
const PROTOCOL_REVISIT: Duration = Duration::from_secs(10 * 60);
const PROTOCOL_ON_RETURN: Duration = Duration::from_secs(2 * 60);
const PROTOCOL_GAP: Duration = Duration::from_secs(60);
const RETRY_FIRST: Duration = Duration::from_secs(60);
const RETRY_MAX: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
struct Synced {
    total: usize,
    scanned: usize,
    indexed: usize,
    failed: usize,
    queue: Vec<(ThreadSummary, String)>,
    protocol: bool,
    protocol_error: Option<lunee_agent_api::AgentError>,
    failures: Vec<(String, String)>,
    offline: Option<bool>,
}

#[derive(Default)]
struct WatchState {
    epoch: u64,
    queue: Vec<(ThreadSummary, String)>,
    queue_protocol: bool,
    scanned: usize,
    total: usize,
    /// Transcripts that failed to index at this content mark; retried after it changes.
    failed: HashMap<String, String>,
    last_scan: Option<Instant>,
    last_protocol: Option<Instant>,
    session_change: Option<Instant>,
    retry_at: Option<Instant>,
    retry_delay: Duration,
    last_error: Option<String>,
    /// Whether the agent's sessions can be listed from disk without asking it.
    offline: Option<bool>,
}

struct WatchInput {
    disk_store: bool,
    /// Whether the agent binary was found. Without it the agent is never asked, but sessions it
    /// left on disk are still read.
    installed: bool,
    fully_watched: bool,
    requested: bool,
    explicit: bool,
    runtime_running: bool,
    visible: bool,
    returned_at: Option<Instant>,
    has_open: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Step {
    Idle,
    Drain { protocol: bool },
    Scan { protocol: bool },
}

impl WatchState {
    fn step(&self, input: &WatchInput, now: Instant) -> Step {
        if !input.installed && !input.disk_store {
            return Step::Idle;
        }
        let protocol = self.protocol_due(input, now);
        let fallback = if input.fully_watched || !input.disk_store {
            FALLBACK_SCAN
        } else {
            Duration::from_secs(5)
        };
        let fallback_due = input.disk_store && self.last_scan.is_none_or(|at| now - at >= fallback);
        // Nobody sees the sidebar or search, so the fallback scan picks up changes soon enough.
        let change_due =
            input.requested && (input.visible || input.explicit || self.last_scan.is_none());
        if change_due || protocol || fallback_due {
            Step::Scan { protocol }
        } else if !self.queue.is_empty() {
            Step::Drain {
                protocol: self.queue_protocol
                    && input.installed
                    && (input.visible || input.runtime_running),
            }
        } else {
            Step::Idle
        }
    }

    /// Whether this round may ask the agent itself (and so possibly launch it).
    fn protocol_due(&self, input: &WatchInput, now: Instant) -> bool {
        if !input.installed {
            return false;
        }
        if input.explicit {
            return true;
        }
        if !input.visible || self.retry_at.is_some_and(|at| now < at) {
            return false;
        }
        let since = |gap: Duration| self.last_protocol.is_none_or(|last| now - last >= gap);
        if input.runtime_running && since(PROTOCOL_GAP) {
            return true;
        }
        if input.disk_store {
            // Read from disk first; ask only about a store its files turned out not to list.
            return self.offline == Some(false)
                && (input.requested || self.last_protocol.is_none());
        }
        let Some(last) = self.last_protocol else {
            return true;
        };
        since(PROTOCOL_REVISIT)
            || (self.session_change.is_some_and(|at| at > last) && since(PROTOCOL_GAP))
            || (input.has_open && since(PROTOCOL_GAP))
            || (input.returned_at.is_some_and(|at| at > last) && since(PROTOCOL_ON_RETURN))
    }

    fn succeeded(&mut self, protocol: bool) {
        self.last_error = None;
        if protocol {
            self.retry_at = None;
            self.retry_delay = Duration::ZERO;
        }
    }

    /// Returns whether the message is new and worth logging.
    fn failed_with(&mut self, protocol: bool, message: &str, now: Instant) -> bool {
        if protocol {
            self.retry_delay = (self.retry_delay * 2).clamp(RETRY_FIRST, RETRY_MAX);
            self.retry_at = Some(now + self.retry_delay);
        }
        if self.last_error.as_deref() == Some(message) {
            return false;
        }
        self.last_error = Some(message.to_owned());
        true
    }
}

#[cfg(unix)]
struct DirectoryId {
    dev: u64,
    ino: u64,
    // Keeping the descriptor open on Unix prevents the filesystem from recycling the inode between
    // polls if the directory is deleted and recreated without blocking unlink.
    _pin: fs::File,
}

#[cfg(unix)]
impl PartialEq for DirectoryId {
    fn eq(&self, other: &Self) -> bool {
        self.dev == other.dev && self.ino == other.ino
    }
}

#[cfg(unix)]
impl Eq for DirectoryId {}

#[cfg(unix)]
fn directory_id(path: &Path) -> Option<DirectoryId> {
    use std::os::unix::fs::MetadataExt;

    let file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    meta.is_dir().then_some(DirectoryId {
        dev: meta.dev(),
        ino: meta.ino(),
        _pin: file,
    })
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DirectoryId {
    volume: u32,
    index: u64,
    created: u64,
}

#[cfg(windows)]
fn directory_id(path: &Path) -> Option<DirectoryId> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_FLAG_BACKUP_SEMANTICS,
    };

    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0).then_some(DirectoryId {
        volume: info.dwVolumeSerialNumber,
        index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        created: (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
            | u64::from(info.ftCreationTime.dwLowDateTime),
    })
}

fn refresh_watches(
    watcher: &mut impl Watcher,
    watched: &mut HashMap<PathBuf, DirectoryId>,
    paths: &[PathBuf],
    enabled: bool,
) -> bool {
    let mut changed = false;
    for path in paths {
        let current = if enabled { directory_id(path) } else { None };
        if watched.get(path) == current.as_ref() {
            continue;
        }
        if watched.remove(path).is_some() {
            let _ = watcher.unwatch(path);
            changed = true;
        }
        if let Some(id) = current {
            if watcher.watch(path, RecursiveMode::Recursive).is_ok() {
                watched.insert(path.clone(), id);
                changed = true;
            }
        }
    }
    changed
}

impl Core {
    pub(crate) async fn history_worker(self: Arc<Self>) {
        let mut workers = JoinSet::new();
        workers.spawn(self.clone().live_index_worker());
        let mut changed = self.registry_changed.subscribe();
        loop {
            let registry = self.registry();
            let mut jobs = JoinSet::new();
            for agent in registry.all().cloned() {
                let core = self.clone();
                let registry = registry.clone();
                jobs.spawn(async move { core.watch_agent(&registry, agent).await });
            }
            loop {
                tokio::select! {
                    _ = changed.changed() => break,
                    Some(job) = jobs.join_next(), if !jobs.is_empty() => {
                        if let Err(error) = job {
                            self.home.log(&format!("History worker stopped: {error}"));
                        }
                    }
                }
            }
            jobs.shutdown().await;
        }
    }

    async fn watch_agent(&self, registry: &Registry, agent: Arc<dyn Agent>) {
        let id = agent.id();
        let paths = registry.history_paths.get(id).cloned().unwrap_or_default();
        let disk_store = !paths.is_empty();
        let sessions = agent.session_watch();
        let mut watch_paths: Vec<_> = if id == "deepseek" {
            paths
                .iter()
                .flat_map(|root| [root.join("sessions"), root.join("storages")])
                .collect()
        } else {
            paths.clone()
        };
        watch_paths.extend(
            sessions
                .iter()
                .flat_map(|watch| watch.paths.iter().cloned()),
        );
        watch_paths.sort_unstable();
        watch_paths.dedup();
        let (wake, mut changed) = mpsc::channel(1);
        let agent_id = id.to_owned();
        let session_file = sessions.as_ref().map(|watch| watch.relevant);
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if event.is_err()
                    || event.is_ok_and(|event| {
                        !matches!(event.kind, EventKind::Access(_))
                            && event.paths.iter().any(|path| {
                                (disk_store && relevant(&agent_id, path))
                                    || session_file.is_some_and(|relevant| {
                                        file_name(path).is_some_and(|name| {
                                            !name.ends_with("-shm") && relevant(name)
                                        })
                                    })
                            })
                    })
                {
                    let _ = wake.try_send(());
                }
            })
            .ok();
        let mut watched = HashMap::new();
        let mut state = WatchState::default();
        let mut installed = agent.snapshot().is_none_or(|info| info.installed);
        let mut requested = true;
        loop {
            let enabled = self.check_agent_enabled(id).is_ok();
            let watch_disk = enabled || disk_store;
            if watcher.as_mut().is_some_and(|watcher| {
                refresh_watches(watcher, &mut watched, &watch_paths, watch_disk)
            }) && watch_disk
            {
                requested = true;
                if !disk_store {
                    state.session_change = Some(Instant::now());
                }
            }
            let epoch = self.history_epoch.load(Ordering::Acquire);
            let explicit = epoch != state.epoch;
            if explicit {
                state.epoch = epoch;
                state.failed.clear();
                installed = agent.snapshot().is_none_or(|info| info.installed);
            }
            if watch_disk {
                let presence = self.presence.snapshot(id);
                let input = WatchInput {
                    disk_store,
                    installed,
                    fully_watched: watcher.is_some() && watched.len() == watch_paths.len(),
                    requested,
                    explicit,
                    runtime_running: enabled && agent.runtime_running(),
                    visible: presence.visible,
                    returned_at: presence.returned_at,
                    has_open: presence.has_open,
                };
                match state.step(&input, Instant::now()) {
                    Step::Idle => {}
                    Step::Drain { protocol } => {
                        self.drain_watched(registry, &agent, &mut state, protocol && enabled)
                            .await;
                    }
                    Step::Scan { protocol } => {
                        self.scan_watched(registry, &agent, &mut state, protocol && enabled)
                            .await;
                    }
                }
            }
            requested = false;
            let interval = if state.queue.is_empty() {
                Duration::from_secs(3)
            } else {
                Duration::from_millis(250)
            };
            tokio::select! {
                _ = time::sleep(interval) => {},
                _ = self.history_requested.notified() => {},
                Some(()) = changed.recv() => {
                    time::sleep(Duration::from_millis(350)).await;
                    while changed.try_recv().is_ok() {}
                    requested = true;
                    if !disk_store {
                        state.session_change = Some(Instant::now());
                    }
                },
            }
        }
    }

    async fn scan_watched(
        &self,
        registry: &Registry,
        agent: &Arc<dyn Agent>,
        state: &mut WatchState,
        protocol: bool,
    ) {
        let id = agent.id();
        let started = Instant::now();
        state.last_scan = Some(started);
        if protocol {
            state.last_protocol = Some(started);
        }
        let result = match self.scan(registry, agent, protocol, &state.failed).await {
            Ok(mut synced) => {
                let result = self
                    .drain(registry, agent, &mut synced, Some(Duration::from_secs(3)))
                    .await;
                state.queue = std::mem::take(&mut synced.queue);
                state.queue_protocol = protocol;
                state.scanned = synced.scanned;
                state.total = synced.total;
                state.offline = synced.offline.or(state.offline);
                state.failed.extend(synced.failures.drain(..));
                if (synced.indexed > 0 && state.queue.is_empty()) || synced.failed > 0 {
                    self.home.log(&format!(
                        "History {id}: {} sessions, {} transcripts indexed, {} failed ({:.2?})",
                        synced.total,
                        synced.indexed,
                        synced.failed,
                        started.elapsed()
                    ));
                }
                result.and(synced.protocol_error.map_or(Ok(()), Err))
            }
            Err(error) => Err(error),
        };
        match result {
            Ok(()) => state.succeeded(protocol),
            Err(error) => {
                let message = format!("History refresh for {id}: {error}");
                if state.failed_with(protocol, &message, Instant::now()) {
                    self.home.log(&message);
                }
            }
        }
    }

    async fn drain_watched(
        &self,
        registry: &Registry,
        agent: &Arc<dyn Agent>,
        state: &mut WatchState,
        protocol: bool,
    ) {
        let mut synced = Synced {
            total: state.total,
            scanned: state.scanned,
            queue: std::mem::take(&mut state.queue),
            protocol,
            ..Synced::default()
        };
        let started = Instant::now();
        let result = self
            .drain(registry, agent, &mut synced, Some(Duration::from_secs(3)))
            .await;
        state.queue = std::mem::take(&mut synced.queue);
        state.scanned = synced.scanned;
        state.failed.extend(synced.failures.drain(..));
        if state.queue.is_empty() && (synced.indexed > 0 || synced.failed > 0) {
            self.home.log(&format!(
                "History {}: {} sessions, {} transcripts indexed, {} failed ({:.2?})",
                agent.id(),
                synced.total,
                synced.indexed,
                synced.failed,
                started.elapsed()
            ));
        }
        if let Err(error) = result {
            let message = format!("History refresh for {}: {error}", agent.id());
            if state.failed_with(false, &message, Instant::now()) {
                self.home.log(&message);
            }
        }
    }

    pub async fn refresh_history(self: &Arc<Self>) {
        let mut jobs = JoinSet::new();
        let registry = self.registry();
        for agent in registry.all() {
            let core = self.clone();
            let agent = Arc::clone(agent);
            let registry = registry.clone();
            jobs.spawn(async move { core.sync_agent(&registry, &agent).await });
        }
        while jobs.join_next().await.is_some() {}
        self.log_native_drift();
    }

    async fn sync_agent(&self, registry: &Registry, agent: &Arc<dyn Agent>) {
        let enabled = self.check_agent_enabled(agent.id()).is_ok();
        let started = Instant::now();
        let result = match self.scan(registry, agent, enabled, &HashMap::new()).await {
            Ok(mut synced) => self
                .drain(registry, agent, &mut synced, None)
                .await
                .map(|()| synced),
            Err(error) => Err(error),
        };
        match result {
            Ok(synced) => {
                if synced.indexed > 0 || synced.failed > 0 {
                    self.home.log(&format!(
                        "History {}: {} sessions, {} transcripts indexed, {} failed ({:.2?})",
                        agent.id(),
                        synced.total,
                        synced.indexed,
                        synced.failed,
                        started.elapsed()
                    ));
                }
            }
            Err(error) => self
                .home
                .log(&format!("History refresh for {}: {error}", agent.id())),
        }
    }

    /// Lists one agent's sessions, updates changed summaries and returns the transcripts that need
    /// indexing, open threads first. `protocol` allows asking the agent itself.
    async fn scan(
        &self,
        registry: &Registry,
        agent: &Arc<dyn Agent>,
        protocol: bool,
        failed_before: &HashMap<String, String>,
    ) -> Result<Synced> {
        let id = agent.id();
        let change_gen = self.session_change_gen.load(Ordering::Acquire);
        let store = self.store.clone();
        let agent_id = id.to_owned();
        let stored = blocking(move || store.marks(&agent_id)).await?;
        let mut known: HashMap<_, _> = stored
            .into_iter()
            .map(|(id, mark, indexed)| (id, (mark, indexed)))
            .collect();
        let paths = registry.history_paths.get(id).cloned().unwrap_or_default();
        let roots = paths.clone();
        let agent_id = id.to_owned();
        let inventory = blocking(move || native::inventory(&agent_id, &roots)).await?;
        for error in &inventory.errors {
            self.home.log(&format!("History {id}: {error}"));
        }
        let disk_complete = inventory.errors.is_empty();
        let mut protocol_error = None;
        let mut offline = (inventory.authoritative || !inventory.files.is_empty()).then_some(true);
        let (list, authoritative) = if inventory.authoritative {
            (Vec::new(), disk_complete)
        } else if !protocol {
            let page = agent.list_without_runtime().await?;
            offline = Some(offline.is_some() || page.is_some());
            page.map_or_else(
                || (Vec::new(), false),
                |page| {
                    let complete = id == "antigravity"
                        && inventory.antigravity_disk_scanned
                        && disk_complete
                        && !page.incomplete
                        && page.next_cursor.is_none();
                    (page.sessions, complete)
                },
            )
        } else {
            let result = {
                let _guard = registry.enter(id, false).await?;
                time::timeout(Duration::from_secs(30), list(agent)).await
            };
            match result {
                Ok(Ok((list, complete))) => (
                    list,
                    complete
                        && disk_complete
                        && if traits(id).reports_disk_scan {
                            inventory.antigravity_disk_scanned
                        } else {
                            inventory.files.is_empty() && !traits(id).partial_session_list
                        },
                ),
                Ok(Err(error)) => {
                    if error.code == ErrorCode::AuthRequired {
                        self.set_agent_auth(id, lunee_proto::AuthState::Required)
                            .await;
                    }
                    if inventory.files.is_empty() && !traits(id).tolerates_history_errors {
                        return Err(error);
                    }
                    protocol_error = Some(error);
                    (Vec::new(), false)
                }
                Err(error)
                    if inventory.files.is_empty() && !traits(id).tolerates_history_errors =>
                {
                    return Err(internal(error));
                }
                Err(error) => {
                    protocol_error = Some(internal(error));
                    (Vec::new(), false)
                }
            }
        };
        let deleted: HashSet<String> = self.home.read_state(|state| {
            state
                .threads
                .iter()
                .filter(|(_, overlay)| overlay.deleted)
                .map(|(id, _)| id.clone())
                .collect()
        });
        let mut entries = HashMap::new();
        for record in list {
            let thread_id = format!("{id}:{}", record.native_id);
            if deleted.contains(&thread_id) {
                continue;
            }
            if id == "deepseek"
                && record.title == record.native_id
                && !inventory.files.contains_key(&record.native_id)
                && self
                    .store
                    .get(&thread_id)?
                    .is_some_and(|saved| saved.title != saved.native_id)
            {
                continue;
            }
            let mark = record_mark(&record);
            insert(&mut entries, id, record, false, mark);
        }
        let total = entries.len()
            + inventory
                .files
                .keys()
                .filter(|native| !entries.contains_key(&format!("{id}:{native}")))
                .count();
        let mut synced = Synced {
            total,
            protocol,
            protocol_error,
            offline,
            ..Synced::default()
        };
        let mut changes = Changes::default();
        let mut retag = Vec::new();
        for (native_id, file) in inventory.files {
            let thread_id = format!("{id}:{native_id}");
            if deleted.contains(&thread_id) {
                continue;
            }
            let fallback = if id == "deepseek" {
                let fallback = entries.remove(&thread_id);
                if known
                    .get(&thread_id)
                    .and_then(|(mark, _)| mark.as_deref())
                    .is_some_and(|mark| {
                        mark.strip_prefix("unreadable:").is_some_and(|mark| {
                            mark == file.mark
                                || mark.strip_suffix("|lunee") == Some(file.mark.as_str())
                        })
                    })
                {
                    synced.scanned += 1;
                    continue;
                }
                if self
                    .sessions
                    .get(&thread_id)
                    .is_some_and(|thread| thread.is_live())
                {
                    synced.scanned += 1;
                    continue;
                }
                fallback
            } else {
                None
            };
            if id == "antigravity" && !entries.contains_key(&thread_id) {
                known.remove(&thread_id);
            }
            if let Some(entry) = entries.get_mut(&thread_id) {
                entry.thread.internal |= file.record.as_ref().is_some_and(|record| {
                    record.internal && record.origin.as_deref() != Some("history projection")
                });
                entry.mark.push_str(&file.mark);
                entry.content = Some(file.mark);
            } else if let Some(record) = file.record {
                insert(&mut entries, id, record, file.archived, file.mark);
            } else if known.get(&thread_id).is_some_and(|(mark, _)| {
                mark.as_deref().is_some_and(|mark| {
                    mark == file.mark || mark.strip_suffix("|lunee") == Some(file.mark.as_str())
                })
            }) {
                let (_, indexed) = known.remove(&thread_id).unwrap_or_default();
                let content = file.mark;
                match indexed {
                    Some(indexed) if indexed == content => synced.scanned += 1,
                    Some(indexed) if legacy_index_matches(&indexed, &content) => {
                        retag.push((thread_id, content));
                        synced.scanned += 1;
                    }
                    _ if failed_before.get(&thread_id) == Some(&content) => synced.scanned += 1,
                    _ => {
                        if let Some(thread) = self.store.get(&thread_id)? {
                            synced.queue.push((thread, content));
                        }
                    }
                }
            } else if !file.paths.is_empty() {
                let source = id.to_owned();
                let mark = file.mark;
                let paths = file.paths;
                match blocking(move || native::file_record(&source, &paths, native_id)).await {
                    Ok(Some(record)) => insert(&mut entries, id, record, file.archived, mark),
                    Ok(None) => {}
                    Err(error) if traits(id).tolerates_history_errors => {
                        synced.failed += 1;
                        if synced.failed <= 3 {
                            self.home
                                .log(&format!("Reading {thread_id} metadata: {error}"));
                        }
                        let failed_mark = format!("unreadable:{mark}");
                        if let Some(thread) = self.store.get(&thread_id)? {
                            entries.insert(
                                thread_id,
                                Entry {
                                    thread,
                                    hint: None,
                                    mark: failed_mark,
                                    content: None,
                                },
                            );
                        } else if let Some(mut fallback) = fallback {
                            fallback.mark = failed_mark;
                            fallback.content = None;
                            entries.insert(thread_id, fallback);
                        }
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        let mut tab_groups_changed = false;
        if !entries.is_empty() && !known.is_empty() {
            let mut old_by_key: HashMap<(String, String), Vec<(String, ThreadSummary)>> =
                HashMap::new();
            for old_id in known.keys() {
                if entries.contains_key(old_id)
                    || deleted.contains(old_id)
                    || !self.created_here(old_id)
                {
                    continue;
                }
                let Some(old_summary) = self.store.get(old_id)? else {
                    continue;
                };
                let Some(key) = alias_match_key(
                    old_summary.cwd.as_deref(),
                    &old_summary.title,
                    &old_summary.native_id,
                ) else {
                    continue;
                };
                old_by_key
                    .entry(key)
                    .or_default()
                    .push((old_id.clone(), old_summary));
            }
            if !old_by_key.is_empty() {
                let mut new_by_key: HashMap<(String, String), Vec<String>> = HashMap::new();
                for (new_id, entry) in &entries {
                    if self.created_here(new_id) {
                        continue;
                    }
                    let Some(key) = alias_match_key(
                        entry.thread.cwd.as_deref(),
                        &entry.thread.title,
                        &entry.thread.native_id,
                    ) else {
                        continue;
                    };
                    if old_by_key.contains_key(&key) {
                        new_by_key.entry(key).or_default().push(new_id.clone());
                    }
                }
                let mut to_rekey = Vec::new();
                let mut suppress = Vec::new();
                for (key, mut olds) in old_by_key {
                    let Some(mut news) = new_by_key.remove(&key) else {
                        continue;
                    };
                    if olds.len() != 1 || news.len() != 1 {
                        continue;
                    }
                    let (old_id, old_summary) = olds.pop().unwrap();
                    let new_id = news.pop().unwrap();
                    if self.sessions.get(&old_id).is_some() {
                        suppress.push(new_id);
                    } else if authoritative {
                        to_rekey.push((old_id, old_summary, new_id));
                    }
                }
                for dup_id in suppress {
                    entries.remove(&dup_id);
                }
                if !to_rekey.is_empty() {
                    let _edit_guard = self.history_edits.read().await;
                    if self.session_change_gen.load(Ordering::Acquire) != change_gen {
                        self.request_history_refresh();
                        return Ok(Synced::default());
                    }
                    for (old_id, old_summary, new_id) in to_rekey {
                        if self.sessions.get(&old_id).is_some() {
                            entries.remove(&new_id);
                            continue;
                        }
                        tab_groups_changed |= self.home.rekey_thread(&old_id, &new_id)?;
                        if let Err(error) = self.store.move_turn_runs(&old_id, &new_id) {
                            self.home.log(&format!(
                                "Could not move remembered turn runs {old_id} -> {new_id}: {error}"
                            ));
                        }
                        if let Some(entry) = entries.get_mut(&new_id) {
                            if entry.thread.created_at.is_none() {
                                entry.thread.created_at = old_summary.created_at;
                            }
                            if entry.thread.updated_at == 0 {
                                entry.thread.updated_at = old_summary.updated_at;
                            }
                            if entry.thread.model.is_none() {
                                entry.thread.model = old_summary.model;
                            }
                        }
                        self.home.log(&format!("Reconciled {old_id} -> {new_id}"));
                    }
                }
            }
        }
        let mut entries: Vec<_> = entries.into_values().collect();
        entries.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.thread.updated_at));
        for mut entry in entries {
            let content = entry.content.take().unwrap_or_else(|| entry.mark.clone());
            if self.created_here(&entry.thread.id) {
                entry.thread.source = lunee_proto::ThreadSource::Lunee;
                entry.thread.internal = false;
                entry.mark.push_str("|lunee");
            }
            let previous = known.remove(&entry.thread.id).unwrap_or_default();
            if previous.0.as_ref() != Some(&entry.mark) {
                if entry.thread.title.trim().is_empty() {
                    entry.thread.title = self
                        .store
                        .get(&entry.thread.id)?
                        .map(|known| known.title)
                        .filter(|title| {
                            !title.trim().is_empty() && *title != entry.thread.native_id
                        })
                        .unwrap_or_else(|| UNTITLED.into());
                }
                let _edit_guard = self.history_edits.read().await;
                if self.session_change_gen.load(Ordering::Acquire) != change_gen {
                    self.request_history_refresh();
                    return Ok(Synced::default());
                }
                let actor = if id == "claude" {
                    self.sessions.get(&entry.thread.id)
                } else {
                    None
                };
                let mark = entry.mark.clone();
                let hint = entry.hint.or_else(|| self.delegated_by(&entry.thread.id));
                let thread = entry.thread.clone();
                let updated = if let Some(actor) = actor {
                    blocking(move || actor.mark_claude_history(&thread, hint.as_deref(), &mark))
                        .await?
                } else {
                    let title = self.overlay(thread.clone()).title;
                    let store = self.store.clone();
                    blocking(move || store.mark(&thread, hint.as_deref(), &mark, &title)).await?
                };
                drop(_edit_guard);
                changes.upserted.extend(updated.upserted);
                if changes.upserted.len() >= 32 && id != "deepseek" {
                    self.publish_history(std::mem::take(&mut changes));
                }
            }
            // Custom ACP servers can retire a running session on replay/close, even
            // when session/list and the live connection use different identifiers.
            if !agent.background_replay() || entry.mark.starts_with("unreadable:") {
                synced.scanned += 1;
                continue;
            }
            match previous.1 {
                Some(indexed) if indexed == content => synced.scanned += 1,
                Some(indexed) if legacy_index_matches(&indexed, &content) => {
                    retag.push((entry.thread.id.clone(), content));
                    synced.scanned += 1;
                }
                _ if failed_before.get(&entry.thread.id) == Some(&content) => synced.scanned += 1,
                _ => synced.queue.push((entry.thread, content)),
            }
        }
        if !retag.is_empty() {
            let store = self.store.clone();
            blocking(move || store.retag_indexed(&retag)).await?;
        }
        if authoritative && !known.is_empty() {
            let store = self.store.clone();
            let removed: Vec<_> = known
                .into_keys()
                .filter(|id| self.sessions.get(id).is_none())
                .collect();
            if !removed.is_empty() {
                let _edit_guard = self.history_edits.read().await;
                if self.session_change_gen.load(Ordering::Acquire) != change_gen {
                    self.request_history_refresh();
                    return Ok(Synced::default());
                }
                let removed = blocking(move || store.remove(removed)).await?;
                drop(_edit_guard);
                changes.upserted.extend(removed.upserted);
                changes.removed.extend(removed.removed);
            }
        }
        #[cfg(feature = "acp")]
        if let Some(root) = paths.first().filter(|_| id == "deepseek").cloned() {
            let store = self.store.clone();
            let _edit_guard = self.history_edits.read().await;
            if self.session_change_gen.load(Ordering::Acquire) != change_gen {
                self.request_history_refresh();
                return Ok(Synced::default());
            }
            let archive_changes = blocking(move || {
                native::deepseek::archives(&root).map_or_else(
                    || Ok(Vec::new()),
                    |archived| store.sync_deepseek_archive(&archived),
                )
            })
            .await?;
            drop(_edit_guard);
            let changed_ids: HashSet<_> = archive_changes
                .iter()
                .map(|summary| summary.id.as_str())
                .collect();
            changes
                .upserted
                .retain(|summary| !changed_ids.contains(summary.id.as_str()));
            changes.upserted.extend(archive_changes);
        }
        self.publish_history(changes);
        if tab_groups_changed {
            self.publish(ServerEvent::AppResync {});
        }
        synced.queue.sort_unstable_by_key(|(thread, _)| {
            (
                self.sessions.get(&thread.id).is_none(),
                std::cmp::Reverse(thread.updated_at),
            )
        });
        Ok(synced)
    }

    /// Indexes queued transcripts until `budget` runs out; the rest stays in `synced.queue`.
    async fn drain(
        &self,
        registry: &Registry,
        agent: &Arc<dyn Agent>,
        synced: &mut Synced,
        budget: Option<Duration>,
    ) -> Result<()> {
        let id = agent.id();
        if synced.queue.is_empty() {
            self.progress(id, synced.total, synced.total, true);
            return Ok(());
        }
        self.progress(id, synced.scanned, synced.total, false);
        let started = Instant::now();
        let queue = std::mem::take(&mut synced.queue);
        let mut queue = queue.into_iter();
        let mut first = true;
        while let Some((thread, mark)) = queue.next() {
            if !first && budget.is_some_and(|budget| started.elapsed() >= budget) {
                synced.queue.push((thread, mark));
                synced.queue.extend(queue);
                self.progress(id, synced.scanned, synced.total, false);
                return Ok(());
            }
            first = false;
            let change_gen = self.session_change_gen.load(Ordering::Acquire);
            let _history_guard = if agent.history_edit_capabilities().rollback_conversation {
                Some(self.history_edits.read().await)
            } else {
                None
            };
            if self
                .sessions
                .get(&thread.id)
                .is_some_and(|thread| thread.is_live() || thread.history_reload_needed())
            {
                synced.scanned += 1;
                continue;
            }
            let read = {
                let _guard = if synced.protocol {
                    Some(registry.enter(id, false).await?)
                } else {
                    None
                };
                time::timeout(
                    Duration::from_secs(30),
                    self.read_for_index(agent, &thread, synced.protocol),
                )
                .await
            };
            match read {
                Ok(Ok(Some(transcript))) => {
                    let _index_guard = if _history_guard.is_none() {
                        Some(self.history_edits.read().await)
                    } else {
                        None
                    };
                    if self.session_change_gen.load(Ordering::Acquire) != change_gen {
                        self.request_history_refresh();
                        synced.scanned += 1;
                        continue;
                    }
                    let Some(saved) = self.store.get(&thread.id)? else {
                        synced.scanned += 1;
                        continue;
                    };
                    let title = self.overlay(saved.clone()).title;
                    let store = self.store.clone();
                    let (changes, transcript) = blocking(move || {
                        let projection = Projection::from_history(&saved, &transcript.items);
                        let changes = store.index(&saved, Some(&mark), &projection, &title)?;
                        Ok((changes, transcript))
                    })
                    .await?;
                    drop(_index_guard);
                    self.publish_history(changes);
                    if let Some(actor) = self.sessions.get(&thread.id) {
                        actor.refresh_history(
                            self.store.get(&thread.id)?.unwrap_or(thread),
                            transcript,
                        );
                    }
                    synced.indexed += 1;
                }
                Ok(Ok(None)) => {}
                Ok(Err(error)) if id == "devin" && error.code == ErrorCode::AuthRequired => {
                    self.set_agent_auth(id, lunee_proto::AuthState::Required)
                        .await;
                    break;
                }
                Ok(Err(error)) => {
                    synced.failed += 1;
                    if synced.failed <= 3 {
                        self.home.log(&format!(
                            "Indexing {} failed ({:?}): {error}",
                            thread.id, error.code
                        ));
                    }
                    synced.failures.push((thread.id.clone(), mark));
                }
                Err(_) => {
                    synced.failed += 1;
                    synced.failures.push((thread.id.clone(), mark));
                }
            }
            synced.scanned += 1;
            if synced.scanned.is_multiple_of(16) {
                self.progress(id, synced.scanned, synced.total, false);
            }
            tokio::task::yield_now().await;
        }
        self.progress(id, synced.total, synced.total, true);
        Ok(())
    }

    async fn read_for_index(
        &self,
        agent: &Arc<dyn Agent>,
        summary: &ThreadSummary,
        allow_protocol: bool,
    ) -> Result<Option<Transcript>> {
        #[cfg(feature = "acp")]
        if agent.id() == "deepseek" {
            let snapshot = self.read_deepseek_store(summary).await;
            if matches!(snapshot, Ok(Some(_))) || !allow_protocol {
                return snapshot;
            }
            return match self.read_authoritative_history_items(agent, summary).await {
                Ok(transcript) => Ok(Some(transcript)),
                Err(error) if error.code == ErrorCode::NotResumable => snapshot,
                Err(error) => Err(error),
            };
        }
        if agent.id() == "devin" && agent.process_auth() != Some(lunee_proto::AuthState::Ok) {
            return agent.read_without_runtime(&summary.native_id).await;
        }
        if allow_protocol || agent.id() == "claude" {
            return self.read_history_items(agent, summary).await.map(Some);
        }
        if self.history_rolled_back(summary) {
            return Ok(None);
        }
        #[cfg(feature = "codex")]
        if agent.id() == "codex" {
            if summary
                .origin
                .as_deref()
                .is_some_and(|origin| origin.starts_with("Codex desktop catalog ("))
            {
                return Ok(Some(Transcript::default()));
            }
            return self.read_codex_store(&summary.native_id).await;
        }
        agent.read_without_runtime(&summary.native_id).await
    }

    #[cfg(feature = "acp")]
    async fn read_deepseek_store(&self, summary: &ThreadSummary) -> Result<Option<Transcript>> {
        if summary.agent_id != "deepseek" {
            return Ok(None);
        }
        let Some(root) = self
            .registry()
            .history_paths
            .get("deepseek")
            .and_then(|paths| paths.first())
            .cloned()
        else {
            return Ok(None);
        };
        let id = summary.native_id.clone();
        let cwd = summary.cwd.clone();
        blocking(move || native::deepseek::read(&root, &id, cwd.as_deref().map(Path::new))).await
    }

    #[cfg(feature = "codex")]
    async fn read_codex_store(&self, native_id: &str) -> Result<Option<Transcript>> {
        let Some(root) = self
            .registry()
            .history_paths
            .get("codex")
            .and_then(|roots| roots.first())
            .cloned()
        else {
            return Ok(None);
        };
        let id = native_id.to_owned();
        blocking(move || native::codex_fallback(&root, &id)).await
    }

    pub(crate) async fn read_history_items(
        &self,
        agent: &Arc<dyn Agent>,
        summary: &ThreadSummary,
    ) -> Result<Transcript> {
        let read = async {
            if self.history_rolled_back(summary) {
                return self.read_authoritative_history_items(agent, summary).await;
            }
            #[cfg(feature = "acp")]
            match self.read_deepseek_store(summary).await {
                Ok(Some(transcript)) => return Ok(transcript),
                Ok(None) => {}
                Err(error) => self
                    .home
                    .log(&format!("Reading {} history: {error}", summary.id)),
            }
            if agent.id() == "codex"
                && summary
                    .origin
                    .as_deref()
                    .is_some_and(|origin| origin.starts_with("Codex desktop catalog ("))
            {
                return Ok(Transcript::default());
            }
            #[cfg(feature = "codex")]
            let local = if agent.id() == "codex" && !summary.live {
                match self.read_codex_store(&summary.native_id).await {
                    Ok(Some(transcript)) => return Ok(transcript),
                    result => result,
                }
            } else {
                Ok(None)
            };
            let result = self.read_authoritative_history_items(agent, summary).await;
            #[cfg(feature = "codex")]
            if agent.id() == "codex"
                && result
                    .as_ref()
                    .map_or(true, |transcript| transcript.items.is_empty())
            {
                let local = if summary.live {
                    self.read_codex_store(&summary.native_id).await
                } else {
                    local
                };
                if let Some(transcript) = local? {
                    return Ok(transcript);
                }
            }
            result
        };
        let mut transcript = read.await?;
        self.fill_remembered_turn_runs(&summary.id, &mut transcript.items);
        Ok(transcript)
    }

    /// Fills model and effort Lunee remembered for turns the agent's own history leaves blank.
    /// Each turn takes the nearest end time within 30 seconds, each remembered record once.
    fn fill_remembered_turn_runs(&self, thread_id: &str, items: &mut [ItemDraft]) {
        let needs = |item: &ItemDraft| matches!(&item.kind, ItemKind::TurnEnd { run, .. } if run.model.is_none() || run.effort.is_none());
        if !items.iter().any(needs) {
            return;
        }
        let records = match self.store.turn_runs(thread_id) {
            Ok(records) => records,
            Err(error) => {
                self.home.log(&format!(
                    "Could not read remembered turn runs of {thread_id}: {error}"
                ));
                return;
            }
        };
        let mut used = vec![false; records.len()];
        for item in items.iter_mut() {
            let Some(ts) = item.ts else {
                continue;
            };
            let ItemKind::TurnEnd { run, .. } = &mut item.kind else {
                continue;
            };
            let mut best: Option<(usize, i64)> = None;
            for (index, (ended_at, _)) in records.iter().enumerate() {
                if used[index] {
                    continue;
                }
                let diff = (ended_at - ts).abs();
                if diff <= 30_000 && best.is_none_or(|(_, best_diff)| diff < best_diff) {
                    best = Some((index, diff));
                }
            }
            if let Some((index, _)) = best {
                used[index] = true;
                run.fill(&records[index].1);
            }
        }
    }

    /// The history a thread shows when it is opened. An agent that cannot replay past messages
    /// gets a notice instead of an error; the index keeps what it already holds for the thread.
    /// When a known thread is missing from the agent (`NotFound`), it opens read-only with a
    /// notice and reports `became_read_only = true`.
    pub(crate) async fn read_history_for_view(
        &self,
        agent: &Arc<dyn Agent>,
        summary: &ThreadSummary,
        known: bool,
    ) -> Result<(Transcript, bool)> {
        match self.read_history_items(agent, summary).await {
            Err(error) if error.code == ErrorCode::NotResumable => {
                let name = agent
                    .snapshot()
                    .map_or_else(|| summary.agent_id.clone(), |info| info.name);
                Ok((history_unavailable(&name, summary.resumable), false))
            }
            Err(error) if known && error.code == ErrorCode::NotFound => {
                let name = agent
                    .snapshot()
                    .map_or_else(|| summary.agent_id.clone(), |info| info.name);
                Ok((history_unavailable(&name, false), true))
            }
            result => result.map(|transcript| (transcript, false)),
        }
    }

    fn history_rolled_back(&self, summary: &ThreadSummary) -> bool {
        self.home.read_state(|state| {
            state
                .threads
                .get(&summary.id)
                .is_some_and(|overlay| overlay.history_rolled_back)
        })
    }

    pub(crate) async fn read_authoritative_history_items(
        &self,
        agent: &Arc<dyn Agent>,
        summary: &ThreadSummary,
    ) -> Result<Transcript> {
        let read = agent.read(&summary.native_id, summary.cwd.as_deref().map(Path::new));
        if agent.id() == "codex" {
            time::timeout(Duration::from_secs(8), read)
                .await
                .map_err(internal)
                .and_then(std::convert::identity)
        } else {
            read.await
        }
    }

    async fn live_index_worker(self: Arc<Self>) {
        let mut interval = time::interval(Duration::from_millis(500));
        interval.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            for actor in self.sessions.snapshot() {
                let _history_guard = self.history_edits.read().await;
                let store = self.store.clone();
                let core = self.clone();
                match blocking(move || {
                    let Some((thread, projection, part)) = actor.take_projection() else {
                        return Ok(Changes::default());
                    };
                    let title = core.overlay(thread.clone()).title;
                    match part {
                        Some(part) => store.index_part(&thread, &part, &projection, &title),
                        None => store.index(&thread, None, &projection, &title),
                    }
                })
                .await
                {
                    Ok(changes) => self.publish_history(changes),
                    Err(error) => self.home.log(&format!("Indexing live history: {error}")),
                }
            }
            if self
                .project_refresh_requested
                .swap(false, std::sync::atomic::Ordering::AcqRel)
            {
                self.publish_projects();
            }
        }
    }

    fn progress(&self, id: &str, scanned: usize, total: usize, done: bool) {
        self.publish(ServerEvent::IndexProgress {
            agent_id: id.into(),
            scanned: scanned.try_into().unwrap_or(u32::MAX),
            total: total.try_into().unwrap_or(u32::MAX),
            done,
        });
    }

    pub(crate) fn publish_history(&self, changes: Changes) {
        if changes.upserted.is_empty() && changes.removed.is_empty() {
            return;
        }
        let mut upserted = Vec::new();
        let mut open_actors = Vec::new();
        let mut projects = !changes.removed.is_empty();
        let deleted: HashSet<String> = self.home.read_state(|state| {
            state
                .threads
                .iter()
                .filter(|(_, overlay)| overlay.deleted)
                .map(|(id, _)| id.clone())
                .collect()
        });
        for summary in changes.upserted {
            if deleted.contains(&summary.id) {
                continue;
            }
            if let Some(actor) = self.sessions.get(&summary.id) {
                open_actors.push(actor);
            }
            projects |= summary.cwd.is_some();
            upserted.push(self.overlay_with_live(summary));
        }
        let mut upserted = upserted.into_iter();
        loop {
            let threads: Vec<_> = upserted.by_ref().take(32).collect();
            if threads.is_empty() {
                break;
            }
            self.publish(ServerEvent::ThreadsUpserted { threads });
        }
        for actor in open_actors {
            actor.refresh_listing();
        }
        if !changes.removed.is_empty() {
            if let Err(error) = self.home.forget_threads(&changes.removed) {
                self.home
                    .log(&format!("Could not forget removed sessions: {error}"));
            }
            self.publish(ServerEvent::ThreadsRemoved {
                thread_ids: changes.removed,
            });
        }
        if projects {
            self.project_refresh_requested
                .store(true, std::sync::atomic::Ordering::Release);
        }
    }
}

fn alias_match_key(cwd: Option<&str>, title: &str, native_id: &str) -> Option<(String, String)> {
    let cwd = cwd?.trim();
    let cwd = if cwd.len() > 1 {
        cwd.trim_end_matches(['/', '\\'])
    } else {
        cwd
    };
    let title = title.trim();
    if cwd.is_empty() || title.is_empty() || title == UNTITLED || title == native_id {
        return None;
    }
    Some((cwd.to_owned(), title.to_owned()))
}

async fn list(agent: &Arc<dyn Agent>) -> Result<(Vec<SessionRecord>, bool)> {
    let mut records = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = None;
    let mut complete = true;
    loop {
        let page = agent.list(cursor).await?;
        complete &= !page.incomplete;
        records.extend(
            page.sessions
                .into_iter()
                .filter(|record| !record.native_id.is_empty()),
        );
        let Some(next) = page.next_cursor else {
            return Ok((records, complete));
        };
        if !seen.insert(next.clone()) {
            return Err(internal("Agent returned a repeated history cursor"));
        }
        cursor = Some(next);
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work).await.map_err(internal)?
}

fn insert(
    entries: &mut HashMap<String, Entry>,
    id: &str,
    record: SessionRecord,
    archived: bool,
    mark: String,
) {
    let hint = record.parent_native_id.as_ref().map(|parent| {
        if parent.contains(':') {
            parent.clone()
        } else {
            format!("{id}:{parent}")
        }
    });
    let mut thread = summary(id, record);
    thread.archived = archived;
    entries.insert(
        thread.id.clone(),
        Entry {
            thread,
            hint,
            mark,
            content: None,
        },
    );
}

/// The ID of the notice a thread shows when its agent cannot replay past messages to Lunee.
pub(crate) const HISTORY_UNAVAILABLE: &str = "history-unavailable";

/// What a thread shows when its agent cannot replay past messages to Lunee.
fn history_unavailable(agent: &str, resumable: bool) -> Transcript {
    let text = if resumable {
        format!("{agent} does not share past messages with other apps. You can still continue this chat.")
    } else {
        format!("{agent} does not share past messages with other apps.")
    };
    let mut transcript = Transcript::default();
    transcript.items.push(ItemDraft {
        id: HISTORY_UNAVAILABLE.into(),
        ts: None,
        turn_id: None,
        kind: ItemKind::Notice {
            level: NoticeLevel::Warning,
            text,
            detail: None,
        },
    });
    transcript
}
fn legacy_index_matches(indexed: &str, content: &str) -> bool {
    if content.is_empty() {
        return false;
    }
    let mark = indexed.strip_suffix("|lunee").unwrap_or(indexed);
    let Some(metadata) = mark.strip_suffix(content) else {
        return false;
    };
    metadata.is_empty()
        || (metadata.starts_with('[')
            && serde_json::from_str::<Vec<serde_json::Value>>(metadata).is_ok())
}

fn record_mark(record: &SessionRecord) -> String {
    let value = serde_json::json!([
        record.updated_at,
        record.created_at,
        record.title,
        record.source,
        record.origin,
        record.cwd,
        record.resumable,
        record.parent_native_id,
        record.model,
        record.preview,
        record.internal
    ]);
    value.to_string()
}

fn file_name(path: &Path) -> Option<&str> {
    path.file_name().and_then(|name| name.to_str())
}

fn relevant(id: &str, path: &Path) -> bool {
    let name = file_name(path).unwrap_or_default();
    if name.ends_with("-shm") {
        return false;
    }
    match id {
        "claude" => {
            name.ends_with(".jsonl") || name.ends_with(".meta.json") || path.extension().is_none()
        }
        "codex" => {
            name.starts_with("state_")
                || name.starts_with("thread_history_")
                || name.starts_with("rollout-")
                || name.starts_with("codex.db")
                || name.starts_with("codex-dev.db")
        }
        "deepseek" => {
            name == "workspace.json" || name.ends_with(".jsonl") || name.ends_with(".jsonl.zstd")
        }
        "antigravity" => {
            name.ends_with(".db") || name.ends_with(".db-wal") || name.ends_with(".jsonl")
        }
        _ => true,
    }
}

fn file_mark(path: &Path) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(format!(":{}:{}", modified.as_nanos(), metadata.len()))
}

fn modified_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or_else(now, |time| time.as_millis() as i64)
}

#[cfg(test)]
mod tests;
