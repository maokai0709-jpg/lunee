use std::sync::{Arc, Weak};

use tauri::AppHandle;
use lunee_agent_api::AgentError;
use lunee_core::{
    updater::{GithubReleasesUpdater, UpdateDriver, UpdateFuture},
    Core,
};
use lunee_proto::rpc::{ErrorCode, ServerEvent, UpdateCheckResult, UpdateInstallResult};

pub struct DesktopUpdater {
    _app: AppHandle,
    _core: Weak<Core>,
    fallback: GithubReleasesUpdater,
}

impl DesktopUpdater {
    pub fn new(app: AppHandle, core: Weak<Core>) -> Self {
        Self {
            _app: app,
            _core: core,
            fallback: GithubReleasesUpdater,
        }
    }
}

impl UpdateDriver for DesktopUpdater {
    fn check(&self) -> UpdateFuture<'_, UpdateCheckResult> {
        self.fallback.check()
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
