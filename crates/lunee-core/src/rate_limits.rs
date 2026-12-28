//! An optional rate-limit feed another local tool writes to `<LUNEE_HOME>/rate-limits.json`.
//! Lunee only reads that file; it never fetches quota with an agent's credentials itself.

use std::{
    collections::BTreeMap,
    fs,
    io::{ErrorKind, Read},
    path::Path,
    sync::Arc,
    time::Duration,
};

use lunee_proto::{AgentInfo, RateLimit};
use notify::{EventKind, RecursiveMode, Watcher};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::Core;

pub(crate) const FILE_NAME: &str = "rate-limits.json";
const MAX_FEED_BYTES: u64 = 512 * 1024;
const MAX_LIMITS: usize = 16;
const MAX_LABEL_CHARS: usize = 64;
const MAX_TEXT_CHARS: usize = 160;
/// Timestamps are Unix milliseconds; anything before 2001 is most likely seconds.
const MIN_MILLIS: i64 = 1_000_000_000_000;
const MAX_MILLIS: i64 = 4_102_444_800_000;
/// A feed stamped further ahead than this has no usable time, so it cannot outrank native readings.
const FUTURE_SLACK_MS: i64 = 5 * 60 * 1000;
const DEBOUNCE: Duration = Duration::from_millis(250);
const POLL_INTERVAL: Duration = Duration::from_secs(60);

pub(crate) type Feed = BTreeMap<String, ExternalAgentRateLimits>;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ExternalAgentRateLimits {
    pub limits: Vec<RateLimit>,
    pub updated_at: Option<i64>,
    pub source: Option<String>,
    pub override_native: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFeed {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    updated_at: Option<i64>,
    #[serde(default)]
    agents: BTreeMap<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAgentLimits {
    #[serde(default)]
    updated_at: Option<i64>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default, rename = "override")]
    override_native: bool,
    #[serde(default)]
    limits: Vec<Value>,
}

fn default_version() -> u32 {
    1
}

/// The one rule for which limits an agent shows. A feed entry marked `override` always wins.
/// Otherwise the newer of the native reading and the feed entry wins, and either one fills in
/// when the other is missing.
pub(crate) fn resolve(
    info: &mut AgentInfo,
    native: Vec<RateLimit>,
    native_at: Option<i64>,
    external: Option<&ExternalAgentRateLimits>,
) {
    if let Some(ext) = external
        .filter(|ext| ext.override_native || native.is_empty() || ext.updated_at >= native_at)
    {
        info.rate_limits = ext.limits.clone();
        info.rate_limits_updated_at = ext.updated_at;
        info.rate_limits_source = ext.source.clone();
        info.rate_limits_external = true;
        return;
    }
    info.rate_limits = native;
    info.rate_limits_updated_at = native_at;
    info.rate_limits_source = None;
    info.rate_limits_external = false;
}

fn text(value: String, max: usize) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.chars().take(max).collect())
}

fn millis(value: Option<i64>) -> Option<i64> {
    value.filter(|at| (MIN_MILLIS..=MAX_MILLIS).contains(at))
}

/// Reads `<root>/rate-limits.json`. A missing file is an empty feed. `None` means the file could
/// not be used right now (being replaced, too large, not a plain file, not JSON), so the caller
/// keeps what it had.
pub(crate) fn load(root: &Path) -> Option<Feed> {
    let path = root.join(FILE_NAME);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_FEED_BYTES => {}
        Ok(_) => return None,
        Err(error) if error.kind() == ErrorKind::NotFound => return Some(Feed::new()),
        Err(_) => return None,
    }
    let file = open_plain(&path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_FEED_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_FEED_BYTES {
        return None;
    }
    parse(&bytes, crate::now())
}

/// Opens without following a link, and without blocking on a FIFO.
fn open_plain(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

/// One malformed agent entry or limit is dropped without discarding the rest of the feed.
pub(crate) fn parse(bytes: &[u8], now: i64) -> Option<Feed> {
    let raw = serde_json::from_slice::<RawFeed>(bytes).ok()?;
    if raw.version != 1 {
        return Some(Feed::new());
    }
    let feed_updated_at = millis(raw.updated_at);
    Some(
        raw.agents
            .into_iter()
            .filter_map(|(id, entry)| {
                let id = id.trim().to_owned();
                let entry = serde_json::from_value::<RawAgentLimits>(entry).ok()?;
                if id.is_empty() {
                    return None;
                }
                let limits: Vec<RateLimit> = entry
                    .limits
                    .into_iter()
                    .filter_map(|limit| {
                        let limit = serde_json::from_value::<RateLimit>(limit).ok()?;
                        if !limit.used_percent.is_finite() {
                            return None;
                        }
                        Some(RateLimit {
                            label: text(limit.label, MAX_LABEL_CHARS)?,
                            used_percent: limit.used_percent.clamp(0.0, 100.0),
                            resets_at: millis(limit.resets_at),
                            detail: limit.detail.and_then(|detail| text(detail, MAX_TEXT_CHARS)),
                        })
                    })
                    .take(MAX_LIMITS)
                    .collect();
                if limits.is_empty() {
                    return None;
                }
                Some((
                    id,
                    ExternalAgentRateLimits {
                        limits,
                        updated_at: millis(entry.updated_at)
                            .or(feed_updated_at)
                            .filter(|at| *at <= now + FUTURE_SLACK_MS),
                        source: entry.source.and_then(|source| text(source, MAX_TEXT_CHARS)),
                        override_native: entry.override_native,
                    },
                ))
            })
            .collect(),
    )
}

fn touches_feed(event: &notify::Event) -> bool {
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    event.paths.is_empty()
        || event.paths.iter().any(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.eq_ignore_ascii_case(FILE_NAME))
        })
}

impl Core {
    pub(crate) async fn rate_limits_worker(self: Arc<Self>) {
        let (tx, mut rx) = mpsc::channel::<()>(8);
        let _watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            if event.as_ref().map_or(true, touches_feed) {
                let _ = tx.try_send(());
            }
        })
        .ok()
        .and_then(|mut watcher| {
            watcher
                .watch(self.home.root(), RecursiveMode::NonRecursive)
                .ok()
                .map(|()| watcher)
        });

        let core = &*self;
        let reload = || {
            let root = core.home.root().to_path_buf();
            async move {
                if let Ok(Some(feed)) = tokio::task::spawn_blocking(move || load(&root)).await {
                    core.reload_external_rate_limits(feed);
                }
            }
        };
        reload().await;
        let mut poll = tokio::time::interval(POLL_INTERVAL);
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        poll.tick().await;

        loop {
            tokio::select! {
                Some(()) = rx.recv() => {
                    tokio::time::sleep(DEBOUNCE).await;
                    while rx.try_recv().is_ok() {}
                    reload().await;
                }
                _ = poll.tick() => reload().await,
            }
        }
    }
}

const CODEBUDDY_AUTH_FILE: &str = "Tencent-Cloud.coding-copilot.info";
const CODEBUDDY_MAX_AUTH_BYTES: u64 = 256 * 1024;
const CODEBUDDY_CACHE_TTL: Duration = Duration::from_secs(30);
const CODEBUDDY_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

type QuotaReading = (Vec<RateLimit>, i64);
type QuotaCacheEntry = Option<(std::time::Instant, Option<QuotaReading>)>;

fn codebuddy_cache() -> &'static tokio::sync::Mutex<QuotaCacheEntry> {
    static CACHE: std::sync::OnceLock<tokio::sync::Mutex<QuotaCacheEntry>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::Mutex::new(None))
}

fn codebuddy_http_client() -> Option<&'static reqwest::Client> {
    static CLIENT: std::sync::OnceLock<Option<reqwest::Client>> = std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(CODEBUDDY_REQUEST_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .ok()
        })
        .as_ref()
}

fn codebuddy_auth_path() -> Option<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME")
        .map(|h| std::path::PathBuf::from(h).join("Library/Application Support"));
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from);
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share"))
        });
    #[cfg(not(any(unix, windows)))]
    let base: Option<std::path::PathBuf> = None;

    base.map(|dir| {
        dir.join("CodeBuddyExtension")
            .join("Data")
            .join("Public")
            .join("auth")
            .join(CODEBUDDY_AUTH_FILE)
    })
}

fn codebuddy_endpoint(domain: &str) -> Option<&'static str> {
    let host = domain.trim().to_ascii_lowercase();
    if host.is_empty()
        || host == "www.codebuddy.cn"
        || host.ends_with(".codebuddy.cn")
        || host == "copilot.tencent.com"
        || host.ends_with(".copilot.tencent.com")
        || host.ends_with(".copilot.qq.com")
    {
        return Some("https://copilot.tencent.com/billing/meter/get-user-resource-summary");
    }
    if host == "www.workbuddy.ai"
        || host.ends_with(".workbuddy.ai")
        || host == "www.codebuddy.ai"
        || host.ends_with(".codebuddy.ai")
    {
        return Some("https://www.workbuddy.ai/billing/meter/get-user-resource-summary");
    }
    None
}

fn json_number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite())
}

fn format_credits(value: f64) -> String {
    if value.fract().abs() < 0.005 {
        format!("{}", value.round() as i64)
    } else {
        format!("{value:.1}")
    }
}

fn parse_codebuddy_summary(value: &Value) -> Vec<RateLimit> {
    if value["code"].as_i64() != Some(0) {
        return Vec::new();
    }
    let data = &value["data"];
    let plan_name = data["SubscriptionPackageName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut pools = Vec::new();
    let mut total_used = 0.0;
    let mut total_cap = 0.0;
    if let Some(groups) = data["CreditGroups"].as_array() {
        for group in groups {
            let total = json_number(&group["CycleTotalCapacity"]).unwrap_or(0.0);
            if total <= 0.0 {
                continue;
            }
            let used = json_number(&group["CycleUsedCapacity"])
                .or_else(|| {
                    json_number(&group["CycleRemainCapacity"]).map(|rem| (total - rem).max(0.0))
                })
                .unwrap_or(0.0);
            let label = match group["Kind"].as_str().unwrap_or_default() {
                "plan_base" => "Plan",
                "plan_bonus" => "Plan bonus",
                "addon" => "Add-on",
                "benefit" => "Benefit",
                "model_exclusive" => "Model pack",
                other if !other.is_empty() => other,
                _ => continue,
            };
            let unit = group["CapacityUnit"].as_str().unwrap_or("credits");
            let used_percent = ((used / total) * 100.0).clamp(0.0, 100.0);
            total_used += used;
            total_cap += total;
            pools.push(RateLimit {
                label: label.to_owned(),
                used_percent,
                resets_at: None,
                detail: Some(format!(
                    "{} / {} {unit}",
                    format_credits(used),
                    format_credits(total)
                )),
            });
        }
    }
    let mut limits = Vec::new();
    if pools.len() > 1 && total_cap > 0.0 {
        let used_percent = ((total_used / total_cap) * 100.0).clamp(0.0, 100.0);
        let detail = match plan_name {
            Some(plan) => format!(
                "{} / {} credits · {plan}",
                format_credits(total_used),
                format_credits(total_cap)
            ),
            None => format!(
                "{} / {} credits",
                format_credits(total_used),
                format_credits(total_cap)
            ),
        };
        limits.push(RateLimit {
            label: "Credits".to_owned(),
            used_percent,
            resets_at: None,
            detail: Some(detail),
        });
    } else if pools.len() == 1 {
        if let (Some(plan), Some(first)) = (plan_name, pools.first_mut()) {
            first.detail = Some(match first.detail.take() {
                Some(d) => format!("{d} · {plan}"),
                None => plan.to_owned(),
            });
        }
    }
    limits.extend(pools);
    limits
}

/// Read-only CodeBuddy account quota query using the local sign-in strictly in memory for one
/// request to CodeBuddy's own billing endpoint. Never stores, logs, or forwards credentials.
pub(crate) async fn read_codebuddy_quota(force: bool) -> Option<QuotaReading> {
    let mut cache = codebuddy_cache().lock().await;
    if !force {
        if let Some((at, reading)) = cache.as_ref() {
            if at.elapsed() < CODEBUDDY_CACHE_TTL {
                return reading.clone();
            }
        }
    }
    let reading = fetch_codebuddy_quota().await;
    *cache = Some((std::time::Instant::now(), reading.clone()));
    reading
}

async fn fetch_codebuddy_quota() -> Option<QuotaReading> {
    let path = codebuddy_auth_path()?;
    let (token, uid, domain, enterprise_id) = tokio::task::spawn_blocking(move || {
        let meta = fs::symlink_metadata(&path).ok()?;
        if !meta.is_file() || meta.len() > CODEBUDDY_MAX_AUTH_BYTES {
            return None;
        }
        let file = open_plain(&path).ok()?;
        let mut bytes = Vec::new();
        file.take(CODEBUDDY_MAX_AUTH_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > CODEBUDDY_MAX_AUTH_BYTES {
            return None;
        }
        let parsed: Value = serde_json::from_slice(&bytes).ok()?;
        let token = parsed["auth"]["accessToken"]
            .as_str()
            .filter(|s| !s.is_empty())?
            .to_owned();
        let uid = parsed["account"]["uid"]
            .as_str()
            .filter(|s| !s.is_empty())?
            .to_owned();
        let domain = parsed["auth"]["domain"]
            .as_str()
            .unwrap_or("www.codebuddy.cn")
            .to_owned();
        let enterprise_id = parsed["account"]["enterpriseId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Some((token, uid, domain, enterprise_id))
    })
    .await
    .ok()
    .flatten()?;

    let endpoint = codebuddy_endpoint(&domain)?;
    let client = codebuddy_http_client()?;
    let mut request = client
        .post(endpoint)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("Accept-Language", "zh")
        .header("User-Agent", "CodeBuddy/5.13.2")
        .header("Authorization", format!("Bearer {token}"))
        .header("X-User-Id", &uid)
        .header(
            "X-Domain",
            if domain.is_empty() {
                "www.codebuddy.cn"
            } else {
                domain.as_str()
            },
        )
        .header("X-Product", "SaaS")
        .header("X-IDE-Type", "CodeBuddy")
        .body("{}");
    if let Some(ent) = enterprise_id.as_deref() {
        request = request.header("X-Enterprise-Id", ent);
    }
    let response = request.send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body: Value = response.json().await.ok()?;
    let limits = parse_codebuddy_summary(&body);
    (!limits.is_empty()).then_some((limits, crate::now()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    #[test]
    fn parses_valid_feed_and_isolates_bad_entries() {
        let raw = br#"{
            "version": 1,
            "updatedAt": 1700000000000,
            "agents": {
                "codex": {
                    "source": "Magpie (2 accounts)",
                    "override": true,
                    "limits": [
                        {"label": "5h", "usedPercent": 8.5, "resetsAt": 1700010000000, "detail": "Plus 1: 94%"},
                        {"label": "7d", "usedPercent": 150.0, "resetsAt": 1700010000},
                        {"label": "bad", "usedPercent": "x"}
                    ]
                },
                "claude": {"updatedAt": 1700000000, "limits": [{"label": "5h", "usedPercent": 1, "resetsAt": null}]},
                "kiro": {"updatedAt": 4000000000000, "limits": [{"label": "Monthly", "usedPercent": 1, "resetsAt": null}]},
                "broken": {"limits": "nope"},
                "empty": {"limits": []}
            }
        }"#;
        let parsed = parse(raw, NOW).unwrap();
        assert_eq!(
            parsed.keys().collect::<Vec<_>>(),
            ["claude", "codex", "kiro"]
        );
        let codex = &parsed["codex"];
        assert!(codex.override_native);
        assert_eq!(codex.source.as_deref(), Some("Magpie (2 accounts)"));
        assert_eq!(codex.updated_at, Some(1_700_000_000_000));
        assert_eq!(codex.limits.len(), 2);
        assert_eq!(codex.limits[0].detail.as_deref(), Some("Plus 1: 94%"));
        assert_eq!(codex.limits[1].used_percent, 100.0);
        assert_eq!(
            codex.limits[1].resets_at, None,
            "seconds are not milliseconds"
        );
        assert_eq!(parsed["claude"].updated_at, Some(1_700_000_000_000));
        assert_eq!(
            parsed["kiro"].updated_at, None,
            "a future stamp cannot outrank native"
        );
    }

    #[test]
    fn unknown_version_is_empty_and_malformed_json_is_unusable() {
        assert_eq!(
            parse(br#"{"version": 2, "agents": {}}"#, NOW),
            Some(Feed::new())
        );
        assert_eq!(parse(b"not json", NOW), None);
        assert_eq!(
            parse(br#"{"version": 1, "agents": {"codex": {"li"#, NOW),
            None
        );
    }

    #[test]
    fn caps_feed_text_and_limit_count() {
        let limits: Vec<_> = (0..40)
            .map(|n| serde_json::json!({"label": format!("{n} {}", "x".repeat(200)), "usedPercent": 1, "resetsAt": null}))
            .collect();
        let raw =
            serde_json::json!({"agents": {"codex": {"source": "s".repeat(500), "limits": limits}}});
        let parsed = parse(raw.to_string().as_bytes(), NOW).unwrap();
        let codex = &parsed["codex"];
        assert_eq!(codex.limits.len(), MAX_LIMITS);
        assert_eq!(codex.limits[0].label.chars().count(), MAX_LABEL_CHARS);
        assert_eq!(
            codex.source.as_deref().map(|text| text.chars().count()),
            Some(MAX_TEXT_CHARS)
        );
    }

    #[test]
    fn load_reads_only_a_small_plain_file() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(load(root.path()), Some(Feed::new()));
        let path = root.path().join(FILE_NAME);
        fs::write(
            &path,
            br#"{"agents": {"codex": {"limits": [{"label": "5h", "usedPercent": 1, "resetsAt": null}]}}}"#,
        )
        .unwrap();
        assert_eq!(load(root.path()).map(|feed| feed.len()), Some(1));
        fs::write(&path, vec![b' '; MAX_FEED_BYTES as usize + 1]).unwrap();
        assert_eq!(load(root.path()), None);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert_eq!(load(root.path()), None);
    }

    #[test]
    fn resolve_covers_override_recency_and_fallback() {
        let limit = |percent: f64| RateLimit {
            label: "5h".into(),
            used_percent: percent,
            resets_at: None,
            detail: None,
        };
        let feed = |at: Option<i64>, override_native: bool| ExternalAgentRateLimits {
            limits: vec![limit(9.0)],
            updated_at: at,
            source: Some("feed".into()),
            override_native,
        };
        let shown =
            |native: Vec<RateLimit>, at: Option<i64>, ext: Option<ExternalAgentRateLimits>| {
                let mut info = crate::registry::disabled_info("codex");
                resolve(&mut info, native, at, ext.as_ref());
                (
                    info.rate_limits.first().map(|limit| limit.used_percent),
                    info.rate_limits_updated_at,
                    info.rate_limits_source,
                    info.rate_limits_external,
                )
            };
        let feed_wins = |at| (Some(9.0), at, Some("feed".into()), true);
        let native_wins = |at| (Some(1.0), at, None, false);
        let native = || vec![limit(1.0)];

        assert_eq!(shown(native(), Some(20), None), native_wins(Some(20)));
        assert_eq!(
            shown(native(), Some(20), Some(feed(Some(10), true))),
            feed_wins(Some(10))
        );
        assert_eq!(
            shown(native(), Some(20), Some(feed(Some(30), false))),
            feed_wins(Some(30))
        );
        assert_eq!(
            shown(native(), Some(20), Some(feed(Some(20), false))),
            feed_wins(Some(20))
        );
        assert_eq!(
            shown(native(), Some(20), Some(feed(Some(10), false))),
            native_wins(Some(20))
        );
        assert_eq!(
            shown(native(), Some(20), Some(feed(None, false))),
            native_wins(Some(20))
        );
        assert_eq!(
            shown(Vec::new(), None, Some(feed(None, false))),
            feed_wins(None)
        );
        assert_eq!(shown(Vec::new(), None, None), (None, None, None, false));
    }

    #[test]
    fn codebuddy_summary_parses_nonzero_credit_groups_and_checks_hosts() {
        assert_eq!(
            codebuddy_endpoint("www.codebuddy.cn"),
            Some("https://copilot.tencent.com/billing/meter/get-user-resource-summary")
        );
        assert_eq!(
            codebuddy_endpoint("www.workbuddy.ai"),
            Some("https://www.workbuddy.ai/billing/meter/get-user-resource-summary")
        );
        assert_eq!(codebuddy_endpoint("evil.example"), None);

        let payload = serde_json::json!({
            "code": 0,
            "msg": "OK",
            "data": {
                "SubscriptionPackageName": "体验版",
                "CreditGroups": [
                    {"Kind": "plan_base", "CycleTotalCapacity": "500", "CycleUsedCapacity": "100", "CycleRemainCapacity": "400", "CapacityUnit": "credits"},
                    {"Kind": "plan_bonus", "CycleTotalCapacity": "0", "CycleUsedCapacity": "0", "CycleRemainCapacity": "0", "CapacityUnit": "credits"},
                    {"Kind": "benefit", "CycleTotalCapacity": "3000", "CycleUsedCapacity": "0", "CycleRemainCapacity": "3000", "CapacityUnit": "credits"}
                ]
            }
        });
        let limits = parse_codebuddy_summary(&payload);
        assert_eq!(limits.len(), 3);
        assert_eq!(limits[0].label, "Credits");
        assert_eq!(
            limits[0].detail.as_deref(),
            Some("100 / 3500 credits · 体验版")
        );
        assert_eq!(limits[1].label, "Plan");
        assert!((limits[1].used_percent - 20.0).abs() < 1e-9);
        assert_eq!(limits[2].label, "Benefit");
        assert!(parse_codebuddy_summary(&serde_json::json!({"code": 1})).is_empty());
    }
}
