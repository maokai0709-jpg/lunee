use tauri::{
    ipc::{InvokeBody, Request},
    Manager, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;

use super::{
    publish_hosts_snapshot, remote_window_title, require_local_window, validate_remote_origin,
    AllowedHosts,
};

const MAX_DOWNLOAD_BYTES: usize = 32 * 1024 * 1024;

fn filter_for_extension(ext: &str) -> Option<(&'static str, &'static [&'static str])> {
    match ext {
        "md" => Some(("Markdown", &["md"])),
        "pdf" => Some(("PDF", &["pdf"])),
        "jpg" | "jpeg" => Some(("JPEG", &["jpg", "jpeg"])),
        "png" => Some(("PNG", &["png"])),
        "gif" => Some(("GIF", &["gif"])),
        "webp" => Some(("WebP", &["webp"])),
        "avif" => Some(("AVIF", &["avif"])),
        "bmp" => Some(("BMP", &["bmp"])),
        "svg" => Some(("SVG", &["svg"])),
        "ico" => Some(("ICO", &["ico"])),
        _ => None,
    }
}

#[tauri::command]
pub async fn save_download(window: WebviewWindow, request: Request<'_>) -> Result<bool, String> {
    require_local_window(&window)?;
    let InvokeBody::Raw(body) = request.body() else {
        return Err("Expected a binary download".into());
    };
    let end = body
        .iter()
        .position(|b| *b == 0)
        .ok_or("Missing file name")?;
    if body.len().saturating_sub(end + 1) > MAX_DOWNLOAD_BYTES {
        return Err("File is too large to save".into());
    }
    let name = std::str::from_utf8(&body[..end]).map_err(|e| e.to_string())?;
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed != name
        || trimmed.len() > 200
        || name
            .chars()
            .any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
    {
        return Err("Invalid file name".into());
    }
    let (stem, raw_ext) = name.rsplit_once('.').ok_or("Missing extension")?;
    if stem.trim_matches(['.', ' ']).is_empty() {
        return Err("Invalid file name".into());
    }
    let ext = raw_ext.to_ascii_lowercase();
    let (filter_label, extensions) = filter_for_extension(&ext).ok_or("Unsupported file type")?;
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(name)
        .add_filter(filter_label, extensions);
    let bytes = body[end + 1..].to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = dialog.blocking_save_file() else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|e| e.to_string())?;
        std::fs::write(path, bytes).map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desktop_recovery(
    window: WebviewWindow,
    update: Option<serde_json::Value>,
) -> Result<Option<serde_json::Value>, String> {
    require_local_window(&window)?;
    let core = window
        .state::<std::sync::Weak<lunee_core::Core>>()
        .upgrade()
        .ok_or("Core unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        core.home
            .desktop_recovery(update)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_host(
    window: WebviewWindow,
    address: String,
    session: Option<String>,
) -> Result<(), String> {
    require_local_window(&window)?;
    let (mut url, origin) = validate_remote_origin(&address)?;
    if let Some(session) = session.filter(|value| !value.is_empty()) {
        url.set_fragment(Some(&format!("session={session}")));
    }
    if let Some(allowed) = window.try_state::<AllowedHosts>() {
        let mut list = allowed.0.lock().unwrap();
        list.retain(|item| item != &origin);
        list.insert(0, origin);
        list.truncate(20);
    }
    let _ = window.set_title(&remote_window_title(&url));
    #[cfg(target_os = "macos")]
    {
        let w = window.clone();
        let _ = window.run_on_main_thread(move || crate::center_traffic_lights(&w));
    }
    window.navigate(url).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sync_hosts(window: WebviewWindow, hosts: Vec<String>) -> Result<(), String> {
    require_local_window(&window)?;
    let mut cleaned = Vec::new();
    for raw in hosts {
        if let Ok((_, origin)) = validate_remote_origin(&raw) {
            if !cleaned.contains(&origin) {
                cleaned.push(origin);
            }
        }
    }
    cleaned.truncate(20);
    if let Some(allowed) = window.try_state::<AllowedHosts>() {
        *allowed.0.lock().unwrap() = cleaned;
    }
    publish_hosts_snapshot(&window);
    Ok(())
}
