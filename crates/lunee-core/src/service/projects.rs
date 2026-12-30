use super::*;

impl Core {
    pub(crate) fn projects(&self) -> Result<Vec<Project>> {
        let mut projects = BTreeMap::new();
        for activity in self.store.projects(&self.overlay_json()?)? {
            let mut project = project_at(activity.path.clone());
            project.thread_count = activity.thread_count;
            project.last_activity_at = Some(activity.last_activity_at);
            project.root_thread_count = activity.root_thread_count;
            project.last_root_activity_at = activity.last_root_activity_at;
            projects.insert(activity.path, project);
        }
        self.home.read_state(|state| {
            for (path, overlay) in &state.projects {
                if overlay.added || overlay.hidden {
                    projects
                        .entry(path.clone())
                        .or_insert_with(|| project_at(path.clone()));
                }
                if let Some(project) = projects.get_mut(path) {
                    if let Some(name) = &overlay.name {
                        project.name.clone_from(name);
                    }
                    project.pinned = overlay.pinned;
                    project.hidden = overlay.hidden;
                    project.added = overlay.added;
                    project.scripts.clone_from(&overlay.scripts);
                }
            }
        });
        let mut projects: Vec<_> = projects.into_values().collect();
        projects.sort_by(|left, right| {
            right
                .exists
                .cmp(&left.exists)
                .then_with(|| right.pinned.cmp(&left.pinned))
                .then_with(|| left.name.cmp(&right.name))
                .then_with(|| left.path.cmp(&right.path))
        });
        Ok(projects)
    }

    pub(crate) fn add_project(&self, params: ProjectAddParams) -> Result<Project> {
        let path = files::directory(Path::new(&params.path))?
            .to_string_lossy()
            .into_owned();
        self.home.change_state(|state| {
            let overlay = state.projects.entry(path.clone()).or_default();
            overlay.added = true;
            overlay.hidden = false;
        })?;
        self.project_changed(&path)
    }

    /// Takes the path exactly as `projects.list` reports it, so a paired device's request never
    /// makes the host touch a path it does not already list.
    pub(crate) fn remove_project(&self, params: ProjectAddParams) -> Result<()> {
        let path = params.path;
        let project = self
            .projects()?
            .into_iter()
            .find(|project| project.path == path)
            .ok_or_else(|| not_found("Unknown project"))?;
        if project.thread_count > 0 {
            return Err(bad_request(
                "Sessions still point at this folder, so it stays listed. Hide it instead.",
            ));
        }
        let removed = self.home.change_state(|state| {
            if state
                .projects
                .get(&path)
                .is_some_and(|overlay| overlay.added)
            {
                state.projects.remove(&path);
                true
            } else {
                false
            }
        })?;
        if !removed {
            return Err(bad_request("Only manually added projects can be removed"));
        }
        self.publish_projects();
        Ok(())
    }

    pub(crate) fn update_project(&self, params: ProjectUpdateParams) -> Result<Project> {
        let path = files::normalize(Path::new(&params.path))
            .to_string_lossy()
            .into_owned();
        if !self.projects()?.iter().any(|project| project.path == path) {
            return Err(not_found("Unknown project"));
        }
        self.home.change_state(|state| {
            let overlay = state.projects.entry(path.clone()).or_default();
            if params.name.is_some() {
                overlay.name = params.name;
            }
            if let Some(pinned) = params.pinned {
                overlay.pinned = pinned;
            }
            if let Some(hidden) = params.hidden {
                overlay.hidden = hidden;
            }
        })?;
        self.project_changed(&path)
    }

    pub(crate) fn set_project_scripts(&self, params: ProjectScriptsParams) -> Result<Project> {
        let path = files::normalize(Path::new(&params.path))
            .to_string_lossy()
            .into_owned();
        if !self.projects()?.iter().any(|project| project.path == path) {
            return Err(not_found("Unknown project"));
        }
        let mut seen = std::collections::BTreeSet::new();
        let mut scripts = Vec::with_capacity(params.scripts.len().min(20));
        for (index, script) in params.scripts.into_iter().take(20).enumerate() {
            let name = script.name.trim();
            let command = script.command.trim();
            if name.is_empty() || command.is_empty() {
                return Err(bad_request("Script name and command cannot be empty"));
            }
            if name.chars().count() > 80 || command.chars().count() > 4096 {
                return Err(bad_request("Script name or command is too long"));
            }
            let id = if script.id.trim().is_empty() || !seen.insert(script.id.clone()) {
                let id = format!("script-{}", index + 1);
                if !seen.insert(id.clone()) {
                    return Err(bad_request("Duplicate script id"));
                }
                id
            } else {
                script.id.trim().to_owned()
            };
            scripts.push(ProjectScript {
                id,
                name: name.to_owned(),
                command: command.to_owned(),
                auto_run: script.auto_run,
            });
        }
        self.home.change_state(|state| {
            state.projects.entry(path.clone()).or_default().scripts = scripts;
        })?;
        self.project_changed(&path)
    }

    pub(crate) fn thread_issues(&self, thread_id: &str) -> Result<ThreadIssuesResult> {
        if self.store.get(thread_id)?.is_none() {
            return Err(not_found("Unknown thread"));
        }
        Ok(ThreadIssuesResult {
            issues: self
                .home
                .read_state(|state| state.issues.get(thread_id).cloned())
                .unwrap_or_default(),
        })
    }

    pub(crate) async fn link_issue(
        &self,
        params: ThreadIssueLinkParams,
    ) -> Result<ThreadIssuesResult> {
        let summary = self
            .store
            .get(&params.thread_id)?
            .ok_or_else(|| not_found("Unknown thread"))?;
        let cwd = summary
            .cwd
            .as_deref()
            .ok_or_else(|| bad_request("This thread has no working folder"))?;
        let issue = forge::link_issue(Path::new(cwd), &params.reference).await?;
        let issues = self.home.change_state(|state| {
            let entry = state.issues.entry(params.thread_id.clone()).or_default();
            entry.retain(|linked| linked.id != issue.id);
            entry.push(issue);
            if entry.len() > 20 {
                let excess = entry.len() - 20;
                entry.drain(..excess);
            }
            entry.clone()
        })?;
        Ok(ThreadIssuesResult { issues })
    }

    pub(crate) fn unlink_issue(
        &self,
        params: ThreadIssueUnlinkParams,
    ) -> Result<ThreadIssuesResult> {
        let issues = self.home.change_state(|state| {
            let entry = state.issues.entry(params.thread_id.clone()).or_default();
            entry.retain(|linked| linked.id != params.issue_id);
            let next = entry.clone();
            if entry.is_empty() {
                state.issues.remove(&params.thread_id);
                Vec::new()
            } else {
                next
            }
        })?;
        Ok(ThreadIssuesResult { issues })
    }

    pub(super) fn project_changed(&self, path: &str) -> Result<Project> {
        let projects = self.projects()?;
        let project = projects
            .iter()
            .find(|project| project.path == path)
            .cloned()
            .ok_or_else(|| not_found("Unknown project"))?;
        self.publish(ServerEvent::ProjectsUpdated { projects });
        Ok(project)
    }

    pub(crate) fn publish_projects(&self) {
        match self.projects() {
            Ok(projects) => self.publish(ServerEvent::ProjectsUpdated { projects }),
            Err(error) => self.home.log(&format!("Could not list projects: {error}")),
        }
    }
}
