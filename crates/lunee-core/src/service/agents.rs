use super::*;

impl Core {
    pub(super) async fn refresh_binary_presence(&self) {
        let Ok(_refresh) = self.detection_refresh.try_lock() else {
            return;
        };
        self.refresh_known_binaries().await;
        let missing: Vec<_> = self
            .detection
            .read()
            .unwrap()
            .agents
            .iter()
            .flatten()
            .filter(|info| !info.installed && self.check_agent_enabled(&info.id).is_ok())
            .map(|info| info.id.clone())
            .collect();
        if missing.is_empty() || !self.presence.any_visible() {
            return;
        }
        self.rediscover_missing().await;
        let registry = self.registry();
        let found = {
            let registry = registry.clone();
            tokio::task::spawn_blocking(move || {
                missing
                    .into_iter()
                    .filter_map(|id| registry.get(&id).ok())
                    .filter(|agent| agent.snapshot().is_some_and(|info| info.installed))
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default()
        };
        for agent in found {
            let id = agent.id();
            let Ok(_guard) = registry.enter(id, false).await else {
                continue;
            };
            let mut info = agent.info().await;
            self.merge_agent_rate_limits(&mut info);
            let info = self.current_auth(vec![info]).pop().unwrap();
            let mut detection = self.detection.write().unwrap();
            if let Some(cached) = detection
                .agents
                .iter_mut()
                .flatten()
                .find(|cached| cached.id == id)
            {
                cached.clone_from(&info);
                self.publish(ServerEvent::AgentChanged { agent: info });
            }
        }
    }

    /// Replaces agents whose binary has turned up since they were last looked for, such as one
    /// that was being updated while Lunee started. Callers hold `detection_refresh`.
    pub(super) async fn rediscover_missing(&self) {
        let registry = self.registry();
        let settings = self.home.settings();
        let live = registry
            .ids()
            .filter(|id| self.sessions.has_live(id))
            .cloned()
            .collect();
        let found =
            tokio::task::spawn_blocking(move || registry.refresh_missing(&settings, &live)).await;
        let Ok(Ok(Some((next, retired)))) = found else {
            return;
        };
        retired.retire();
        *self.registry.write().unwrap() = Arc::new(next);
        self.registry_changed.send_replace(());
        tokio::spawn(async move { retired.shutdown().await });
    }

    pub(super) async fn refresh_known_binaries(&self) {
        let candidates: Vec<_> = self
            .detection
            .read()
            .unwrap()
            .agents
            .iter()
            .flatten()
            .filter_map(|info| {
                let path = info.path.as_deref()?;
                Path::new(path).is_absolute().then(|| {
                    (
                        info.id.clone(),
                        std::path::PathBuf::from(path),
                        info.installed,
                    )
                })
            })
            .filter(|(id, _, _)| {
                self.check_agent_enabled(id).is_ok() && !self.sessions.has_live(id)
            })
            .collect();
        if candidates.is_empty() {
            return;
        }
        let checked = tokio::task::spawn_blocking(move || {
            candidates
                .into_iter()
                .filter_map(|(id, path, installed)| {
                    let present = match std::fs::metadata(&path) {
                        Ok(metadata) => metadata.is_file(),
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                        Err(_) => return None,
                    };
                    (present != installed).then_some((id, present))
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        if checked.is_empty() {
            return;
        }
        let mut detection = self.detection.write().unwrap();
        for (id, present) in checked {
            if self.check_agent_enabled(&id).is_err() || self.sessions.has_live(&id) {
                continue;
            }
            if let Some(info) = detection
                .agents
                .iter_mut()
                .flatten()
                .find(|info| info.id == id)
            {
                if info.installed == present {
                    continue;
                }
                info.installed = present;
                self.publish(ServerEvent::AgentChanged {
                    agent: info.clone(),
                });
            }
        }
    }

    pub(crate) fn check_agent_enabled(&self, id: &str) -> Result<()> {
        if id == crate::team::AGENT_ID {
            return Ok(());
        }
        if !self
            .home
            .settings()
            .agents
            .get(id)
            .is_some_and(|config| config.enabled)
        {
            return Err(AgentError::new(
                ErrorCode::AgentUnavailable,
                format!("Agent is disabled: {id}"),
            ));
        }
        Ok(())
    }

    pub async fn agents(self: &Arc<Self>, refresh: bool) -> Vec<AgentInfo> {
        if !refresh {
            if let Some(agents) = self.detection.read().unwrap().agents.as_ref() {
                return self.current_auth(agents.clone());
            }
        }
        let guard = self.detection_refresh.lock().await;
        self.agents_with_lock(refresh, guard).await
    }

    pub(super) async fn agents_with_lock(
        self: &Arc<Self>,
        refresh: bool,
        _lock: tokio::sync::MutexGuard<'_, ()>,
    ) -> Vec<AgentInfo> {
        if !refresh {
            if let Some(agents) = self.detection.read().unwrap().agents.as_ref() {
                return self.current_auth(agents.clone());
            }
        } else {
            self.rediscover_missing().await;
        }
        let previous = self
            .detection
            .read()
            .unwrap()
            .agents
            .clone()
            .unwrap_or_default();
        let mut tasks = tokio::task::JoinSet::new();
        let mut disabled_agents = Vec::new();
        let mut disabled_ids = BTreeSet::new();
        let mut seed_map: BTreeMap<String, AgentInfo> = BTreeMap::new();
        let registry = self.registry();
        for agent in registry.all() {
            if self.check_agent_enabled(agent.id()).is_err() {
                let info = previous
                    .iter()
                    .find(|info| info.id == agent.id())
                    .cloned()
                    .or_else(|| agent.snapshot())
                    .unwrap_or_else(|| crate::registry::disabled_info(agent.id()));
                let entry = AgentInfo {
                    error: info.error.filter(|msg| msg != "Disabled in settings"),
                    rate_limits: Vec::new(),
                    rate_limits_updated_at: None,
                    rate_limits_source: None,
                    rate_limits_external: false,
                    ..info
                };
                disabled_ids.insert(entry.id.clone());
                seed_map.insert(entry.id.clone(), entry.clone());
                disabled_agents.push(entry);
                continue;
            }
            if let Some(snapshot) = previous
                .iter()
                .find(|info| info.id == agent.id())
                .cloned()
                .or_else(|| agent.snapshot())
            {
                seed_map.insert(snapshot.id.clone(), snapshot);
            }
            let agent = agent.clone();
            let Ok(guard) = registry.enter(agent.id(), true).await else {
                continue;
            };
            tasks.spawn(async move {
                let _guard = guard;
                let mut info = agent.info().await;
                if info.id == "codebuddy" && info.installed && info.rate_limits.is_empty() {
                    if let Some((limits, at)) =
                        crate::rate_limits::read_codebuddy_quota(refresh).await
                    {
                        info.rate_limits = limits;
                        info.rate_limits_updated_at = Some(at);
                    }
                }
                info
            });
        }
        let stream_progress = !refresh
            && previous.is_empty()
            && tasks.len() > 1
            && seed_map.values().any(|info| info.installed);
        if stream_progress {
            let mut seeded: Vec<_> = seed_map.values().cloned().collect();
            for info in &mut seeded {
                if !disabled_ids.contains(&info.id) {
                    self.merge_agent_rate_limits(info);
                }
            }
            let seeded = self.current_auth(seeded);
            self.publish(ServerEvent::AgentsUpdated { agents: seeded });
        }
        let mut agents = disabled_agents;
        while let Some(result) = tasks.join_next().await {
            match result {
                Ok(info) => {
                    if stream_progress && !tasks.is_empty() && info.installed {
                        seed_map.insert(info.id.clone(), info.clone());
                        let mut partial: Vec<_> = seed_map.values().cloned().collect();
                        for entry in &mut partial {
                            if !disabled_ids.contains(&entry.id) {
                                self.merge_agent_rate_limits(entry);
                            }
                        }
                        let partial = self.current_auth(partial);
                        self.publish(ServerEvent::AgentsUpdated { agents: partial });
                    }
                    agents.push(info);
                }
                Err(error) => self.home.log(&format!("Agent detection failed: {error}")),
            }
        }
        agents.sort_by(|left, right| left.id.cmp(&right.id));
        let mut agents = self.current_auth(agents);
        let mut detection = self.detection.write().unwrap();
        for info in &mut agents {
            let disabled = disabled_ids.contains(&info.id);
            if !disabled {
                self.apply_agent_rate_limits(info, &detection.external_rate_limits);
            }
            if detection.pending_rate_limits.remove(&info.id) {
                self.publish(ServerEvent::AgentChanged {
                    agent: info.clone(),
                });
            }
        }
        detection.agents = Some(agents.clone());
        self.publish(ServerEvent::AgentsUpdated {
            agents: agents.clone(),
        });
        drop(detection);
        self.refresh_agent_rate_limits(&agents, &disabled_ids);
        agents
    }

    /// Reads rate limits from agents whose quota command is separate from `info()` so a slow or
    /// unavailable backend never delays startup detection or cached option reads.
    pub(super) fn refresh_agent_rate_limits(
        self: &Arc<Self>,
        agents: &[AgentInfo],
        disabled_ids: &BTreeSet<String>,
    ) {
        if self.is_shutting_down() {
            return;
        }
        let registry = self.registry();
        let targets: Vec<_> = agents
            .iter()
            .filter(|info| {
                info.installed && info.error.is_none() && !disabled_ids.contains(&info.id)
            })
            .filter_map(|info| {
                let agent = registry.get(&info.id).ok()?;
                let epoch = self.agent_config_epoch(&info.id);
                Some((info.id.clone(), agent, epoch))
            })
            .collect();
        if targets.is_empty() {
            return;
        }
        let core = Arc::clone(self);
        tokio::spawn(async move {
            let mut tasks = tokio::task::JoinSet::new();
            for (id, agent, epoch) in targets {
                tasks.spawn(async move {
                    let reading = match agent.rate_limits().await {
                        Some(reading) => Some(reading),
                        None if crate::agent_traits::traits(&id).quota_endpoint => {
                            crate::rate_limits::read_codebuddy_quota(false).await
                        }
                        None => None,
                    };
                    (id, epoch, reading)
                });
            }
            while let Some(result) = tasks.join_next().await {
                if let Ok((id, epoch, Some((limits, _)))) = result {
                    if !core.is_shutting_down() && core.agent_config_epoch(&id) == epoch {
                        core.record_agent_rate_limits(&id, limits);
                    }
                }
            }
        });
    }

    pub(super) fn merge_agent_rate_limits(&self, info: &mut AgentInfo) {
        // Exclusive so the compare-and-save of the native snapshot cannot interleave.
        #[allow(clippy::readonly_write_lock)]
        let detection = self.detection.write().unwrap();
        self.apply_agent_rate_limits(info, &detection.external_rate_limits);
    }

    pub(super) fn apply_agent_rate_limits(
        &self,
        info: &mut AgentInfo,
        external: &rate_limits::Feed,
    ) {
        let cached = self
            .home
            .read_state(|state| state.agents.get(&info.id).cloned())
            .unwrap_or_default();
        let observed_at = info.rate_limits_updated_at.unwrap_or_else(now);
        let (native_limits, native_updated_at) = if !info.rate_limits.is_empty()
            && !info.rate_limits_external
            && info.rate_limits_source.is_none()
            && Some(observed_at) >= cached.rate_limits_updated_at
            && self.save_agent_rate_limits(&info.id, &info.rate_limits, observed_at)
        {
            (std::mem::take(&mut info.rate_limits), Some(observed_at))
        } else {
            (cached.rate_limits, cached.rate_limits_updated_at)
        };
        rate_limits::resolve(
            info,
            native_limits,
            native_updated_at,
            external.get(&info.id),
        );
    }

    pub(crate) fn reload_external_rate_limits(&self, next: rate_limits::Feed) {
        let mut detection = self.detection.write().unwrap();
        if detection.external_rate_limits == next {
            return;
        }
        detection.external_rate_limits = next;
        let detection = &mut *detection;
        let Some(agents) = detection.agents.as_mut() else {
            return;
        };
        let mut changed = false;
        for agent in agents.iter_mut() {
            if self.check_agent_enabled(&agent.id).is_err() {
                continue;
            }
            let before = agent.clone();
            agent.rate_limits.clear();
            agent.rate_limits_updated_at = None;
            agent.rate_limits_source = None;
            agent.rate_limits_external = false;
            self.apply_agent_rate_limits(agent, &detection.external_rate_limits);
            changed |= *agent != before;
        }
        if changed {
            self.publish(ServerEvent::AgentsUpdated {
                agents: agents.clone(),
            });
        }
    }

    pub(crate) fn refresh_codebuddy_quota(self: &Arc<Self>) {
        if self.is_shutting_down() || self.check_agent_enabled("codebuddy").is_err() {
            return;
        }
        let epoch = self.agent_config_epoch("codebuddy");
        let core = Arc::clone(self);
        tokio::spawn(async move {
            if let Some((limits, _)) = crate::rate_limits::read_codebuddy_quota(true).await {
                if !core.is_shutting_down() && core.agent_config_epoch("codebuddy") == epoch {
                    core.record_agent_rate_limits("codebuddy", limits);
                }
            }
        });
    }

    pub(crate) fn record_agent_rate_limits(&self, agent_id: &str, limits: Vec<RateLimit>) {
        if limits.is_empty() || self.check_agent_enabled(agent_id).is_err() {
            return;
        }
        let mut detection = self.detection.write().unwrap();
        let observed_at = now();
        if !self.save_agent_rate_limits(agent_id, &limits, observed_at) {
            return;
        }
        let detection = &mut *detection;
        if let Some(agents) = detection.agents.as_mut() {
            if let Some(agent) = agents.iter_mut().find(|agent| agent.id == agent_id) {
                let before = agent.clone();
                rate_limits::resolve(
                    agent,
                    limits,
                    Some(observed_at),
                    detection.external_rate_limits.get(agent_id),
                );
                if *agent != before {
                    self.publish(ServerEvent::AgentChanged {
                        agent: agent.clone(),
                    });
                    self.publish(ServerEvent::AgentsUpdated {
                        agents: agents.clone(),
                    });
                }
                return;
            }
        }
        detection.pending_rate_limits.insert(agent_id.into());
    }

    pub(super) fn save_agent_rate_limits(
        &self,
        agent_id: &str,
        limits: &[RateLimit],
        observed_at: i64,
    ) -> bool {
        let result = self.home.change_state(|state| {
            state.agents.insert(
                agent_id.into(),
                AgentState {
                    rate_limits: limits.to_vec(),
                    rate_limits_updated_at: Some(observed_at),
                },
            );
        });
        if let Err(error) = result {
            self.home.log(&format!(
                "Could not save rate limits for {agent_id}: {error}"
            ));
            return false;
        }
        true
    }

    pub(super) fn current_auth(&self, mut agents: Vec<AgentInfo>) -> Vec<AgentInfo> {
        for info in &mut agents {
            if let Ok(agent) = self.registry().get(&info.id) {
                if let Some(auth) = agent
                    .process_auth()
                    .filter(|auth| *auth != AuthState::Unknown)
                {
                    info.auth.state = auth;
                }
            }
        }
        agents
    }

    pub(crate) async fn agent_info(self: &Arc<Self>, id: &str) -> Result<AgentInfo> {
        if id == crate::team::AGENT_ID {
            return Ok(crate::team::info());
        }
        if let Some(info) = self
            .detection
            .read()
            .unwrap()
            .agents
            .as_ref()
            .and_then(|agents| agents.iter().find(|agent| agent.id == id).cloned())
        {
            return Ok(self.current_auth(vec![info]).pop().unwrap());
        }
        if let Ok(guard) = self.detection_refresh.try_lock() {
            return self
                .agents_with_lock(false, guard)
                .await
                .into_iter()
                .find(|agent| agent.id == id)
                .ok_or_else(|| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        format!("Agent unavailable: {id}"),
                    )
                });
        }
        if self.check_agent_enabled(id).is_err() {
            let info = self
                .registry()
                .get(id)
                .ok()
                .and_then(|agent| agent.snapshot())
                .unwrap_or_else(|| crate::registry::disabled_info(id));
            return Ok(info);
        }
        let registry = self.registry();
        let agent = registry.get(id)?;
        let _guard = registry.enter(id, true).await?;
        let mut info = agent.info().await;
        self.merge_agent_rate_limits(&mut info);
        Ok(self.current_auth(vec![info]).pop().unwrap())
    }

    pub async fn authenticate(&self, params: AuthenticateParams) -> Result<AuthenticateResult> {
        self.check_agent_enabled(&params.agent_id)?;
        let registry = self.registry();
        let agent = registry.get(&params.agent_id)?;
        let result = {
            let _guard = registry.enter(&params.agent_id, true).await?;
            agent.authenticate(&params.method_id).await
        };
        let result = self.auth_result(&params.agent_id, result).await?;
        self.request_history_refresh();
        if params.agent_id != "codex" && result.url.is_none() && result.code.is_none() {
            self.set_agent_auth(&params.agent_id, AuthState::Ok).await;
        }
        Ok(result)
    }

    pub(crate) async fn auth_result<T>(&self, id: &str, result: Result<T>) -> Result<T> {
        if result
            .as_ref()
            .is_err_and(|error| error.code == ErrorCode::AuthRequired)
        {
            self.set_agent_auth(id, AuthState::Required).await;
        }
        result
    }

    pub(crate) async fn set_agent_auth(&self, id: &str, state: AuthState) {
        let _refresh = self.detection_refresh.lock().await;
        self.update_cached_auth(id, state);
    }

    pub(super) fn update_cached_auth(&self, id: &str, state: AuthState) {
        let mut cache = self.detection.write().unwrap();
        let Some(agents) = cache.agents.as_mut() else {
            return;
        };
        if let Some(agent) = agents.iter_mut().find(|agent| agent.id == id) {
            if agent.auth.state == state {
                return;
            }
            agent.auth.state = state;
            self.publish(ServerEvent::AgentsUpdated {
                agents: agents.clone(),
            });
        }
    }

    pub(crate) async fn user_agent_call<T, F: Future<Output = Result<T>>>(
        &self,
        id: &str,
        call: impl FnMut() -> F,
    ) -> Result<T> {
        let registry = self.registry();
        self.user_agent_call_on(&registry, id, call).await
    }

    pub(crate) async fn user_agent_call_on<T, F: Future<Output = Result<T>>>(
        &self,
        registry: &Registry,
        id: &str,
        mut call: impl FnMut() -> F,
    ) -> Result<T> {
        let agent = registry.get(id)?;
        let _guard = registry.enter(id, true).await?;
        let result = call().await;
        if !result
            .as_ref()
            .is_err_and(|error| error.code == ErrorCode::AuthRequired)
        {
            return result;
        }
        self.update_cached_auth(id, AuthState::Required);
        if agent.recover_auth().await? {
            self.update_cached_auth(id, AuthState::Ok);
            self.request_history_refresh();
            let result = call().await;
            if result
                .as_ref()
                .is_err_and(|error| error.code == ErrorCode::AuthRequired)
            {
                self.update_cached_auth(id, AuthState::Required);
            }
            return result;
        }
        result
    }
}
