//! Account quota for ACP agents. ACP has no quota message, so a preset whose agent offers its
//! own read-only quota command declares it, and Lunee runs that official command.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use lunee_agent_api::{
    process::{Process, SpawnSpec},
    WireLog,
};
use lunee_proto::RateLimit;
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::mapping::{array, timestamp};

/// How a quota command exchanges messages with the agent binary.
#[derive(Clone, Copy)]
enum QuotaProtocol {
    /// Run `args`, read a single JSON value from stdout, and wait for exit 0.
    StdoutJson,
    /// Speak Qoder SDK daemon control frames (`daemon.initialize` → `daemon.get_usage_info`).
    QoderSdkDaemon,
}

/// A native command that prints account quota, and how to read its output.
#[derive(Clone, Copy)]
pub struct QuotaCommand {
    pub args: &'static [&'static str],
    pub parse: fn(&Value) -> Vec<RateLimit>,
    protocol: QuotaProtocol,
    extra_env: &'static [(&'static str, &'static str)],
    #[cfg(windows)]
    windows_env: &'static [(&'static str, &'static str)],
}

impl QuotaCommand {
    /// `agy usage --json`, available since Antigravity CLI 1.5.22. Every run would otherwise leave
    /// a log of its own in Antigravity's folder.
    pub const ANTIGRAVITY: Self = Self {
        args: &["--log-file", NULL_DEVICE, "usage", "--json"],
        parse: antigravity_usage,
        protocol: QuotaProtocol::StdoutJson,
        extra_env: &[],
        #[cfg(windows)]
        windows_env: &[("AGY_CLI_DISABLE_AUTO_UPDATE", "true")],
    };

    /// `qoderclicn --sdk` / `qodercli --sdk` daemon control query (`daemon.get_usage_info`).
    /// Uses the CLI's own built-in sign-in without starting a conversation or reading tokens.
    pub const QODER: Self = Self {
        args: &["--sdk"],
        parse: qoder_usage,
        protocol: QuotaProtocol::QoderSdkDaemon,
        extra_env: &[("QODER_AGENT_SDK_DAEMON", "1")],
        #[cfg(windows)]
        windows_env: &[],
    };

    /// `perplexity --json computer usage`: account credit balance and included/engineering pools.
    pub const PERPLEXITY: Self = Self {
        args: &["--json", "computer", "usage"],
        parse: perplexity_usage,
        protocol: QuotaProtocol::StdoutJson,
        extra_env: &[],
        #[cfg(windows)]
        windows_env: &[],
    };
}

const NULL_DEVICE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };
const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_OUTPUT_BYTES: usize = 256 * 1024;

/// Limits and the Unix milliseconds when they were read.
type Reading = (Vec<RateLimit>, i64);

/// Runs one quota command at a time and reuses a recent answer.
pub(crate) struct QuotaReader {
    command: QuotaCommand,
    last: Mutex<Option<(Instant, Option<Reading>)>>,
    running: AsyncMutex<()>,
}

impl QuotaReader {
    pub(crate) fn new(command: QuotaCommand) -> Arc<Self> {
        Arc::new(Self {
            command,
            last: Mutex::new(None),
            running: AsyncMutex::new(()),
        })
    }

    /// Returns the last observed reading while it is still fresh, without running the command.
    pub(crate) fn cached(&self, max_age: Duration) -> Option<Reading> {
        let guard = self.last.lock().unwrap();
        let (at, last) = guard.as_ref()?;
        (at.elapsed() < max_age).then(|| last.clone()).flatten()
    }

    /// The limits and when they were observed, read again when the last attempt is older than
    /// `max_age`. `None` when the command fails or reports nothing; a failure is also kept for
    /// `max_age`, so an agent without the command is not started again by every caller.
    pub(crate) async fn read(&self, spec: &SpawnSpec, max_age: Duration) -> Option<Reading> {
        let _running = self.running.lock().await;
        if let Some((at, last)) = self.last.lock().unwrap().as_ref() {
            if at.elapsed() < max_age {
                return last.clone();
            }
        }
        let mut spec = spec.clone();
        spec.args = self.command.args.iter().map(Into::into).collect();
        spec.env.extend(
            self.command
                .extra_env
                .iter()
                .map(|&(key, value)| (key.into(), value.into())),
        );
        #[cfg(windows)]
        spec.env.extend(
            self.command
                .windows_env
                .iter()
                .map(|&(key, value)| (key.into(), value.into())),
        );
        let output = match self.command.protocol {
            QuotaProtocol::StdoutJson => run(spec).await,
            QuotaProtocol::QoderSdkDaemon => run_qoder_sdk(spec).await,
        };
        let reading = output.and_then(|output| {
            let limits = (self.command.parse)(&serde_json::from_str(output.trim()).ok()?);
            let observed = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_millis() as i64);
            (!limits.is_empty()).then_some((limits, observed))
        });
        *self.last.lock().unwrap() = Some((Instant::now(), reading.clone()));
        reading
    }
}

async fn run(spec: SpawnSpec) -> Option<String> {
    let (process, mut stdout) = Process::spawn(spec, Arc::new(WireLog::new(0))).ok()?;
    let output = tokio::time::timeout(TIMEOUT, async {
        let mut output = String::new();
        while let Some(line) = stdout.recv().await {
            output.push_str(&line.ok()?);
            output.push('\n');
            if output.len() > MAX_OUTPUT_BYTES {
                return None;
            }
        }
        process
            .wait()
            .await
            .ok()
            .filter(|status| status.success())?;
        Some(output)
    })
    .await
    .ok()
    .flatten();
    if output.is_none() {
        let _ = process.kill().await;
    }
    output
}

async fn run_qoder_sdk(spec: SpawnSpec) -> Option<String> {
    let (process, mut stdout) = Process::spawn(spec, Arc::new(WireLog::new(0))).ok()?;
    let init = serde_json::json!({
        "type": "control_request",
        "request_id": "q1",
        "request": {
            "type": "daemon.initialize",
            "daemon_protocol_version": 2,
            "sdk_version": "1.0.58",
            "capabilities": ["multi_session_v2"],
            "auth": { "type": "qodercli" }
        }
    });
    let usage = serde_json::json!({
        "type": "control_request",
        "request_id": "q2",
        "request": { "type": "daemon.get_usage_info" }
    });
    let result = tokio::time::timeout(TIMEOUT, async {
        process.send_line(init.to_string()).await.ok()?;
        let mut initialized = false;
        let mut seen = 0usize;
        while let Some(line) = stdout.recv().await {
            let line = line.ok()?;
            seen += line.len();
            if seen > MAX_OUTPUT_BYTES {
                return None;
            }
            let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            let response = &value["response"];
            if response["request_id"].as_str() == Some("q1") && !initialized {
                if response["subtype"].as_str() != Some("success") {
                    return None;
                }
                initialized = true;
                process.send_line(usage.to_string()).await.ok()?;
            } else if response["request_id"].as_str() == Some("q2") {
                if response["subtype"].as_str() != Some("success") {
                    return None;
                }
                let data = response.get("response").and_then(|r| r.get("usage"))?;
                return serde_json::to_string(data).ok();
            }
        }
        None
    })
    .await
    .ok()
    .flatten();
    let _ = process.kill().await;
    result
}

const MAX_RESET_MILLIS: i64 = 4_102_444_800_000;

fn format_credit_number(value: f64) -> String {
    if value.fract().abs() < 0.005 {
        format!("{}", value.round() as i64)
    } else {
        format!("{value:.1}")
    }
}

fn qoder_bucket(label: &str, value: &Value, org: bool) -> Option<RateLimit> {
    let obj = value.as_object()?;
    let used = obj.get("used").and_then(Value::as_f64).unwrap_or(0.0);
    let remaining = obj.get("remaining").and_then(Value::as_f64);
    let total = if org {
        remaining
            .map(|rem| used + rem)
            .or_else(|| obj.get("total").and_then(Value::as_f64))
            .or_else(|| obj.get("cap").and_then(Value::as_f64))
    } else {
        obj.get("total")
            .and_then(Value::as_f64)
            .or_else(|| obj.get("cap").and_then(Value::as_f64))
            .or_else(|| remaining.map(|rem| used + rem))
    }?;
    if !total.is_finite() || total <= 0.0 {
        return None;
    }
    let used_percent = obj
        .get("percentage")
        .and_then(Value::as_f64)
        .unwrap_or((used / total) * 100.0)
        .clamp(0.0, 100.0);
    let unit = obj.get("unit").and_then(Value::as_str).unwrap_or("credits");
    Some(RateLimit {
        label: label.to_owned(),
        used_percent,
        resets_at: None,
        detail: Some(format!(
            "{} / {} {unit}",
            format_credit_number(used),
            format_credit_number(total)
        )),
    })
}

fn qoder_usage(value: &Value) -> Vec<RateLimit> {
    let resets_at = value["expiresAt"]
        .as_i64()
        .filter(|&at| (1_000_000_000_000..=MAX_RESET_MILLIS).contains(&at));
    let user_type = value["userType"].as_str().filter(|s| !s.is_empty());
    let mut total_used = 0.0;
    let mut total_cap = 0.0;
    let mut counted = 0usize;
    let mut pools = Vec::new();
    for (key, label, org) in [
        ("userQuota", "Plan credits", false),
        ("addOnQuota", "Add-on credits", false),
        ("orgResourcePackage", "Org credits", true),
    ] {
        let bucket = &value[key];
        if let Some(mut entry) = qoder_bucket(label, bucket, org) {
            entry.resets_at = resets_at;
            if let Some(used) = bucket["used"].as_f64() {
                total_used += used;
            }
            let cap = if org {
                bucket["remaining"]
                    .as_f64()
                    .map(|rem| bucket["used"].as_f64().unwrap_or(0.0) + rem)
                    .or_else(|| bucket["total"].as_f64())
            } else {
                bucket["total"].as_f64().or_else(|| bucket["cap"].as_f64())
            };
            if let Some(cap) = cap.filter(|&c| c > 0.0) {
                total_cap += cap;
                counted += 1;
            }
            pools.push(entry);
        }
    }
    let mut limits = Vec::new();
    if counted > 1 && total_cap > 0.0 {
        let pct = value["totalUsagePercentage"]
            .as_f64()
            .unwrap_or((total_used / total_cap) * 100.0)
            .clamp(0.0, 100.0);
        let detail = match user_type {
            Some(plan) => format!(
                "{} / {} credits · {plan}",
                format_credit_number(total_used),
                format_credit_number(total_cap)
            ),
            None => format!(
                "{} / {} credits",
                format_credit_number(total_used),
                format_credit_number(total_cap)
            ),
        };
        limits.push(RateLimit {
            label: "Credits".to_owned(),
            used_percent: pct,
            resets_at,
            detail: Some(detail),
        });
    } else if counted == 1 {
        if let (Some(plan), Some(first)) = (user_type, pools.first_mut()) {
            first.detail = Some(match first.detail.take() {
                Some(d) => format!("{d} · {plan}"),
                None => plan.to_owned(),
            });
        }
    }
    limits.extend(pools);
    limits
}

/// Reads `perplexity --json computer usage`: weekly included pool, standalone credit balance,
/// and engineering credit pool.
fn perplexity_usage(value: &Value) -> Vec<RateLimit> {
    let mut limits = Vec::new();
    let included = &value["included"];
    if included.is_object() {
        let used = included["percent_used"]
            .as_f64()
            .or_else(|| included["percent_left"].as_f64().map(|left| 100.0 - left));
        if let Some(used_percent) = used.filter(|v| v.is_finite()) {
            let label = match included["kind"].as_str() {
                Some("weekly") => "Included (7d)",
                Some("daily") => "Included (1d)",
                _ => "Included",
            };
            limits.push(RateLimit {
                label: label.to_owned(),
                used_percent: used_percent.clamp(0.0, 100.0),
                resets_at: timestamp(&included["resets_at"]).filter(|&at| at > 0),
                detail: None,
            });
        }
    }
    let balance = &value["balance"];
    if balance.is_object() {
        let credits = balance["credits"]
            .as_f64()
            .filter(|c| c.is_finite() && *c >= 0.0);
        let depleted = balance["pool_depleted"].as_bool();
        if credits.is_some() || depleted.is_some() {
            limits.push(RateLimit {
                label: "Credits".to_owned(),
                used_percent: if depleted == Some(true) || credits == Some(0.0) {
                    100.0
                } else {
                    0.0
                },
                resets_at: None,
                detail: credits.map(|c| format!("{} credits", format_credit_number(c))),
            });
        }
    }
    let engineering = &value["engineering"];
    if engineering.is_object() {
        let credits_used = engineering["credits_used"]
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.0);
        let credits_total = engineering["credits_total"]
            .as_f64()
            .filter(|v| v.is_finite() && *v > 0.0);
        let used = engineering["percent_used"]
            .as_f64()
            .or_else(|| {
                engineering["percent_left"]
                    .as_f64()
                    .map(|left| 100.0 - left)
            })
            .or_else(|| match (credits_used, credits_total) {
                (Some(u), Some(t)) => Some((u / t) * 100.0),
                _ => None,
            });
        if let Some(used_percent) = used.filter(|v| v.is_finite()) {
            let detail = match (credits_used, credits_total) {
                (Some(u), Some(t)) => Some(format!(
                    "{} / {} credits",
                    format_credit_number(u),
                    format_credit_number(t)
                )),
                _ => None,
            };
            limits.push(RateLimit {
                label: "Engineering".to_owned(),
                used_percent: used_percent.clamp(0.0, 100.0),
                resets_at: timestamp(&engineering["resets_at"]).filter(|&at| at > 0),
                detail,
            });
        }
    }
    limits
}

/// Reads `agy usage --json`: model groups, each with a 5-hour and a weekly bucket reporting the
/// remaining fraction. A reset time at the Unix epoch means the bucket has not been used.
fn antigravity_usage(value: &Value) -> Vec<RateLimit> {
    if value["status"]
        .as_str()
        .is_some_and(|status| status != "SUCCESS")
    {
        return Vec::new();
    }
    array(&value["command"]["data"]["groups"])
        .flat_map(|group| {
            let name = group["name"].as_str().unwrap_or("Antigravity");
            array(&group["buckets"]).filter_map(move |bucket| {
                let remaining = bucket["remaining_fraction"].as_f64()?;
                let window = match bucket["window"].as_str()? {
                    "weekly" => "7d",
                    "daily" => "1d",
                    other => other,
                };
                Some(RateLimit {
                    label: format!("{name} ({window})"),
                    used_percent: ((1.0 - remaining) * 100.0).clamp(0.0, 100.0),
                    resets_at: timestamp(&bucket["reset_time"]).filter(|at| *at > 0),
                    detail: None,
                })
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn reads_antigravity_usage_groups_and_windows() {
        let output = json!({
            "status": "SUCCESS",
            "command": {"name": "usage", "data": {"groups": [
                {"name": "Gemini Models", "buckets": [
                    {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.75,
                     "reset_time": "2026-12-08T18:35:50Z"},
                    {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.4,
                     "reset_time": "2026-12-02T22:42:10Z"}
                ]},
                {"name": "Claude and GPT models", "buckets": [
                    {"id": "3p-5h", "window": "5h", "remaining_fraction": 1,
                     "reset_time": "1970-01-01T00:00:00Z"},
                    {"id": "broken", "window": "5h"}
                ]}
            ]}}
        });
        let limits = antigravity_usage(&output);
        let labels: Vec<_> = limits.iter().map(|limit| limit.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "Gemini Models (7d)",
                "Gemini Models (5h)",
                "Claude and GPT models (5h)"
            ]
        );
        assert!((limits[0].used_percent - 25.0).abs() < 1e-9);
        assert!((limits[1].used_percent - 60.0).abs() < 1e-9);
        assert_eq!(limits[1].resets_at, Some(1_796_251_330_000));
        assert_eq!(limits[2].used_percent, 0.0);
        assert_eq!(limits[2].resets_at, None);
        assert!(antigravity_usage(&json!({"status": "ERROR"})).is_empty());
        assert!(antigravity_usage(&json!({})).is_empty());
    }

    #[test]
    fn reads_perplexity_usage_pools_and_balance() {
        let output = json!({
            "balance": {"kind": "credits", "credits": 4000.0, "pool_depleted": false},
            "included": {"kind": "weekly", "percent_used": 12.5, "percent_left": 87.5, "resets_at": "2026-12-31T00:00:00Z"},
            "engineering": {"percent_used": 25, "percent_left": 75, "resets_at": null, "credits_used": 26250.0, "credits_total": 105000.0, "credits_left": 78750.0},
            "usage_url": "https://www.perplexity.ai/account/usage"
        });
        let limits = perplexity_usage(&output);
        assert_eq!(limits.len(), 3);
        assert_eq!(limits[0].label, "Included (7d)");
        assert!((limits[0].used_percent - 12.5).abs() < 1e-9);
        assert_eq!(limits[0].resets_at, Some(1_798_675_200_000));
        assert_eq!(limits[0].detail, None);
        assert_eq!(limits[1].label, "Credits");
        assert_eq!(limits[1].used_percent, 0.0);
        assert_eq!(limits[1].detail.as_deref(), Some("4000 credits"));
        assert_eq!(limits[2].label, "Engineering");
        assert!((limits[2].used_percent - 25.0).abs() < 1e-9);
        assert_eq!(limits[2].detail.as_deref(), Some("26250 / 105000 credits"));
        assert!(perplexity_usage(&json!({})).is_empty());
    }

    #[test]
    fn reads_qoder_usage_pools_and_ignores_sentinel_expiry() {
        let output = json!({
            "userType": "personal_standard",
            "totalUsagePercentage": 1,
            "expiresAt": 253_402_214_400_000_i64,
            "userQuota": {"total": 0, "used": 0, "remaining": 0, "percentage": 0, "unit": "credits"},
            "addOnQuota": {"total": 2500, "used": 0, "remaining": 2500, "percentage": 1, "unit": "credits"}
        });
        let limits = qoder_usage(&output);
        assert_eq!(limits.len(), 1);
        assert_eq!(limits[0].label, "Add-on credits");
        assert!((limits[0].used_percent - 1.0).abs() < 1e-9);
        assert_eq!(limits[0].resets_at, None);
        assert_eq!(
            limits[0].detail.as_deref(),
            Some("0 / 2500 credits · personal_standard")
        );

        let multi = json!({
            "userType": "pro",
            "totalUsagePercentage": 25,
            "expiresAt": 1_800_000_000_000_i64,
            "userQuota": {"total": 1000, "used": 200, "remaining": 800, "percentage": 20, "unit": "credits"},
            "addOnQuota": {"total": 1000, "used": 300, "remaining": 700, "percentage": 30, "unit": "credits"}
        });
        let limits = qoder_usage(&multi);
        assert_eq!(limits.len(), 3);
        assert_eq!(limits[0].label, "Credits");
        assert_eq!(limits[0].resets_at, Some(1_800_000_000_000));
        assert_eq!(
            limits[0].detail.as_deref(),
            Some("500 / 2000 credits · pro")
        );
    }
}
