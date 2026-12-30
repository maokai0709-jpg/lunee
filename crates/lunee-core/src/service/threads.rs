use super::*;
use crate::sessions::Thread;

impl Core {
    pub(crate) fn overlay(&self, thread: ThreadSummary) -> ThreadSummary {
        self.home
            .read_state(|state| Self::apply_overlay(thread, &state.threads))
    }

    pub(super) fn apply_overlay(
        mut thread: ThreadSummary,
        overlays: &BTreeMap<String, crate::home::ThreadOverlay>,
    ) -> ThreadSummary {
        if let Some(overlay) = overlays.get(&thread.id) {
            if let Some(title) = overlay.title.as_ref().filter(|_| {
                overlay
                    .title_base
                    .as_ref()
                    .is_none_or(|base| *base == thread.title)
            }) {
                thread.title.clone_from(title);
            }
            if let Some(archived) = overlay.archived {
                if !archived || overlay.archived_at.is_none_or(|at| thread.updated_at <= at) {
                    thread.archived = archived;
                }
            }
            thread.auto_deny = overlay.auto_deny;
            if let Some(pinned) = overlay.pinned {
                thread.pinned = pinned;
            }
        }
        thread
    }

    pub(crate) fn remember_created_here(&self, id: &str) {
        if let Err(error) = self.home.change_state(|state| {
            state.threads.entry(id.to_owned()).or_default().created_here = true;
        }) {
            self.home.log(&format!(
                "Could not remember {id} as created in Lunee: {error}"
            ));
        }
    }

    pub(crate) fn set_parent(&self, id: &str, parent: Option<&str>, report: bool) {
        if let Err(error) = self.link_parent(id, parent, report) {
            self.home.log(&format!(
                "Could not link {id} to {}: {error}",
                parent.unwrap_or("none")
            ));
        }
    }

    pub(crate) fn link_parent(&self, id: &str, parent: Option<&str>, report: bool) -> Result<()> {
        let changes = self
            .home
            .change_state(|state| {
                let overlay = state.threads.entry(id.to_owned()).or_default();
                overlay.parent = parent.map(|parent| parent.to_owned());
                overlay.report = report;
            })
            .and_then(|()| self.store.set_parent(id, parent))?;
        self.publish_history(changes);
        Ok(())
    }

    /// Sends the answer of a delegated thread to the thread it works for, once, as a message the
    /// user can see there.
    pub(crate) fn report_to_parent(self: &Arc<Self>, child: Arc<Thread>) {
        let summary = self.overlay(child.summary());
        let pending = |state: &crate::home::State| {
            let overlay = state.threads.get(&summary.id)?;
            overlay.report.then(|| overlay.parent.clone()).flatten()
        };
        if self.home.read_state(pending).is_none() {
            return;
        }
        let claimed = self.home.change_state(|state| {
            let parent = pending(state)?;
            state.threads.get_mut(&summary.id)?.report = false;
            Some(parent)
        });
        let parent = match claimed {
            Ok(Some(parent)) => parent,
            Ok(None) => return,
            Err(error) => {
                child.show_notice(&format!("Could not send the result: {}", error.message));
                return;
            }
        };
        let answer = child
            .last_answer()
            .unwrap_or_else(|| "The session ended without a written answer.".into());
        let core = self.clone();
        tokio::spawn(async move {
            let agent = core
                .agent_info(&summary.agent_id)
                .await
                .map_or_else(|_| summary.agent_id.clone(), |info| info.name);
            let mut shown_in = child;
            let sent = async {
                let thread = core.thread(&parent).await?;
                shown_in = thread.clone();
                let place = core.other_folder(&summary, &thread.summary()).await;
                let content = vec![ContentBlock::Text {
                    text: format!(
                        "Result from {agent} ({}){place}:\n\n{answer}",
                        summary.title
                    ),
                }];
                thread.send_result(content).await
            }
            .await;
            match sent {
                Ok(()) => core.wake_archived_thread(&parent),
                Err(error) => {
                    // The next finished turn of the delegated thread tries again.
                    let kept = core.home.change_state(|state| {
                        if let Some(overlay) = state.threads.get_mut(&summary.id) {
                            overlay.report = true;
                        }
                    });
                    if let Err(error) = kept {
                        core.home
                            .log(&format!("Could not keep an unsent result: {error}"));
                    }
                    shown_in.show_notice(&format!(
                        "Could not send the result of \"{}\": {}",
                        summary.title, error.message
                    ));
                }
            }
        });
    }

    /// Where a delegated thread left its changes, when that is not the folder of its parent.
    async fn other_folder(&self, child: &ThreadSummary, parent: &ThreadSummary) -> String {
        let folder = |cwd: &Option<String>| {
            cwd.as_ref()
                .map(|cwd| crate::files::normalize(Path::new(cwd)))
        };
        let Some(cwd) = folder(&child.cwd).filter(|cwd| Some(cwd) != folder(&parent.cwd).as_ref())
        else {
            return String::new();
        };
        let branch = self.branches(&cwd).await.ok().and_then(|it| it.current);
        branch.map_or_else(
            || format!(", in {}", cwd.display()),
            |branch| format!(", in {} on branch {branch}", cwd.display()),
        )
    }

    pub(crate) fn delegated_by(&self, id: &str) -> Option<String> {
        self.home
            .read_state(|state| state.threads.get(id).and_then(|it| it.parent.clone()))
    }

    pub(crate) fn auto_deny(&self, id: &str) -> bool {
        self.home.read_state(|state| {
            state
                .threads
                .get(id)
                .is_some_and(|overlay| overlay.auto_deny)
        })
    }

    pub(crate) fn created_here(&self, id: &str) -> bool {
        self.home.read_state(|state| {
            state
                .threads
                .get(id)
                .is_some_and(|overlay| overlay.created_here)
        })
    }

    pub(crate) fn overlay_with_live(&self, mut thread: ThreadSummary) -> ThreadSummary {
        if let Some(actor) = self.sessions.get(&thread.id) {
            actor.live_overlay_into(&mut thread);
        }
        self.overlay(thread)
    }

    pub(crate) fn thread_changed(&self, thread: ThreadSummary) {
        let overlaid = self.overlay(thread.clone());
        if let Err(error) = self.store.attached(&thread, &overlaid.title) {
            self.home
                .log(&format!("Could not save attached thread: {error}"));
        }
        if thread.cwd.is_some() {
            self.project_refresh_requested
                .store(true, Ordering::Release);
        }
        self.publish(ServerEvent::ThreadsUpserted {
            threads: vec![overlaid],
        });
        self.push_thread_changed(&thread);
    }

    pub(crate) fn update_thread(&self, params: ThreadUpdateParams) -> Result<ThreadSummary> {
        let existing = self.store.get(&params.thread_id)?;
        let actor = self.sessions.get(&params.thread_id);
        if existing.is_none() && actor.is_none() {
            return Err(not_found("Unknown thread"));
        }
        let archive_changed = params.archived.is_some();
        let title_changed = params.title.is_some();
        let native_title = match (&actor, &existing) {
            (Some(live), _) => live.summary().title,
            (None, Some(thread)) => thread.title.clone(),
            (None, None) => String::new(),
        };
        let current_updated_at = match (&existing, &actor) {
            (Some(thread), Some(live)) => thread.updated_at.max(live.updated_at()),
            (Some(thread), None) => thread.updated_at,
            (None, Some(live)) => live.updated_at(),
            (None, None) => 0,
        };
        self.home.change_state(|state| {
            let overlay = state.threads.entry(params.thread_id.clone()).or_default();
            if let Some(title) = params.title {
                let title = title.trim();
                overlay.title = (!title.is_empty()).then(|| title.to_owned());
                overlay.title_base = overlay.title.is_some().then_some(native_title);
            }
            if let Some(archived) = params.archived {
                overlay.archived = Some(archived);
                overlay.archived_at = archived.then_some(current_updated_at);
            }
            if let Some(enabled) = params.auto_deny {
                overlay.auto_deny = enabled;
            }
            if params.pinned.is_some() {
                overlay.pinned = params.pinned;
            }
        })?;
        if archive_changed {
            self.project_refresh_requested
                .store(true, Ordering::Release);
        }
        if let Some(existing) = existing.as_ref().filter(|_| title_changed) {
            let title = self.overlay(existing.clone()).title;
            self.store.rename(&params.thread_id, &title)?;
        }
        if let Some(actor) = actor {
            return Ok(actor.overlay_changed());
        }
        let thread = self.overlay(existing.unwrap());
        self.publish(ServerEvent::ThreadsUpserted {
            threads: vec![thread.clone()],
        });
        Ok(thread)
    }

    pub(crate) fn acknowledge_failure(
        &self,
        params: ThreadAcknowledgeFailureParams,
    ) -> Result<ThreadSummary> {
        if let Some(thread) = self.sessions.get(&params.thread_id) {
            return Ok(thread.acknowledge_failure(&params.failure_id));
        }
        self.store
            .get(&params.thread_id)?
            .map(|thread| self.overlay_with_live(thread))
            .ok_or_else(|| not_found("Unknown thread"))
    }

    pub(crate) fn archive_candidates(
        &self,
        params: ProjectArchiveParams,
    ) -> Result<Vec<ThreadSummary>> {
        let path = Path::new(&params.path);
        if !path.is_absolute() {
            return Err(bad_request("Expected an absolute project path"));
        }
        let path = files::normalize(path);
        let cwd = path.to_string_lossy();
        let filter = Filter {
            cwd: Some(&cwd),
            ..Filter::default()
        };
        let indexed = self.store.list(
            &filter,
            usize::try_from(i64::MAX).unwrap_or(usize::MAX),
            &self.overlay_json()?,
        )?;
        let candidates: Vec<_> = indexed
            .into_iter()
            .map(|thread| self.overlay_with_live(thread))
            .filter(|thread| {
                params
                    .thread_ids
                    .as_ref()
                    .is_none_or(|ids| ids.contains(&thread.id))
                    && !thread.live
                    && matches!(thread.status, ThreadStatus::Idle | ThreadStatus::Error)
                    && !thread.archived
                    && !thread.pinned
                    && !thread.open_question
            })
            .collect();
        Ok(candidates)
    }

    pub(crate) fn archive_local(
        &self,
        candidates: Vec<ThreadSummary>,
    ) -> Result<ProjectArchiveResult> {
        if candidates.is_empty() {
            return Ok(ProjectArchiveResult {
                archived_count: 0,
                archived_thread_ids: Vec::new(),
                failures: Default::default(),
            });
        }

        let ids = self.home.change_state(|state| {
            candidates
                .into_iter()
                .filter_map(|thread| {
                    let overlay = state.threads.entry(thread.id.clone()).or_default();
                    let currently_archived = overlay.archived == Some(true)
                        && overlay.archived_at.is_none_or(|at| thread.updated_at <= at);
                    if overlay.pinned == Some(true) || currently_archived {
                        return None;
                    }
                    overlay.archived = Some(true);
                    overlay.archived_at = Some(thread.updated_at);
                    Some(thread)
                })
                .collect::<Vec<_>>()
        })?;
        let archived_count = ids.len().try_into().unwrap_or(u32::MAX);
        let archived_thread_ids: Vec<String> = ids.iter().map(|thread| thread.id.clone()).collect();
        if archived_count != 0 {
            self.project_refresh_requested
                .store(true, Ordering::Release);
            for threads in ids.chunks(32) {
                let mut updates = Vec::new();
                for thread in threads {
                    if let Some(actor) = self.sessions.get(&thread.id) {
                        actor.overlay_changed();
                    } else {
                        updates.push(self.overlay(thread.clone()));
                    }
                }
                if !updates.is_empty() {
                    self.publish(ServerEvent::ThreadsUpserted { threads: updates });
                }
            }
        }
        Ok(ProjectArchiveResult {
            archived_count,
            archived_thread_ids,
            failures: Default::default(),
        })
    }

    pub(crate) fn wake_archived_thread(&self, thread_id: &str) {
        let is_archived = self.home.read_state(|state| {
            state
                .threads
                .get(thread_id)
                .is_some_and(|overlay| overlay.archived == Some(true))
        });
        if !is_archived {
            return;
        }
        let cleared = self
            .home
            .change_state(|state| {
                let Some(overlay) = state.threads.get_mut(thread_id) else {
                    return false;
                };
                if overlay.archived != Some(true) {
                    return false;
                }
                overlay.archived = None;
                overlay.archived_at = None;
                true
            })
            .unwrap_or(false);
        if !cleared {
            return;
        }
        self.project_refresh_requested
            .store(true, Ordering::Release);
        if let Some(actor) = self.sessions.get(thread_id) {
            actor.overlay_changed();
        } else if let Ok(Some(existing)) = self.store.get(thread_id) {
            self.publish(ServerEvent::ThreadsUpserted {
                threads: vec![self.overlay(existing)],
            });
        }
    }

    pub fn threads(&self, params: ThreadsListParams) -> Result<ThreadsListResult> {
        let cursor: Option<(i64, String)> = params
            .cursor
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| bad_request("Invalid thread cursor"))?;
        let project = params.project_path.map(|path| {
            files::normalize(Path::new(&path))
                .to_string_lossy()
                .into_owned()
        });
        let limit = page_limit(params.limit, 100, 500);
        let filter = Filter {
            cwd: project.as_deref(),
            agents: params.agent_ids.as_deref(),
            sources: params.sources.as_deref(),
            parent: params.parent_id.as_deref(),
            children: params.include_children.unwrap_or(false),
            archived: params.include_archived.unwrap_or(false),
            include_internal: params.include_internal.unwrap_or(false),
            cursor,
        };
        let mut threads = self.store.list(&filter, limit + 1, &self.overlay_json()?)?;
        let next_cursor = if threads.len() > limit {
            threads.pop();
            let last = threads.last().unwrap();
            Some(serde_json::to_string(&(last.updated_at, &last.id)).map_err(internal)?)
        } else {
            None
        };
        Ok(ThreadsListResult {
            threads: threads
                .into_iter()
                .map(|thread| self.overlay_with_live(thread))
                .collect(),
            next_cursor,
        })
    }

    pub(crate) fn active_threads(&self) -> Result<ThreadsListResult> {
        let deleted: std::collections::HashSet<String> = self.home.read_state(|state| {
            state
                .threads
                .iter()
                .filter(|(_, overlay)| overlay.deleted)
                .map(|(id, _)| id.clone())
                .collect()
        });
        let threads = self
            .store
            .active_roots(&self.sessions.asking())?
            .into_iter()
            .filter(|thread| !deleted.contains(&thread.id))
            .map(|thread| self.overlay_with_live(thread))
            .filter(|thread| {
                matches!(
                    thread.status,
                    ThreadStatus::Running | ThreadStatus::AwaitingInput
                ) || (thread.status == ThreadStatus::Error && thread.unseen_failure_id.is_some())
                    || thread.open_question
            })
            .collect();
        Ok(ThreadsListResult {
            threads,
            next_cursor: None,
        })
    }

    pub(super) fn overlay_json(&self) -> Result<String> {
        self.home
            .read_state(|state| serde_json::to_string(&state.threads))
            .map_err(internal)
    }

    pub fn search(&self, params: SearchParams) -> Result<SearchResult> {
        self.search_threads(params, None, None)
    }

    pub fn search_threads(
        &self,
        params: SearchParams,
        agent: Option<&str>,
        parent: Option<&str>,
    ) -> Result<SearchResult> {
        let hidden: Vec<_> = if params.include_hidden.unwrap_or(false) {
            Vec::new()
        } else {
            self.home.read_state(|state| {
                state
                    .projects
                    .iter()
                    .filter(|(_, project)| project.hidden)
                    .map(|(path, _)| files::normalize(Path::new(path)))
                    .collect()
            })
        };
        let overlays = self.home.read_state(|state| state.threads.clone());
        let mut hits = self.store.search(
            params.query.trim(),
            page_limit(params.limit, 50, 500),
            &serde_json::to_string(&overlays).map_err(internal)?,
            SearchScope {
                agent,
                parent,
                include_internal: params.include_internal.unwrap_or(false),
            },
            |thread| {
                hidden.is_empty()
                    || thread
                        .cwd
                        .as_ref()
                        .is_none_or(|cwd| !hidden.contains(&files::normalize(Path::new(cwd))))
            },
        )?;
        for hit in &mut hits {
            if let Some(actor) = self.sessions.get(&hit.thread.id) {
                actor.live_overlay_into(&mut hit.thread);
            }
            hit.thread = Self::apply_overlay(hit.thread.clone(), &overlays);
        }
        Ok(SearchResult { hits })
    }

    pub fn indexed_thread(&self, id: &str) -> Result<Option<ThreadSummary>> {
        Ok(self
            .store
            .get(id)?
            .map(|thread| self.overlay_with_live(thread)))
    }

    pub fn links(&self) -> Result<Vec<(String, ThreadParent)>> {
        self.store.links()
    }
}
