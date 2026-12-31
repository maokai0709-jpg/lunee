use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant},
};

use lunee_agent_api::{
    AgentError, ItemDraft, Result, SendGate, Session, SessionEvent, StartRequest, Transcript,
};
use lunee_proto::{rpc::*, *};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

use crate::{
    agent_traits::traits, bad_request, collapsed, internal, links::Projection, not_found, now,
    page_limit, service::CachedOptions, Core,
};

mod core;
mod handoff;
mod markdown;
mod timeline;
use handoff::build_handoff_summary;
use markdown::searchable_markdown;
use timeline::{answer_text, collapse_items, estimated_item_bytes, page_item_bytes};

const AUTO_DENY_AFTER: Duration = Duration::from_secs(120);
const DORMANT_THREADS: usize = 64;
const RETAINED_EVENTS: usize = 256;
const RETAINED_SENDS: usize = 256;
const RETAINED_SIDE_ANSWERS: usize = 20;
const SIDE_ANSWER_BYTES: usize = 256 * 1024;
/// Soft uncompressed JSON byte cap for one page of timeline items (`threads.open` / `threads.items`).
/// At least one item is always returned so pagination always makes progress even on oversized items.
const PAGE_BYTE_BUDGET: usize = 512 * 1024;
/// A running tool call is sent whole each time its output grows, so updates wait this long after
/// the last one, and longer the larger the call is: about 1 MiB per second at most.
const TOOL_UPDATE_INTERVAL: Duration = Duration::from_millis(200);
const TOOL_UPDATE_BYTES_PER_MS: usize = 1024;
const TOOL_UPDATE_SIZE_CAP: usize = 2 * 1024 * 1024;
const IDLE_OPTIONS_RETRY: Duration = Duration::from_secs(60);
const IDLE_OPTIONS_RETRY_MAX: Duration = Duration::from_secs(30 * 60);

/// Option reads for idle threads in progress, and when an agent may be asked again after one
/// failed.
/// An agent, folder, and config epoch its idle options are read for.
type OptionsFor = (String, Option<String>, u64);
/// Backoff key for idle option reads: `(agent_id, model_value)`. `None` tracks the default read.
type RetryFor = (String, Option<String>);

#[derive(Default)]
pub(crate) struct IdleOptionReads {
    waiting: HashMap<OptionsFor, Vec<(Arc<Thread>, ThreadSummary)>>,
    pub(crate) retry: HashMap<RetryFor, (Instant, Duration)>,
}
static NEXT_FAILURE: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(crate) struct Sessions(Mutex<HashMap<String, Arc<Thread>>>);

#[derive(Clone, Copy)]
enum Release<'a> {
    Idle(Duration),
    Restart { allow_background: bool },
    Edit(&'a ThreadRollbackParams),
    Detach { force: bool },
    Shutdown,
}

pub(crate) struct Thread {
    operations: AsyncMutex<()>,
    state: Mutex<Timeline>,
    core: Weak<Core>,
    /// Orders writes of remembered options, so a slower writer never replaces a newer report.
    options_write: Mutex<()>,
    /// Orders listings applied to this thread, so one read from the index earlier cannot land
    /// after a newer one.
    listing: Mutex<()>,
    /// Orders writes of side answers.
    side_answers_write: Mutex<()>,
    /// Orders persisted queue writes by timeline sequence, outside `state`.
    queue_write: Mutex<u64>,
}

/// Options a new session started with, and the key of its agent's cache they belong under.
type StartingOptions = (String, AgentOptionsResult);

struct Timeline {
    summary: ThreadSummary,
    awaiting_title_write: bool,
    session: Option<Arc<dyn Session>>,
    generation: u64,
    last_activity: Instant,
    last_access: Instant,
    raw_saved_at: Option<Instant>,
    status: ThreadStatus,
    /// Requests the agent waits on.
    pending: HashMap<String, usize>,
    auto_denials: HashMap<String, (i64, tokio::task::AbortHandle)>,
    /// Open questions the agent does not wait on. They outlive their turn and session.
    questions: HashMap<String, usize>,
    /// Answers to `questions` and results of delegated threads on their way to the agent, whose
    /// user messages settle nothing else.
    sent_answers: Vec<Vec<ContentBlock>>,
    queue: VecDeque<QueuedMessage>,
    /// The session ended or refused a queued message, so the queue waits for the user's next
    /// message instead of starting a turn by itself.
    queue_held: bool,
    queue_seq: u64,
    accepted_sends: VecDeque<(String, String)>,
    options: Vec<ConfigOption>,
    commands: Vec<SlashCommand>,
    usage: ThreadUsage,
    items: Vec<Item>,
    by_id: HashMap<String, usize>,
    seq: u64,
    events: VecDeque<Arc<ServerEvent>>,
    children: HashMap<String, Vec<String>>,
    native_children: HashMap<String, Vec<String>>,
    native_user_ids: HashMap<String, String>,
    confirmed_turn_ends: HashSet<String>,
    /// The model and effort shown when the running turn began.
    turn_run: Option<TurnRun>,
    index_dirty: bool,
    /// Set when the agent could not replay the thread's past messages, so the items hold only
    /// what happened since it was opened. The index keeps what it held before and files these
    /// items under this key.
    history_part: Option<String>,
    /// `options` came from the agent's session, or were shown again when it ended, so they beat
    /// any cache.
    options_live: bool,
    options_revision: u64,
    /// The session's latest options are not yet remembered for this thread.
    options_dirty: bool,
    /// What the thread showed before its session reported options that offer fewer, or the
    /// options a confirmed turn vouched for. An agent that lost its backend can come up with a
    /// partial list, so such options are held back until vouched for, and later reports are
    /// compared with this until one is remembered. If the session ends first, the thread shows
    /// and remembers these again, with the options the session did show.
    options_before: Option<Vec<ConfigOption>>,
    /// Options of one session generation that are remembered whenever it shows them, even if
    /// they offer fewer than the thread showed before: the agent confirmed a turn while showing
    /// them, or they followed the user's change of model.
    vouched_options: Option<(u64, Vec<ConfigOption>)>,
    /// Saved choices the session could not apply. Those its options still do not offer are
    /// forgotten once the agent confirms a turn.
    unapplied_choices: Vec<(String, String)>,
    /// Options a new session started with that would make the agent's cache forget some. They
    /// are cached under this key once the agent confirms a turn.
    initial_options: Option<StartingOptions>,
    history_reload_needed: bool,
    side_question_pending: bool,
    side_answers: Vec<SideAnswer>,
    /// A live session added items since the timeline was last built from stored history.
    session_items: bool,
    /// Running tool calls that were sent as updates, by item ID.
    tool_updates: HashMap<String, ToolUpdates>,
    /// The multi-agent session that shows what happens here.
    tap: Option<Tap>,
}

pub(crate) type Tap = mpsc::UnboundedSender<Arc<ServerEvent>>;

struct ToolUpdates {
    next: tokio::time::Instant,
    /// `items` holds a newer state than the clients were sent.
    held: bool,
}

impl Sessions {
    pub(crate) fn get(&self, id: &str) -> Option<Arc<Thread>> {
        self.0.lock().unwrap().get(id).cloned()
    }

    pub(crate) fn remove(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }

    fn insert(&self, thread: Arc<Thread>) -> Arc<Thread> {
        let id = thread.state.lock().unwrap().summary.id.clone();
        let mut threads = self.0.lock().unwrap();
        let thread = threads.entry(id).or_insert(thread).clone();
        Self::trim(&mut threads, None);
        thread
    }

    /// Forgets threads nobody uses beyond the newest few, and all of them once `idle` has passed.
    fn trim(threads: &mut HashMap<String, Arc<Thread>>, idle: Option<Duration>) {
        let mut dormant: Vec<_> = threads
            .iter()
            .filter(|(_, thread)| Arc::strong_count(thread) == 1)
            .filter_map(|(id, thread)| {
                let state = thread.state.lock().unwrap();
                (state.session.is_none() && state.questions.is_empty() && state.queue.is_empty())
                    .then(|| (state.last_access.max(state.last_activity), id.clone()))
            })
            .collect();
        let expired = dormant
            .iter()
            .filter(|(used, _)| idle.is_some_and(|idle| used.elapsed() >= idle))
            .count();
        let evict = expired.max(dormant.len().saturating_sub(DORMANT_THREADS));
        if evict > 0 {
            dormant.sort_unstable();
            for (_, id) in dormant.into_iter().take(evict) {
                threads.remove(&id);
            }
        }
    }

    pub(crate) async fn maintenance(&self, idle: Option<Duration>) {
        let mut tasks = tokio::task::JoinSet::new();
        for thread in self.snapshot() {
            tasks.spawn(async move {
                let _ = tokio::time::timeout(Duration::from_secs(5), thread.maintain(idle)).await;
            });
        }
        while tasks.join_next().await.is_some() {}
        Self::trim(&mut self.0.lock().unwrap(), idle);
    }

    pub(crate) fn snapshot(&self) -> Vec<Arc<Thread>> {
        self.0.lock().unwrap().values().cloned().collect()
    }

    pub(crate) fn has_live(&self, agent_id: &str) -> bool {
        self.0.lock().unwrap().values().any(|thread| {
            let state = thread.state.lock().unwrap();
            state.summary.agent_id == agent_id && state.session.is_some()
        })
    }

    /// Threads with a question the user has not answered.
    pub(crate) fn asking(&self) -> Vec<String> {
        self.snapshot()
            .into_iter()
            .filter_map(|thread| {
                let state = thread.state.lock().unwrap();
                state
                    .summary
                    .open_question
                    .then(|| state.summary.id.clone())
            })
            .collect()
    }

    pub(crate) fn has_active_work(&self) -> bool {
        self.snapshot().into_iter().any(|thread| {
            let busy = matches!(
                thread.state.lock().unwrap().summary.status,
                ThreadStatus::Running | ThreadStatus::AwaitingInput
            );
            busy || thread.background_processes() > 0
        })
    }

    #[cfg(test)]
    pub(crate) fn settled(&self) -> bool {
        self.snapshot().into_iter().all(|thread| {
            let state = thread.state.lock().unwrap();
            let busy = matches!(
                state.summary.status,
                ThreadStatus::Running | ThreadStatus::AwaitingInput
            );
            let queued = !state.queue.is_empty();
            drop(state);
            !busy && !queued && thread.background_processes() == 0
        })
    }
}

struct SideQuestion<'thread>(&'thread Thread);

impl Drop for SideQuestion<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        state.side_question_pending = false;
        state.last_activity = Instant::now();
    }
}

impl Thread {
    pub(crate) fn events_after(&self, seq: u64) -> Option<Vec<Arc<ServerEvent>>> {
        let state = self.state.lock().unwrap();
        let count = state.seq.saturating_sub(seq) as usize;
        let start = state.events.len().checked_sub(count)?;
        Some(state.events.iter().skip(start).cloned().collect())
    }

    fn new(core: &Arc<Core>, state: Timeline) -> Self {
        Self {
            operations: AsyncMutex::new(()),
            state: Mutex::new(state),
            core: Arc::downgrade(core),
            options_write: Mutex::new(()),
            listing: Mutex::new(()),
            side_answers_write: Mutex::new(()),
            queue_write: Mutex::new(0),
        }
    }

    fn persist_queue(&self, core: &Core, thread_id: &str, seq: u64, messages: Vec<QueuedMessage>) {
        let mut last = self.queue_write.lock().unwrap();
        if seq < *last {
            return;
        }
        *last = seq;
        core.home.set_thread_queue(thread_id, messages);
    }

    fn core(&self) -> Arc<Core> {
        self.core
            .upgrade()
            .expect("core outlives thread operations")
    }

    pub(crate) fn is_live(&self) -> bool {
        self.state.lock().unwrap().session.is_some()
    }

    pub(crate) fn summary(&self) -> ThreadSummary {
        self.state.lock().unwrap().summary.clone()
    }

    pub(crate) fn invalidate_idle_options(&self, core: &Core, agents: &BTreeSet<String>) {
        let mut state = self.state.lock().unwrap();
        if state.session.is_some()
            || state.options_live
            || !agents.contains(&state.summary.agent_id)
        {
            return;
        }
        if !state.options.is_empty() {
            state.options.clear();
            state.emit(
                core,
                ThreadEvent::Options {
                    options: Vec::new(),
                },
            );
        }
        if !state.commands.is_empty() {
            state.commands.clear();
            state.emit(
                core,
                ThreadEvent::Commands {
                    commands: Vec::new(),
                },
            );
        }
    }

    /// This thread's options came from its session during this run, so they beat any cache.
    pub(crate) fn options_reported(&self) -> bool {
        self.state.lock().unwrap().options_live
    }

    /// Shows cached options and commands on a thread that has none, unless its session attached
    /// or reported its own in the meantime.
    fn show_idle_options(&self, core: &Core, cached: AgentOptionsResult) {
        let mut state = self.state.lock().unwrap();
        if state.session.is_some() || state.options_live {
            return;
        }
        if !cached.options.is_empty() {
            let mut options = cached.options;
            lunee_agent_api::normalize_option_danger(&mut options);
            if state.options != options {
                state.options.clone_from(&options);
                state.emit(core, ThreadEvent::Options { options });
            }
        }
        if state.commands.is_empty() && !cached.commands.is_empty() {
            state.commands.clone_from(&cached.commands);
            state.emit(
                core,
                ThreadEvent::Commands {
                    commands: cached.commands,
                },
            );
        }
    }

    pub(crate) fn history_reload_needed(&self) -> bool {
        self.state.lock().unwrap().history_reload_needed
    }

    pub(crate) fn live_overlay_into(&self, summary: &mut ThreadSummary) {
        let state = self.state.lock().unwrap();
        let live = &state.summary;
        summary.open_question = live.open_question;
        if state.session.is_some() || live.status != ThreadStatus::Idle {
            summary.live = live.live;
            summary.status = live.status;
            summary
                .unseen_failure_id
                .clone_from(&live.unseen_failure_id);
            if live.model.is_some() {
                summary.model.clone_from(&live.model);
            }
            summary.updated_at = summary.updated_at.max(live.updated_at);
        }
    }

    /// The thread's projection when it changed, and the key its items are filed under when they
    /// cover only part of the thread.
    pub(crate) fn take_projection(&self) -> Option<(ThreadSummary, Projection, Option<String>)> {
        let mut state = self.state.lock().unwrap();
        // The threads of the members of a team are indexed themselves.
        if !std::mem::take(&mut state.index_dirty)
            || state.summary.agent_id == crate::team::AGENT_ID
        {
            return None;
        }
        let projection = Projection::from_items(
            &state.summary,
            state.items.iter().map(|item| {
                (
                    item.id.as_str(),
                    &item.kind,
                    item.ts,
                    item.turn_id.as_deref(),
                )
            }),
            Some(&state.native_children),
        );
        Some((
            state.summary.clone(),
            projection,
            state.history_part.clone(),
        ))
    }

    pub(crate) fn refresh_history(&self, mut summary: ThreadSummary, transcript: Transcript) {
        let core = self.core();
        let Ok(children) = core.store.children(&summary.id) else {
            return;
        };
        let mut state = self.state.lock().unwrap();
        if state.session.is_some()
            || state.index_dirty
            || state.history_reload_needed
            || state.store_behind(&transcript)
        {
            return;
        }
        state.set_children(children);
        if summary.created_at.is_none() {
            summary.created_at = state.summary.created_at;
        }
        let old = state.summary.clone();
        let usage_before = state.usage.clone();
        state.status = summary.status;
        summary.unseen_failure_id.clone_from(&old.unseen_failure_id);
        state.summary = summary;
        if (transcript.store_ids && state.session_items)
            || (state.history_part.is_some() && !transcript.items.is_empty())
        {
            state.rebuild(transcript);
            let thread = core.overlay(state.summary.clone());
            state.emit(&core, ThreadEvent::Summary { thread });
            return;
        }
        for event in state.merge_history(transcript.items) {
            state.emit(&core, event);
        }
        state.merge_history_usage(transcript.usage);
        if state.usage != usage_before {
            let usage = state.usage.clone();
            state.emit(&core, ThreadEvent::Usage { usage });
        }
        state.update_status();
        if state.summary != old {
            let thread = core.overlay(state.summary.clone());
            state.emit(&core, ThreadEvent::Summary { thread });
        }
    }

    /// Applies what the index now lists for this thread when its transcript is not reread:
    /// links, archive and hidden state, and, while no session is attached, whether it can be
    /// continued. Without the last one a thread opened while the agent called it read-only would
    /// keep refusing to send after the list and the client had recovered. The row is read here
    /// rather than taken from the caller, so a listing published late cannot undo a newer one.
    pub(crate) fn refresh_listing(&self) {
        let _listing = self.listing.lock().unwrap();
        let id = self.state.lock().unwrap().summary.id.clone();
        if let Ok(Some(listed)) = self.core().store.get(&id) {
            self.apply_listing(&listed);
        }
    }

    fn apply_listing(&self, summary: &ThreadSummary) {
        let core = self.core();
        let Ok(children) = core.store.children(&summary.id) else {
            return;
        };
        let mut state = self.state.lock().unwrap();
        let resumable = if state.session.is_some() {
            state.summary.resumable
        } else {
            summary.resumable
        };
        let summary_changed = state.summary.parent != summary.parent
            || state.summary.child_count != summary.child_count
            || state.summary.internal != summary.internal
            || state.summary.archived != summary.archived
            || state.summary.resumable != resumable
            || (state.session.is_none() && state.summary.title != summary.title);
        if state.session.is_none() {
            state.summary.title.clone_from(&summary.title);
        }
        state.summary.archived = summary.archived;
        state.summary.parent.clone_from(&summary.parent);
        state.summary.child_count = summary.child_count;
        state.summary.internal = summary.internal;
        state.summary.resumable = resumable;
        if summary_changed {
            let thread = core.overlay(state.summary.clone());
            state.emit(&core, ThreadEvent::Summary { thread });
        }
        let previous = std::mem::take(&mut state.children);
        state.set_children(children);
        if previous == state.children {
            return;
        }
        let Timeline {
            items, children, ..
        } = &mut *state;
        let updated: Vec<_> = items
            .iter_mut()
            .filter_map(|item| {
                let ItemKind::ToolCall(call) = &mut item.kind else {
                    return None;
                };
                let current = children
                    .get(&call.call_id)
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                if current == call.child_thread_ids {
                    return None;
                }
                call.child_thread_ids = current.to_vec();
                Some(item.clone())
            })
            .collect();
        for item in updated {
            state.emit(&core, ThreadEvent::ItemUpdated { item });
        }
    }

    pub(crate) fn snapshot(&self, limit: Option<u32>, collapsed: bool) -> ThreadOpenResult {
        let mut state = self.state.lock().unwrap();
        state.last_access = Instant::now();
        let page = state.page(state.items.len(), limit, collapsed);
        let mut opened = ThreadOpenResult {
            thread: self.core().overlay(state.summary.clone()),
            items: page.items,
            has_more: page.has_more,
            seq: state.seq,
            options: state.options.clone(),
            commands: state.commands.clone(),
            usage: state.usage.clone(),
            queue: state.queue.iter().cloned().collect(),
            side_answers: state.side_answers.clone(),
        };
        drop(state);
        if collapsed {
            collapse_items(&mut opened.items);
        }
        self.hydrate_page_images(&mut opened.items);
        opened
    }

    fn hydrate_page_images(&self, items: &mut [Item]) {
        let Some(core) = self.core.upgrade() else {
            return;
        };
        let (thread_id, prior_user_keys) = {
            let state = self.state.lock().unwrap();
            let id = state.summary.id.clone();
            let first_ordinal = items.first().map(|item| item.ordinal);
            let prior = if let (Some(first), true) = (
                first_ordinal,
                crate::attachments::has_sent_manifest(&core.home, &id),
            ) {
                let end = state.items.partition_point(|item| item.ordinal < first);
                state.items[..end]
                    .iter()
                    .filter_map(|item| match &item.kind {
                        ItemKind::UserMessage { content } => {
                            Some(crate::attachments::message_text_key(content))
                        }
                        _ => None,
                    })
                    .collect()
            } else {
                Vec::new()
            };
            (id, prior)
        };
        crate::attachments::restore_images(&core.home, &thread_id, items, &prior_user_keys);
    }

    pub(crate) fn full_item(&self, id: &str) -> Result<Item> {
        let mut state = self.state.lock().unwrap();
        state.last_access = Instant::now();
        state
            .items
            .iter()
            .find(|item| item.id == id)
            .cloned()
            .ok_or_else(|| not_found("This item is no longer in the thread"))
    }

    pub(crate) fn items(
        &self,
        before: u64,
        after: Option<u64>,
        limit: Option<u32>,
        collapsed: bool,
    ) -> ThreadItemsResult {
        let mut page = self.page(before, after, limit, collapsed);
        if collapsed {
            collapse_items(&mut page.items);
        }
        self.hydrate_page_images(&mut page.items);
        page
    }

    fn page(
        &self,
        before: u64,
        after: Option<u64>,
        limit: Option<u32>,
        collapsed: bool,
    ) -> ThreadItemsResult {
        let mut state = self.state.lock().unwrap();
        state.last_access = Instant::now();
        let end = state.items.partition_point(|item| item.ordinal < before);
        if let Some(after) = after {
            let start = state.items[..end].partition_point(|item| item.ordinal <= after);
            let latest = end.min(start + page_limit(limit, 200, 2000));
            let mut stop = start;
            let mut bytes = 0usize;
            while stop < latest {
                let item_bytes = page_item_bytes(&state.items[stop], collapsed);
                if stop > start && bytes.saturating_add(item_bytes) > PAGE_BYTE_BUDGET {
                    break;
                }
                bytes = bytes.saturating_add(item_bytes);
                stop += 1;
            }
            return ThreadItemsResult {
                items: state.items[start..stop].to_vec(),
                has_more: stop < end,
            };
        }
        state.page(end, limit, collapsed)
    }

    pub(crate) fn find(&self, query: &str) -> ThreadFindResult {
        let needle = query.to_lowercase();
        if needle.trim().is_empty() {
            return ThreadFindResult {
                matches: Vec::new(),
            };
        }
        let messages: Vec<_> = {
            let state = self.state.lock().unwrap();
            state
                .items
                .iter()
                .filter_map(|item| {
                    let text = match &item.kind {
                        ItemKind::UserMessage { content } => content
                            .iter()
                            .filter_map(|block| match block {
                                ContentBlock::Text { text } => Some(text.as_str()),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join("\n"),
                        ItemKind::AgentMessage { text, .. } => text.clone(),
                        _ => return None,
                    };
                    Some((
                        item.id.clone(),
                        item.ordinal,
                        text,
                        matches!(item.kind, ItemKind::AgentMessage { .. }),
                    ))
                })
                .collect()
        };
        let matches = messages
            .into_iter()
            .filter_map(|(item_id, ordinal, text, markdown)| {
                let text = if markdown {
                    searchable_markdown(&text)
                } else {
                    text
                };
                let count = text.to_lowercase().matches(&needle).count();
                (count > 0).then_some(ThreadFindMatch {
                    item_id,
                    ordinal,
                    count: count as u32,
                })
            })
            .collect();
        ThreadFindResult { matches }
    }

    pub(crate) fn turns(&self) -> ThreadTurnsResult {
        self.state.lock().unwrap().turns()
    }

    fn listen(
        self: &Arc<Self>,
        generation: u64,
        mut events: mpsc::UnboundedReceiver<SessionEvent>,
    ) {
        let thread = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let held_until = thread
                    .upgrade()
                    .and_then(|thread| thread.state.lock().unwrap().held_until());
                let event = match held_until {
                    None => events.recv().await,
                    Some(due) => match tokio::time::timeout_at(due, events.recv()).await {
                        Ok(event) => event,
                        Err(_) => {
                            if let Some(thread) = thread.upgrade() {
                                if let Some(core) = thread.core.upgrade() {
                                    thread.state.lock().unwrap().send_due_tools(&core);
                                }
                            }
                            continue;
                        }
                    },
                };
                let Some(event) = event else {
                    break;
                };
                let Some(thread) = thread.upgrade() else {
                    return;
                };
                if event == SessionEvent::AuthRequired {
                    let id = {
                        let state = thread.state.lock().unwrap();
                        if state.generation != generation || state.session.is_none() {
                            return;
                        }
                        state.summary.agent_id.clone()
                    };
                    if let Some(core) = thread.core.upgrade() {
                        core.set_agent_auth(&id, AuthState::Required).await;
                    }
                    continue;
                }
                if thread.core.upgrade().is_none() || !thread.handle(generation, event) {
                    return;
                }
                if thread.ready_to_send() {
                    let thread = thread.clone();
                    tokio::spawn(async move { thread.send_queued().await });
                }
            }
            if let Some(thread) = thread.upgrade() {
                if thread.core.upgrade().is_some() {
                    thread.handle(generation, SessionEvent::Closed { error: None });
                }
            }
        });
    }

    fn handle(self: &Arc<Self>, generation: u64, event: SessionEvent) -> bool {
        let Some(core) = self.core.upgrade() else {
            return false;
        };
        let mut state = self.state.lock().unwrap();
        if state.generation != generation || state.session.is_none() {
            return false;
        }
        state.last_activity = Instant::now();
        let before = state.summary.clone();
        let status_before = state.status;
        let usage_before = state.usage.clone();
        let mut closed_session = None;
        let mut bump_updated = true;
        let event = match event {
            SessionEvent::TurnConfirmed { end_item_id } => {
                if !state.confirm_turn_end(end_item_id) {
                    return true;
                }
                let refresh_quota = traits(&state.summary.agent_id).quota_endpoint;
                let completed = Arc::new(ServerEvent::ThreadCompleted {
                    thread: core.overlay(state.summary.clone()),
                });
                if let Some(tap) = &state.tap {
                    let _ = tap.send(completed.clone());
                }
                core.broadcast(completed);
                core.push_thread(&state.summary, crate::push::PushKind::Finished);
                let initial = state.vouch_confirmed(generation);
                drop(state);
                self.turn_confirmed(&core, generation, initial);
                core.report_to_parent(self.clone());
                if refresh_quota {
                    core.refresh_codebuddy_quota();
                }
                return true;
            }
            SessionEvent::Item(mut draft) => {
                if let ItemKind::Request(request) = &mut draft.kind {
                    if request.resolution.is_some() {
                        state.cancel_auto_deny(&request.request_id);
                    } else if request.can_auto_deny
                        && request.expires_at.is_none()
                        && core.auto_deny(&state.summary.id)
                    {
                        request.expires_at =
                            Some(state.schedule_auto_deny(self, &request.request_id));
                    }
                }
                if let ItemKind::TurnEnd { run, .. } = &mut draft.kind {
                    if let Some(shown) = state.turn_run.take() {
                        run.fill(&shown);
                        if shown.model.is_some() || shown.effort.is_some() {
                            let ended_at = draft.ts.unwrap_or_else(now);
                            if let Err(error) =
                                core.store.set_turn_run(&state.summary.id, ended_at, run)
                            {
                                core.home.log(&format!(
                                    "Could not remember turn run of {}: {error}",
                                    state.summary.id
                                ));
                            }
                        }
                    }
                    core.record_usage(&state.summary, &state.usage, true);
                }
                state.session_items = true;
                if let ItemKind::UserMessage { content } = &draft.kind {
                    if !state.by_id.contains_key(&draft.id) {
                        state.settle_questions(&core, content);
                    }
                }
                state.index_dirty |= matches!(
                    draft.kind,
                    ItemKind::UserMessage { .. }
                        | ItemKind::AgentMessage { .. }
                        | ItemKind::ToolCall(_)
                        | ItemKind::TurnEnd { .. }
                );
                if matches!(
                    draft.kind,
                    ItemKind::TurnEnd {
                        stop_reason: StopReason::Cancelled,
                        ..
                    }
                ) {
                    state.cancel_pending(&core, |item| {
                        item.turn_id.is_none()
                            || draft.turn_id.is_none()
                            || item.turn_id == draft.turn_id
                    });
                }
                Some(state.item(draft))
            }
            SessionEvent::HandedOver(draft) => {
                let event = state.item(draft);
                state.status = ThreadStatus::Running;
                Some(event)
            }
            SessionEvent::TextDelta { item_id, delta } => {
                state.index_dirty = true;
                state.delta(item_id, delta)
            }
            SessionEvent::UserMessageAlias { item_id, native_id } => {
                state.native_user_ids.insert(item_id, native_id);
                None
            }
            SessionEvent::Status(status) => {
                if status == ThreadStatus::Running && state.turn_run.is_none() {
                    state.turn_run = Some(shown_run(&state.options));
                }
                state.status = status;
                None
            }
            SessionEvent::ToolOutcome {
                call_id,
                status,
                exit_code,
            } => state.settle_tool(&call_id, status, exit_code),
            SessionEvent::Title(title) => {
                state.awaiting_title_write |= state.summary.title != title;
                state.summary.title = title;
                state.summary.internal = crate::storage::classified(&state.summary);
                None
            }
            SessionEvent::Model(model) => {
                state.summary.model = model;
                None
            }
            SessionEvent::Options(options) => {
                state.options_revision += 1;
                if state.options_live && state.options == options {
                    return true;
                }
                let changed = state.options != options;
                state.set_options(&options);
                changed.then_some(ThreadEvent::Options { options })
            }
            SessionEvent::Commands(commands) => {
                state.commands.clone_from(&commands);
                Some(ThreadEvent::Commands { commands })
            }
            SessionEvent::Usage(usage) => {
                if !usage.rate_limits.is_empty() {
                    core.record_agent_rate_limits(
                        &state.summary.agent_id,
                        usage.rate_limits.clone(),
                    );
                }
                state.report_usage(usage);
                core.record_usage(&state.summary, &state.usage, false);
                None
            }
            SessionEvent::AuthRequired => None,
            SessionEvent::Closed { error } => {
                let was_active =
                    state.active() || !state.pending.is_empty() || !state.queue.is_empty();
                let shutting_down = core.is_shutting_down();
                state.send_held_tools(&core);
                closed_session = state.session.take();
                state.turn_run = None;
                state.summary.live = false;
                state.generation += 1;
                state.queue_held = true;
                state.cancel_pending(&core, |_| true);
                if error.is_some() && was_active && !shutting_down {
                    state.status = ThreadStatus::Error;
                    error.map(|text| state.notice(text))
                } else {
                    if let Some(text) = &error {
                        core.home
                            .log(&format!("Idle session {} closed: {text}", state.summary.id));
                    }
                    state.status = ThreadStatus::Idle;
                    bump_updated = false;
                    None
                }
            }
        };
        if let Some(event) = event.and_then(|event| state.pace(event)) {
            state.emit(&core, event);
        }
        if state.usage != usage_before {
            let usage = state.usage.clone();
            state.emit(&core, ThreadEvent::Usage { usage });
        }
        state.update_live_status(status_before);
        if before != state.summary {
            if bump_updated {
                state.changed(&core);
            } else {
                state.changed_without_bump(&core);
            }
        }
        let still_live = state.session.is_some();
        if let Some(session) = closed_session {
            self.persist_log(&core, &state.summary.id, &session);
        }
        drop(state);
        self.remember_options(&core);
        still_live
    }

    async fn attach(
        self: &Arc<Self>,
        change: Option<&ThreadSetOptionParams>,
    ) -> Result<Arc<dyn Session>> {
        let allow_background =
            change.is_some_and(|params| params.allow_background_release == Some(true));
        let change = change.map(|params| (params.option_id.as_str(), params.value.as_str()));
        let summary = {
            let state = self.state.lock().unwrap();
            if let Some(session) = &state.session {
                let Some((id, _)) = change else {
                    return Ok(session.clone());
                };
                if !session.resumable() {
                    return Err(AgentError::new(
                        ErrorCode::NotResumable,
                        format!("This agent cannot resume a session, so {id} cannot change now"),
                    ));
                }
                if !state.can_release_idle(Duration::ZERO) {
                    return Err(AgentError::new(
                        ErrorCode::Busy,
                        format!("Wait for the current turn to finish before changing {id}"),
                    ));
                }
            }
            state.summary.clone()
        };
        if change.is_some() && !allow_background && self.background_processes() > 0 {
            return Err(AgentError::new(
                ErrorCode::BackgroundWork,
                "Wait for the agent's background processes before restarting the session",
            ));
        }
        if !summary.resumable {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "Thread is read-only",
            ));
        }
        let core = self.core();
        core.check_agent_enabled(&summary.agent_id)?;
        let (sink, events) = mpsc::unbounded_channel();
        let registry = core.registry();
        let agent = registry.get(&summary.agent_id)?;
        if change.is_some_and(|(id, _)| agent.resume_option_requires_detach(id)) {
            self.release(Release::Restart { allow_background }).await?;
        }
        let mut saved = core.home.read_state(|state| {
            state
                .threads
                .get(&summary.id)
                .map(|overlay| overlay.options.clone())
                .unwrap_or_default()
        });
        if traits(&summary.agent_id).permissions_replace_sandbox
            && saved.contains_key("permissions")
        {
            saved.remove("sandbox");
        }
        if let Some((id, value)) = change {
            remove_incompatible_option(&summary.id, &mut saved, id);
            saved.insert(id.to_owned(), value.to_owned());
        }
        let chosen = saved.clone();
        let (launch, mut choices): (Vec<_>, Vec<_>) = saved
            .into_iter()
            .partition(|(id, _)| agent.resume_option_at_launch(id));
        let launch: BTreeMap<_, _> = launch.into_iter().collect();
        let result = core
            .user_agent_call_on(&registry, &summary.agent_id, || {
                agent.attach_with_options(
                    &summary.native_id,
                    summary.cwd.as_deref().map(Path::new),
                    launch.clone(),
                    sink.clone(),
                )
            })
            .await;
        if let Err(error) = &result {
            if change.is_none() && error.code == ErrorCode::NotResumable {
                let _listing = self.listing.lock().unwrap();
                let mut state = self.state.lock().unwrap();
                state.summary.resumable = false;
                // A refused resume is not activity, so the thread keeps its place.
                state.changed_without_bump(&core);
            }
        }
        let session = result?;
        if session.native_id() != summary.native_id {
            session.detach().await;
            return Err(internal("Agent attached to a different native session"));
        }
        let requested_options = if let Some((id, value)) = change {
            let options = session.current_options().unwrap_or_default();
            if !options
                .iter()
                .any(|option| option.id == id && option.current_value == value)
            {
                session.detach().await;
                return Err(bad_request(format!("Agent did not apply {id}={value}")));
            }
            if let Err(error) = Self::save_option(&core, &summary.id, id, value) {
                session.detach().await;
                return Err(error);
            }
            Some(options)
        } else {
            None
        };
        choices.sort_by_key(|(id, _)| match id.as_str() {
            "model" => 0,
            "mode" | "permissions" | "approvalPolicy" | "sandbox" => 1,
            _ => 2,
        });
        let mut restored = None;
        let mut stale = Vec::new();
        for (id, value) in choices {
            match core
                .user_agent_call_on(&registry, &summary.agent_id, || {
                    session.set_option(&id, &value)
                })
                .await
            {
                Ok(options) => restored = Some(options),
                Err(error) => {
                    core.home.log(&format!(
                        "Skipping unavailable saved option {id}={value} on {}: {error}",
                        summary.id
                    ));
                    stale.push((id, value));
                }
            }
        }
        if !stale.is_empty() {
            let note = stale
                .iter()
                .map(|(id, value)| format!("{id}={value}"))
                .collect::<Vec<_>>()
                .join(", ");
            let mut state = self.state.lock().unwrap();
            let event = state.info_notice(format!(
                "Skipped unavailable saved options on resume: {note}"
            ));
            state.emit(&core, event);
        }
        let vouched = restored
            .clone()
            .or_else(|| session.current_options())
            .filter(|options| {
                chosen
                    .iter()
                    .any(|(id, value)| shows_model(options, id, value))
            });
        if let Some(options) = restored {
            let _ = sink.send(SessionEvent::Options(options));
        }
        drop(sink);
        let previous = {
            let mut state = self.state.lock().unwrap();
            let previous = state.session.replace(session.clone());
            state.awaiting_title_write = false;
            if let Some(previous) = &previous {
                state.generation += 1;
                self.persist_log(&core, &summary.id, previous);
            }
            state.unapplied_choices = stale;
            state.initial_options = None;
            let generation = state.generation;
            state.vouched_options = vouched.map(|options| (generation, options));
            if let Some(options) = requested_options {
                state.set_options(&options);
                state.emit(&core, ThreadEvent::Options { options });
            }
            state.summary.live = true;
            state.last_activity = Instant::now();
            state.raw_saved_at = None;
            state.changed(&core);
            self.listen(state.generation, events);
            previous
        };
        self.remember_options(&core);
        if let Some(previous) = previous {
            previous.detach().await;
        }
        Ok(session)
    }

    pub(crate) async fn resume(self: &Arc<Self>) -> Result<()> {
        let _operation = self.operations.lock().await;
        if self.core().overlay(self.summary()).archived {
            return Err(bad_request("Unarchive the thread before resuming it"));
        }
        self.attach(None).await?;
        Ok(())
    }

    pub(crate) async fn confirm_send(&self, key: &(String, String)) -> bool {
        let _operation = self.operations.lock().await;
        self.state.lock().unwrap().accepted_sends.contains(key)
    }

    pub(crate) async fn send(
        self: &Arc<Self>,
        content: Vec<ContentBlock>,
        attempt: Option<(String, String)>,
        gate: SendGate,
    ) -> Result<bool> {
        let _operation = gate
            .unless_cancelled(async { Ok(self.operations.lock().await) })
            .await?;
        if attempt
            .as_ref()
            .is_some_and(|key| self.state.lock().unwrap().accepted_sends.contains(key))
        {
            return Ok(false);
        }
        let core = self.core();
        if core.overlay(self.summary()).archived {
            return Err(bad_request(
                "Unarchive the thread before sending a message in it",
            ));
        }
        let agent_id = self.state.lock().unwrap().summary.agent_id.clone();
        let steer = core
            .agent_info(&agent_id)
            .await?
            .capabilities
            .mid_turn_input;
        let held = {
            let state = self.state.lock().unwrap();
            state.queue_held && !state.queue.is_empty()
        };
        if held {
            gate.unless_cancelled(self.attach(None)).await?;
        }
        {
            let mut state = self.state.lock().unwrap();
            let awaiting_input = !state.pending.is_empty();
            let queue = state.session.as_ref().is_some_and(|session| {
                !state.queue.is_empty()
                    || ((state.active() || awaiting_input)
                        && !(steer && session.can_send_during_turn(&content, awaiting_input)))
            });
            if queue {
                if state.queue.len() >= 32 {
                    return Err(AgentError::new(
                        ErrorCode::Busy,
                        "Thread input queue is full",
                    ));
                }
                gate.commit()?;
                state.queue_seq += 1;
                let id = format!("q:{}", state.queue_seq);
                state.queue.push_back(QueuedMessage { id, content });
                state.queue_held = false;
                state.record_send(attempt);
                let messages: Vec<QueuedMessage> = state.queue.iter().cloned().collect();
                state.emit(
                    &core,
                    ThreadEvent::Queue {
                        messages: messages.clone(),
                    },
                );
                let thread_id = state.summary.id.clone();
                let seq = state.seq;
                let idle = !state.active();
                drop(state);
                self.persist_queue(&core, &thread_id, seq, messages);
                if idle {
                    let thread = self.clone();
                    tokio::spawn(async move { thread.send_queued().await });
                }
                return Ok(true);
            }
        }
        let session = gate.unless_cancelled(self.attach(None)).await?;
        gate.commit()?;
        self.send_now(&core, session, content).await?;
        self.state.lock().unwrap().record_send(attempt);
        Ok(true)
    }

    async fn send_now(
        &self,
        core: &Core,
        session: Arc<dyn Session>,
        content: Vec<ContentBlock>,
    ) -> Result<()> {
        let (generation, was_active) = {
            let mut state = self.state.lock().unwrap();
            state.last_activity = Instant::now();
            let was_active = state.active();
            if !was_active {
                state.turn_run = Some(shown_run(&state.options));
            }
            state.status = ThreadStatus::Running;
            state.update_status();
            state.changed(core);
            (state.generation, was_active)
        };
        let agent_id = self.state.lock().unwrap().summary.agent_id.clone();
        if let Err(error) = core
            .user_agent_call(&agent_id, || session.send(content.clone()))
            .await
        {
            let agent_id = {
                let mut state = self.state.lock().unwrap();
                if generation == state.generation {
                    let status_before = state.status;
                    if !was_active && state.status == ThreadStatus::Running {
                        state.status = ThreadStatus::Error;
                    }
                    let notice = state.notice(error.message.clone());
                    state.emit(core, notice);
                    state.update_live_status(status_before);
                    state.changed(core);
                }
                state.summary.agent_id.clone()
            };
            return core.auth_result(&agent_id, Err(error)).await;
        }
        let thread_id = self.state.lock().unwrap().summary.id.clone();
        crate::attachments::record_sent(&core.home, &thread_id, &content);
        Ok(())
    }

    /// Sends what a delegated thread answered. It is no reply to the questions still open here.
    pub(crate) async fn send_result(self: &Arc<Self>, content: Vec<ContentBlock>) -> Result<()> {
        self.state
            .lock()
            .unwrap()
            .sent_answers
            .push(content.clone());
        let sent = self.send(content.clone(), None, SendGate::default()).await;
        if sent.is_err() {
            let mut state = self.state.lock().unwrap();
            state.sent_answers.retain(|sent| *sent != content);
        }
        sent.map(|_| ())
    }

    /// The last text of the newest turn that ended; a queued message may have started another.
    pub(crate) fn last_answer(&self) -> Option<String> {
        let state = self.state.lock().unwrap();
        state
            .items
            .iter()
            .rev()
            .skip_while(|item| !matches!(item.kind, ItemKind::TurnEnd { .. }))
            .take_while(|item| !matches!(item.kind, ItemKind::UserMessage { .. }))
            .find_map(|item| match &item.kind {
                ItemKind::AgentMessage { text, .. } if !text.trim().is_empty() => {
                    Some(text.trim().to_owned())
                }
                _ => None,
            })
    }

    /// The replies of the current turn, oldest first.
    pub(crate) fn turn_answers(&self) -> Vec<String> {
        let state = self.state.lock().unwrap();
        let mut answers: Vec<String> = state
            .items
            .iter()
            .rev()
            .skip_while(|item| !matches!(item.kind, ItemKind::TurnEnd { .. }))
            .take_while(|item| !matches!(item.kind, ItemKind::UserMessage { .. }))
            .filter_map(|item| match &item.kind {
                ItemKind::AgentMessage { text, .. } if !text.trim().is_empty() => {
                    Some(text.trim().to_owned())
                }
                _ => None,
            })
            .collect();
        answers.reverse();
        answers
    }

    /// Sends everything that happens here from now on to `tap` too. With `replay`, what the thread
    /// already holds goes first.
    pub(crate) fn set_tap(&self, tap: Tap, replay: bool) {
        let core = self.core();
        let mut state = self.state.lock().unwrap();
        if replay {
            let thread_id = state.summary.id.clone();
            let mut events: Vec<_> = state
                .items
                .iter()
                .cloned()
                .map(|item| ServerEvent::Thread {
                    thread_id: thread_id.clone(),
                    seq: state.seq,
                    event: ThreadEvent::ItemAdded { item },
                })
                .collect();
            if !state.confirmed_turn_ends.is_empty() {
                events.push(ServerEvent::ThreadCompleted {
                    thread: core.overlay(state.summary.clone()),
                });
            }
            events.push(ServerEvent::Thread {
                thread_id,
                seq: state.seq,
                event: ThreadEvent::Summary {
                    thread: state.summary.clone(),
                },
            });
            for event in events {
                let _ = tap.send(Arc::new(event));
            }
        }
        state.tap = Some(tap);
    }

    pub(crate) fn clear_tap(&self) {
        self.state.lock().unwrap().tap = None;
    }

    pub(crate) fn with_items<T>(&self, read: impl FnOnce(&[Item]) -> T) -> T {
        read(&self.state.lock().unwrap().items)
    }

    pub(crate) fn has_queued(&self) -> bool {
        !self.state.lock().unwrap().queue.is_empty()
    }

    /// Whether a message sent now joins the running turn.
    pub(crate) fn takes_during_turn(&self, content: &[ContentBlock]) -> bool {
        let state = self.state.lock().unwrap();
        state.queue.is_empty()
            && state.session.as_ref().is_some_and(|session| {
                session.can_send_during_turn(content, !state.pending.is_empty())
            })
    }

    /// Whether a turn has ended normally since this thread was loaded.
    pub(crate) fn finished(&self) -> bool {
        !self.state.lock().unwrap().confirmed_turn_ends.is_empty()
    }

    pub(crate) fn show_notice(&self, text: &str) {
        let Some(core) = self.core.upgrade() else {
            return;
        };
        let mut state = self.state.lock().unwrap();
        let notice = state.notice(text.to_owned());
        state.emit(&core, notice);
        state.changed(&core);
    }

    fn ready_to_send(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.session.is_some() && !state.active() && !state.queue.is_empty() && !state.queue_held
    }

    async fn send_queued(&self) {
        let _operation = self.operations.lock().await;
        let Some(core) = self.core.upgrade() else {
            return;
        };
        let archived = core.overlay(self.summary()).archived;
        let (session, queued, thread_id, seq, messages) = {
            let mut state = self.state.lock().unwrap();
            if archived {
                state.queue_held = true;
            }
            if state.active() || state.queue_held {
                return;
            }
            let Some(session) = state.session.clone() else {
                return;
            };
            let Some(queued) = state.queue.pop_front() else {
                return;
            };
            let messages: Vec<QueuedMessage> = state.queue.iter().cloned().collect();
            state.emit(
                &core,
                ThreadEvent::Queue {
                    messages: messages.clone(),
                },
            );
            (
                session,
                queued,
                state.summary.id.clone(),
                state.seq,
                messages,
            )
        };
        self.persist_queue(&core, &thread_id, seq, messages);
        if self
            .send_now(&core, session, queued.content.clone())
            .await
            .is_err()
        {
            let (thread_id, seq, messages) = {
                let mut state = self.state.lock().unwrap();
                state.queue.push_front(queued);
                state.queue_held = true;
                let messages: Vec<QueuedMessage> = state.queue.iter().cloned().collect();
                state.emit(
                    &core,
                    ThreadEvent::Queue {
                        messages: messages.clone(),
                    },
                );
                (state.summary.id.clone(), state.seq, messages)
            };
            self.persist_queue(&core, &thread_id, seq, messages);
        }
    }

    pub(crate) fn cancel_queued(&self, queue_id: &str) -> Option<QueuedMessage> {
        let core = self.core();
        let (cancelled, thread_id, seq, messages) = {
            let mut state = self.state.lock().unwrap();
            let index = state.queue.iter().position(|entry| entry.id == queue_id)?;
            let cancelled = state.queue.remove(index)?;
            let messages: Vec<QueuedMessage> = state.queue.iter().cloned().collect();
            state.emit(
                &core,
                ThreadEvent::Queue {
                    messages: messages.clone(),
                },
            );
            (cancelled, state.summary.id.clone(), state.seq, messages)
        };
        self.persist_queue(&core, &thread_id, seq, messages);
        Some(cancelled)
    }

    pub(crate) async fn interrupt(&self) -> Result<()> {
        let _operation = self.operations.lock().await;
        let core = self.core();
        let (session, cleared) = {
            let mut state = self.state.lock().unwrap();
            let cleared = if !state.queue.is_empty() {
                state.queue.clear();
                state.emit(
                    &core,
                    ThreadEvent::Queue {
                        messages: Vec::new(),
                    },
                );
                Some((state.summary.id.clone(), state.seq))
            } else {
                None
            };
            (state.session.clone(), cleared)
        };
        if let Some((thread_id, seq)) = cleared {
            self.persist_queue(&core, &thread_id, seq, Vec::new());
        }
        if let Some(session) = session {
            session.interrupt().await?;
        }
        Ok(())
    }

    pub(crate) async fn set_option(
        self: &Arc<Self>,
        params: ThreadSetOptionParams,
    ) -> Result<OptionsResult> {
        let _operation = self.operations.lock().await;
        let core = self.core();
        let (agent_id, live) = {
            let state = self.state.lock().unwrap();
            (state.summary.agent_id.clone(), state.session.is_some())
        };
        let registry = core.registry();
        let agent = registry.get(&agent_id)?;
        if !agent.resume_option_requires_detach(&params.option_id)
            && (live || !agent.resume_option_at_launch(&params.option_id))
        {
            let session = self.attach(None).await?;
            let (generation, revision) = {
                let state = self.state.lock().unwrap();
                (state.generation, state.options_revision)
            };
            let result = core
                .user_agent_call_on(&registry, &agent_id, || {
                    session.set_option(&params.option_id, &params.value)
                })
                .await;
            match result {
                Ok(options) => {
                    let returned = {
                        let _write = self.options_write.lock().unwrap();
                        Self::save_option(
                            &core,
                            &params.thread_id,
                            &params.option_id,
                            &params.value,
                        )?;
                        let mut state = self.state.lock().unwrap();
                        state
                            .unapplied_choices
                            .retain(|(id, _)| id != &params.option_id);
                        if state.generation != generation || state.session.is_none() {
                            return Ok(OptionsResult {
                                options: state.options.clone(),
                            });
                        }
                        let concurrent_update =
                            state.options_revision != revision && state.options != options;
                        let effective = if concurrent_update {
                            state.options.clone()
                        } else {
                            options
                        };
                        if shows_model(&effective, &params.option_id, &params.value) {
                            state.vouched_options = Some((generation, effective.clone()));
                        }
                        if !concurrent_update {
                            let changed = state.options != effective;
                            state.set_options(&effective);
                            state.last_activity = Instant::now();
                            if changed {
                                state.emit(
                                    &core,
                                    ThreadEvent::Options {
                                        options: effective.clone(),
                                    },
                                );
                            }
                        }
                        effective
                    };
                    self.remember_options(&core);
                    return Ok(OptionsResult { options: returned });
                }
                Err(error) if agent.retry_option_on_resume(&params.option_id, &error) => {}
                Err(error) => return Err(error),
            }
        }
        self.attach(Some(&params)).await?;
        let options = self.state.lock().unwrap().options.clone();
        Ok(OptionsResult { options })
    }

    /// Applies what a confirmed turn settles beyond the thread's own options: saved choices its
    /// session could not apply and does not offer are forgotten, and the options it started with
    /// are cached for its agent. Then the options it vouched for are remembered. Unapplied
    /// choices are taken under `options_write`, so a choice the user saves again meanwhile stays.
    fn turn_confirmed(&self, core: &Core, generation: u64, initial: Option<StartingOptions>) {
        {
            let _write = self.options_write.lock().unwrap();
            let (id, forget) = {
                let mut state = self.state.lock().unwrap();
                let confirmed = state
                    .vouched_options
                    .as_ref()
                    .filter(|(vouched, _)| *vouched == generation && state.generation == generation)
                    .map(|(_, options)| options.clone());
                let mut forget = Vec::new();
                if let Some(options) = confirmed {
                    forget = std::mem::take(&mut state.unapplied_choices);
                    forget.retain(|(id, value)| !offers_choice(&options, id, value));
                }
                (state.summary.id.clone(), forget)
            };
            if !forget.is_empty() {
                let forgotten = core.home.change_state(|state| {
                    if let Some(overlay) = state.threads.get_mut(&id) {
                        for (key, value) in &forget {
                            if overlay.options.get(key) == Some(value) {
                                overlay.options.remove(key);
                            }
                        }
                    }
                });
                if let Err(error) = forgotten {
                    core.home.log(&format!(
                        "Could not forget unavailable choices of {id}: {error}"
                    ));
                }
            }
            if let Some((key, options)) = initial {
                if let Err(error) = core
                    .home
                    .change_state(|state| crate::service::cache_options(state, key, options))
                {
                    core.home
                        .log(&format!("Could not cache new session options: {error}"));
                }
            }
        }
        self.remember_options(core);
    }

    /// Keeps the options a live session last reported, so this thread shows them again after the
    /// agent is released or Lunee restarts. Options that offer fewer than the thread showed
    /// before are held back until vouched for; if the session ends first, the thread shows and
    /// remembers the earlier ones again. Writers take `options_write` before reading the state,
    /// so the last writer always stores the newest report.
    fn remember_options(&self, core: &Core) {
        let _write = self.options_write.lock().unwrap();
        let (summary, options, generation, before, vouched) = {
            let state = self.state.lock().unwrap();
            if !state.options_live || !state.options_dirty {
                return;
            }
            let vouched = state
                .vouched_options
                .as_ref()
                .is_some_and(|(generation, options)| {
                    *options == state.options
                        && (*generation == state.generation || state.session.is_none())
                });
            let held = state
                .options_before
                .as_ref()
                .is_some_and(|before| offers_fewer(&state.options, before));
            if held && !vouched && state.session.is_some() {
                return;
            }
            (
                state.summary.clone(),
                state.options.clone(),
                state.generation,
                state.options_before.clone(),
                vouched,
            )
        };
        let mut remembered = options;
        if !vouched {
            let before = before.unwrap_or_else(|| core.cached_thread_options(&summary).0.options);
            if offers_fewer(&remembered, &before) {
                let mut state = self.state.lock().unwrap();
                if state.generation != generation || state.options != remembered {
                    return;
                }
                if state.session.is_some() {
                    state.options_before = Some(before);
                    return;
                }
                remembered = shown_again(before, &remembered);
                lunee_agent_api::normalize_option_danger(&mut remembered);
                state.options.clone_from(&remembered);
                let options = remembered.clone();
                state.emit(core, ThreadEvent::Options { options });
            }
        }
        {
            let mut state = self.state.lock().unwrap();
            if state.options == remembered {
                state.options_dirty = false;
                state.options_before = None;
            }
        }
        if let Err(error) = core.store.set_thread_options(&summary.id, &remembered) {
            self.state.lock().unwrap().options_dirty = true;
            core.home.log(&format!(
                "Could not remember options of {}: {error}",
                summary.id
            ));
        }
    }

    fn save_option(core: &Core, thread_id: &str, id: &str, value: &str) -> Result<()> {
        core.home.change_state(|state| {
            let options = &mut state
                .threads
                .entry(thread_id.to_owned())
                .or_default()
                .options;
            remove_incompatible_option(thread_id, options, id);
            options.insert(id.to_owned(), value.to_owned());
        })
    }

    pub(crate) async fn respond(self: &Arc<Self>, params: ThreadRespondParams) -> Result<()> {
        if params.resolution == RequestResolution::TimedOut {
            return Err(bad_request("Only the host can time out a request"));
        }
        if let Some(index) = self.take_question(&params.request_id) {
            let thread = self.clone();
            // A client that disconnects meanwhile must not leave the question claimed.
            return tokio::spawn(async move { thread.answer_question(index, params).await })
                .await
                .map_err(internal)?;
        }
        self.respond_pending(params).await
    }

    async fn respond_pending(self: &Arc<Self>, params: ThreadRespondParams) -> Result<()> {
        let _operation = self.operations.lock().await;
        let (session, generation) = {
            let mut state = self.state.lock().unwrap();
            if params.resolution == RequestResolution::TimedOut {
                let Some((_, timer)) = state.auto_denials.get(&params.request_id) else {
                    return Ok(());
                };
                if timer.id() != tokio::task::id() || !self.core().auto_deny(&state.summary.id) {
                    return Ok(());
                }
                state.auto_denials.remove(&params.request_id);
            }
            if !state.pending.contains_key(&params.request_id) {
                return Err(not_found("Request is no longer pending"));
            }
            (
                state
                    .session
                    .clone()
                    .ok_or_else(|| bad_request("Thread is not attached"))?,
                state.generation,
            )
        };
        let result = session
            .respond(&params.request_id, params.resolution.clone())
            .await;
        let core = self.core();
        if let Err(error) = result {
            if params.resolution == RequestResolution::TimedOut {
                let mut state = self.state.lock().unwrap();
                if state.generation == generation
                    && !state.auto_denials.contains_key(&params.request_id)
                {
                    if let Some(&index) = state.pending.get(&params.request_id) {
                        state.set_deadline(&core, index, None);
                        let notice =
                            state.notice(format!("Could not decline the tool request: {error}"));
                        state.emit(&core, notice);
                    }
                }
            }
            return Err(error);
        }
        {
            let mut state = self.state.lock().unwrap();
            if state.generation == generation {
                if let Some(event) = state.resolve(&params.request_id, params.resolution) {
                    state.emit(&core, event);
                    state.update_status();
                    state.changed(&core);
                }
            }
        }
        if self.ready_to_send() {
            let thread = self.clone();
            tokio::spawn(async move { thread.send_queued().await });
        }
        Ok(())
    }

    /// Claims an open question, so nothing else settles it while its answer is on its way.
    fn take_question(&self, id: &str) -> Option<usize> {
        self.state.lock().unwrap().questions.remove(id)
    }

    /// Sends the answer to a question the agent did not wait on as the user's next message.
    async fn answer_question(
        self: &Arc<Self>,
        index: usize,
        params: ThreadRespondParams,
    ) -> Result<()> {
        let core = self.core();
        let ThreadRespondParams {
            request_id,
            resolution,
            ..
        } = params;
        let content = {
            let mut state = self.state.lock().unwrap();
            let content = match (&state.items[index].kind, &resolution) {
                (_, RequestResolution::Cancelled) => Ok(None),
                (
                    ItemKind::Request(InteractionRequest {
                        body: RequestBody::Questions { questions },
                        ..
                    }),
                    RequestResolution::Answered { answers },
                ) => answer_text(questions, answers)
                    .map(|text| Some(vec![ContentBlock::Text { text }])),
                _ => Err(bad_request("Resolution does not match the question")),
            };
            if let Ok(Some(content)) = &content {
                state.sent_answers.push(content.clone());
            }
            content
        };
        let sent = match content {
            Ok(Some(content)) => {
                let sent = self.send(content.clone(), None, SendGate::default()).await;
                if sent.is_err() {
                    let mut state = self.state.lock().unwrap();
                    state.sent_answers.retain(|answer| *answer != content);
                }
                sent.map(|_| ())
            }
            Ok(None) => Ok(()),
            Err(error) => Err(error),
        };
        let mut state = self.state.lock().unwrap();
        // The timeline may have been rebuilt from history without the question meanwhile.
        if state.items.get(index).is_some_and(|item| {
            matches!(&item.kind, ItemKind::Request(request) if request.request_id == request_id)
        }) {
            state.questions.insert(request_id.clone(), index);
        }
        if sent.is_ok() {
            if let Some(event) = state.resolve(&request_id, resolution) {
                state.emit(&core, event);
            }
        }
        state.update_status();
        state.changed_without_bump(&core);
        sent
    }

    pub(crate) fn mark_claude_history(
        &self,
        listed: &ThreadSummary,
        hint: Option<&str>,
        mark: &str,
    ) -> Result<crate::storage::Changes> {
        let core = self.core();
        let mut state = self.state.lock().unwrap();
        if state.session.is_none() {
            return core
                .store
                .mark(listed, hint, mark, &core.overlay(listed.clone()).title);
        }
        // A live rename can arrive before the corresponding JSONL row.
        let mut live = state.summary.clone();
        if live.title == listed.title {
            state.awaiting_title_write = false;
        } else if !state.awaiting_title_write {
            live.title.clone_from(&listed.title);
        }
        let thread = core.overlay(live.clone());
        let changes = core.store.mark(&live, hint, mark, &thread.title)?;
        if state.summary.title != live.title {
            state.summary.title = live.title;
            state.emit(&core, ThreadEvent::Summary { thread });
        }
        Ok(changes)
    }

    pub(crate) fn set_native_title(&self, title: String) {
        let core = self.core();
        let mut state = self.state.lock().unwrap();
        if state.summary.title == title {
            return;
        }
        state.summary.title = title;
        state.summary.internal = crate::storage::classified(&state.summary);
        if state.session.is_some() && traits(&state.summary.agent_id).writes_title_later {
            state.awaiting_title_write = true;
            state.changed_without_bump(&core);
        } else {
            let thread = core.overlay(state.summary.clone());
            state.emit(&core, ThreadEvent::Summary { thread });
        }
    }

    pub(crate) fn overlay_changed(self: &Arc<Self>) -> ThreadSummary {
        let core = self.core();
        let mut state = self.state.lock().unwrap();
        let thread = core.overlay(state.summary.clone());
        for (id, index) in state.pending.clone() {
            let ItemKind::Request(request) = &state.items[index].kind else {
                continue;
            };
            if !request.can_auto_deny || state.auto_denials.contains_key(&id) == thread.auto_deny {
                continue;
            }
            if thread.auto_deny && request.expires_at.is_some() {
                continue;
            }
            let deadline = if thread.auto_deny {
                Some(state.schedule_auto_deny(self, &id))
            } else {
                state.cancel_auto_deny(&id);
                None
            };
            state.set_deadline(&core, index, deadline);
        }
        state.emit(
            &core,
            ThreadEvent::Summary {
                thread: thread.clone(),
            },
        );
        core.publish(ServerEvent::ThreadsUpserted {
            threads: vec![thread.clone()],
        });
        thread
    }

    pub(crate) fn acknowledge_failure(&self, failure_id: &str) -> ThreadSummary {
        let core = self.core();
        let mut state = self.state.lock().unwrap();
        if state.summary.status == ThreadStatus::Error
            && state.summary.unseen_failure_id.as_deref() == Some(failure_id)
        {
            state.summary.unseen_failure_id = None;
            state.changed_without_bump(&core);
        }
        core.overlay(state.summary.clone())
    }

    pub(crate) async fn detach(&self, force: bool) -> Result<()> {
        let _operation = self.operations.lock().await;
        let agent_id = self.state.lock().unwrap().summary.agent_id.clone();
        self.release(Release::Detach { force }).await?;
        let core = self.core();
        core.registry()
            .release_requested(&agent_id, || core.sessions.has_live(&agent_id))
            .await;
        Ok(())
    }

    pub(crate) async fn rollback(&self, params: &ThreadRollbackParams) -> Result<ThreadOpenResult> {
        let _operation = self.operations.lock().await;
        let summary = self.state.lock().unwrap().editable_history()?;
        let core = self.core();
        core.check_agent_enabled(&summary.agent_id)?;
        let registry = core.registry();
        let agent = registry.get(&summary.agent_id)?;
        if !agent.history_edit_capabilities().rollback_conversation {
            return Err(bad_request("Agent does not support conversation rollback"));
        }
        let _history_guard = core.history_edits.write().await;
        self.release(Release::Edit(params)).await?;
        let last_seen_native_id = {
            let state = self.state.lock().unwrap();
            state.check_rollback(params)?;
            state
                .native_user_ids
                .get(&params.last_seen_user_message_id)
                .map_or(params.last_seen_user_message_id.as_str(), String::as_str)
                .to_owned()
        };
        core.user_agent_call_on(&registry, &summary.agent_id, || {
            agent.rollback_conversation(
                &summary.native_id,
                summary.cwd.as_deref().map(Path::new),
                &params.before_turn_id,
                &last_seen_native_id,
            )
        })
        .await?;
        if let Err(error) = core.home.change_state(|state| {
            state
                .threads
                .entry(summary.id.clone())
                .or_default()
                .history_rolled_back = true;
        }) {
            core.home.log(&format!(
                "Could not record history rollback for {}: {error}",
                summary.id
            ));
        }
        self.reload_after_rollback(&summary).await?;
        Ok(self.snapshot(None, false))
    }

    async fn retry_history_reload(&self) -> Result<()> {
        let _operation = self.operations.lock().await;
        let summary = {
            let state = self.state.lock().unwrap();
            if !state.history_reload_needed {
                return Ok(());
            }
            state.summary.clone()
        };
        let core = self.core();
        let _history_guard = core.history_edits.write().await;
        self.reload_after_rollback(&summary).await
    }

    async fn reload_after_rollback(&self, summary: &ThreadSummary) -> Result<()> {
        let core = self.core();
        let registry = core.registry();
        let transcript = core
            .user_agent_call_on(&registry, &summary.agent_id, || async {
                let agent = registry.get(&summary.agent_id)?;
                core.read_authoritative_history_items(&agent, summary).await
            })
            .await;
        let mut state = self.state.lock().unwrap();
        if transcript.is_ok() || !state.history_reload_needed {
            state.clear_items();
            let error = match transcript {
                Ok(transcript) => {
                    for draft in transcript.items {
                        state.item(draft);
                    }
                    state.merge_history_usage(transcript.usage);
                    None
                }
                Err(error) => Some(error),
            };
            state.history_reload_needed = error.is_some();
            state.update_status();
            state.index_dirty = true;
            state.summary.updated_at = state.summary.updated_at.max(now());
            state.events.clear();
            state.seq += 1;
            core.thread_changed(state.summary.clone());
            core.publish(ServerEvent::AppResync {});
            return error.map_or(Ok(()), Err).map_err(rollback_reload_error);
        }
        transcript.map(|_| ()).map_err(rollback_reload_error)
    }

    /// Runs beside the conversation, so it holds no operation lock while the agent answers.
    pub(crate) async fn side_question(self: &Arc<Self>, question: &str) -> Result<String> {
        let core = self.core();
        let agent_id = self.state.lock().unwrap().summary.agent_id.clone();
        let capabilities = core.agent_info(&agent_id).await?.capabilities;
        if !capabilities.side_question {
            return Err(bad_request("Agent does not support side questions"));
        }
        let session = {
            let _operation = self.operations.lock().await;
            if self.state.lock().unwrap().side_question_pending {
                return Err(AgentError::new(
                    ErrorCode::Busy,
                    "A side question is already in progress",
                ));
            }
            let session = self.attach(None).await?;
            self.state.lock().unwrap().side_question_pending = true;
            session
        };
        let _pending = SideQuestion(self);
        let earlier = if capabilities.side_question_history {
            self.state.lock().unwrap().side_answers.clone()
        } else {
            Vec::new()
        };
        let registry = core.registry();
        let answer = core
            .user_agent_call_on(&registry, &agent_id, || {
                session.side_question(question, &earlier)
            })
            .await?;
        let id = crate::home::secret(8)?;
        self.change_side_answers(&core, |answers| {
            answers.push(SideAnswer {
                id,
                ts: now(),
                question: question.to_owned(),
                answer: answer.clone(),
            });
            let mut bytes = 0;
            let kept = answers
                .iter()
                .rev()
                .take(RETAINED_SIDE_ANSWERS)
                .take_while(|side| {
                    bytes += side.question.len() + side.answer.len();
                    bytes <= SIDE_ANSWER_BYTES
                })
                .count();
            answers.drain(..answers.len() - kept.max(1));
        });
        Ok(answer)
    }

    pub(crate) fn clear_side_answers(&self) {
        self.change_side_answers(&self.core(), Vec::clear);
    }

    fn change_side_answers(&self, core: &Core, change: impl FnOnce(&mut Vec<SideAnswer>)) {
        let _write = self.side_answers_write.lock().unwrap();
        let (id, answers) = {
            let mut state = self.state.lock().unwrap();
            change(&mut state.side_answers);
            let answers = state.side_answers.clone();
            state.emit(
                core,
                ThreadEvent::SideAnswers {
                    answers: answers.clone(),
                },
            );
            (state.summary.id.clone(), answers)
        };
        // A thread deleted while its agent was answering keeps no record.
        let known = core
            .sessions
            .get(&id)
            .is_some_and(|thread| std::ptr::eq(thread.as_ref(), self));
        if !known {
            return;
        }
        if let Err(error) = core.home.write_side_answers(&id, &answers) {
            core.home
                .log(&format!("Could not save side answers of {id}: {error}"));
        }
    }

    pub(crate) async fn rewind_files(
        self: &Arc<Self>,
        user_message_id: &str,
        dry_run: bool,
    ) -> Result<RewindFilesResult> {
        let _operation = self.operations.lock().await;
        let summary = self.state.lock().unwrap().editable_history()?;
        let core = self.core();
        core.check_agent_enabled(&summary.agent_id)?;
        let registry = core.registry();
        let capabilities = registry.get(&summary.agent_id)?.history_edit_capabilities();
        if dry_run && !capabilities.preview_rewind_files {
            return Err(bad_request("Agent does not support file rewind previews"));
        }
        if !dry_run && !capabilities.rewind_files {
            return Err(bad_request("Agent does not support file rewind"));
        }
        let session = self.attach(None).await?;
        let _guard = registry.enter(&summary.agent_id, true).await?;
        session.rewind_files(user_message_id, dry_run).await
    }

    pub(crate) fn background_processes(&self) -> usize {
        let session = self.state.lock().unwrap().session.clone();
        session.map_or(0, |session| session.background_processes())
    }

    async fn release(&self, reason: Release<'_>) -> Result<()> {
        let core = self.core();
        let agent_id = {
            let state = self.state.lock().unwrap();
            if state.session.is_none() {
                return Ok(());
            }
            if !state.may_release(reason) {
                return Ok(());
            }
            state.summary.agent_id.clone()
        };
        let registry = core.registry();
        let _guard = if registry.get(&agent_id).is_ok() {
            registry.enter(&agent_id, false).await.ok()
        } else {
            None
        };
        let background = self.background_processes();
        let (session, id) = {
            let mut state = self.state.lock().unwrap();
            if let Release::Edit(params) = reason {
                state.check_rollback(params)?;
            }
            if background > 0 {
                match reason {
                    Release::Idle(_) => return Ok(()),
                    Release::Shutdown
                    | Release::Detach { force: true }
                    | Release::Restart {
                        allow_background: true,
                    } => {}
                    Release::Edit(params) if params.allow_background_release == Some(true) => {}
                    _ => {
                        return Err(AgentError::new(
                            ErrorCode::BackgroundWork,
                            format!("{background} background process(es) in this agent runtime are still running"),
                        ));
                    }
                }
            }
            if !matches!(reason, Release::Shutdown) && !state.pending.is_empty() {
                return Err(AgentError::new(
                    ErrorCode::Busy,
                    "Thread has unanswered requests",
                ));
            }
            if !state.may_release(reason) {
                return Ok(());
            }
            let Some(session) = state.session.take() else {
                return Ok(());
            };
            state.send_held_tools(&core);
            state.generation += 1;
            state.queue_held = true;
            state.cancel_pending(&core, |_| true);
            state.summary.live = false;
            state.summary.resumable &= session.resumable();
            state.status = ThreadStatus::Idle;
            state.update_status();
            state.changed_without_bump(&core);
            (session, state.summary.id.clone())
        };
        self.remember_options(&core);
        let reason = match reason {
            Release::Shutdown => "shutdown",
            Release::Edit(_) => "history edit",
            Release::Restart { .. } => "option change",
            Release::Idle(_) => "idle",
            Release::Detach { .. } => "user detach",
        };
        core.home.log(&format!(
            "Released {id} ({reason}); {background} background process(es) were running"
        ));
        session.detach().await;
        self.persist_log(&core, &id, &session);
        registry.request_release(&agent_id);
        Ok(())
    }

    async fn maintain(&self, idle: Option<Duration>) {
        let Ok(_operation) = self.operations.try_lock() else {
            return;
        };
        // An archived thread cannot be resumed, so there is nothing to keep its agent warm for.
        let archived = self.core().overlay(self.summary()).archived;
        if let Some(idle) = archived.then_some(Duration::ZERO).or(idle) {
            let _ = self.release(Release::Idle(idle)).await;
        }
        let mut state = self.state.lock().unwrap();
        if let Some(session) = &state.session {
            if state
                .raw_saved_at
                .is_none_or(|saved| saved < state.last_activity)
            {
                self.persist_log(&self.core(), &state.summary.id, session);
                state.raw_saved_at = Some(Instant::now());
            }
        }
    }

    pub(crate) async fn shutdown(&self) {
        let _operation = self.operations.lock().await;
        let _ = self.release(Release::Shutdown).await;
    }

    pub(crate) fn raw(&self, params: ThreadRawParams) -> Result<ThreadRawResult> {
        let state = self.state.lock().unwrap();
        let core = self.core();
        let mut entries = if let Some(session) = &state.session {
            let entries = session.wire_log().snapshot();
            core.home.write_raw(&params.thread_id, &entries)?;
            entries
        } else {
            core.home.read_raw(&params.thread_id)?
        };
        let prefix = raw_prefix_len(&entries);
        let limit = page_limit(params.limit, 500, 5000).max(prefix);
        entries.drain(prefix..prefix.max(entries.len().saturating_sub(limit - prefix)));
        Ok(ThreadRawResult { entries })
    }

    fn persist_log(&self, core: &Core, id: &str, session: &Arc<dyn Session>) {
        if let Err(error) = core.home.write_raw(id, &session.wire_log().snapshot()) {
            core.home.log(&format!("Wire log write failed: {error}"));
        }
    }
}

fn raw_prefix_len(entries: &[RawEntry]) -> usize {
    if !entries
        .first()
        .is_some_and(|entry| entry.direction == RawDirection::Spawn)
    {
        return 0;
    }
    let mut prefix = 1;
    let mut initialize = None;
    for entry in entries.iter().skip(1).take(3) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&entry.text) else {
            break;
        };
        match value["method"].as_str() {
            Some("initialize") => initialize = value.get("id").cloned(),
            Some("initialized") => {}
            None if initialize.as_ref().is_some_and(|id| id == &value["id"]) => {}
            _ => break,
        }
        prefix += 1;
    }
    prefix
}

fn shown_run(options: &[ConfigOption]) -> TurnRun {
    let shown = |category| {
        options
            .iter()
            .find(|option| option.category == category)
            .map(|option| option.current_value.clone())
            .filter(|value| !value.is_empty() && value != "default")
    };
    TurnRun {
        model: shown(ConfigCategory::Model),
        effort: shown(ConfigCategory::ThoughtLevel),
        thinking_ms: None,
    }
}

/// Whether `options` are `before` with some options missing and none of their own, as an agent
/// that lost its backend reports them. Such an agent has no models to offer: a list with models,
/// or with options of its own, is what the account has now and is remembered as reported.
pub(crate) fn offers_fewer(options: &[ConfigOption], before: &[ConfigOption]) -> bool {
    let has = |options: &[ConfigOption], id: &str| options.iter().any(|option| option.id == id);
    models(options).next().is_none()
        && before.iter().any(|old| !has(options, &old.id))
        && options.iter().all(|option| has(before, &option.id))
}

pub(crate) fn models(options: &[ConfigOption]) -> impl Iterator<Item = &str> {
    options
        .iter()
        .filter(|option| option.category == ConfigCategory::Model)
        .flat_map(|option| option.choices.iter().map(|choice| choice.value.as_str()))
}

/// Whether `options` show `value` as the model; an agent that lost its backend offers no models.
fn shows_model(options: &[ConfigOption], id: &str, value: &str) -> bool {
    options.iter().any(|option| {
        option.id == id && option.category == ConfigCategory::Model && option.current_value == value
    })
}

fn offers_choice(options: &[ConfigOption], id: &str, value: &str) -> bool {
    options
        .iter()
        .any(|option| option.id == id && option.choices.iter().any(|choice| choice.value == value))
}

/// The options a thread shows again when its session ended while showing `shown`, fewer than
/// `before`: `before`, with the options the session showed in place of the earlier ones, so a
/// choice made or refused during the session stays as the agent reported it.
fn shown_again(before: Vec<ConfigOption>, shown: &[ConfigOption]) -> Vec<ConfigOption> {
    before
        .into_iter()
        .map(|earlier| {
            shown
                .iter()
                .find(|option| option.id == earlier.id)
                .cloned()
                .unwrap_or(earlier)
        })
        .collect()
}

fn split_id(id: &str) -> Result<(&str, &str)> {
    id.split_once(':')
        .filter(|(agent, native)| !agent.is_empty() && !native.is_empty())
        .ok_or_else(|| bad_request("Expected a thread id of the form agent:native-id"))
}

fn remove_incompatible_option(thread_id: &str, options: &mut BTreeMap<String, String>, id: &str) {
    if !thread_id.starts_with("codex:") {
        return;
    }
    match id {
        "permissions" => options.remove("sandbox"),
        "sandbox" => options.remove("permissions"),
        _ => None,
    };
}

fn rollback_reload_error(error: AgentError) -> AgentError {
    AgentError::new(
        ErrorCode::DeliveryUnknown,
        format!(
            "Conversation was rolled back, but history reload failed: {}",
            error.message
        ),
    )
}

pub(crate) fn new_summary(
    agent_id: &str,
    native_id: &str,
    title: String,
    cwd: Option<String>,
) -> ThreadSummary {
    let timestamp = now();
    let mut summary = ThreadSummary {
        id: format!("{agent_id}:{native_id}"),
        agent_id: agent_id.into(),
        native_id: native_id.into(),
        title,
        preview: None,
        cwd,
        created_at: Some(timestamp),
        updated_at: timestamp,
        source: ThreadSource::Lunee,
        origin: None,
        status: ThreadStatus::Idle,
        unseen_failure_id: None,
        auto_deny: false,
        open_question: false,
        live: false,
        resumable: true,
        parent: None,
        child_count: 0,
        model: None,
        archived: false,
        pinned: false,
        internal: false,
    };
    summary.internal = crate::storage::classified(&summary);
    summary
}

fn tool_update_interval(item: &Item) -> Duration {
    let bytes = estimated_item_bytes(item, TOOL_UPDATE_SIZE_CAP);
    TOOL_UPDATE_INTERVAL + Duration::from_millis((bytes / TOOL_UPDATE_BYTES_PER_MS) as u64)
}

#[cfg(test)]
impl Sessions {
    pub(crate) fn insert_test_status(&self, core: &Arc<Core>, id: &str, status: ThreadStatus) {
        let mut summary = new_summary("codex", id, id.into(), None);
        summary.status = status;
        let state = Timeline::new(summary);
        self.insert(Arc::new(Thread::new(core, state)));
    }
}

#[cfg(test)]
mod tests;
