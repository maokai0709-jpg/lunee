use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use tauri::{
    ipc::{InvokeBody, Request, Response},
    Manager, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;

use super::{
    publish_hosts_snapshot, remote_window_title, require_allowed_window, require_local_window,
    validate_remote_origin, AllowedHosts, DroppedFiles,
};

const MAX_DOWNLOAD_BYTES: usize = 32 * 1024 * 1024;
const MAX_UPLOAD_BYTES: u64 = 50 * 1024 * 1024;
const GRANT_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_GRANTED_FILES: usize = 256;

fn filter_for_extension(ext: &str) -> Option<(&'static str, &'static [&'static str])> {
    match ext {
        "md" => Some(("Markdown", &["md"])),
        "pdf" => Some(("PDF", &["pdf"])),
        "zip" => Some(("ZIP", &["zip"])),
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

fn validate_download_name(
    name: &str,
) -> Result<Option<(&'static str, &'static [&'static str])>, String> {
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
    if let Some((stem, raw_ext)) = name.rsplit_once('.') {
        if stem.trim_matches(['.', ' ']).is_empty() {
            return Err("Invalid file name".into());
        }
        let ext = raw_ext.to_ascii_lowercase();
        Ok(filter_for_extension(&ext))
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub async fn save_download(window: WebviewWindow, request: Request<'_>) -> Result<bool, String> {
    require_allowed_window(&window)?;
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
    let filter = validate_download_name(name)?;
    let mut dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(name);
    if let Some((filter_label, extensions)) = filter {
        dialog = dialog.add_filter(filter_label, extensions);
    }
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

fn prune_grants(map: &mut std::collections::HashMap<PathBuf, Instant>, now: Instant) {
    map.retain(|_, granted_at| now.saturating_duration_since(*granted_at) < GRANT_TTL);
}

pub(crate) fn grant_paths(state: &DroppedFiles, paths: &[PathBuf]) {
    let now = Instant::now();
    let mut map = state.0.lock().unwrap();
    prune_grants(&mut map, now);
    for raw in paths {
        let canonical = std::fs::canonicalize(raw).unwrap_or_else(|_| raw.clone());
        map.insert(canonical, now);
    }
    while map.len() > MAX_GRANTED_FILES {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, granted_at)| **granted_at)
            .map(|(path, _)| path.clone())
        else {
            break;
        };
        map.remove(&oldest);
    }
}

fn take_granted_path(state: &DroppedFiles, raw: &Path) -> Result<PathBuf, String> {
    if !raw.is_absolute() {
        return Err("File access was not granted by a drop or picker".into());
    }
    let canonical = std::fs::canonicalize(raw).unwrap_or_else(|_| raw.to_path_buf());
    let now = Instant::now();
    let mut map = state.0.lock().unwrap();
    prune_grants(&mut map, now);
    if map.remove(&canonical).is_some() {
        Ok(canonical)
    } else {
        Err("File access was not granted by a drop or picker".into())
    }
}

fn read_checked_file(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if metadata.is_dir() {
        return Err("directory".into());
    }
    if !metadata.is_file() {
        return Err("Unsupported file type".into());
    }
    if metadata.len() > MAX_UPLOAD_BYTES {
        return Err("tooLarge".into());
    }
    std::fs::read(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pick_files(window: WebviewWindow) -> Result<Vec<String>, String> {
    require_allowed_window(&window)?;
    let dialog = window.dialog().file().set_parent(&window);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_files())
        .await
        .map_err(|e| e.to_string())?;
    let Some(files) = picked else {
        return Ok(Vec::new());
    };
    let mut paths = Vec::new();
    for file in files {
        if let Ok(path) = file.into_path() {
            paths.push(path);
        }
    }
    if let Some(granted) = window.try_state::<DroppedFiles>() {
        grant_paths(&granted, &paths);
    }
    Ok(paths
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub async fn read_granted_file(window: WebviewWindow, path: String) -> Result<Response, String> {
    require_allowed_window(&window)?;
    let state = window
        .try_state::<DroppedFiles>()
        .ok_or("File drop state unavailable")?;
    let granted = take_granted_path(&state, Path::new(&path))?;
    let bytes = tauri::async_runtime::spawn_blocking(move || read_checked_file(&granted))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lunee-files-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn granted_files_are_single_use_and_reject_ungranted_paths() {
        let dir = temp_dir("grant");
        let file = dir.join("note.txt");
        let other = dir.join("secret.txt");
        std::fs::write(&file, b"hello").unwrap();
        std::fs::write(&other, b"nope").unwrap();

        let state = DroppedFiles(Mutex::new(HashMap::new()));
        assert!(take_granted_path(&state, &other).is_err());
        assert!(take_granted_path(&state, Path::new("relative.txt")).is_err());

        grant_paths(&state, std::slice::from_ref(&file));
        let granted = take_granted_path(&state, &file).unwrap();
        assert_eq!(read_checked_file(&granted).unwrap(), b"hello");
        assert!(take_granted_path(&state, &file).is_err());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn granted_files_expire_and_reject_directories_and_oversized_files() {
        let dir = temp_dir("limits");
        let sub = dir.join("folder");
        std::fs::create_dir_all(&sub).unwrap();
        let huge = dir.join("huge.bin");
        std::fs::File::create(&huge)
            .unwrap()
            .set_len(MAX_UPLOAD_BYTES + 1)
            .unwrap();
        let expired = dir.join("old.txt");
        std::fs::write(&expired, b"old").unwrap();

        let state = DroppedFiles(Mutex::new(HashMap::new()));
        state.0.lock().unwrap().insert(
            std::fs::canonicalize(&expired).unwrap(),
            Instant::now() - GRANT_TTL - Duration::from_secs(1),
        );
        assert!(take_granted_path(&state, &expired).is_err());
        assert_eq!(read_checked_file(&sub).unwrap_err(), "directory");
        assert_eq!(read_checked_file(&huge).unwrap_err(), "tooLarge");

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn save_download_accepts_general_filenames_and_rejects_unsafe_ones() {
        assert_eq!(
            validate_download_name("lanton-boss-main-3cc9ee3.zip").unwrap(),
            Some(("ZIP", &["zip"][..]))
        );
        assert_eq!(
            validate_download_name("MerchantNamePool.java").unwrap(),
            None
        );
        assert_eq!(validate_download_name("Makefile").unwrap(), None);
        assert_eq!(validate_download_name("导出包.tar.gz").unwrap(), None);
        assert!(validate_download_name("").is_err());
        assert!(validate_download_name("  padded.zip").is_err());
        assert!(validate_download_name("../escape.zip").is_err());
        assert!(validate_download_name("bad\nname.zip").is_err());
        assert!(validate_download_name(".hidden").is_err());
    }
}
