use super::*;

pub(super) const HANDOFF_TAIL_LIMIT: usize = 80;

pub(super) const HANDOFF_MAX_CHARS: usize = 24_000;

pub(super) const HANDOFF_OMITTED_MARKER: &str = "[Earlier chat history omitted]\n";

pub(super) fn xml_attr_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub(super) fn build_handoff_summary(
    from_agent: &str,
    to_agent: &str,
    from_thread_id: &str,
    title: &str,
    cwd: Option<&str>,
    items: &[Item],
) -> Option<String> {
    let mut entries: Vec<String> = Vec::new();
    let tail_start = items.len().saturating_sub(HANDOFF_TAIL_LIMIT);
    let has_older = tail_start > 0;
    for item in &items[tail_start..] {
        match &item.kind {
            ItemKind::UserMessage { content } => {
                let raw = content
                    .iter()
                    .map(|block| match block {
                        ContentBlock::Text { text } => text.as_str(),
                        ContentBlock::Image { .. } => "[image]",
                        ContentBlock::File { name, path, .. } => {
                            name.as_deref().unwrap_or(path.as_str())
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let cleaned = lunee_agent_api::strip_handoff_summary(&raw).trim();
                if !cleaned.is_empty() {
                    entries.push(format!("User: {cleaned}"));
                }
            }
            ItemKind::AgentMessage { text, .. } => {
                let cleaned = text.trim();
                if !cleaned.is_empty() {
                    entries.push(format!("Assistant: {cleaned}"));
                }
            }
            ItemKind::ToolCall(tool) => {
                let label = tool.title.trim();
                if !label.is_empty() {
                    entries.push(format!("Tool ({:?}): {label}", tool.kind));
                }
            }
            _ => {}
        }
    }
    if entries.is_empty() && !has_older {
        return None;
    }

    let mut header = vec![format!(
        "Chat history from this Lunee conversation before switching from {from_agent} to {to_agent}."
    )];
    let clean_title = title.trim();
    if !clean_title.is_empty() {
        header.push(format!(
            "Conversation: {}",
            clean_title.chars().take(200).collect::<String>()
        ));
    }
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        header.push(format!("Directory: {dir}"));
    }
    let open_tag = format!(
        "<chat-history-summary from=\"{}\" to=\"{}\" from-thread-id=\"{}\">",
        xml_attr_escape(from_agent),
        xml_attr_escape(to_agent),
        xml_attr_escape(from_thread_id),
    );
    let header_block = format!("{open_tag}\n{}\n\n", header.join("\n"));
    let close_tag = "\n</chat-history-summary>";
    let budget = HANDOFF_MAX_CHARS.saturating_sub(header_block.len() + close_tag.len());

    let mut selected: Vec<String> = Vec::new();
    let mut used = if has_older {
        HANDOFF_OMITTED_MARKER.len()
    } else {
        0
    };
    let mut truncated = has_older;
    for entry in entries.iter().rev() {
        let needed = entry.len() + if selected.is_empty() { 0 } else { 1 };
        if used + needed > budget {
            if selected.is_empty() && budget > HANDOFF_OMITTED_MARKER.len() + 32 {
                let avail = budget - HANDOFF_OMITTED_MARKER.len();
                let clipped: String = entry.chars().take(avail).collect();
                selected.push(clipped);
            }
            truncated = true;
            break;
        }
        selected.push(entry.clone());
        used += needed;
    }
    selected.reverse();
    let body = if truncated {
        format!("{HANDOFF_OMITTED_MARKER}{}", selected.join("\n"))
    } else {
        selected.join("\n")
    };
    Some(format!("{header_block}{body}{close_tag}"))
}
