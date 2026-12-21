use std::{future::Future, pin::Pin, sync::Arc};

use lunee_agent_api::{AgentError, Result};
use lunee_proto::rpc::{ErrorCode, ServerEvent, UpdateCheckResult, UpdateInstallResult};

pub type UpdateFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;

pub trait UpdateDriver: Send + Sync {
    fn check(&self) -> UpdateFuture<'_, UpdateCheckResult>;
    fn install(
        &self,
        publish: Arc<dyn Fn(ServerEvent) + Send + Sync>,
    ) -> UpdateFuture<'_, UpdateInstallResult>;
}

#[derive(Default)]
pub struct GithubReleasesUpdater;

impl UpdateDriver for GithubReleasesUpdater {
    fn check(&self) -> UpdateFuture<'_, UpdateCheckResult> {
        Box::pin(check_github_latest())
    }

    fn install(
        &self,
        _publish: Arc<dyn Fn(ServerEvent) + Send + Sync>,
    ) -> UpdateFuture<'_, UpdateInstallResult> {
        Box::pin(async move {
            Err(AgentError::new(
                ErrorCode::AgentUnavailable,
                "Update source is not configured.",
            ))
        })
    }
}

pub async fn check_github_latest() -> Result<UpdateCheckResult> {
    Ok(UpdateCheckResult {
        current_version: env!("CARGO_PKG_VERSION").to_owned(),
        latest_version: None,
        available: false,
        can_auto_install: false,
        release_url: None,
        notes: None,
        published_at: None,
    })
}

/// The highlights of a published release, for updaters whose own feed carries no notes.
/// Returns `None` while no update source is configured.
pub async fn release_notes(_version: &str) -> Option<String> {
    None
}

/// What a release changed, as Markdown: its "What's changed" (or "What's new", "Highlights",
/// "Changes") section, else everything before the download table. Collapsed `<details>`
/// blocks, nested download sections and "Full Changelog" lines are dropped; fenced code is
/// kept as written.
pub fn release_highlights(body: &str) -> Option<String> {
    struct Line<'a> {
        text: &'a str,
        heading: Option<(usize, String)>,
    }
    let heading = |line: &str| {
        let trimmed = line.trim_start();
        let level = trimmed.chars().take_while(|&c| c == '#').count();
        ((1..=6).contains(&level) && trimmed[level..].starts_with(' ')).then(|| {
            let title = trimmed[level..]
                .trim()
                .trim_matches('*')
                .trim()
                .to_lowercase();
            (level, title.replace(['\'', '’'], ""))
        })
    };
    let mut lines = Vec::new();
    let mut fence: Option<&str> = None;
    let mut details = false;
    for text in body.lines() {
        let trimmed = text.trim_start();
        if let Some(marker) = fence {
            if trimmed.starts_with(marker) {
                fence = None;
            }
            if !details {
                lines.push(Line {
                    text,
                    heading: None,
                });
            }
            continue;
        }
        let parsed = heading(text);
        if details {
            if trimmed.to_ascii_lowercase().contains("</details>") {
                details = false;
            } else if parsed.is_some() {
                details = false;
                lines.push(Line {
                    text,
                    heading: parsed,
                });
            }
            continue;
        }
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fence = Some(&trimmed[..3]);
        } else if trimmed.to_ascii_lowercase().starts_with("<details") {
            details = !trimmed.to_ascii_lowercase().contains("</details>");
            continue;
        }
        lines.push(Line {
            text,
            heading: parsed,
        });
    }
    let is_downloads = |title: &str| {
        title.starts_with("download") || title.starts_with("install") || title == "assets"
    };
    let section = lines.iter().enumerate().find_map(|(index, line)| {
        line.heading
            .as_ref()
            .filter(|(_, title)| {
                matches!(
                    title.as_str(),
                    "whats changed" | "whats new" | "highlights" | "changes" | "changelog"
                )
            })
            .map(|(level, _)| (index, *level))
    });
    let (start, level) = section.map_or((0, 0), |(index, level)| (index + 1, level));
    let end = lines[start..]
        .iter()
        .position(|line| {
            line.heading
                .as_ref()
                .is_some_and(|(next, title)| (level > 0 && *next <= level) || is_downloads(title))
        })
        .map_or(lines.len(), |offset| start + offset);
    let notes = lines[start..end]
        .iter()
        .filter(|line| {
            let trimmed = line.text.trim();
            let plain = trimmed
                .trim_start_matches(['*', '_', ' ', '-'])
                .to_lowercase();
            !plain.starts_with("full changelog")
                && !(trimmed.starts_with("<!--") && trimmed.ends_with("-->"))
        })
        .map(|line| line.text)
        .collect::<Vec<_>>()
        .join("\n");
    let notes = notes.trim();
    (!notes.is_empty()).then(|| notes.to_owned())
}

pub fn normalize_version(version: &str) -> &str {
    version.trim().trim_start_matches(['v', 'V'])
}

#[derive(PartialEq, Eq)]
struct SemVer<'a> {
    core: (u64, u64, u64),
    pre: Option<&'a str>,
}

fn parse_semver(raw: &str) -> Option<SemVer<'_>> {
    let stripped = normalize_version(raw).split('+').next()?;
    let (core_str, pre) = match stripped.split_once('-') {
        Some((core, pre)) if !pre.is_empty() => (core, Some(pre)),
        Some((_, _)) => return None,
        None => (stripped, None),
    };
    let mut parts = core_str.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(SemVer {
        core: (major, minor, patch),
        pre,
    })
}

pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    let (Some(cur), Some(cand)) = (parse_semver(current), parse_semver(candidate)) else {
        return false;
    };
    if cand.core != cur.core {
        return cand.core > cur.core;
    }
    match (cur.pre, cand.pre) {
        (None, None) => false,
        (Some(_), None) => true,
        (None, Some(_)) => false,
        (Some(a), Some(b)) => compare_prerelease(b, a).is_gt(),
    }
}

fn compare_prerelease(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;

    let mut left_parts = left.split('.');
    let mut right_parts = right.split('.');
    loop {
        match (left_parts.next(), right_parts.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(l), Some(r)) => {
                let ord = match (l.parse::<u64>(), r.parse::<u64>()) {
                    (Ok(ln), Ok(rn)) => ln.cmp(&rn),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => l.cmp(r),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_tags_and_prereleases() {
        assert!(is_newer_version("0.3.0", "0.3.1"));
        assert!(is_newer_version("0.3.0", "v0.4.0"));
        assert!(is_newer_version("0.3.0-rc.1", "0.3.0"));
        assert!(is_newer_version("0.3.0-beta.2", "0.3.0-beta.10"));
        assert!(!is_newer_version("0.3.0", "0.3.0"));
        assert!(!is_newer_version("0.3.0", "v0.3.0"));
        assert!(!is_newer_version("0.3.0", "0.3.0-rc.1"));
        assert!(!is_newer_version("0.3.1", "0.3.0"));
        assert!(!is_newer_version("0.3.0", "not-a-version"));
    }

    #[test]
    fn release_highlights_keep_the_changes_and_drop_downloads() {
        let published = "## What's changed\n\n- Keep the timeline pinned.\n- Add **find** in `thread`.\n\n## Downloads\n\n| Platform | Download |\n|---|---|\n| **Windows** | [setup.exe](https://example.com) |\n\n<details>\n<summary>CLI</summary>\n\n- **Windows CLI:** [cli.exe](https://example.com)\n\n</details>\n";
        assert_eq!(
            release_highlights(published).as_deref(),
            Some("- Keep the timeline pinned.\n- Add **find** in `thread`.")
        );
        let nested = "Intro line.\n\n## What’s New\n### Search\n- Prefix matching.\n### Links\n- Open on click.\n\n**Full Changelog**: https://github.com/o/r/compare/v1...v2\n## Downloads\n- file";
        assert_eq!(
            release_highlights(nested).as_deref(),
            Some("### Search\n- Prefix matching.\n### Links\n- Open on click.")
        );
        assert_eq!(
            release_highlights("Fixed a crash.\n\n## Downloads\n| a | b |").as_deref(),
            Some("Fixed a crash.")
        );
        assert_eq!(
            release_highlights("## Downloads\n| a | b |\n<details>x</details>"),
            None
        );
        assert_eq!(release_highlights("   "), None);
        assert_eq!(
            release_highlights("#hashtag stays\n- item").as_deref(),
            Some("#hashtag stays\n- item")
        );
        let tricky = "## What's new\r\n- Run it:\r\n```sh\r\n# example\r\necho '<details>'\r\n```\r\n- See https://github.com/o/r/compare/a...b for the diff.\r\n### Downloads\r\n- setup.exe\r\n## Other\r\n- skipped";
        assert_eq!(
            release_highlights(tricky).as_deref(),
            Some("- Run it:\n```sh\n# example\necho '<details>'\n```\n- See https://github.com/o/r/compare/a...b for the diff.")
        );
        assert_eq!(
            release_highlights(
                "## Highlights\n- one\n<details>\n<summary>more</summary>\n- hidden\n## Downloads"
            )
            .as_deref(),
            Some("- one")
        );
        let unfilled =
            "## What's changed\n\n<!-- List the user-visible changes here. -->\n\n## Downloads\n| a | b |";
        assert_eq!(release_highlights(unfilled), None);
    }
}
