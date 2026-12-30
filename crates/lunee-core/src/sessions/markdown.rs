/// The text a rendered message shows as selectable text, which is what find highlights. Formulas
/// (drawn by KaTeX) and diagrams are left out, as the web view cannot highlight inside them.
pub(super) fn searchable_markdown(text: &str) -> String {
    use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_MATH;
    let text = without_bracket_math(text, options);
    let mut visible = String::with_capacity(text.len());
    let mut drawn = false;
    for event in Parser::new_ext(&text, options) {
        match event {
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info))) => {
                drawn = info
                    .split_whitespace()
                    .next()
                    .is_some_and(|lang| matches!(lang.to_lowercase().as_str(), "math" | "mermaid"));
            }
            Event::End(TagEnd::CodeBlock) => {
                drawn = false;
                visible.push('\n');
            }
            Event::Text(s) | Event::Code(s) | Event::Html(s) | Event::InlineHtml(s) => {
                if !drawn {
                    visible.push_str(&s)
                }
            }
            Event::End(
                TagEnd::Link | TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough,
            ) => (),
            Event::End(_)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Rule
            | Event::DisplayMath(_) => visible.push('\n'),
            _ => (),
        }
    }
    visible
}

/// Blanks `\(…\)` and `\[…\]` formulas outside code, which the web view renders as math.
pub(super) fn without_bracket_math(
    text: &str,
    options: pulldown_cmark::Options,
) -> std::borrow::Cow<'_, str> {
    use pulldown_cmark::{Event, Parser, Tag};
    if !text.contains("\\(") && !text.contains("\\[") {
        return text.into();
    }
    let code: Vec<_> = Parser::new_ext(text, options)
        .into_offset_iter()
        .filter(|(event, _)| matches!(event, Event::Code(_) | Event::Start(Tag::CodeBlock(_))))
        .map(|(_, range)| range)
        .collect();
    let in_code = |at: usize| code.iter().any(|range| range.contains(&at));
    let mut shown = String::with_capacity(text.len());
    let mut copied = 0;
    let mut from = 0;
    while let Some(open) = text[from..].find('\\').map(|at| from + at) {
        from = open + 1;
        let (close, inline) = match text[open + 1..].chars().next() {
            Some('(') => ("\\)", true),
            Some('[') => ("\\]", false),
            Some('\\') => {
                from += 1;
                continue;
            }
            _ => continue,
        };
        if in_code(open) {
            continue;
        }
        let Some(end) = text[open + 2..].find(close).map(|at| open + 2 + at) else {
            continue;
        };
        let body = &text[open + 2..end];
        let spans_block = if inline {
            body.contains('\n')
        } else {
            body.lines().skip(1).any(|line| line.trim().is_empty())
        };
        if body.trim().is_empty() || spans_block {
            continue;
        }
        shown.push_str(&text[copied..open]);
        shown.push(' ');
        copied = end + 2;
        from = copied;
    }
    shown.push_str(&text[copied..]);
    shown.into()
}
