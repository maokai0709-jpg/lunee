//! Differences between agents that their protocols do not report, kept in one table so shared code
//! never branches on an agent ID.

#[derive(Default)]
pub(crate) struct AgentTraits {
    /// The agent has no command for its quota, so Lunee asks the agent's own endpoint, also after
    /// each turn.
    pub quota_endpoint: bool,
    /// A saved `permissions` choice replaces the saved `sandbox` choice.
    pub permissions_replace_sandbox: bool,
    /// The agent writes a new title to its own records only after the running session settles.
    pub writes_title_later: bool,
    /// Stored tool calls carry less than the live ones, so reloading keeps the live details.
    pub keeps_live_tool_calls: bool,
    /// The archived state in the index wins over the one just read.
    pub keeps_indexed_archive: bool,
    /// The agent's own session list may leave out sessions that its files still hold.
    pub partial_session_list: bool,
    /// The history scan reports whether it covered all of the agent's files.
    pub reports_disk_scan: bool,
    /// A failed session list or an unreadable file is reported without failing the whole sync.
    pub tolerates_history_errors: bool,
    /// The tool that starts a child session. Without one, every agent tool call may start one.
    pub spawn_tool: Option<&'static str>,
    /// A `started` activity that names a child thread also starts a child session.
    pub activity_starts_child: bool,
    /// The catalogue mixes in cloud and remote threads that this machine cannot open.
    pub lists_foreign_threads: bool,
}

pub(crate) fn traits(agent_id: &str) -> AgentTraits {
    match agent_id {
        "antigravity" => AgentTraits {
            reports_disk_scan: true,
            spawn_tool: Some("invoke_subagent"),
            ..Default::default()
        },
        "claude" => AgentTraits {
            writes_title_later: true,
            partial_session_list: true,
            ..Default::default()
        },
        "codebuddy" => AgentTraits {
            quota_endpoint: true,
            ..Default::default()
        },
        "codex" => AgentTraits {
            permissions_replace_sandbox: true,
            partial_session_list: true,
            spawn_tool: Some("spawnAgent"),
            activity_starts_child: true,
            lists_foreign_threads: true,
            ..Default::default()
        },
        "deepseek" => AgentTraits {
            keeps_live_tool_calls: true,
            keeps_indexed_archive: true,
            partial_session_list: true,
            tolerates_history_errors: true,
            ..Default::default()
        },
        _ => AgentTraits::default(),
    }
}
