//! A Kiro subagent streams through its parent's session, tagged with `agentSubtaskId`. Its steps
//! belong inside the card that runs it, not among the parent's replies.

use super::*;

pub(super) struct Subtask {
    /// Item id of the card.
    card: String,
    /// Collects the subagent's items the way a replay collects a transcript.
    steps: Box<State>,
}

impl Subtask {
    fn new(card: String) -> Self {
        Self {
            card,
            steps: Box::new(State {
                replay: Some(Replay::default()),
                ..State::default()
            }),
        }
    }
}

/// The subagent an update comes from. `None` for the parent's own, including a subagent's card.
pub(super) fn step_of(value: &Value) -> Option<&str> {
    let meta = &value["_meta"]["kiro"];
    meta["agentSubtaskId"]
        .as_str()
        .filter(|id| !id.is_empty() && meta["kind"] != "agent-subtask")
}

impl State {
    /// Files an update under the subagent it comes from. False leaves it to the parent.
    pub(super) fn subtask_step(&mut self, value: &Value, agent: &str) -> bool {
        let Some(subtask) = step_of(value) else {
            return false;
        };
        let update = value["sessionUpdate"].as_str();
        // A subagent's context is not the conversation's.
        if value["_meta"]["kiro"]["kind"] == "context_usage" {
            return true;
        }
        if !matches!(
            update,
            Some(
                "user_message_chunk"
                    | "agent_message_chunk"
                    | "agent_thought_chunk"
                    | "tool_call"
                    | "tool_call_update"
                    | "plan"
            )
        ) {
            return false;
        }
        let card = self.subtask_card(subtask);
        let hide = self.hide_steering_receipts;
        let Some(steps) = self.subtasks.get_mut(subtask).map(|entry| &mut entry.steps) else {
            return false;
        };
        steps.hide_steering_receipts = hide;
        let writing = steps.open.as_ref().map(|message| message.draft.id.clone());
        match update {
            Some("user_message_chunk") => steps.message(Role::User, value, agent),
            Some("agent_message_chunk") => steps.message(Role::Agent, value, agent),
            Some("agent_thought_chunk") => steps.message(Role::Thought, value, agent),
            Some("plan") => steps.plan(value),
            _ => steps.tool(value, update == Some("tool_call"), agent),
        }
        let finished =
            writing.is_some() && writing.as_ref() != steps.open.as_ref().map(|m| &m.draft.id);
        if finished || matches!(update, Some("tool_call" | "tool_call_update" | "plan")) {
            self.refresh_card(&card);
        }
        true
    }

    fn subtask_card(&mut self, subtask: &str) -> String {
        if let Some(entry) = self.subtasks.get(subtask) {
            return entry.card.clone();
        }
        let card = format!("tool:subtask:{subtask}");
        self.subtasks
            .insert(subtask.to_owned(), Subtask::new(card.clone()));
        self.flush_user();
        self.end_message();
        let mut tool = mapping::new_tool(subtask.to_owned());
        tool.kind = ToolKind::Agent;
        tool.title = "Sub-agent".into();
        tool.status = ToolStatus::InProgress;
        if let Some(turn) = &mut self.turn {
            turn.active_tools.insert(card.clone());
        }
        let draft = self.draft(card.clone(), ItemKind::ToolCall(tool));
        self.tools.insert(card.clone(), draft.clone());
        self.upsert(draft);
        card
    }

    pub(super) fn link_subtask(&mut self, value: &Value) {
        let meta = &value["_meta"]["kiro"];
        if meta["kind"] != "agent-subtask" {
            return;
        }
        let (Some(subtask), Some(call_id)) =
            (meta["agentSubtaskId"].as_str(), string(value, "toolCallId"))
        else {
            return;
        };
        let card = self
            .subtasks
            .entry(subtask.to_owned())
            .or_insert_with(|| Subtask::new(format!("tool:{call_id}")))
            .card
            .clone();
        self.subtask_calls.insert(call_id, card);
    }

    pub(super) fn card_id(&self, call_id: &str) -> String {
        self.subtask_calls
            .get(call_id)
            .cloned()
            .unwrap_or_else(|| format!("tool:{call_id}"))
    }

    pub(super) fn tools_of(&self, value: &Value) -> Option<&HashMap<String, ItemDraft>> {
        match step_of(value) {
            Some(subtask) => self.subtasks.get(subtask).map(|entry| &entry.steps.tools),
            None => Some(&self.tools),
        }
    }

    pub(super) fn finish_subtask(&mut self, card: &str) {
        if let Some(entry) = self.subtasks.values_mut().find(|entry| entry.card == card) {
            entry.steps.end_message();
        }
    }

    pub(super) fn finish_subtasks(&mut self) {
        let writing: Vec<_> = self
            .subtasks
            .values()
            .filter(|entry| entry.steps.open.is_some())
            .map(|entry| entry.card.clone())
            .collect();
        for card in writing {
            self.finish_subtask(&card);
            self.refresh_card(&card);
        }
    }

    fn refresh_card(&mut self, card: &str) {
        if let Some(draft) = self.tools.get(card).cloned() {
            self.upsert(draft);
        }
    }

    pub(super) fn nest_steps(&self, draft: &mut ItemDraft) {
        let ItemKind::ToolCall(tool) = &mut draft.kind else {
            return;
        };
        let Some(entry) = self.subtasks.values().find(|entry| entry.card == draft.id) else {
            return;
        };
        let writing = entry.steps.open.as_ref().map(|message| &message.draft.id);
        let steps: Vec<_> = entry
            .steps
            .replay
            .iter()
            .flat_map(|replay| &replay.transcript.items)
            .filter(|item| Some(&item.id) != writing)
            .map(|item| {
                json!({
                    "id": format!("{}/{}", draft.id, item.id),
                    "ts": item.ts,
                    "turnId": draft.turn_id,
                    "kind": item.kind,
                })
            })
            .collect();
        if !steps.is_empty() {
            tool.output = Some(json!({"result": tool.output.take(), "subagentItems": steps}));
        }
    }
}
