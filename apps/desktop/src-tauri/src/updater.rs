use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Weak,
    },
    time::Duration,
};

use lunee_agent_api::AgentError;
use lunee_core::{
    updater::{
        normalize_version, release_highlights, release_notes, GithubReleasesUpdater, UpdateDriver,
        UpdateFuture, RELEASE_TAG_URL,
    },
    Core,
};
use lunee_proto::rpc::{ErrorCode, ServerEvent, UpdateCheckResult, UpdateInstallResult};
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

pub struct DesktopUpdater {
    app: AppHandle,
    core: Weak<Core>,
    fallback: GithubReleasesUpdater,
}

impl DesktopUpdater {
    pub fn new(app: AppHandle, core: Weak<Core>) -> Self {
        Self {
            app,
            core,
            fallback: GithubReleasesUpdater,
        }
    }
}

fn configured_pubkey(app: &AppHandle) -> Option<String> {
    if let Some(key) = option_env!("LUNEE_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|key| !key.is_empty())
    {
        return Some(key.to_owned());
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
}

fn emit_progress(
    publish: &Arc<dyn Fn(ServerEvent) + Send + Sync>,
    stage: &str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    done: bool,
    error: Option<String>,
) {
    publish(ServerEvent::UpdateProgress {
        stage: stage.to_owned(),
        downloaded_bytes,
        total_bytes,
        done,
        error,
    });
}

impl UpdateDriver for DesktopUpdater {
    fn check(&self) -> UpdateFuture<'_, UpdateCheckResult> {
        let Some(pubkey) = configured_pubkey(&self.app) else {
            return self.fallback.check();
        };
        let app = self.app.clone();
        Box::pin(async move {
            let updater = app
                .updater_builder()
                .pubkey(pubkey)
                .build()
                .map_err(|err| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        format!("Could not initialize updater: {err}"),
                    )
                })?;
            let update = updater.check().await.map_err(|err| {
                AgentError::new(
                    ErrorCode::AgentUnavailable,
                    format!("Update check failed: {err}"),
                )
            })?;
            let current = env!("CARGO_PKG_VERSION").to_owned();
            let Some(update) = update else {
                return Ok(UpdateCheckResult {
                    latest_version: Some(current.clone()),
                    current_version: current,
                    available: false,
                    can_auto_install: true,
                    release_url: None,
                    notes: None,
                    published_at: None,
                });
            };
            let normalized = normalize_version(&update.version).to_owned();
            let notes = match update.body.as_deref().and_then(release_highlights) {
                Some(text) => Some(text),
                None => release_notes(&normalized).await,
            };
            Ok(UpdateCheckResult {
                current_version: current,
                latest_version: Some(normalized.clone()),
                available: true,
                can_auto_install: true,
                release_url: Some(format!("{RELEASE_TAG_URL}v{normalized}")),
                notes,
                published_at: update.date.map(|date| date.to_string()),
            })
        })
    }

    fn install(
        &self,
        publish: Arc<dyn Fn(ServerEvent) + Send + Sync>,
    ) -> UpdateFuture<'_, UpdateInstallResult> {
        let Some(pubkey) = configured_pubkey(&self.app) else {
            return self.fallback.install(publish);
        };
        let app = self.app.clone();
        let core = self.core.clone();
        Box::pin(async move {
            let updater = app
                .updater_builder()
                .pubkey(pubkey)
                .build()
                .map_err(|err| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        format!("Could not initialize updater: {err}"),
                    )
                })?;
            let update = updater
                .check()
                .await
                .map_err(|err| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        format!("Update check failed: {err}"),
                    )
                })?
                .ok_or_else(|| {
                    AgentError::new(
                        ErrorCode::AgentUnavailable,
                        "No update is currently available.",
                    )
                })?;

            let downloaded = Arc::new(AtomicU64::new(0));
            let total = Arc::new(AtomicU64::new(0));
            emit_progress(&publish, "downloading", 0, None, false, None);

            let dl_progress = Arc::clone(&publish);
            let dl_bytes = Arc::clone(&downloaded);
            let dl_total = Arc::clone(&total);
            let finish_progress = Arc::clone(&publish);
            let finish_bytes = Arc::clone(&downloaded);
            let finish_total = Arc::clone(&total);

            let result = update
                .download_and_install(
                    move |chunk_len, content_length| {
                        let done_now = dl_bytes
                            .fetch_add(chunk_len as u64, Ordering::Relaxed)
                            .saturating_add(chunk_len as u64);
                        let total_now = if let Some(len) = content_length {
                            dl_total.store(len, Ordering::Relaxed);
                            Some(len)
                        } else {
                            let saved = dl_total.load(Ordering::Relaxed);
                            (saved > 0).then_some(saved)
                        };
                        emit_progress(
                            &dl_progress,
                            "downloading",
                            done_now,
                            total_now,
                            false,
                            None,
                        );
                    },
                    move || {
                        let saved = finish_total.load(Ordering::Relaxed);
                        emit_progress(
                            &finish_progress,
                            "installing",
                            finish_bytes.load(Ordering::Relaxed),
                            (saved > 0).then_some(saved),
                            false,
                            None,
                        );
                    },
                )
                .await;

            let saved = total.load(Ordering::Relaxed);
            let total_opt = (saved > 0).then_some(saved);
            let done_bytes = downloaded.load(Ordering::Relaxed);

            if let Err(err) = result {
                let message = format!("Update install failed: {err}");
                emit_progress(
                    &publish,
                    "downloading",
                    done_bytes,
                    total_opt,
                    true,
                    Some(message.clone()),
                );
                return Err(AgentError::new(ErrorCode::AgentUnavailable, message));
            }

            emit_progress(&publish, "restarting", done_bytes, total_opt, true, None);
            if let Some(core) = core.upgrade() {
                core.expect_restart();
            }
            #[cfg(target_os = "macos")]
            if open_after_exit().is_ok() {
                let restart_app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(300));
                    restart_app.exit(0);
                });
                return Ok(UpdateInstallResult {
                    restarting: true,
                    opened_external: false,
                });
            }
            let restart_app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                restart_app.restart();
            });
            Ok(UpdateInstallResult {
                restarting: true,
                opened_external: false,
            })
        })
    }
}

/// Opens this app again once this process is gone. Tauri opens the new copy while the old one still
/// runs, and the Dock gives a second running copy its own icon next to the one the user keeps there.
/// The arguments are the ones Tauri passes on, too.
#[cfg(target_os = "macos")]
fn open_after_exit() -> std::io::Result<()> {
    use std::{os::unix::process::CommandExt, process::Stdio};

    let program = std::env::current_exe()?;
    let bundle = program
        .ancestors()
        .find(|path| path.extension().is_some_and(|extension| extension == "app"))
        .ok_or(std::io::ErrorKind::NotFound)?;
    std::process::Command::new("/bin/sh")
        .args(["-c", OPEN_AFTER_EXIT, "sh"])
        .arg(std::process::id().to_string())
        .arg(bundle)
        .args(
            std::env::args_os()
                .skip(1)
                .filter(|arg| arg != crate::autostart::LOGIN_ARG),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map(drop)
}

/// Waits at most 30 seconds for the process in `$1`, then opens the bundle in `$2`.
#[cfg(target_os = "macos")]
const OPEN_AFTER_EXIT: &str = r#"pid=$1 app=$2; shift 2
i=0; while [ $i -lt 300 ] && kill -0 "$pid" 2>/dev/null; do sleep 0.1; i=$((i+1)); done
if [ $# -gt 0 ]; then exec /usr/bin/open -n "$app" --args "$@"; else exec /usr/bin/open -n "$app"; fi"#;
