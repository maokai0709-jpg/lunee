use super::*;

impl Core {
    pub(super) fn option_cache_cwd(&self, cwd: Option<&Path>) -> Option<std::path::PathBuf> {
        let cwd = cwd?;
        let normalized = files::normalize(cwd);
        if self
            .home
            .quick_chat_dirs()
            .iter()
            .any(|dir| normalized.starts_with(dir))
        {
            if let Ok(scratch) = self.home.scratch_root() {
                return Some(scratch);
            }
        }
        Some(normalized)
    }

    pub(crate) async fn agent_mentions(
        self: &Arc<Self>,
        params: AgentMentionsParams,
    ) -> Result<AgentMentionsResult> {
        self.check_agent_enabled(&params.agent_id)?;
        if !self
            .agent_info(&params.agent_id)
            .await?
            .capabilities
            .mention_targets
        {
            return Ok(AgentMentionsResult::default());
        }
        let registry = self.registry();
        let agent = registry.get(&params.agent_id)?;
        let cwd = files::directory(Path::new(&params.cwd))?;
        let targets = self
            .user_agent_call_on(&registry, agent.id(), || agent.mentions(&cwd))
            .await?;
        Ok(AgentMentionsResult { targets })
    }

    /// Resolves `(name, version)` for keying cached options without blocking on full startup
    /// detection when the adapter can report its version directly.
    pub(super) async fn agent_option_context(
        self: &Arc<Self>,
        agent: &Arc<dyn lunee_agent_api::Agent>,
    ) -> Result<(String, Option<String>)> {
        if let Some(info) = self
            .detection
            .read()
            .unwrap()
            .agents
            .as_ref()
            .and_then(|agents| agents.iter().find(|info| info.id == agent.id()).cloned())
        {
            return Ok((info.name, info.version));
        }
        if let Some(version) = agent.version().await {
            let name = agent
                .snapshot()
                .map_or_else(|| agent.id().to_owned(), |info| info.name);
            return Ok((name, Some(version)));
        }
        let info = self.agent_info(agent.id()).await?;
        Ok((info.name, info.version))
    }

    pub(crate) async fn agent_options(
        self: &Arc<Self>,
        params: AgentOptionsParams,
    ) -> Result<AgentOptionsResult> {
        self.check_agent_enabled(&params.agent_id)?;
        let epoch = self.agent_config_epoch(&params.agent_id);
        let registry = self.registry();
        let agent = registry.get(&params.agent_id)?;
        let cwd = match params
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(path) => Some(files::directory(Path::new(path))?),
            None => Some(self.home.scratch_root()?),
        };
        let cache_cwd = self.option_cache_cwd(cwd.as_deref());
        let (agent_name, raw_version) = self.agent_option_context(&agent).await?;
        let selected = params.selected.unwrap_or_default();
        let version = options_version(raw_version.as_deref());
        let key = option_key(
            agent.id(),
            version.as_deref(),
            cache_cwd.as_deref(),
            &selected,
        )?;
        let independent = if agent.options_need_session() && params.prepare != Some(true) {
            self.user_agent_call_on(&registry, agent.id(), || {
                agent.options_without_session(cwd.as_deref())
            })
            .await?
        } else {
            lunee_agent_api::AgentOptions::default()
        };
        let merge_independent = |cached: &mut AgentOptionsResult| {
            if let Some(commands) = agent.native_commands() {
                cached.commands = commands;
            }
            for option in &independent.options {
                if let Some(existing) = cached.options.iter_mut().find(|item| item.id == option.id)
                {
                    if option.category == ConfigCategory::Model && !existing.choices.is_empty() {
                        continue;
                    }
                    *existing = option.clone();
                } else {
                    cached.options.push(option.clone());
                }
            }
        };
        let is_poisoned_cache = |cached: &AgentOptionsResult| {
            if !agent.options_need_session()
                || crate::sessions::models(&cached.options).next().is_some()
            {
                return false;
            }
            let stored_baseline = self.store.agent_model_options(agent.id()).ok().flatten();
            self.home.read_state(|state| {
                fuller_cached_options(
                    state,
                    agent.id(),
                    version.as_deref(),
                    &key,
                    &selected,
                    &cached.options,
                    stored_baseline.as_deref(),
                )
                .is_some()
            })
        };
        if let Some(mut cached) = (params.prepare != Some(true))
            .then(|| {
                self.home
                    .read_state(|state| state.options.get(&key).cloned())
            })
            .flatten()
            .filter(|cached| !is_poisoned_cache(cached))
        {
            merge_independent(&mut cached);
            #[cfg(feature = "acp")]
            ensure_omp_approval_option(agent.id(), Some(&selected), &mut cached.options);
            normalize_agent_options(agent.id(), &mut cached.options);
            self.revalidate_options(&agent, key, cwd, selected, epoch, &cached);
            return Ok(cached);
        }
        // Two-tier lookup: fall back to any cached (agent, version, *, selected) snapshot from
        // another directory so switching projects does not require clicking "Load options" again.
        if params.prepare != Some(true) {
            let fallback = self
                .home
                .read_state(|state| {
                    cached_elsewhere(state, agent.id(), version.as_deref(), &selected).map(
                        |value| AgentOptionsResult {
                            options: value.options.clone(),
                            commands: Vec::new(),
                            needs_session: false,
                        },
                    )
                })
                .filter(|cached| !is_poisoned_cache(cached));
            if let Some(mut cached) = fallback {
                merge_independent(&mut cached);
                #[cfg(feature = "acp")]
                ensure_omp_approval_option(agent.id(), Some(&selected), &mut cached.options);
                normalize_agent_options(agent.id(), &mut cached.options);
                self.revalidate_options(&agent, key, cwd, selected, epoch, &cached);
                return Ok(cached);
            }
        }
        if agent.options_need_session() && params.prepare != Some(true) {
            #[allow(unused_mut)]
            let mut options = independent.options;
            #[cfg(feature = "acp")]
            ensure_omp_approval_option(agent.id(), Some(&selected), &mut options);
            return Ok(AgentOptionsResult {
                options,
                commands: independent.commands,
                needs_session: true,
            });
        }
        let (options, catalog) = self
            .user_agent_call_on(&registry, agent.id(), || async {
                if agent.options_need_session() {
                    agent
                        .prepare_options_catalog(cwd.as_deref(), &selected)
                        .await
                } else {
                    Ok((agent.options(cwd.as_deref(), &selected).await?, Vec::new()))
                }
            })
            .await?;
        let mut result = AgentOptionsResult {
            options: options.options,
            commands: options.commands,
            needs_session: false,
        };
        #[cfg(feature = "acp")]
        ensure_omp_approval_option(agent.id(), Some(&selected), &mut result.options);
        normalize_agent_options(agent.id(), &mut result.options);
        // A model the agent no longer has leaves the session as it started, which is what a
        // session without choices shows.
        let refused = selected.iter().any(|(id, value)| {
            result.options.iter().any(|option| {
                option.id == *id
                    && option.category == ConfigCategory::Model
                    && option.current_value != *value
            })
        });
        let key = if refused {
            option_key(
                agent.id(),
                version.as_deref(),
                cache_cwd.as_deref(),
                &BTreeMap::new(),
            )?
        } else {
            key
        };
        if crate::sessions::models(&result.options).next().is_none() {
            let stored_baseline = self.store.agent_model_options(agent.id()).ok().flatten();
            let degraded = self.home.read_state(|state| {
                fuller_cached_options(
                    state,
                    agent.id(),
                    version.as_deref(),
                    &key,
                    &selected,
                    &result.options,
                    stored_baseline.as_deref(),
                )
                .is_some()
            });
            if degraded {
                return Err(AgentError::new(
                    ErrorCode::AgentUnavailable,
                    format!(
                        "{} did not return its model list. Its service may be temporarily unavailable; try again.",
                        agent_name
                    ),
                ));
            }
            if agent.options_need_session() {
                return Ok(result);
            }
        }
        {
            let epochs = self.agent_config_epochs.lock().unwrap();
            let current = epochs.get(agent.id()).copied().unwrap_or(0);
            if current == epoch {
                self.home.change_state(|state| {
                    cache_options(state, key, result.clone());
                    for (model_selected, model_options) in catalog {
                        let Ok(model_key) = option_key(
                            agent.id(),
                            version.as_deref(),
                            cache_cwd.as_deref(),
                            &model_selected,
                        ) else {
                            continue;
                        };
                        let mut model_result = AgentOptionsResult {
                            options: model_options.options,
                            commands: model_options.commands,
                            needs_session: false,
                        };
                        #[cfg(feature = "acp")]
                        ensure_omp_approval_option(
                            agent.id(),
                            Some(&model_selected),
                            &mut model_result.options,
                        );
                        normalize_agent_options(agent.id(), &mut model_result.options);
                        cache_options(state, model_key, model_result);
                    }
                })?;
            }
        }
        Ok(result)
    }

    /// Served from the cache, options are read again in the background for agents that read them
    /// without starting anything, at most every ten minutes per key, so models the agent's
    /// service added appear without an update of the agent. A change is cached and announced.
    pub(super) fn revalidate_options(
        self: &Arc<Self>,
        agent: &Arc<dyn lunee_agent_api::Agent>,
        key: String,
        cwd: Option<std::path::PathBuf>,
        selected: BTreeMap<String, String>,
        epoch: u64,
        shown: &AgentOptionsResult,
    ) {
        const AGAIN: Duration = Duration::from_secs(600);
        if agent.options_need_session() || !agent.options_are_passive() {
            return;
        }
        {
            let mut checked = self.options_checked.lock().unwrap();
            checked.retain(|_, at| at.elapsed() < AGAIN);
            if checked.contains_key(&key) {
                return;
            }
            checked.insert(key.clone(), std::time::Instant::now());
        }
        let core = Arc::clone(self);
        let agent = Arc::clone(agent);
        let shown = shown.clone();
        tokio::spawn(async move {
            let registry = core.registry();
            let fresh = core
                .user_agent_call_on(&registry, agent.id(), || {
                    agent.options(cwd.as_deref(), &selected)
                })
                .await;
            let fresh = match fresh {
                Ok(fresh) => fresh,
                Err(error) => {
                    core.home.log(&format!(
                        "Could not check the cached options of {}: {error}",
                        agent.id()
                    ));
                    return;
                }
            };
            let mut result = AgentOptionsResult {
                options: fresh.options,
                commands: fresh.commands,
                needs_session: false,
            };
            normalize_agent_options(agent.id(), &mut result.options);
            if result.options == shown.options && result.commands == shown.commands {
                return;
            }
            if crate::sessions::offers_fewer(&result.options, &shown.options) {
                return;
            }
            if core.agent_config_epoch(agent.id()) != epoch {
                return;
            }
            if let Err(error) = core
                .home
                .change_state(|state| cache_options(state, key, result))
            {
                core.home
                    .log(&format!("Could not cache new options: {error}"));
                return;
            }
            core.publish(ServerEvent::AgentOptionsChanged {
                agent_id: agent.id().to_owned(),
            });
        });
    }

    /// What a thread without a running agent shows. The options its own session last reported
    /// come first and are shown as reported. Otherwise the closest agent cache entry is used,
    /// ranked by version, model and folder; older-version entries are a last resort so an agent
    /// update never leaves the composer empty. Live options replace either on attach.
    /// The second value tells where the options came from.
    pub(crate) fn cached_thread_options(
        &self,
        summary: &ThreadSummary,
    ) -> (AgentOptionsResult, CachedOptions) {
        let own = self
            .store
            .thread_options(&summary.id)
            .ok()
            .flatten()
            .filter(|options| options.iter().all(|option| !option.choices.is_empty()));
        let native_commands = self
            .registry()
            .get(&summary.agent_id)
            .ok()
            .and_then(|a| a.native_commands());
        let detection = self.detection.read().unwrap();
        let info = detection
            .agents
            .as_ref()
            .and_then(|agents| agents.iter().find(|info| info.id == summary.agent_id));
        self.home.read_state(|state| {
            let selected = state
                .threads
                .get(&summary.id)
                .map(|overlay| &overlay.options);
            let chosen = |option: &lunee_proto::ConfigOption| {
                selected
                    .and_then(|selected| selected.get(&option.id))
                    .or_else(|| {
                        (option.category == ConfigCategory::Model)
                            .then_some(summary.model.as_ref())
                            .flatten()
                    })
                    .filter(|value| option.choices.iter().any(|choice| &choice.value == *value))
                    .cloned()
            };
            let entries: Vec<_> = state
                .options
                .iter()
                .filter_map(|(key, value)| {
                    let (agent, version, cwd, choices): (
                        String,
                        Option<String>,
                        Option<String>,
                        BTreeMap<String, String>,
                    ) = serde_json::from_str(key).ok()?;
                    (agent == summary.agent_id).then(|| {
                        let current = info
                            .is_none_or(|info| options_version(info.version.as_deref()) == version);
                        (current, cwd == summary.cwd, choices, value)
                    })
                })
                .collect();
            let commands = native_commands.unwrap_or_else(|| {
                entries
                    .iter()
                    .filter(|(_, _, _, value)| !value.commands.is_empty())
                    .max_by_key(|(current, cwd, choices, _)| (*current, *cwd, choices.is_empty()))
                    .map(|(_, _, _, value)| value.commands.clone())
                    .unwrap_or_default()
            });
            #[allow(unused_mut)]
            if let Some(mut options) = own {
                #[cfg(feature = "acp")]
                ensure_omp_approval_option(&summary.agent_id, selected, &mut options);
                let result = AgentOptionsResult {
                    options,
                    commands,
                    needs_session: false,
                };
                return (result, CachedOptions::Own);
            }
            let best = entries
                .iter()
                .filter(|(_, _, choices, value)| {
                    !value.options.is_empty()
                        && choices.iter().all(|(id, wanted)| {
                            value.options.iter().any(|option| {
                                &option.id == id && chosen(option).as_ref() == Some(wanted)
                            })
                        })
                })
                .max_by_key(|(current, cwd, choices, value)| {
                    let model = value
                        .options
                        .iter()
                        .find(|option| option.category == ConfigCategory::Model)
                        .is_some_and(|model| chosen(model).as_ref() == Some(&model.current_value));
                    (*current, model, *cwd, !choices.is_empty())
                });
            let fits = best.is_some_and(|(_, _, choices, value)| {
                value
                    .options
                    .iter()
                    .find(|option| option.category == ConfigCategory::Model)
                    .is_none_or(|model| {
                        chosen(model).is_none_or(|wanted| {
                            wanted == model.current_value || choices.get(&model.id) == Some(&wanted)
                        })
                    })
            });
            let mut options = best
                .map(|(_, _, _, value)| value.options.clone())
                .unwrap_or_default();
            for option in &mut options {
                if let Some(value) = chosen(option) {
                    option.current_value = value;
                }
            }
            #[cfg(feature = "acp")]
            ensure_omp_approval_option(&summary.agent_id, selected, &mut options);
            normalize_agent_options(&summary.agent_id, &mut options);
            let result = AgentOptionsResult {
                options,
                commands,
                needs_session: false,
            };
            let from = if fits {
                CachedOptions::ForModel
            } else {
                CachedOptions::Other
            };
            (result, from)
        })
    }

    /// Caches the options a new session started with for its agent. Options that offer fewer
    /// than the cache or recent thread options show (including across agent updates), or
    /// model-less lists from session-bound agents, are returned instead for the thread to cache
    /// only once the agent confirms a turn: an agent without its backend can start with a
    /// partial list.
    pub(crate) async fn remember_initial_options(
        self: &Arc<Self>,
        agent_id: &str,
        cwd: &Path,
        mut options: lunee_agent_api::AgentOptions,
    ) -> Result<
        Option<(
            String,
            AgentOptionsResult,
            Option<Vec<lunee_proto::ConfigOption>>,
        )>,
    > {
        let agent = self.registry().get(agent_id)?;
        let (_, raw_version) = self.agent_option_context(&agent).await?;
        let version = options_version(raw_version.as_deref());
        let needs_session = agent.options_need_session();
        let cache_cwd = self.option_cache_cwd(Some(cwd));
        let key = option_key(
            agent_id,
            version.as_deref(),
            cache_cwd.as_deref(),
            &BTreeMap::new(),
        )?;
        normalize_agent_options(agent_id, &mut options.options);
        let result = AgentOptionsResult {
            options: options.options,
            commands: options.commands,
            needs_session: false,
        };
        let unselected = BTreeMap::new();
        if crate::sessions::models(&result.options).next().is_none() {
            let stored_baseline = self.store.agent_model_options(agent_id).ok().flatten();
            let fuller = self.home.read_state(|state| {
                fuller_cached_options(
                    state,
                    agent_id,
                    version.as_deref(),
                    &key,
                    &unselected,
                    &result.options,
                    stored_baseline.as_deref(),
                )
            });
            if fuller.is_some() || needs_session {
                return Ok(Some((key, result, fuller)));
            }
        }
        self.home
            .change_state(|state| cache_options(state, key, result))?;
        Ok(None)
    }

    /// Caches what an agent offered in a session that did not start because it lacks a choice the
    /// user made, so the next attempt chooses from that instead of the list that failed.
    pub(crate) async fn remember_refusal(
        self: &Arc<Self>,
        agent_id: &str,
        cwd: &Path,
        options: Vec<lunee_proto::ConfigOption>,
    ) {
        let options = lunee_agent_api::AgentOptions {
            options,
            ..Default::default()
        };
        match self.remember_initial_options(agent_id, cwd, options).await {
            Ok(None) => self.publish(ServerEvent::AgentOptionsChanged {
                agent_id: agent_id.to_owned(),
            }),
            Ok(Some(_)) => {}
            Err(error) => self
                .home
                .log(&format!("Could not cache the options offered: {error}")),
        }
    }
}

/// Where the options shown for a thread without a running agent came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CachedOptions {
    /// What the thread's own session last reported.
    Own,
    /// What the agent offers with the thread's model.
    ForModel,
    /// Nothing yet, or what the agent offers with another model, so choices that depend on the
    /// model, such as effort, may not fit.
    Other,
}

/// Cached options are keyed by the agent's version and Lunee's own, because an adapter can report
/// different options after Lunee updates.
pub(super) fn options_version(agent: Option<&str>) -> Option<String> {
    agent.map(|agent| format!("{agent} lunee/{}", env!("CARGO_PKG_VERSION")))
}

/// Options cached for this agent version and selection in some other directory.
pub(super) fn cached_elsewhere<'a>(
    state: &'a crate::home::State,
    agent: &str,
    version: Option<&str>,
    selected: &BTreeMap<String, String>,
) -> Option<&'a AgentOptionsResult> {
    state
        .options
        .iter()
        .filter_map(|(key, value)| {
            let (stored_agent, stored_version, _, stored_selected) =
                serde_json::from_str::<OptionKey>(key).ok()?;
            (stored_agent == agent
                && stored_version.as_deref() == version
                && &stored_selected == selected
                && !value.options.is_empty())
            .then_some(value)
        })
        .max_by_key(|value| {
            (
                crate::sessions::models(&value.options).next().is_some(),
                value.options.len(),
            )
        })
}

/// A fuller known option list for `agent` that `options` falls short of (offering no models and
/// no new options of its own). Checks the exact key, another directory on the same version,
/// earlier versions kept in `state.json`, and finally a recent thread's remembered options.
pub(super) fn fuller_cached_options(
    state: &crate::home::State,
    agent: &str,
    version: Option<&str>,
    key: &str,
    selected: &BTreeMap<String, String>,
    options: &[lunee_proto::ConfigOption],
    stored_baseline: Option<&[lunee_proto::ConfigOption]>,
) -> Option<Vec<lunee_proto::ConfigOption>> {
    if crate::sessions::models(options).next().is_some() {
        return None;
    }
    if let Some(cached) = state
        .options
        .get(key)
        .filter(|cached| crate::sessions::offers_fewer(options, &cached.options))
    {
        return Some(cached.options.clone());
    }
    if let Some(cached) = cached_elsewhere(state, agent, version, selected)
        .filter(|cached| crate::sessions::offers_fewer(options, &cached.options))
    {
        return Some(cached.options.clone());
    }
    if let Some(earlier) = state
        .options
        .iter()
        .filter_map(|(stored_key, value)| {
            let (stored_agent, _, _, stored_selected) =
                serde_json::from_str::<OptionKey>(stored_key).ok()?;
            (stored_agent == agent
                && (stored_selected == *selected || stored_selected.is_empty())
                && crate::sessions::offers_fewer(options, &value.options))
            .then_some(&value.options)
        })
        .max_by_key(|cached| cached.len())
    {
        return Some(earlier.clone());
    }
    stored_baseline
        .filter(|baseline| crate::sessions::offers_fewer(options, baseline))
        .map(ToOwned::to_owned)
}

/// Caches options under an `option_key`. The agent's entries from other versions go, and at most
/// a few remain per agent, those for a chosen model first to leave, so the cache follows the
/// installed agent instead of growing with every version, folder and model tried. Models the
/// folder offered before and no longer does were withdrawn by the agent, so entries of other
/// folders still listing them go too.
pub(crate) fn cache_options(
    state: &mut crate::home::State,
    key: String,
    value: AgentOptionsResult,
) {
    const PER_AGENT: usize = 32;
    if let Ok((agent, version, cwd, _)) = serde_json::from_str::<OptionKey>(&key) {
        let offered: BTreeSet<_> = crate::sessions::models(&value.options).collect();
        let withdrawn: BTreeSet<String> = state
            .options
            .iter()
            .filter(|(other, _)| {
                !offered.is_empty()
                    && serde_json::from_str::<OptionKey>(other).is_ok_and(|other| {
                        (&other.0, &other.1, &other.2) == (&agent, &version, &cwd)
                    })
            })
            .flat_map(|(_, before)| crate::sessions::models(&before.options))
            .filter(|model| !offered.contains(model))
            .map(str::to_owned)
            .collect();
        let mut kept = Vec::new();
        state.options.retain(|other, cached| {
            let Ok(parts) = serde_json::from_str::<OptionKey>(other) else {
                return true;
            };
            if parts.0 != agent || *other == key {
                return true;
            }
            if version.is_some() && parts.1 != version
                || crate::sessions::models(&cached.options).any(|model| withdrawn.contains(model))
            {
                return false;
            }
            kept.push((!parts.3.is_empty(), other.clone()));
            true
        });
        kept.sort();
        for (_, other) in kept
            .iter()
            .rev()
            .take((kept.len() + 1).saturating_sub(PER_AGENT))
        {
            state.options.remove(other);
        }
    }
    state.options.insert(key, value);
}

/// The agent an `option_key` belongs to.
pub(super) fn option_key_agent(key: &str) -> Option<String> {
    let parts: Vec<Value> = serde_json::from_str(key).ok()?;
    parts.first()?.as_str().map(str::to_owned)
}

pub(super) fn option_key(
    agent: &str,
    version: Option<&str>,
    cwd: Option<&Path>,
    selected: &BTreeMap<String, String>,
) -> Result<String> {
    serde_json::to_string(&(agent, version, cwd, selected)).map_err(internal)
}

/// omp's approval modes (Full access / Write approval / Always ask, as Paseo offers them) are
/// applied by Lunee itself, so lists read from caches saved before they existed, or while no
/// session is live, still offer them.
#[cfg(feature = "acp")]
pub(super) fn ensure_omp_approval_option(
    agent_id: &str,
    selected: Option<&BTreeMap<String, String>>,
    options: &mut Vec<lunee_proto::ConfigOption>,
) {
    if agent_id != "omp" || options.is_empty() {
        return;
    }
    let id = lunee_agent_acp::OMP_APPROVAL;
    if options.iter().any(|option| option.id == id) {
        return;
    }
    let current = selected
        .and_then(|selected| selected.get(id))
        .map(String::as_str)
        .filter(|value| matches!(*value, "full" | "write" | "ask"))
        .unwrap_or("write");
    options.push(lunee_agent_acp::omp_approval_option(current));
}

pub(super) fn normalize_agent_options(agent_id: &str, options: &mut [lunee_proto::ConfigOption]) {
    #[cfg(feature = "acp")]
    if agent_id == "antigravity" {
        lunee_agent_acp::ensure_antigravity_turbo_option(options);
    }
    #[cfg(not(feature = "acp"))]
    let _ = agent_id;
    lunee_agent_api::normalize_option_danger(options);
}
