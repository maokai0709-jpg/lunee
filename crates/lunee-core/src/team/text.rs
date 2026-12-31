//! What members of a team are told, and what their replies ask for.

use lunee_proto::{rpc::TeamMember, ContentBlock, Item, ItemKind};

/// Starts the part Lunee adds to a message. It always comes last; handoff dividers show it folded, and the member's wire log holds the full prompt.
pub(super) const CONTEXT: &str = "\n\n[Lunee team context]\n";
pub(super) const HANDOFF: &str = "Handoff from ";
const CONTEXT_CHARS: usize = 40_000;

/// The member whose role follows the `@` that `text` starts with, and the length of the mention.
fn mention_at(text: &str, members: &[TeamMember]) -> Option<(usize, usize)> {
    let rest = text.strip_prefix('@')?;
    members
        .iter()
        .enumerate()
        .filter(|(_, member)| {
            let Some(name) = rest.get(..member.role.len()) else {
                return false;
            };
            let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '/' | '\\');
            let after = rest[name.len()..].chars().next();
            let goes_on = after.is_some_and(|c| matches!(c, '/' | '\\'))
                || (name.ends_with(|c: char| c.is_ascii_alphanumeric()) && after.is_some_and(word));
            name.to_lowercase() == member.role.to_lowercase() && !goes_on
        })
        .max_by_key(|(_, member)| member.role.len())
        .map(|(index, member)| (index, member.role.len() + 1))
}

/// The members `text` names with `@`, each once.
pub(super) fn mentioned(text: &str, members: &[TeamMember]) -> Vec<usize> {
    let mut found = Vec::new();
    let mut previous = None;
    for (at, c) in text.char_indices() {
        let inside = previous
            .is_some_and(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-'));
        if c == '@' && !inside {
            if let Some((index, _)) = mention_at(&text[at..], members) {
                if !found.contains(&index) {
                    found.push(index);
                }
            }
        }
        previous = Some(c);
    }
    found
}

#[derive(Debug, PartialEq)]
pub(super) enum Ask {
    Nothing,
    /// Index of the member and what it should do.
    Member(usize, String),
    /// An `@` that leads to nobody, or to several members.
    Unclear(String),
}

/// What the end of a reply hands over: the text from a line that starts with `@role` on.
pub(super) fn handed_over(answer: &str, members: &[TeamMember], from: usize) -> Ask {
    let marks = |c: char| c.is_whitespace() || matches!(c, '*' | '_' | '>');
    let mut fenced = false;
    let mut at = 0;
    let mut first = None;
    let mut named = Vec::new();
    let mut unknown = None;
    for line in answer.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let text = line.trim_start_matches(marks);
        if text.starts_with("```") || text.starts_with("~~~") {
            fenced = !fenced;
        }
        if fenced || !text.starts_with('@') {
            continue;
        }
        let start = start + line.len() - text.len();
        match mention_at(text, members) {
            Some((index, _)) if index == from => {}
            Some((index, length)) => {
                first.get_or_insert((start, length));
                if !named.contains(&index) {
                    named.push(index);
                }
            }
            None => unknown = Some(start),
        }
    }
    let last_paragraph = answer.trim_end().rfind("\n\n").map_or(0, |index| index + 2);
    match (named.as_slice(), first) {
        ([to], Some((start, length))) => {
            let task = answer[start + length..]
                .trim_start_matches(|c| marks(c) || matches!(c, ':' | '：' | ',' | '，'))
                .trim_end();
            Ask::Member(*to, task.to_owned())
        }
        ([_, ..], Some((start, _))) => Ask::Unclear(answer[start..].trim().to_owned()),
        _ => match unknown.filter(|start| *start >= last_paragraph) {
            Some(start) => Ask::Unclear(answer[start..].trim().to_owned()),
            None => Ask::Nothing,
        },
    }
}

pub(super) fn plain(content: &[ContentBlock]) -> String {
    content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn without_context(text: &str) -> &str {
    text.split_once(CONTEXT.trim_start())
        .map_or(text, |(before, _)| before)
        .trim()
}

/// Role, duty and rules for one member, in full or as a short reminder.
fn brief(members: &[TeamMember], me: usize, rules: &str, full: bool) -> String {
    let own = &members[me];
    let others = members.iter().enumerate().filter(|(index, _)| *index != me);
    let about = |member: &TeamMember| {
        let limit = if member.read_only {
            " (does not change files)"
        } else {
            ""
        };
        let duty = member.duty.trim();
        let colon = if duty.is_empty() { "" } else { ": " };
        format!("{}{limit}{colon}{duty}", member.role)
    };
    if !full {
        let names: Vec<_> = others
            .map(|(_, member)| format!("@{}", member.role))
            .collect();
        return format!("You are {}. Others: {}.", about(own), names.join(", "));
    }
    let others: Vec<_> = others
        .map(|(_, member)| format!("- @{}", about(member)))
        .collect();
    format!(
        "You are {}\nOther members:\n{}\n\n{}",
        about(own),
        others.join("\n"),
        rules.trim()
    )
}

/// What the user and the other members said that the member with the thread `own` has not seen:
/// the user's messages and the final text of each reply. `role` names the member of an item.
fn missed(items: &[Item], own: Option<&str>, role: impl Fn(&str) -> Option<String>) -> String {
    let thread = |item: &Item| item.id.split_once('#').map(|(id, _)| id.to_owned());
    let seen = own.and_then(|own| {
        items.iter().rposition(|item| {
            matches!(&item.kind, ItemKind::UserMessage { content }
                if thread(item).as_deref() == Some(own) && plain(content).contains(CONTEXT.trim_start()))
        })
    });
    let mut entries = Vec::new();
    let mut answer: Option<(String, &str)> = None;
    for item in &items[seen.map_or(0, |index| index + 1)..] {
        let Some(id) = thread(item).filter(|id| Some(id.as_str()) != own) else {
            continue;
        };
        let Some(name) = role(&id) else {
            continue;
        };
        match &item.kind {
            ItemKind::UserMessage { content } => {
                if let Some((name, text)) = answer.take() {
                    entries.push(format!("{name}: {text}"));
                }
                let text = plain(content);
                let text = without_context(&text);
                if !text.is_empty() && !text.starts_with(HANDOFF) {
                    entries.push(format!("User to {name}: {text}"));
                }
            }
            ItemKind::AgentMessage { text, .. } if !text.trim().is_empty() => {
                answer = Some((name, text.trim()));
            }
            ItemKind::TurnEnd { .. } => {
                if let Some((name, text)) = answer.take() {
                    entries.push(format!("{name}: {text}"));
                }
            }
            _ => {}
        }
    }
    if let Some((name, text)) = answer {
        entries.push(format!("{name}: {text}"));
    }
    let mut left = CONTEXT_CHARS;
    let mut kept = Vec::new();
    for entry in entries.iter().rev() {
        let length = entry.chars().count();
        if length <= left {
            kept.push(entry.clone());
            left -= length;
            continue;
        }
        if kept.is_empty() {
            let start: String = entry.chars().take(left).collect();
            kept.push(format!("{start}\n[The rest was left out: too long]"));
        }
        break;
    }
    let dropped = entries.len() - kept.len();
    if dropped > 0 {
        kept.push(format!(
            "[{dropped} earlier messages were left out: too long]"
        ));
    }
    kept.reverse();
    kept.join("\n\n")
}

/// The items of several threads as one conversation: by time, or by `turns` when an agent keeps no
/// times. `turns` may lack the oldest ones, so it is followed from its end.
pub(super) fn in_order(threads: Vec<(String, Vec<Item>)>, turns: &[String]) -> Vec<(String, Item)> {
    let opens = |item: &Item| {
        matches!(&item.kind, ItemKind::UserMessage { content }
            if plain(content).contains(CONTEXT.trim_start()))
    };
    let timed = threads
        .iter()
        .all(|(_, items)| items.iter().all(|item| !opens(item) || item.ts.is_some()));
    if timed {
        let mut all = Vec::new();
        for (id, items) in threads {
            let mut at = i64::MIN;
            for item in items {
                at = item.ts.unwrap_or(at).max(at);
                all.push((at, (id.clone(), item)));
            }
        }
        all.sort_by_key(|(at, _)| *at);
        return all.into_iter().map(|(_, item)| item).collect();
    }
    let mut left = threads;
    let mut newest_first = Vec::new();
    for turn in turns.iter().rev() {
        let Some((id, items)) = left.iter_mut().find(|(id, _)| id == turn) else {
            continue;
        };
        if let Some(start) = items.iter().rposition(opens) {
            let id = id.clone();
            newest_first.push((id, items.split_off(start)));
        }
    }
    left.into_iter()
        .chain(newest_first.into_iter().rev())
        .flat_map(|(id, items)| items.into_iter().map(move |item| (id.clone(), item)))
        .collect()
}

/// `content` with everything the member `me` needs to know after it.
pub(super) fn addressed(
    mut content: Vec<ContentBlock>,
    members: &[TeamMember],
    me: usize,
    rules: &str,
    full: bool,
    items: &[Item],
    role: impl Fn(&str) -> Option<String>,
) -> Vec<ContentBlock> {
    let mut context = format!("{CONTEXT}{}", brief(members, me, rules, full));
    let missed = missed(items, members[me].thread_id.as_deref(), role);
    if !missed.is_empty() {
        context.push_str("\n\nIn the conversation since your last message:\n\n");
        context.push_str(&missed);
    }
    match content.iter_mut().rev().find_map(|block| match block {
        ContentBlock::Text { text } => Some(text),
        _ => None,
    }) {
        Some(text) => text.push_str(&context),
        None => content.push(ContentBlock::Text {
            text: context.trim_start().to_owned(),
        }),
    }
    content
}

#[cfg(test)]
mod tests {
    use super::*;

    fn members(roles: &[&str]) -> Vec<TeamMember> {
        roles
            .iter()
            .map(|role| TeamMember {
                id: (*role).into(),
                role: (*role).into(),
                duty: String::new(),
                agent_id: "fake".into(),
                options: Default::default(),
                read_only: false,
                thread_id: Some(format!("fake:{role}")),
            })
            .collect()
    }

    fn item(role: &str, id: u64, kind: ItemKind) -> Item {
        Item {
            id: format!("fake:{role}#{id}"),
            ordinal: id,
            ts: None,
            turn_id: None,
            kind,
        }
    }

    fn user(text: &str) -> ItemKind {
        ItemKind::UserMessage {
            content: vec![ContentBlock::Text { text: text.into() }],
        }
    }

    fn says(text: &str) -> ItemKind {
        ItemKind::AgentMessage {
            text: text.into(),
            streaming: false,
        }
    }

    #[test]
    fn mentions_name_members_and_not_files_or_addresses() {
        let team = members(&["设计", "开发", "dev", "dev-ops"]);
        assert_eq!(mentioned("@开发把按钮做了", &team), [1]);
        assert_eq!(mentioned("先 @设计 再 @开发", &team), [0, 1]);
        assert_eq!(mentioned("@Dev-Ops go", &team), [3]);
        assert_eq!(mentioned("@dev, go", &team), [2]);
        for text in ["@dev/src/a.ts", "@开发/a.md", "me@dev", "@developer", "@"] {
            assert!(mentioned(text, &team).is_empty(), "{text}");
        }
    }

    #[test]
    fn a_reply_hands_over_from_the_line_that_names_a_member() {
        let team = members(&["设计", "开发", "检查"]);
        let to = |answer: &str| handed_over(answer, &team, 0);
        assert_eq!(
            to("方案如下。\n\n**@开发**：实现它\n\n1. 按钮\n2. 接口\n"),
            Ask::Member(1, "实现它\n\n1. 按钮\n2. 接口".into())
        );
        assert_eq!(to("我和 @开发 讨论过"), Ask::Nothing);
        assert_eq!(to("```\n@开发 做\n```"), Ask::Nothing);
        assert_eq!(to("@设计 是我自己"), Ask::Nothing);
        assert_eq!(
            to("好\n\n@开发 做\n@检查 看"),
            Ask::Unclear("@开发 做\n@检查 看".into())
        );
        assert_eq!(
            to("好\n\n@测试 跑一下"),
            Ask::Unclear("@测试 跑一下".into())
        );
        assert_eq!(to("@media 规则\n\n说明"), Ask::Nothing);
    }

    #[test]
    fn a_member_is_told_what_it_missed_and_only_once() {
        let team = members(&["A", "B"]);
        let role = |id: &str| id.strip_prefix("fake:").map(str::to_owned);
        let text = |full, items: &[Item]| {
            let content = vec![ContentBlock::Text {
                text: "@B go".into(),
            }];
            plain(&addressed(content, &team, 1, "RULES", full, items, role))
        };
        let mut items = vec![
            item("A", 1, user("plan it")),
            item("A", 2, says("looking")),
            item("A", 3, says("the plan")),
        ];
        let first = text(true, &items);
        assert!(first.starts_with("@B go\n\n[Lunee team context]\nYou are B\n"));
        assert!(first.contains("RULES"));
        assert!(first.ends_with("User to A: plan it\n\nA: the plan"));
        assert_eq!(without_context(&first), "@B go");

        items.push(item("B", 4, user(&first)));
        items.push(item("B", 5, says("done")));
        items.push(item(
            "A",
            6,
            user(&format!("Handoff from B:\n\n@A check{CONTEXT}x")),
        ));
        items.push(item("A", 7, says("fine")));
        let second = text(false, &items);
        assert!(!second.contains("RULES") && !second.contains("the plan"));
        assert!(second.ends_with("since your last message:\n\nA: fine"));
    }

    #[test]
    fn threads_without_times_follow_the_recorded_turns() {
        let told = |text: &str| user(&format!("{text}{CONTEXT}x"));
        let one = vec![
            item("A", 1, user("before the team")),
            item("A", 2, told("a1")),
            item("A", 3, says("a1 done")),
            item("A", 4, told("a2")),
        ];
        let two = vec![item("B", 1, told("b1")), item("B", 2, says("b1 done"))];
        let turns = ["fake:A", "fake:B", "fake:A"].map(str::to_owned);
        let threads = |one: &[Item], two: &[Item]| {
            vec![
                ("fake:A".to_owned(), one.to_vec()),
                ("fake:B".to_owned(), two.to_vec()),
            ]
        };
        let ids = |items: Vec<(String, Item)>| -> Vec<_> {
            items.into_iter().map(|(_, item)| item.id).collect()
        };
        let expected = ["A#1", "A#2", "A#3", "B#1", "B#2", "A#4"].map(|id| format!("fake:{id}"));
        assert_eq!(ids(in_order(threads(&one, &two), &turns)), expected);

        let timed = |items: &[Item], times: &[i64]| -> Vec<Item> {
            let items = items.iter().cloned().zip(times);
            items
                .map(|(item, ts)| Item {
                    ts: Some(*ts),
                    ..item
                })
                .collect()
        };
        let (one, two) = (timed(&one, &[1, 2, 3, 9]), timed(&two, &[4, 5]));
        assert_eq!(ids(in_order(threads(&one, &two), &[])), expected);
    }

    #[test]
    fn long_context_keeps_the_newest_and_says_what_is_missing() {
        let role = |id: &str| id.strip_prefix("fake:").map(str::to_owned);
        let long = "x".repeat(CONTEXT_CHARS - 100);
        let items = [
            item("A", 1, user("old")),
            item("A", 2, says(&long)),
            item("A", 3, user(&long)),
        ];
        let text = missed(&items, None, role);
        assert!(text.starts_with("[2 earlier messages were left out"));
        assert!(text.chars().count() < CONTEXT_CHARS + 100);
    }
}
