use super::*;

impl Timeline {
    pub(super) fn confirm_turn_end(&mut self, id: String) -> bool {
        self.by_id.get(&id).is_some_and(|&index| {
            matches!(
                self.items[index].kind,
                ItemKind::TurnEnd {
                    stop_reason: StopReason::EndTurn | StopReason::MaxTokens | StopReason::Refusal,
                    ..
                }
            )
        }) && self.confirmed_turn_ends.insert(id)
    }

    pub(super) fn settle_tool(
        &mut self,
        call_id: &str,
        status: ToolStatus,
        exit_code: Option<i32>,
    ) -> Option<ThreadEvent> {
        let item = self.items.iter().rfind(|item| {
            matches!(&item.kind, ItemKind::ToolCall(tool)
            if tool.call_id == call_id && tool.status == ToolStatus::InProgress)
        })?;
        let ItemKind::ToolCall(mut tool) = item.kind.clone() else {
            return None;
        };
        tool.status = status;
        if let Some(code) = exit_code {
            for block in &mut tool.content {
                if let ToolContent::Terminal { exit_code, .. } = block {
                    *exit_code = Some(code);
                }
            }
        }
        let draft = ItemDraft {
            id: item.id.clone(),
            ts: item.ts,
            turn_id: item.turn_id.clone(),
            kind: ItemKind::ToolCall(tool),
        };
        self.index_dirty = true;
        Some(self.item(draft))
    }

    pub(super) fn new(summary: ThreadSummary) -> Self {
        Self {
            status: summary.status,
            summary,
            awaiting_title_write: false,
            session: None,
            generation: 0,
            last_activity: Instant::now(),
            last_access: Instant::now(),
            raw_saved_at: None,
            pending: HashMap::new(),
            auto_denials: HashMap::new(),
            questions: HashMap::new(),
            sent_answers: Vec::new(),
            queue: VecDeque::new(),
            queue_held: false,
            queue_seq: 0,
            accepted_sends: VecDeque::new(),
            options: Vec::new(),
            commands: Vec::new(),
            usage: ThreadUsage::default(),
            items: Vec::new(),
            by_id: HashMap::new(),
            seq: 0,
            events: VecDeque::new(),
            children: HashMap::new(),
            native_children: HashMap::new(),
            native_user_ids: HashMap::new(),
            confirmed_turn_ends: HashSet::new(),
            turn_run: None,
            index_dirty: false,
            history_part: None,
            options_live: false,
            options_revision: 0,
            options_dirty: false,
            options_before: None,
            vouched_options: None,
            unapplied_choices: Vec::new(),
            initial_options: None,
            history_reload_needed: false,
            side_question_pending: false,
            side_answers: Vec::new(),
            tap: None,
            session_items: false,
            tool_updates: HashMap::new(),
        }
    }

    pub(super) fn record_send(&mut self, attempt: Option<(String, String)>) {
        if let Some(key) = attempt {
            if self.accepted_sends.len() == RETAINED_SENDS {
                self.accepted_sends.pop_front();
            }
            self.accepted_sends.push_back(key);
        }
    }

    pub(super) fn page(
        &self,
        end: usize,
        limit: Option<u32>,
        collapsed: bool,
    ) -> ThreadItemsResult {
        let earliest = end.saturating_sub(page_limit(limit, 200, 2000));
        let mut start = end;
        let mut bytes = 0usize;
        while start > earliest {
            let next = start - 1;
            let item_bytes = page_item_bytes(&self.items[next], collapsed);
            if start < end && bytes.saturating_add(item_bytes) > PAGE_BYTE_BUDGET {
                break;
            }
            bytes = bytes.saturating_add(item_bytes);
            start = next;
        }
        ThreadItemsResult {
            items: self.items[start..end].to_vec(),
            has_more: start > 0,
        }
    }

    pub(super) fn active(&self) -> bool {
        matches!(
            self.status,
            ThreadStatus::Running | ThreadStatus::AwaitingInput
        ) || !self.pending.is_empty()
    }

    pub(super) fn editable_history(&self) -> Result<ThreadSummary> {
        if self.active() || !self.queue.is_empty() || self.side_question_pending {
            return Err(AgentError::new(
                ErrorCode::Busy,
                "Wait for the current turn, queued messages and side questions to finish before editing history",
            ));
        }
        if !self.summary.resumable {
            return Err(AgentError::new(
                ErrorCode::NotResumable,
                "Thread is read-only",
            ));
        }
        Ok(self.summary.clone())
    }

    pub(super) fn check_rollback(&self, params: &ThreadRollbackParams) -> Result<()> {
        self.editable_history()?;
        let mut messages = self
            .items
            .iter()
            .rev()
            .filter(|item| matches!(item.kind, ItemKind::UserMessage { .. }));
        if !messages
            .clone()
            .next()
            .is_some_and(|item| item.id == params.last_seen_user_message_id)
            || (self.session.is_some()
                && !messages.any(|item| item.turn_id.as_ref() == Some(&params.before_turn_id)))
        {
            return Err(bad_request(
                "The conversation changed. Reopen the message and try again",
            ));
        }
        Ok(())
    }

    /// Releasing a session the agent cannot resume ends the conversation, so only the user may
    /// do it.
    pub(super) fn may_release(&self, reason: Release<'_>) -> bool {
        match reason {
            Release::Idle(idle) => {
                self.can_release_idle(idle)
                    && self
                        .session
                        .as_ref()
                        .is_some_and(|session| session.resumable())
            }
            Release::Restart { .. } => self.can_release_idle(Duration::ZERO),
            Release::Edit(_) | Release::Detach { .. } | Release::Shutdown => true,
        }
    }

    pub(super) fn can_release_idle(&self, idle: Duration) -> bool {
        !self.active()
            && (self.queue.is_empty() || self.queue_held)
            && !self.side_question_pending
            && self.last_activity.elapsed() >= idle
    }

    pub(super) fn set_children(&mut self, children: Vec<(String, ThreadParent)>) {
        self.children.clear();
        for (child, link) in children {
            if let Some(call_id) = link.call_id {
                self.children.entry(call_id).or_default().push(child);
            }
        }
    }

    pub(super) fn decorate(&self, kind: &mut ItemKind) {
        if let ItemKind::ToolCall(call) = kind {
            call.child_thread_ids = self
                .children
                .get(&call.call_id)
                .cloned()
                .unwrap_or_default();
        }
    }

    pub(super) fn clear_items(&mut self) {
        self.items.clear();
        self.by_id.clear();
        self.tool_updates.clear();
        for (_, (_, timer)) in self.auto_denials.drain() {
            timer.abort();
        }
        self.pending.clear();
        self.questions.clear();
        self.native_children.clear();
        self.native_user_ids.clear();
        self.confirmed_turn_ends.clear();
        self.usage = ThreadUsage::default();
        self.status = ThreadStatus::Idle;
        self.session_items = false;
        self.history_part = None;
    }

    /// A store with its own item IDs has not yet recorded every prompt of the session that just
    /// ended, or the end of its last turn, so replacing the session's items with it would hide
    /// the latest turns.
    pub(super) fn store_behind(&self, transcript: &Transcript) -> bool {
        /// Prompts, and whether the last one's turn has ended.
        fn progress<'a>(
            kinds: impl DoubleEndedIterator<Item = &'a ItemKind> + Clone,
        ) -> (usize, bool) {
            let prompts = kinds
                .clone()
                .filter(|kind| matches!(kind, ItemKind::UserMessage { .. }))
                .count();
            let ended = kinds
                .rev()
                .take_while(|kind| !matches!(kind, ItemKind::UserMessage { .. }))
                .any(|kind| matches!(kind, ItemKind::TurnEnd { .. }));
            (prompts, ended)
        }
        if !transcript.store_ids || !self.session_items {
            return false;
        }
        let (stored, stored_ended) = progress(transcript.items.iter().map(|draft| &draft.kind));
        let (seen, seen_ended) = progress(self.items.iter().map(|item| &item.kind));
        stored < seen || (stored == seen && seen_ended && !stored_ended)
    }

    /// Replaces the timeline with stored history whose IDs cannot be matched to the session's.
    /// The sequence number it skips makes clients reopen the thread rather than patch it.
    pub(super) fn rebuild(&mut self, transcript: Transcript) {
        self.clear_items();
        for draft in transcript.items {
            self.item(draft);
        }
        self.merge_history_usage(transcript.usage);
        self.update_status();
        self.events.clear();
        self.seq += 1;
    }

    /// A report without token counts, such as a rate-limit refresh, leaves the known ones in place.
    pub(super) fn report_usage(&mut self, usage: ThreadUsage) {
        self.usage.rate_limits.clone_from(&usage.rate_limits);
        self.merge_history_usage(usage);
    }

    pub(super) fn merge_history_usage(&mut self, usage: ThreadUsage) {
        if usage.last_turn.is_some() {
            self.usage.last_turn = usage.last_turn;
        }
        if usage.total.is_some() {
            self.usage.total = usage.total;
        }
    }

    pub(super) fn merge_history(&mut self, mut drafts: Vec<ItemDraft>) -> Vec<ThreadEvent> {
        if drafts.iter().any(|draft| {
            draft
                .turn_id
                .as_deref()
                .is_some_and(|id| id.starts_with("replay:"))
        }) {
            self.align_acp_replay(&mut drafts);
        }
        let history_ids: HashSet<String> = drafts.iter().map(|draft| draft.id.clone()).collect();
        let history_turn_ids: HashSet<String> = drafts
            .iter()
            .filter_map(|draft| draft.turn_id.clone())
            .collect();
        let mut claimed: HashSet<String> = HashSet::new();
        let mut events = Vec::new();
        for mut draft in drafts {
            if !self.by_id.contains_key(&draft.id) {
                if let ItemKind::UserMessage { content } = &draft.kind {
                    let existing = self.items.iter().find(|item| {
                        !history_ids.contains(&item.id)
                            && !claimed.contains(&item.id)
                            && matches!(&item.kind, ItemKind::UserMessage { content: c } if c == content)
                            && (item.turn_id.is_none()
                                || draft.turn_id.is_none()
                                || item.turn_id == draft.turn_id
                                || item
                                    .turn_id
                                    .as_deref()
                                    .is_some_and(|tid| !history_turn_ids.contains(tid)))
                    });
                    if let Some(existing) = existing {
                        claimed.insert(existing.id.clone());
                        draft.id = existing.id.clone();
                        draft.ts = draft.ts.or(existing.ts);
                    }
                }
            }
            if let Some(existing) = self.by_id.get(&draft.id).map(|&index| &self.items[index]) {
                draft.ts = draft.ts.or(existing.ts);
                if traits(&self.summary.agent_id).keeps_live_tool_calls {
                    if let (ItemKind::ToolCall(stored), ItemKind::ToolCall(live)) =
                        (&mut draft.kind, &existing.kind)
                    {
                        let mut merged = live.clone();
                        if !matches!(
                            live.status,
                            lunee_proto::ToolStatus::Completed | lunee_proto::ToolStatus::Failed
                        ) {
                            merged.status = stored.status;
                        }
                        if merged.input.is_none() {
                            merged.input = stored.input.take();
                        }
                        if merged.output.is_none() {
                            merged.output = stored.output.take();
                        }
                        if merged.content.is_empty() {
                            std::mem::swap(&mut merged.content, &mut stored.content);
                        }
                        *stored = merged;
                    }
                }
                if let (
                    ItemKind::TurnEnd {
                        usage,
                        duration_ms,
                        run,
                        ..
                    },
                    ItemKind::TurnEnd {
                        usage: old_usage,
                        duration_ms: old_duration,
                        run: old_run,
                        ..
                    },
                ) = (&mut draft.kind, &existing.kind)
                {
                    *usage = usage.take().or_else(|| old_usage.clone());
                    *duration_ms = duration_ms.or(*old_duration);
                    run.fill(old_run);
                }
            }
            self.decorate(&mut draft.kind);
            let unchanged = self.by_id.get(&draft.id).is_some_and(|index| {
                let item = &self.items[*index];
                item.kind == draft.kind && item.ts == draft.ts && item.turn_id == draft.turn_id
            });
            if !unchanged {
                events.push(self.apply_item(draft, true));
            }
        }
        events
    }

    pub(super) fn matches_deepseek_image_message(
        &self,
        stored: &ItemKind,
        live: &ItemKind,
    ) -> bool {
        if self.summary.agent_id != "deepseek" {
            return false;
        }
        let (ItemKind::UserMessage { content: stored }, ItemKind::UserMessage { content: live }) =
            (stored, live)
        else {
            return false;
        };
        stored.len() == live.len()
            && stored.iter().zip(live).all(|(stored, live)| {
                stored == live
                    || matches!((stored, live), (
                ContentBlock::Image { mime_type: stored, data: None, uri: None },
                ContentBlock::Image { mime_type: live, .. }
            ) if stored == live)
            })
    }

    pub(super) fn align_acp_replay(&self, drafts: &mut Vec<ItemDraft>) {
        let visible = |kind: &ItemKind| {
            matches!(
                kind,
                ItemKind::UserMessage { .. } | ItemKind::AgentMessage { .. }
            )
        };
        let mut messages = HashMap::new();
        let mut turns = HashMap::new();
        let native_ids: HashSet<String> = drafts.iter().map(|draft| draft.id.clone()).collect();
        for (stored, live) in drafts
            .iter()
            .filter(|draft| visible(&draft.kind))
            .zip(self.items.iter().filter(|item| visible(&item.kind)))
        {
            if stored.id != live.id
                && ((stored.kind != live.kind
                    && !self.matches_deepseek_image_message(&stored.kind, &live.kind))
                    || native_ids.contains(live.id.as_str())
                    || self.by_id.contains_key(&stored.id))
            {
                break;
            }
            messages.insert(stored.id.clone(), live);
            if let (Some(stored_turn), Some(live_turn)) = (&stored.turn_id, &live.turn_id) {
                turns.insert(stored_turn.clone(), live_turn);
            }
        }
        let mut endings: HashMap<&String, &Item> = HashMap::new();
        let mut last_live_turn: Option<&String> = None;
        for item in &self.items {
            match &item.kind {
                ItemKind::UserMessage { .. } => {
                    last_live_turn = item.turn_id.as_ref();
                }
                ItemKind::TurnEnd { .. } => {
                    if let Some(turn_id) = item.turn_id.as_ref() {
                        endings.insert(turn_id, item);
                    }
                    if let Some(prev) = last_live_turn.take() {
                        endings.entry(prev).or_insert(item);
                    }
                }
                _ => {
                    if let Some(turn_id) = item.turn_id.as_ref() {
                        last_live_turn = Some(turn_id);
                    }
                }
            }
        }
        // Pass 1: map each TurnEnd in `drafts` to its live turn (when any) and pick one winner
        // per live turn. When mid-turn steering caused replay to split one live turn into
        // multiple turns, ignore any intermediate TurnEnd followed by more items of the same
        // live turn; otherwise prefer the TurnEnd that matches the live ending's turn_id, or
        // keep the last TurnEnd of that live turn.
        let mut end_live_turns: Vec<Option<&String>> = vec![None; drafts.len()];
        let mut end_indices: Vec<(usize, &String)> = Vec::new();
        let mut last_item_for_live_turn: HashMap<&String, usize> = HashMap::new();
        let mut last_stored_turn: Option<&str> = None;
        for (index, draft) in drafts.iter().enumerate() {
            match &draft.kind {
                ItemKind::UserMessage { .. } => {
                    last_stored_turn = draft.turn_id.as_deref();
                    if let Some(live_turn) = last_stored_turn.and_then(|id| turns.get(id)).copied()
                    {
                        last_item_for_live_turn.insert(live_turn, index);
                    }
                }
                ItemKind::TurnEnd { .. } => {
                    let preceding = last_stored_turn.take();
                    let mapped = draft
                        .turn_id
                        .as_deref()
                        .and_then(|id| turns.get(id))
                        .or_else(|| preceding.and_then(|id| turns.get(id)))
                        .copied();
                    if let Some(live_turn) = mapped {
                        end_live_turns[index] = Some(live_turn);
                        end_indices.push((index, live_turn));
                    }
                }
                _ => {
                    if let Some(id) = draft.turn_id.as_deref() {
                        last_stored_turn = Some(id);
                        if let Some(live_turn) = turns.get(id).copied() {
                            last_item_for_live_turn.insert(live_turn, index);
                        }
                    }
                }
            }
        }
        let mut winner_for_turn: HashMap<&String, (usize, bool)> = HashMap::new();
        for &(index, live_turn) in &end_indices {
            if last_item_for_live_turn
                .get(live_turn)
                .is_some_and(|&last| index < last)
            {
                continue;
            }
            let exact = drafts[index].turn_id.as_deref().is_some_and(|id| {
                endings
                    .get(live_turn)
                    .and_then(|live| live.turn_id.as_deref())
                    == Some(id)
            });
            match winner_for_turn.get(live_turn).copied() {
                Some((_, true)) if !exact => {}
                _ => {
                    winner_for_turn.insert(live_turn, (index, exact));
                }
            }
        }
        // Pass 2: rewrite IDs/turns in place and drop duplicate intermediate TurnEnds.
        let mut claimed_reasoning: HashSet<&str> = HashSet::new();
        let mut index = 0usize;
        drafts.retain_mut(|draft| {
            let current = index;
            index += 1;
            if let Some(live) = messages.get(&draft.id) {
                draft.id.clone_from(&live.id);
                draft.ts = draft.ts.or(live.ts);
                if self.matches_deepseek_image_message(&draft.kind, &live.kind) {
                    draft.kind = live.kind.clone();
                }
            }
            if matches!(draft.kind, ItemKind::TurnEnd { .. }) {
                if let Some(live_turn) = end_live_turns[current] {
                    if winner_for_turn
                        .get(live_turn)
                        .is_none_or(|&(winner, _)| winner != current)
                    {
                        return false;
                    }
                    let live = draft
                        .turn_id
                        .as_ref()
                        .and_then(|id| endings.get(id))
                        .or_else(|| endings.get(live_turn))
                        .copied();
                    let draft_is_native = draft
                        .turn_id
                        .as_deref()
                        .is_some_and(|id| !id.starts_with("replay:") && !id.starts_with("acp:"));
                    if !draft_is_native {
                        let live_native = live
                            .and_then(|item| item.turn_id.as_ref())
                            .filter(|id| !id.starts_with("acp:") && !id.starts_with("replay:"));
                        if let Some(native) = live_native {
                            draft.turn_id = Some(native.clone());
                        } else if draft
                            .turn_id
                            .as_deref()
                            .is_some_and(|id| id.starts_with("replay:"))
                        {
                            draft.turn_id = Some(live_turn.clone());
                        }
                    }
                    if let Some(live) = live {
                        draft.id.clone_from(&live.id);
                        if let (
                            ItemKind::TurnEnd {
                                usage,
                                duration_ms,
                                stop_reason,
                                run,
                            },
                            ItemKind::TurnEnd {
                                usage: old_usage,
                                duration_ms: old_duration,
                                stop_reason: old_reason,
                                run: old_run,
                            },
                        ) = (&mut draft.kind, &live.kind)
                        {
                            *usage = usage.take().or_else(|| old_usage.clone());
                            *duration_ms = duration_ms.or(*old_duration);
                            *stop_reason = *old_reason;
                            run.fill(old_run);
                            if live.turn_id.is_none()
                                && matches!(old_reason, StopReason::Cancelled | StopReason::Error)
                            {
                                draft.turn_id = None;
                            }
                        }
                        draft.ts = draft.ts.or(live.ts);
                    }
                }
            } else if let Some(live_turn) = draft.turn_id.as_deref().and_then(|id| turns.get(id)) {
                draft.turn_id = Some((*live_turn).clone());
                if let ItemKind::Reasoning { text: draft_text, .. } = &draft.kind {
                    let trimmed = draft_text.trim();
                    if let Some(live) = self.items.iter().find(|item| {
                        !native_ids.contains(item.id.as_str())
                            && !claimed_reasoning.contains(item.id.as_str())
                            && item.turn_id.as_deref() == Some(live_turn.as_str())
                            && matches!(&item.kind, ItemKind::Reasoning { text, .. } if text.trim() == trimmed)
                    }) {
                        claimed_reasoning.insert(live.id.as_str());
                        draft.id.clone_from(&live.id);
                        draft.ts = draft.ts.or(live.ts);
                        if let ItemKind::Reasoning { text, streaming } = &mut draft.kind {
                            if let ItemKind::Reasoning {
                                text: live_text,
                                streaming: live_streaming,
                            } = &live.kind
                            {
                                *text = live_text.clone();
                                *streaming = *live_streaming;
                            }
                        }
                    }
                }
            }
            true
        });
    }

    pub(super) fn item(&mut self, draft: ItemDraft) -> ThreadEvent {
        self.apply_item(draft, false)
    }

    pub(super) fn apply_item(&mut self, mut draft: ItemDraft, from_history: bool) -> ThreadEvent {
        if let ItemKind::ToolCall(call) = &draft.kind {
            if !call.child_thread_ids.is_empty() {
                self.native_children
                    .insert(call.call_id.clone(), call.child_thread_ids.clone());
            }
        }
        self.decorate(&mut draft.kind);
        let next = self.items.len();
        let index = *self.by_id.entry(draft.id.clone()).or_insert(next);
        let item = Item {
            id: draft.id,
            ordinal: index as u64 + 1,
            ts: draft.ts,
            turn_id: draft.turn_id,
            kind: draft.kind,
        };
        let update_turn_status = !from_history
            || index + 1 >= self.items.len()
            || !self.items[index + 1..]
                .iter()
                .any(|later| matches!(later.kind, ItemKind::TurnEnd { .. }));
        if let ItemKind::TurnEnd {
            stop_reason, usage, ..
        } = &item.kind
        {
            if update_turn_status {
                self.status = if *stop_reason == StopReason::Error {
                    ThreadStatus::Error
                } else {
                    ThreadStatus::Idle
                };
                if let Some(usage) = usage {
                    self.usage.last_turn = Some(usage.clone());
                }
            }
        }
        if let ItemKind::Request(request) = &item.kind {
            let open = if request.blocking {
                &mut self.pending
            } else {
                &mut self.questions
            };
            if request.resolution.is_none() {
                open.insert(request.request_id.clone(), index);
            } else {
                open.remove(&request.request_id);
            }
        }
        if index == next {
            self.items.push(item.clone());
            ThreadEvent::ItemAdded { item }
        } else {
            self.items[index] = item.clone();
            ThreadEvent::ItemUpdated { item }
        }
    }

    pub(super) fn delta(&mut self, item_id: String, delta: String) -> Option<ThreadEvent> {
        let index = *self.by_id.get(&item_id)?;
        match &mut self.items[index].kind {
            ItemKind::AgentMessage { text, .. } | ItemKind::Reasoning { text, .. } => {
                text.push_str(&delta)
            }
            _ => return None,
        }
        Some(ThreadEvent::TextDelta { item_id, delta })
    }

    pub(super) fn notice(&mut self, text: String) -> ThreadEvent {
        self.notice_with_level(NoticeLevel::Error, text)
    }

    pub(super) fn info_notice(&mut self, text: String) -> ThreadEvent {
        self.notice_with_level(NoticeLevel::Info, text)
    }

    pub(super) fn notice_with_level(&mut self, level: NoticeLevel, text: String) -> ThreadEvent {
        self.item(ItemDraft {
            id: format!("lunee:notice:{}", self.items.len()),
            ts: Some(now()),
            turn_id: None,
            kind: ItemKind::Notice {
                level,
                text,
                detail: None,
            },
        })
    }

    /// Options the agent's session reported; `remember_options` decides whether they are
    /// remembered for the thread.
    pub(super) fn set_options(&mut self, options: &[ConfigOption]) {
        self.show_options(options);
        self.options_live = true;
        self.options_dirty = true;
    }

    /// The agent confirmed a turn while this showed its options, so its session works: they are
    /// vouched for, and later reports are compared with them. Returns the options it started
    /// with, to cache for its agent unless it has offered more since.
    pub(super) fn vouch_confirmed(&mut self, generation: u64) -> Option<StartingOptions> {
        let options = self.options.clone();
        let initial = self
            .initial_options
            .take()
            .filter(|(_, initial)| !offers_fewer(&initial.options, &options));
        self.options_before = Some(options.clone());
        self.vouched_options = Some((generation, options));
        initial
    }

    /// Options shown until the session reports its own.
    pub(super) fn show_options(&mut self, options: &[ConfigOption]) {
        self.options = options.to_vec();
        if let Some(model) = options
            .iter()
            .find(|option| option.category == ConfigCategory::Model)
        {
            self.summary.model = Some(model.current_value.clone());
        }
    }

    pub(super) fn schedule_auto_deny(&mut self, thread: &Arc<Thread>, id: &str) -> i64 {
        self.auto_denials
            .entry(id.to_owned())
            .or_insert_with(|| {
                let thread = Arc::downgrade(thread);
                let params = ThreadRespondParams {
                    thread_id: self.summary.id.clone(),
                    request_id: id.to_owned(),
                    resolution: RequestResolution::TimedOut,
                };
                let due = tokio::time::Instant::now() + AUTO_DENY_AFTER;
                let deadline = now() + AUTO_DENY_AFTER.as_millis() as i64;
                let timer = tokio::spawn(async move {
                    tokio::time::sleep_until(due).await;
                    if let Some(thread) = thread.upgrade() {
                        if let Some(_core) = thread.core.upgrade() {
                            let _ = thread.respond_pending(params).await;
                        }
                    }
                });
                (deadline, timer.abort_handle())
            })
            .0
    }

    pub(super) fn cancel_auto_deny(&mut self, id: &str) {
        if let Some((_, timer)) = self.auto_denials.remove(id) {
            timer.abort();
        }
    }

    pub(super) fn set_deadline(&mut self, core: &Core, index: usize, deadline: Option<i64>) {
        let item = &mut self.items[index];
        if let ItemKind::Request(request) = &mut item.kind {
            request.expires_at = deadline;
            let item = item.clone();
            self.emit(core, ThreadEvent::ItemUpdated { item });
        }
    }

    pub(super) fn resolve(
        &mut self,
        id: &str,
        resolution: RequestResolution,
    ) -> Option<ThreadEvent> {
        self.cancel_auto_deny(id);
        let index = self
            .pending
            .remove(id)
            .or_else(|| self.questions.remove(id))?;
        let item = &mut self.items[index];
        if let ItemKind::Request(request) = &mut item.kind {
            request.expires_at = None;
            request.resolution = Some(resolution);
        }
        if self.pending.is_empty() && self.status == ThreadStatus::AwaitingInput {
            self.status = ThreadStatus::Running;
        }
        Some(ThreadEvent::ItemUpdated { item: item.clone() })
    }

    pub(super) fn cancel_pending(&mut self, core: &Core, matches: impl Fn(&Item) -> bool) {
        let requests: Vec<_> = self
            .pending
            .iter()
            .filter(|&(_, index)| matches(&self.items[*index]))
            .map(|(id, _)| id.clone())
            .collect();
        for request in requests {
            if let Some(event) = self.resolve(&request, RequestResolution::Cancelled) {
                self.emit(core, event);
            }
        }
    }

    /// A message the user typed is the reply to every question still open, unless it carries the
    /// answer to one of them.
    pub(super) fn settle_questions(&mut self, core: &Core, content: &[ContentBlock]) {
        if let Some(index) = self.sent_answers.iter().position(|sent| sent == content) {
            self.sent_answers.remove(index);
            return;
        }
        let open: Vec<_> = self.questions.keys().cloned().collect();
        for id in open {
            let resolution = RequestResolution::Answered {
                answers: BTreeMap::new(),
            };
            if let Some(event) = self.resolve(&id, resolution) {
                self.emit(core, event);
            }
        }
    }

    /// The user turns of the whole thread with short previews.
    pub(crate) fn turns(&self) -> ThreadTurnsResult {
        const PREVIEW: usize = 160;
        let preview = |text: &str| -> String {
            let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            match text.char_indices().nth(PREVIEW) {
                Some((at, _)) => format!("{}…", &text[..at]),
                None => text,
            }
        };
        let mut turns: Vec<ThreadTurn> = Vec::new();
        let mut current: Option<usize> = None;
        for item in &self.items {
            match &item.kind {
                ItemKind::UserMessage { content } => {
                    let text = content
                        .iter()
                        .filter_map(|block| match block {
                            ContentBlock::Text { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join(" ");
                    if crate::team::is_handoff(&text) {
                        current = None;
                        continue;
                    }
                    turns.push(ThreadTurn {
                        item_id: item.id.clone(),
                        ordinal: item.ordinal,
                        prompt: preview(&text),
                        reply: None,
                    });
                    current = Some(turns.len() - 1);
                }
                ItemKind::AgentMessage { text, .. } if !text.trim().is_empty() => {
                    if let Some(turn) = current.and_then(|index| turns.get_mut(index)) {
                        turn.reply = Some(preview(text));
                    }
                }
                _ => {}
            }
        }
        ThreadTurnsResult { turns }
    }

    pub(super) fn update_status(&mut self) {
        if self.status != ThreadStatus::Error {
            self.summary.unseen_failure_id = None;
        }
        self.summary.open_question = !self.questions.is_empty();
        let asking = self.status == ThreadStatus::Running && !self.questions.is_empty();
        self.summary.status = if self.pending.is_empty() && !asking {
            self.status
        } else {
            ThreadStatus::AwaitingInput
        };
    }

    pub(super) fn update_live_status(&mut self, previous: ThreadStatus) {
        if self.status == ThreadStatus::Error && previous != ThreadStatus::Error {
            self.summary.unseen_failure_id = Some(crate::home::secret(16).unwrap_or_else(|_| {
                let next = NEXT_FAILURE.fetch_add(1, Ordering::Relaxed);
                format!("{}:{next}", now())
            }));
        }
        self.update_status();
    }

    /// Holds back an update of a running tool call that follows the last one too closely. The
    /// first update and every change of status go out at once.
    pub(super) fn pace(&mut self, event: ThreadEvent) -> Option<ThreadEvent> {
        let ThreadEvent::ItemUpdated { item } = &event else {
            return Some(event);
        };
        let ItemKind::ToolCall(tool) = &item.kind else {
            return Some(event);
        };
        if tool.status != ToolStatus::InProgress {
            self.tool_updates.remove(&item.id);
            return Some(event);
        }
        let now = tokio::time::Instant::now();
        if let Some(updates) = self.tool_updates.get_mut(&item.id) {
            if now < updates.next {
                updates.held = true;
                return None;
            }
        }
        self.tool_updates.insert(
            item.id.clone(),
            ToolUpdates {
                next: now + tool_update_interval(item),
                held: false,
            },
        );
        Some(event)
    }

    /// When the next held update is due.
    pub(super) fn held_until(&self) -> Option<tokio::time::Instant> {
        self.tool_updates
            .values()
            .filter(|updates| updates.held)
            .map(|updates| updates.next)
            .min()
    }

    pub(super) fn send_due_tools(&mut self, core: &Core) {
        let now = tokio::time::Instant::now();
        self.send_tools(core, |updates| updates.next <= now);
    }

    /// Sends what a session that is ending leaves held.
    pub(super) fn send_held_tools(&mut self, core: &Core) {
        self.send_tools(core, |_| true);
        self.tool_updates.clear();
    }

    pub(super) fn send_tools(&mut self, core: &Core, due: impl Fn(&ToolUpdates) -> bool) {
        let now = tokio::time::Instant::now();
        let mut items = Vec::new();
        for (id, updates) in &mut self.tool_updates {
            if updates.held && due(updates) {
                let item = self.items[self.by_id[id]].clone();
                updates.next = now + tool_update_interval(&item);
                updates.held = false;
                items.push(item);
            }
        }
        items.sort_unstable_by_key(|item| item.ordinal);
        for item in items {
            self.emit(core, ThreadEvent::ItemUpdated { item });
        }
    }

    pub(super) fn emit(&mut self, core: &Core, event: ThreadEvent) {
        self.seq += 1;
        let event = Arc::new(ServerEvent::Thread {
            thread_id: self.summary.id.clone(),
            seq: self.seq,
            event,
        });
        if self.events.len() == RETAINED_EVENTS {
            self.events.pop_front();
        }
        self.events.push_back(event.clone());
        if let Some(tap) = &self.tap {
            let _ = tap.send(event.clone());
        }
        core.broadcast(event);
    }

    pub(super) fn changed(&mut self, core: &Core) {
        self.summary.updated_at = self.summary.updated_at.max(now());
        self.changed_without_bump(core);
    }

    pub(super) fn changed_without_bump(&mut self, core: &Core) {
        self.emit(
            core,
            ThreadEvent::Summary {
                thread: core.overlay(self.summary.clone()),
            },
        );
        core.thread_changed(self.summary.clone());
    }
}

/// The message that answers `questions`: the answer alone for one question, and each question
/// with its answer for several.
pub(super) fn answer_text(
    questions: &[Question],
    answers: &BTreeMap<String, Vec<String>>,
) -> Result<String> {
    if answers
        .keys()
        .any(|id| !questions.iter().any(|question| question.id == *id))
    {
        return Err(bad_request("Unknown question id"));
    }
    let replies: Vec<_> = questions
        .iter()
        .filter_map(|question| {
            let answer = answers.get(&question.id)?.join(", ");
            let answer = answer.trim();
            (!answer.is_empty()).then(|| match questions {
                [_] => answer.to_owned(),
                _ => format!("{}\n{answer}", question.text),
            })
        })
        .collect();
    if replies.is_empty() {
        return Err(bad_request("Answer at least one question"));
    }
    Ok(replies.join("\n\n"))
}

pub(super) fn collapse_items(items: &mut [Item]) {
    for item in items {
        let bytes = estimated_item_bytes(item, collapsed::INLINE_TOOL_BYTES);
        if let ItemKind::ToolCall(tool) = &mut item.kind {
            if collapsed::collapses(tool, bytes) {
                collapsed::collapse(tool);
            }
        }
    }
}

pub(super) fn page_item_bytes(item: &Item, collapsed: bool) -> usize {
    let bytes = estimated_item_bytes(item, PAGE_BYTE_BUDGET);
    match &item.kind {
        ItemKind::ToolCall(tool) if collapsed && collapsed::collapses(tool, bytes) => {
            let shown = tool
                .title
                .len()
                .saturating_add(collapsed::INLINE_TOOL_BYTES);
            shown.min(bytes)
        }
        _ => bytes,
    }
}

pub(super) fn estimated_item_bytes(item: &Item, cap: usize) -> usize {
    let cap = cap.saturating_add(1);
    let mut total = 128usize
        .saturating_add(item.id.len())
        .saturating_add(item.turn_id.as_deref().map_or(0, str::len))
        .min(cap);
    let add = |total: &mut usize, n: usize| {
        *total = total.saturating_add(n).min(cap);
    };
    match &item.kind {
        ItemKind::UserMessage { content } => {
            for block in content {
                match block {
                    ContentBlock::Text { text } => add(&mut total, text.len().saturating_add(32)),
                    ContentBlock::Image {
                        mime_type,
                        data,
                        uri,
                    } => {
                        add(&mut total, mime_type.len().saturating_add(48));
                        if let Some(data) = data {
                            add(&mut total, data.len());
                        }
                        if let Some(uri) = uri {
                            add(&mut total, uri.len());
                        }
                    }
                    ContentBlock::File { path, name } => {
                        add(&mut total, path.len().saturating_add(32));
                        if let Some(name) = name {
                            add(&mut total, name.len());
                        }
                    }
                }
                if total >= cap {
                    return cap;
                }
            }
        }
        ItemKind::AgentMessage { text, .. } | ItemKind::Reasoning { text, .. } => {
            add(&mut total, text.len().saturating_add(32));
        }
        ItemKind::ToolCall(tool) => {
            add(
                &mut total,
                tool.call_id
                    .len()
                    .saturating_add(tool.title.len())
                    .saturating_add(tool.name.as_deref().map_or(0, str::len))
                    .saturating_add(128),
            );
            if let Some(input) = &tool.input {
                let extra = estimated_json_bytes(input, cap.saturating_sub(total));
                add(&mut total, extra);
            }
            if total < cap {
                if let Some(output) = &tool.output {
                    let extra = estimated_json_bytes(output, cap.saturating_sub(total));
                    add(&mut total, extra);
                }
            }
            for block in &tool.content {
                if total >= cap {
                    return cap;
                }
                match block {
                    ToolContent::Text { text } => add(&mut total, text.len().saturating_add(32)),
                    ToolContent::Diff {
                        path,
                        old_text,
                        new_text,
                        unified,
                    } => {
                        add(&mut total, path.len().saturating_add(64));
                        if let Some(text) = old_text {
                            add(&mut total, text.len());
                        }
                        if let Some(text) = new_text {
                            add(&mut total, text.len());
                        }
                        if let Some(text) = unified {
                            add(&mut total, text.len());
                        }
                    }
                    ToolContent::Terminal {
                        command,
                        cwd,
                        output,
                        ..
                    } => {
                        add(&mut total, output.len().saturating_add(64));
                        if let Some(command) = command {
                            add(&mut total, command.len());
                        }
                        if let Some(cwd) = cwd {
                            add(&mut total, cwd.len());
                        }
                    }
                    ToolContent::Omitted { files, .. } => {
                        for file in files {
                            add(&mut total, file.path.len().saturating_add(48));
                        }
                    }
                    ToolContent::Image { mime_type, data } => {
                        add(
                            &mut total,
                            mime_type
                                .len()
                                .saturating_add(data.len())
                                .saturating_add(48),
                        );
                    }
                }
            }
            for location in &tool.locations {
                add(&mut total, location.path.len().saturating_add(24));
            }
            for child in &tool.child_thread_ids {
                add(&mut total, child.len().saturating_add(4));
            }
        }
        ItemKind::Plan { entries } => {
            for entry in entries {
                add(&mut total, entry.content.len().saturating_add(32));
            }
        }
        ItemKind::Request(request) => {
            add(
                &mut total,
                request
                    .request_id
                    .len()
                    .saturating_add(request.title.len())
                    .saturating_add(request.detail.as_deref().map_or(0, str::len))
                    .saturating_add(256),
            );
        }
        ItemKind::Notice { text, detail, .. } => {
            add(&mut total, text.len().saturating_add(48));
            if let Some(detail) = detail {
                let extra = estimated_json_bytes(detail, cap.saturating_sub(total));
                add(&mut total, extra);
            }
        }
        ItemKind::TurnEnd { .. } => add(&mut total, 128),
    }
    total
}

pub(super) fn estimated_json_bytes(value: &serde_json::Value, cap: usize) -> usize {
    let mut total = 0usize;
    let mut stack = vec![value];
    while let Some(node) = stack.pop() {
        let delta = match node {
            serde_json::Value::Null => 4,
            serde_json::Value::Bool(_) => 5,
            serde_json::Value::Number(_) => 12,
            serde_json::Value::String(text) => text.len().saturating_add(2),
            serde_json::Value::Array(items) => {
                stack.extend(items.iter());
                items.len().saturating_add(2)
            }
            serde_json::Value::Object(map) => {
                let mut overhead = 2usize;
                for (key, val) in map {
                    overhead = overhead.saturating_add(key.len()).saturating_add(4);
                    stack.push(val);
                }
                overhead
            }
        };
        total = total.saturating_add(delta);
        if total >= cap {
            return cap;
        }
    }
    total
}
