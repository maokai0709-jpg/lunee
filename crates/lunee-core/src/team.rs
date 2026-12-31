//! Multi-agent sessions: one thread that shows the threads of its members and passes work between
//! them. The members keep their own native sessions; Lunee stores only who belongs to the team.

mod text;

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::{Arc, Mutex, Weak},
};

use lunee_agent_api::{
    async_trait, Agent, AgentError, AgentOptions, EventSink, ItemDraft, Result, SendGate, Session,
    SessionEvent, SessionPage, StartRequest, Transcript, WireLog,
};
use lunee_proto::{rpc::*, *};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::{
    bad_request, not_found, now,
    service::Core,
    sessions::{new_summary, Tap, Thread},
};
use text::Ask;

pub(crate) const AGENT_ID: &str = "team";
const MAX_MEMBERS: usize = 8;
const MAX_FORMER: usize = 24;
/// Handoffs without a word from the user before one waits for a decision.
const MAX_HANDOFFS: usize = 6;
/// Messages whose order is kept.
const MAX_TURNS: usize = 500;
const MAX_ROLE_CHARS: usize = 24;
const MAX_TEXT_BYTES: usize = 8 * 1024;

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Record {
    team: Team,
    /// Members that know the present roles and rules.
    #[serde(default)]
    briefed: BTreeSet<String>,
    /// The threads that were told something, oldest first. Some agents keep no times to sort by.
    #[serde(default)]
    turns: Vec<String>,
    /// What the index needs to list the thread again after it was rebuilt.
    title: String,
    cwd: Option<String>,
    created_at: i64,
}

pub(crate) fn info() -> AgentInfo {
    AgentInfo {
        name: "Multi-agent".into(),
        installed: true,
        capabilities: AgentCapabilities {
            image_input: true,
            mid_turn_input: true,
            resume: true,
            session_management: SessionManagement {
                delete: true,
                ..Default::default()
            },
            ..Default::default()
        },
        ..crate::registry::disabled_info(AGENT_ID)
    }
}

fn same_role(left: &str, right: &str) -> bool {
    left.to_lowercase() == right.to_lowercase()
}

impl Core {
    /// Makes multi-agent sessions available and lists those the index lost.
    pub(crate) fn enable_teams(self: &Arc<Self>) {
        self.registry().set_team(Arc::new(TeamAgent {
            core: Arc::downgrade(self),
        }));
        for (id, record) in self.home.read_state(|state| state.teams.clone()) {
            if matches!(self.store.get(&id), Ok(None)) {
                self.list_team(&id, &record);
            }
        }
    }

    fn list_team(&self, id: &str, record: &Record) {
        let native = id.split_once(':').map_or(id, |(_, native)| native);
        let mut summary = new_summary(AGENT_ID, native, record.title.clone(), record.cwd.clone());
        summary.created_at = Some(record.created_at);
        summary.updated_at = record.created_at;
        self.thread_changed(summary);
    }

    pub(crate) fn team(&self, id: &str) -> Option<Team> {
        self.home
            .read_state(|state| state.teams.get(id).map(|record| record.team.clone()))
    }

    pub(crate) fn teams(&self) -> TeamsResult {
        TeamsResult {
            teams: self.home.read_state(|state| {
                state
                    .teams
                    .values()
                    .map(|record| record.team.clone())
                    .collect()
            }),
        }
    }

    /// The multi-agent session that `thread_id` works in.
    pub(crate) fn team_of(&self, thread_id: &str) -> Option<String> {
        self.home.read_state(|state| {
            state
                .teams
                .values()
                .find(|record| threads(&record.team).any(|id| id == thread_id))
                .map(|record| record.team.thread_id.clone())
        })
    }

    /// The threads of a team that still exist.
    pub(crate) fn team_threads(&self, team: &Team) -> Result<Vec<String>> {
        let mut ids = Vec::new();
        for id in threads(team) {
            if self.sessions.get(id).is_some() || self.store.get(id)?.is_some() {
                ids.push(id.to_owned());
            }
        }
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    fn change_team<T>(&self, id: &str, change: impl FnOnce(&mut Record) -> T) -> Result<T> {
        let (result, team) = self
            .home
            .change_state(|state| {
                let record = state.teams.get_mut(id)?;
                let result = change(record);
                Some((result, record.team.clone()))
            })?
            .ok_or_else(|| not_found("Unknown multi-agent session"))?;
        self.publish(ServerEvent::TeamUpdated { team });
        Ok(result)
    }

    fn check_setup(&self, setup: &TeamSetup) -> Result<()> {
        if !(2..=MAX_MEMBERS).contains(&setup.members.len()) {
            return Err(bad_request(format!(
                "A multi-agent session needs 2 to {MAX_MEMBERS} members"
            )));
        }
        if setup.rules.len() > MAX_TEXT_BYTES {
            return Err(bad_request("The rules are too long"));
        }
        let registry = self.registry();
        for (index, member) in setup.members.iter().enumerate() {
            let role = &member.role;
            if role.is_empty()
                || role.chars().count() > MAX_ROLE_CHARS
                || role.contains(|c: char| c.is_whitespace() || matches!(c, '@' | '/' | '\\' | '#'))
            {
                return Err(bad_request(format!("Invalid role name: {role}")));
            }
            if setup.members[..index]
                .iter()
                .any(|other| same_role(&other.role, role))
            {
                return Err(bad_request(format!("Two members are called {role}")));
            }
            if member.duty.len() > MAX_TEXT_BYTES {
                return Err(bad_request(format!("The duty of {role} is too long")));
            }
            if member.agent_id == AGENT_ID {
                return Err(bad_request("A member needs an agent of its own"));
            }
            registry.get(&member.agent_id)?;
        }
        Ok(())
    }

    fn add_team(
        self: &Arc<Self>,
        setup: TeamSetup,
        title: String,
        cwd: Option<String>,
        first_thread: Option<String>,
    ) -> Result<String> {
        self.enable_teams();
        let native = crate::home::secret(16)?;
        let id = format!("{AGENT_ID}:{native}");
        let mut members = setup.members;
        for (index, member) in members.iter_mut().enumerate() {
            member.id = format!("m{index}-{}", crate::home::secret(4)?);
            member.thread_id = first_thread.clone().filter(|_| index == 0);
        }
        let record = Record {
            team: Team {
                thread_id: id.clone(),
                current: members[0].id.clone(),
                members,
                rules: setup.rules,
                ask_each: setup.ask_each,
                trail: Vec::new(),
                waiting: None,
                former: Vec::new(),
            },
            briefed: BTreeSet::new(),
            turns: Vec::new(),
            title,
            cwd,
            created_at: now(),
        };
        let team = record.team.clone();
        self.home.change_state(|state| {
            state.teams.insert(id.clone(), record.clone());
            state.threads.entry(id.clone()).or_default().created_here = true;
        })?;
        self.publish(ServerEvent::TeamUpdated { team });
        self.list_team(&id, &record);
        Ok(id)
    }

    /// Takes back a team that could not start.
    fn drop_team(&self, id: &str) {
        if let Err(error) = self.forget_team(id) {
            self.home
                .log(&format!("Could not remove an unused session: {error}"));
        }
    }

    pub(crate) async fn start_team(
        self: &Arc<Self>,
        setup: TeamSetup,
        cwd: String,
        content: Vec<ContentBlock>,
        gate: SendGate,
    ) -> Result<String> {
        self.check_setup(&setup)?;
        for member in &setup.members {
            self.check_agent_enabled(&member.agent_id)?;
        }
        let title = lunee_agent_api::prompt_title(&text::plain(&content));
        let title = if title.is_empty() {
            "New thread".into()
        } else {
            title
        };
        let scratch = cwd.trim().is_empty();
        let folder = if scratch {
            self.home.create_scratch_dir(&title)?
        } else {
            crate::files::directory(Path::new(&cwd))?
        };
        let shown = folder.to_string_lossy().into_owned();
        let id = self.add_team(setup, title, Some(shown), None)?;
        let sent = async {
            let thread = self.thread(&id).await?;
            thread.send(content, None, gate).await
        }
        .await;
        if let Err(error) = sent {
            let started = self
                .team(&id)
                .is_some_and(|team| threads(&team).next().is_some());
            if !started {
                if let Some(thread) = self.sessions.get(&id) {
                    let _ = thread.detach(true).await;
                }
                self.drop_team(&id);
                if scratch {
                    // Removes the folder made for this chat only while nothing is in it.
                    let _ = std::fs::remove_dir(&folder);
                }
                return Err(error);
            }
            self.home
                .log(&format!("The first message of {id} failed: {error}"));
        }
        Ok(id)
    }

    /// Continues `thread_id` as the first member of a new team.
    pub(crate) fn create_team(
        self: &Arc<Self>,
        thread_id: &str,
        setup: TeamSetup,
    ) -> Result<ThreadSummary> {
        self.check_setup(&setup)?;
        let source = self
            .indexed_thread(thread_id)?
            .map(|thread| self.overlay_with_live(thread))
            .ok_or_else(|| not_found("Unknown thread"))?;
        if source.agent_id == AGENT_ID || self.team_of(thread_id).is_some() {
            return Err(bad_request("This is already a multi-agent session"));
        }
        if setup.members[0].agent_id != source.agent_id {
            return Err(bad_request(
                "The first member keeps the agent of the thread",
            ));
        }
        if !source.resumable {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "Thread is read-only",
            ));
        }
        if !matches!(source.status, ThreadStatus::Idle | ThreadStatus::Error) {
            return Err(AgentError::new(
                ErrorCode::Busy,
                "Wait for the current turn to finish",
            ));
        }
        let id = self.add_team(
            setup,
            source.title.clone(),
            source.cwd.clone(),
            Some(source.id.clone()),
        )?;
        self.home.change_state(|state| {
            let overlay = state.threads.entry(id.clone()).or_default();
            overlay.pinned = source.pinned.then_some(true);
            state.threads.entry(source.id.clone()).or_default().pinned = None;
        })?;
        self.set_parent(&source.id, Some(&id), false);
        let listed = self
            .store
            .get(&id)?
            .ok_or_else(|| not_found("Unknown thread"))?;
        Ok(self.overlay(listed))
    }

    pub(crate) async fn update_team(self: &Arc<Self>, id: &str, setup: TeamSetup) -> Result<Team> {
        self.check_setup(&setup)?;
        let team = self
            .team(id)
            .ok_or_else(|| not_found("Unknown multi-agent session"))?;
        let mut members = setup.members;
        let mut former = team.former.clone();
        let mut options = Vec::new();
        for member in &mut members {
            let known = team.members.iter().find(|old| old.id == member.id);
            member.thread_id = None;
            let Some(old) = known else {
                member.id = format!("m-{}", crate::home::secret(6)?);
                self.check_agent_enabled(&member.agent_id)?;
                continue;
            };
            if old.agent_id != member.agent_id {
                self.check_agent_enabled(&member.agent_id)?;
                continue;
            }
            member.thread_id.clone_from(&old.thread_id);
            if let Some(thread) = &old.thread_id {
                options.extend(
                    member
                        .options
                        .iter()
                        .filter(|(key, value)| old.options.get(*key) != Some(*value))
                        .map(|(key, value)| (thread.clone(), key.clone(), value.clone())),
                );
            }
        }
        for old in &team.members {
            let kept = members.iter().any(|new| new.thread_id == old.thread_id);
            if let Some(thread_id) = old.thread_id.clone().filter(|_| !kept) {
                former.push(TeamFormerSession {
                    thread_id,
                    role: old.role.clone(),
                    agent_id: old.agent_id.clone(),
                });
            }
        }
        if former.len() > MAX_FORMER {
            return Err(bad_request("This session replaced too many members"));
        }
        let working = self.sessions.get(id).is_some_and(|thread| {
            !matches!(
                thread.summary().status,
                ThreadStatus::Idle | ThreadStatus::Error
            )
        });
        let replaced = team.members.iter().any(|old| {
            !members
                .iter()
                .any(|new| new.id == old.id && new.agent_id == old.agent_id)
        });
        if working && (replaced || !options.is_empty()) {
            return Err(AgentError::new(
                ErrorCode::Busy,
                "Wait for the current turn to finish",
            ));
        }
        let mut pending: Vec<(String, Vec<(String, String)>)> = Vec::new();
        for (thread_id, option_id, value) in options {
            match pending.iter_mut().find(|(id, _)| *id == thread_id) {
                Some((_, changes)) => changes.push((option_id, value)),
                None => pending.push((thread_id, vec![(option_id, value)])),
            }
        }
        for (thread_id, changes) in pending {
            let thread = self.thread(&thread_id).await?;
            let model = thread
                .snapshot(Some(1), true)
                .options
                .iter()
                .find(|option| option.category == ConfigCategory::Model)
                .map(|option| option.id.clone());
            let (models, rest): (Vec<_>, Vec<_>) = changes
                .into_iter()
                .partition(|(option_id, _)| model.as_deref() == Some(option_id.as_str()));
            for (option_id, value) in models.into_iter().chain(rest) {
                thread
                    .set_option(ThreadSetOptionParams {
                        thread_id: thread_id.clone(),
                        option_id,
                        value,
                        allow_background_release: None,
                    })
                    .await?;
            }
        }
        let told = |members: &[TeamMember], rules: &str| {
            let members: Vec<_> = members
                .iter()
                .map(|it| (it.role.clone(), it.duty.clone(), it.read_only))
                .collect();
            (members, rules.to_owned())
        };
        let changed = told(&members, &setup.rules) != told(&team.members, &team.rules);
        self.change_team(id, |record| {
            if changed {
                record.briefed.clear();
            }
            record.briefed.retain(|id| {
                members
                    .iter()
                    .any(|it| it.id == *id && it.thread_id.is_some())
            });
            let team = &mut record.team;
            // A member may have got its session while options were applied.
            for member in &mut members {
                if let Some(now) = team.members.iter().find(|now| {
                    now.id == member.id
                        && now.agent_id == member.agent_id
                        && member.thread_id.is_none()
                }) {
                    member.thread_id.clone_from(&now.thread_id);
                }
            }
            let known = |id: &String| members.iter().any(|member| member.id == *id);
            if !known(&team.current) {
                team.current.clone_from(&members[0].id);
            }
            team.trail.retain(known);
            if team
                .waiting
                .as_ref()
                .is_some_and(|it| !known(&it.from) || it.to.as_ref().is_some_and(|to| !known(to)))
            {
                team.waiting = None;
            }
            team.members = members;
            team.rules = setup.rules;
            team.ask_each = setup.ask_each;
            team.former = former;
            team.clone()
        })
    }

    pub(crate) async fn decide_handoff(self: &Arc<Self>, params: TeamHandoffParams) -> Result<()> {
        let id = &params.thread_id;
        let mut to_index = None;
        let (waiting, team) = self.change_team(id, |record| {
            let team = &mut record.team;
            let waiting = team
                .waiting
                .take()
                .ok_or_else(|| bad_request("No handoff is waiting"))?;
            if params.dismiss {
                return Ok((waiting, team.clone()));
            }
            let to = params.to.as_ref().or(waiting.to.as_ref());
            to_index = team
                .members
                .iter()
                .position(|member| Some(&member.id) == to && member.id != waiting.from);
            if to_index.is_none() {
                team.waiting = Some(waiting);
                return Err(bad_request("Choose the member that takes over"));
            }
            if waiting.reason == TeamWait::Limit {
                team.trail = vec![waiting.from.clone()];
            }
            Ok((waiting, team.clone()))
        })??;
        let Some(to) = to_index else {
            return Ok(());
        };
        let content = handoff_message(&team, &waiting.from, to, &waiting.task);
        let sent = async {
            let thread = self.thread(id).await?;
            thread.send_result(content).await
        }
        .await;
        if let Err(error) = sent {
            self.change_team(id, |record| record.team.waiting = Some(waiting))?;
            return Err(error);
        }
        Ok(())
    }

    /// Dissolves a team, keeping one member's session as the single agent's.
    pub(crate) async fn dissolve_team(
        self: &Arc<Self>,
        thread_id: &str,
        member_id: &str,
    ) -> Result<ThreadSummary> {
        let team = self
            .team(thread_id)
            .ok_or_else(|| not_found("Unknown multi-agent session"))?;
        let member = team
            .members
            .iter()
            .find(|member| member.id == member_id)
            .ok_or_else(|| bad_request("Unknown member"))?;
        let Some(member_thread) = member.thread_id.clone() else {
            return Err(bad_request("The member has no session yet"));
        };
        if self.indexed_thread(&member_thread)?.is_none() {
            return Err(not_found("The member's session no longer exists"));
        }
        let busy = |core: &Core| {
            core.team(thread_id)
                .is_some_and(|team| team.waiting.is_some())
                || core.sessions.get(thread_id).is_some_and(|session| {
                    !matches!(
                        session.summary().status,
                        ThreadStatus::Idle | ThreadStatus::Error
                    ) || session.has_queued()
                })
        };
        if busy(self.as_ref()) {
            return Err(AgentError::new(
                ErrorCode::Busy,
                "Wait for the current turn to finish",
            ));
        }
        if let Some(session) = self.sessions.get(thread_id) {
            session.detach(false).await?;
            if busy(self.as_ref()) {
                return Err(AgentError::new(
                    ErrorCode::Busy,
                    "Wait for the current turn to finish",
                ));
            }
        }
        let team_summary = self
            .indexed_thread(thread_id)?
            .ok_or_else(|| not_found("Unknown multi-agent session"))?;
        let member_title = self.store.get(&member_thread)?.map(|thread| thread.title);
        let children = self.team_children(thread_id, &member_thread)?;
        self.home.change_state(|state| {
            let overlay = state.threads.entry(member_thread.clone()).or_default();
            overlay.parent = None;
            overlay.report = false;
            overlay.title = Some(team_summary.title.clone());
            overlay.title_base = member_title;
            overlay.pinned = team_summary.pinned.then_some(true);
        })?;
        self.link_parent(&member_thread, None, false)?;
        for child in children {
            let report = self.home.read_state(|state| {
                state
                    .threads
                    .get(&child)
                    .is_some_and(|overlay| overlay.report)
            });
            self.link_parent(&child, Some(&member_thread), report)?;
        }
        self.forget_team(thread_id)?;
        self.indexed_thread(&member_thread)?
            .ok_or_else(|| not_found("The member's session no longer exists"))
    }

    /// The sessions that were part of a team, except the one that stays.
    fn team_children(&self, thread_id: &str, keep: &str) -> Result<Vec<String>> {
        let mut ids: Vec<String> = self
            .store
            .children(thread_id)?
            .into_iter()
            .map(|(id, _)| id)
            .filter(|id| id.as_str() != keep)
            .collect();
        ids.extend(self.home.read_state(|state| {
            state
                .threads
                .iter()
                .filter(|(id, overlay)| {
                    id.as_str() != keep && overlay.parent.as_deref() == Some(thread_id)
                })
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>()
        }));
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    /// Forgets a team that could not start or that was dissolved.
    fn forget_team(&self, id: &str) -> Result<()> {
        self.sessions.remove(id);
        let forgotten = self
            .home
            .change_state(|state| {
                state.teams.remove(id);
                state.threads.remove(id);
            })
            .and_then(|()| {
                if let Some(mut summary) = self.store.get(id)? {
                    summary.live = false;
                    self.store.attached(&summary, &summary.title)?;
                }
                self.store.remove(vec![id.to_owned()])
            })?;
        self.publish_history(forgotten);
        Ok(())
    }
}

fn threads(team: &Team) -> impl Iterator<Item = &str> {
    team.members
        .iter()
        .filter_map(|member| member.thread_id.as_deref())
        .chain(team.former.iter().map(|session| session.thread_id.as_str()))
}

/// Whether a message to a member is a handoff from another member.
pub(crate) fn is_handoff(text: &str) -> bool {
    let said = text::without_context(text);
    said.strip_prefix(text::HANDOFF)
        .and_then(|rest| rest.split_once(":\n\n"))
        .is_some_and(|(from, _)| {
            !from.is_empty() && !from.chars().any(|c| c.is_whitespace() || c == ':')
        })
}

fn role_of(team: &Team, thread_id: &str) -> Option<String> {
    team.members
        .iter()
        .find(|member| member.thread_id.as_deref() == Some(thread_id))
        .map(|member| member.role.clone())
        .or_else(|| {
            team.former
                .iter()
                .find(|session| session.thread_id == thread_id)
                .map(|session| session.role.clone())
        })
}

fn handoff_message(team: &Team, from: &str, to: usize, task: &str) -> Vec<ContentBlock> {
    let from = team
        .members
        .iter()
        .find(|member| member.id == from)
        .map_or("?", |member| member.role.as_str());
    let to = &team.members[to].role;
    vec![ContentBlock::Text {
        text: format!("{}{from}:\n\n@{to} {task}", text::HANDOFF)
            .trim_end()
            .to_owned(),
    }]
}

/// The item as the team shows it. Ids of different members never meet.
fn shown(thread_id: &str, item: Item) -> ItemDraft {
    let mut kind = item.kind;
    if let ItemKind::Request(request) = &mut kind {
        request.request_id = format!("{thread_id}#{}", request.request_id);
        request.can_auto_deny = false;
    }
    ItemDraft {
        id: format!("{thread_id}#{}", item.id),
        ts: item.ts,
        turn_id: item.turn_id.map(|id| format!("{thread_id}#{id}")),
        kind,
    }
}

fn notice(id: String, level: NoticeLevel, text: String) -> ItemDraft {
    ItemDraft {
        id,
        ts: Some(now()),
        turn_id: None,
        kind: ItemKind::Notice {
            level,
            detail: None,
            text,
        },
    }
}

struct TeamAgent {
    core: Weak<Core>,
}

impl TeamAgent {
    fn core(&self) -> Result<Arc<Core>> {
        self.core
            .upgrade()
            .ok_or_else(|| AgentError::new(ErrorCode::Busy, "Lunee is shutting down"))
    }
}

#[async_trait]
impl Agent for TeamAgent {
    fn id(&self) -> &str {
        AGENT_ID
    }

    fn snapshot(&self) -> Option<AgentInfo> {
        Some(info())
    }

    async fn info(&self) -> AgentInfo {
        info()
    }

    async fn authenticate(&self, _method_id: &str) -> Result<AuthenticateResult> {
        Err(bad_request("Sign in to the agents of the members"))
    }

    async fn options(
        &self,
        _cwd: Option<&Path>,
        _selected: &BTreeMap<String, String>,
    ) -> Result<AgentOptions> {
        Ok(AgentOptions::default())
    }

    async fn list(&self, _cursor: Option<String>) -> Result<SessionPage> {
        Ok(SessionPage::default())
    }

    async fn read(&self, native_id: &str, _cwd: Option<&Path>) -> Result<Transcript> {
        let core = self.core()?;
        let team = core
            .team(&format!("{AGENT_ID}:{native_id}"))
            .ok_or_else(|| not_found("Unknown multi-agent session"))?;
        let turns = core.home.read_state(|state| {
            let record = state.teams.get(&team.thread_id);
            record.map_or_else(Vec::new, |record| record.turns.clone())
        });
        let mut items = Vec::new();
        let mut read = Vec::new();
        for id in threads(&team) {
            match core.thread(id).await {
                Ok(thread) => read.push((id.to_owned(), thread.with_items(<[Item]>::to_vec))),
                Err(error) => {
                    let role = role_of(&team, id).unwrap_or_default();
                    let text = format!("Could not read the messages of {role}: {error}");
                    let id = format!("{id}#unavailable");
                    items.push(notice(id, NoticeLevel::Error, text));
                }
            }
        }
        items.extend(
            text::in_order(read, &turns)
                .into_iter()
                .map(|(id, item)| shown(&id, item)),
        );
        Ok(Transcript {
            items,
            ..Default::default()
        })
    }

    async fn start(&self, _req: StartRequest, _sink: EventSink) -> Result<Arc<dyn Session>> {
        Err(bad_request("Start a multi-agent session with teams.start"))
    }

    async fn attach(
        &self,
        native_id: &str,
        _cwd: Option<&Path>,
        sink: EventSink,
    ) -> Result<Arc<dyn Session>> {
        let core = self.core()?;
        let id = format!("{AGENT_ID}:{native_id}");
        core.team(&id)
            .ok_or_else(|| not_found("Unknown multi-agent session"))?;
        let (tap, mut events) = mpsc::unbounded_channel::<Arc<ServerEvent>>();
        let session = Arc::new_cyclic(|this| TeamSession {
            this: this.clone(),
            core: self.core.clone(),
            id,
            native_id: native_id.to_owned(),
            sink,
            tap,
            run: Mutex::new(Run::default()),
            log: Arc::new(WireLog::default()),
        });
        let weak = Arc::downgrade(&session);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                let Some(session) = weak.upgrade() else {
                    return;
                };
                session.saw(&event);
            }
        });
        Ok(session)
    }

    async fn delete(&self, native_id: &str, _cwd: Option<&Path>) -> Result<()> {
        self.core()?.home.change_state(|state| {
            state.teams.remove(&format!("{AGENT_ID}:{native_id}"));
        })
    }

    async fn shutdown(&self) {}
}

#[derive(Default)]
struct Run {
    /// The member that works now.
    active: Option<String>,
    /// Its thread reported a running turn, so an idle one means the turn is over.
    started: bool,
    /// The member stopped without ending its turn; the end may still come.
    broke_off: Option<String>,
    /// The user stopped the work, so nothing is handed on.
    stopped: bool,
    /// The turn end that closed the work, until its agent confirms it.
    ended: Option<(String, String)>,
    /// The thread that names the session, and the title it started with.
    naming: Option<(String, String)>,
    notices: u64,
}

struct TeamSession {
    this: Weak<TeamSession>,
    core: Weak<Core>,
    id: String,
    native_id: String,
    sink: EventSink,
    tap: Tap,
    run: Mutex<Run>,
    log: Arc<WireLog>,
}

impl TeamSession {
    fn core(&self) -> Result<Arc<Core>> {
        self.core
            .upgrade()
            .ok_or_else(|| AgentError::new(ErrorCode::Busy, "Lunee is shutting down"))
    }

    fn team(&self) -> Result<Team> {
        self.core()?
            .team(&self.id)
            .ok_or_else(|| not_found("Unknown multi-agent session"))
    }

    fn emit(&self, event: SessionEvent) {
        let _ = self.sink.send(event);
    }

    fn thread_of(&self, member: &str) -> Option<Arc<Thread>> {
        let team = self.team().ok()?;
        let id = team
            .members
            .iter()
            .find(|it| it.id == member)?
            .thread_id
            .clone()?;
        self.core().ok()?.sessions.get(&id)
    }

    /// The member a message goes to.
    fn addressee(team: &Team, content: &[ContentBlock]) -> Result<usize> {
        let text = text::plain(content);
        let named = match text
            .strip_prefix(text::HANDOFF)
            .and_then(|it| it.split_once(":\n\n"))
        {
            // The task may name others.
            Some((_, task)) => {
                let line = task.lines().next().unwrap_or_default();
                text::mentioned(line, &team.members)
                    .into_iter()
                    .take(1)
                    .collect()
            }
            None => text::mentioned(&text, &team.members),
        };
        match named.as_slice() {
            [] => Ok(team
                .members
                .iter()
                .position(|member| member.id == team.current)
                .unwrap_or(0)),
            [index] => Ok(*index),
            _ => Err(bad_request("Name one member at a time")),
        }
    }

    /// Gives `content` to a member and starts its session when it has none.
    async fn give(&self, to: usize, content: Vec<ContentBlock>, gate: SendGate) -> Result<()> {
        let core = self.core()?;
        let team = self.team()?;
        let member = team.members[to].clone();
        {
            let mut run = self.run.lock().unwrap();
            run.active = Some(member.id.clone());
            run.started = false;
            run.broke_off = None;
            run.ended = None;
        }
        let given = self.give_to(&core, &team, to, content, gate).await;
        let mut run = self.run.lock().unwrap();
        if given.is_err() && run.active.as_ref() == Some(&member.id) {
            run.active = None;
        }
        given
    }

    async fn give_to(
        &self,
        core: &Arc<Core>,
        team: &Team,
        to: usize,
        content: Vec<ContentBlock>,
        gate: SendGate,
    ) -> Result<()> {
        let member = &team.members[to];
        core.change_team(&self.id, |record| {
            record.team.current.clone_from(&member.id);
            record.team.trail.push(member.id.clone());
        })?;
        let command = text::plain(&content);
        let named = format!("@{}", member.role);
        let command = command.trim_start().trim_start_matches(&named).trim_start();
        let is_command = command.starts_with('/');
        let content = if is_command {
            // A command of the agent works only as the whole message.
            vec![ContentBlock::Text {
                text: command.to_owned(),
            }]
        } else {
            let full = !core.home.read_state(|state| {
                state
                    .teams
                    .get(&self.id)
                    .is_some_and(|record| record.briefed.contains(&member.id))
            });
            let add = |items: &[Item]| {
                let role = |id: &str| role_of(team, id);
                text::addressed(content, &team.members, to, &team.rules, full, items, role)
            };
            let content = match core.sessions.get(&self.id) {
                Some(thread) => thread.with_items(add),
                None => add(&[]),
            };
            core.change_team(&self.id, |record| {
                record.briefed.insert(member.id.clone());
            })?;
            content
        };
        let result = match &member.thread_id {
            Some(id) => {
                let thread = core.thread(id).await?;
                thread.set_tap(self.tap.clone(), false);
                thread.send(content, None, gate).await.map(|_| ())
            }
            None => self.start_member(core, team, member, content, gate).await,
        };
        if result.is_err() {
            core.change_team(&self.id, |record| {
                record.briefed.remove(&member.id);
            })?;
        }
        result?;
        if !is_command {
            core.change_team(&self.id, |record| {
                let member = record.team.members.iter().find(|it| it.id == member.id);
                record
                    .turns
                    .extend(member.and_then(|it| it.thread_id.clone()));
                let extra = record.turns.len().saturating_sub(MAX_TURNS);
                record.turns.drain(..extra);
            })?;
        }
        let stopped = self.run.lock().unwrap().stopped;
        if stopped {
            if let Some(thread) = self.thread_of(&member.id) {
                thread.interrupt().await?;
            }
        }
        Ok(())
    }

    async fn start_member(
        &self,
        core: &Arc<Core>,
        team: &Team,
        member: &TeamMember,
        content: Vec<ContentBlock>,
        gate: SendGate,
    ) -> Result<()> {
        let cwd = core
            .indexed_thread(&self.id)?
            .and_then(|thread| thread.cwd)
            .ok_or_else(|| bad_request("The folder of this session is unknown"))?;
        let names_session = threads(team).next().is_none();
        let (summary, thread) = core
            .start_with(
                ThreadStartParams {
                    agent_id: member.agent_id.clone(),
                    cwd,
                    content,
                    options: member.options.clone(),
                    client_message_id: None,
                    recover_only: None,
                },
                gate,
                names_session,
            )
            .await?;
        core.change_team(&self.id, |record| {
            let known = record.team.members.iter_mut().find(|it| it.id == member.id);
            if let Some(known) = known {
                known.thread_id = Some(summary.id.clone());
            }
        })?;
        core.set_parent(&summary.id, Some(&self.id), false);
        if names_session {
            self.run.lock().unwrap().naming = Some((summary.id.clone(), summary.title.clone()));
        }
        thread.set_tap(self.tap.clone(), true);
        Ok(())
    }

    /// Shows what happens in the thread of a member.
    fn saw(&self, event: &ServerEvent) {
        match event {
            ServerEvent::ThreadCompleted { thread } => {
                let mut run = self.run.lock().unwrap();
                if let Some((_, end_item_id)) = run.ended.take_if(|(id, _)| *id == thread.id) {
                    drop(run);
                    self.emit(SessionEvent::TurnConfirmed { end_item_id });
                }
            }
            ServerEvent::Thread {
                thread_id, event, ..
            } => {
                let Ok(team) = self.team() else {
                    return;
                };
                let member = team
                    .members
                    .iter()
                    .position(|it| it.thread_id.as_ref() == Some(thread_id));
                self.saw_in(&team, member, thread_id, event);
            }
            _ => {}
        }
    }

    fn saw_in(&self, team: &Team, member: Option<usize>, thread_id: &str, event: &ThreadEvent) {
        let is = |active: &Option<String>| {
            member.is_some_and(|index| active.as_ref() == Some(&team.members[index].id))
        };
        let active = is(&self.run.lock().unwrap().active);
        match event {
            ThreadEvent::ItemAdded { item } | ThreadEvent::ItemUpdated { item } => {
                let draft = shown(thread_id, item.clone());
                let ItemKind::TurnEnd { stop_reason, .. } = item.kind else {
                    self.emit(SessionEvent::Item(draft));
                    return;
                };
                let broke_off = {
                    let mut run = self.run.lock().unwrap();
                    let late = is(&run.broke_off);
                    if late {
                        run.broke_off = None;
                    }
                    late && run.active.is_none()
                };
                if let Some(member) = member.filter(|_| active || broke_off) {
                    self.turn_ended(team, member, thread_id, draft, stop_reason);
                } else if self.run.lock().unwrap().active.is_some() {
                    self.emit(SessionEvent::HandedOver(draft));
                } else {
                    self.emit(SessionEvent::Item(draft));
                }
            }
            ThreadEvent::TextDelta { item_id, delta } => self.emit(SessionEvent::TextDelta {
                item_id: format!("{thread_id}#{item_id}"),
                delta: delta.clone(),
            }),
            ThreadEvent::Commands { commands } if active => {
                self.emit(SessionEvent::Commands(commands.clone()));
            }
            ThreadEvent::Summary { thread } => {
                let mut run = self.run.lock().unwrap();
                if run
                    .naming
                    .as_ref()
                    .is_some_and(|(id, title)| id == thread_id && *title != thread.title)
                {
                    run.naming = None;
                    self.emit(SessionEvent::Title(thread.title.clone()));
                }
                if !active {
                    return;
                }
                let working = !matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Error);
                run.started |= working;
                if run.started && !working {
                    run.broke_off = run.active.take();
                    self.emit(SessionEvent::Status(thread.status));
                }
            }
            _ => {}
        }
    }

    fn turn_ended(
        &self,
        team: &Team,
        member: usize,
        thread_id: &str,
        end: ItemDraft,
        stop_reason: StopReason,
    ) {
        let Ok(core) = self.core() else {
            return;
        };
        let from = &team.members[member];
        let session = core.sessions.get(&self.id);
        let queued = session.as_ref().is_some_and(|thread| thread.has_queued());
        let archived = session.is_some_and(|thread| core.overlay(thread.summary()).archived);
        let stopped = self.run.lock().unwrap().stopped;
        let ask = if stop_reason == StopReason::EndTurn && !stopped {
            core.sessions.get(thread_id).map_or(Ask::Nothing, |thread| {
                let answers = thread.turn_answers();
                answers
                    .iter()
                    .rev()
                    .map(|answer| text::handed_over(answer, &team.members, member))
                    .find(|ask| matches!(ask, Ask::Member(..)))
                    .or_else(|| {
                        answers
                            .last()
                            .map(|answer| text::handed_over(answer, &team.members, member))
                    })
                    .unwrap_or(Ask::Nothing)
            })
        } else {
            Ask::Nothing
        };
        let ask = if queued && ask != Ask::Nothing {
            self.show(
                NoticeLevel::Info,
                &format!(
                    "The handoff of {} was dropped: your waiting message goes first",
                    from.role
                ),
            );
            Ask::Nothing
        } else {
            ask
        };
        let wait = |to: Option<usize>, task, reason| TeamHandoff {
            from: from.id.clone(),
            to: to.map(|index| team.members[index].id.clone()),
            task,
            reason,
        };
        let waiting = match ask {
            Ask::Nothing => None,
            Ask::Unclear(task) => Some(wait(None, task, TeamWait::Unclear)),
            Ask::Member(to, task) => {
                let reason = if team.ask_each || archived {
                    Some(TeamWait::Ask)
                } else if team.trail.len() > MAX_HANDOFFS {
                    Some(TeamWait::Limit)
                } else {
                    None
                };
                match reason {
                    Some(reason) => Some(wait(Some(to), task, reason)),
                    None => {
                        self.pass_on(team, member, to, task, end);
                        return;
                    }
                }
            }
        };
        {
            let mut run = self.run.lock().unwrap();
            run.active = None;
            run.ended = Some((thread_id.to_owned(), end.id.clone()));
        }
        if waiting.is_some() {
            if let Err(error) = core.change_team(&self.id, |record| record.team.waiting = waiting) {
                self.show(
                    NoticeLevel::Error,
                    &format!("Could not keep the handoff: {error}"),
                );
            }
        }
        self.emit(SessionEvent::Item(end));
    }

    /// Hands the work to the next member without the session coming to rest.
    fn pass_on(&self, team: &Team, from: usize, to: usize, task: String, end: ItemDraft) {
        let (from, next) = (&team.members[from], &team.members[to]);
        {
            let mut run = self.run.lock().unwrap();
            run.active = Some(next.id.clone());
            run.started = false;
        }
        self.emit(SessionEvent::HandedOver(end));
        let Some(session) = self.this.upgrade() else {
            return;
        };
        let content = handoff_message(team, &from.id, to, &task);
        let failed = TeamHandoff {
            from: from.id.clone(),
            to: Some(next.id.clone()),
            task,
            reason: TeamWait::Failed,
        };
        tokio::spawn(async move {
            if let Err(error) = session.give(to, content, SendGate::default()).await {
                if let Ok(core) = session.core() {
                    let kept =
                        core.change_team(&session.id, |record| record.team.waiting = Some(failed));
                    if let Err(error) = kept {
                        core.home
                            .log(&format!("Could not keep a failed handoff: {error}"));
                    }
                }
                session.show(NoticeLevel::Error, &error.message);
                session.emit(SessionEvent::Status(ThreadStatus::Error));
            }
        });
    }

    fn show(&self, level: NoticeLevel, text: &str) {
        let count = {
            let mut run = self.run.lock().unwrap();
            run.notices += 1;
            run.notices
        };
        let id = format!("team-notice:{}:{count}", now());
        self.emit(SessionEvent::Item(notice(id, level, text.to_owned())));
    }
}

#[async_trait]
impl Session for TeamSession {
    fn native_id(&self) -> &str {
        &self.native_id
    }

    fn can_send_during_turn(&self, content: &[ContentBlock], _awaiting_input: bool) -> bool {
        let Ok(team) = self.team() else {
            return false;
        };
        let Ok(to) = Self::addressee(&team, content) else {
            // `send` says what is wrong.
            return true;
        };
        let member = &team.members[to];
        if self.run.lock().unwrap().active.as_ref() != Some(&member.id) {
            return false;
        }
        let steers = self.core().is_ok_and(|core| {
            core.registry()
                .get(&member.agent_id)
                .ok()
                .and_then(|agent| agent.snapshot())
                .is_some_and(|info| info.capabilities.mid_turn_input)
        });
        steers
            && self
                .thread_of(&member.id)
                .is_some_and(|thread| thread.takes_during_turn(content))
    }

    async fn send(&self, content: Vec<ContentBlock>) -> Result<()> {
        let team = self.team()?;
        let to = Self::addressee(&team, &content)?;
        let active = self.run.lock().unwrap().active.clone();
        if let Some(active) = active {
            if active != team.members[to].id {
                return Err(AgentError::new(
                    ErrorCode::Busy,
                    "Another member is still working",
                ));
            }
            let thread = self
                .thread_of(&active)
                .ok_or_else(|| AgentError::new(ErrorCode::Busy, "The member is still starting"))?;
            return thread
                .send(content, None, SendGate::default())
                .await
                .map(|_| ());
        }
        self.run.lock().unwrap().stopped = false;
        if !text::plain(&content).starts_with(text::HANDOFF) {
            self.core()?.change_team(&self.id, |record| {
                record.team.trail.clear();
                record.team.waiting = None;
            })?;
        }
        self.give(to, content, SendGate::default()).await
    }

    async fn interrupt(&self) -> Result<()> {
        let active = {
            let mut run = self.run.lock().unwrap();
            run.stopped = true;
            run.active.clone()
        };
        match active.and_then(|member| self.thread_of(&member)) {
            Some(thread) => thread.interrupt().await,
            None => Ok(()),
        }
    }

    async fn set_option(&self, _option_id: &str, _value: &str) -> Result<Vec<ConfigOption>> {
        Err(bad_request("Change the options of a member instead"))
    }

    async fn respond(&self, request_id: &str, resolution: RequestResolution) -> Result<()> {
        let (thread_id, request_id) = request_id
            .split_once('#')
            .ok_or_else(|| not_found("Request is no longer pending"))?;
        let thread = self
            .core()?
            .sessions
            .get(thread_id)
            .ok_or_else(|| not_found("Request is no longer pending"))?;
        thread
            .respond(ThreadRespondParams {
                thread_id: thread_id.to_owned(),
                request_id: request_id.to_owned(),
                resolution,
            })
            .await
    }

    async fn detach(&self) {
        let (Ok(core), Ok(team)) = (self.core(), self.team()) else {
            return;
        };
        for id in threads(&team) {
            let Some(thread) = core.sessions.get(id) else {
                continue;
            };
            thread.clear_tap();
            if let Err(error) = thread.detach(false).await {
                core.home.log(&format!("Could not release {id}: {error}"));
            }
        }
    }

    fn wire_log(&self) -> Arc<WireLog> {
        self.log.clone()
    }

    fn background_processes(&self) -> usize {
        let (Ok(core), Ok(team)) = (self.core(), self.team()) else {
            return 0;
        };
        threads(&team)
            .filter_map(|id| core.sessions.get(id))
            .map(|thread| thread.background_processes())
            .sum()
    }
}
