mod autostart;
#[cfg(any(target_os = "windows", target_os = "macos", test))]
mod badge;
mod clipboard;
mod core;
mod files;
mod fonts;
mod placement;
mod updater;

use std::collections::HashMap;
use std::error::Error;
use std::ffi::OsStr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use lunee_core::{Core, WindowTheme};
use lunee_proto::rpc::BadgeParams;
#[cfg(any(target_os = "windows", test))]
use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItem, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{
    AppHandle, Manager, RunEvent, Theme, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::broadcast::error::RecvError;

use crate::core::{CoreHandle, ShutdownHandle};

const MAIN_WINDOW: &str = "main";

/// Matches `--workspace-topbar-height` in apps/web/src/index.css, which the page keeps in native
/// points at every zoom level so the traffic lights stay centred in it.
#[cfg(target_os = "macos")]
const MACOS_TOPBAR_HEIGHT: f64 = 48.0;

pub(crate) struct CoreShutdown(pub(crate) Mutex<Option<ShutdownHandle>>);

struct LocalOrigin(String);
struct CommittedOrigin(Mutex<String>);

pub(crate) struct LocalTarget {
    pub(crate) url: Url,
    pub(crate) origin: String,
}

pub(crate) struct AllowedHosts(pub(crate) Mutex<Vec<String>>);

pub(crate) struct DroppedFiles(pub(crate) Mutex<HashMap<PathBuf, Instant>>);

pub(crate) struct PendingAddHost(pub(crate) AtomicBool);

const HOST_SWITCH_HOST: &str = "lunee-host.invalid";

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub(crate) struct InstanceTag(Option<String>);

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn require_window_origin(
    window: &WebviewWindow,
    allow_remote: bool,
) -> std::result::Result<(), String> {
    let url = window.url().map_err(|error| error.to_string())?;
    let actual_origin = url.origin().ascii_serialization();
    let allowed = window.app_handle().try_state::<LocalOrigin>();
    let committed = window
        .app_handle()
        .try_state::<CommittedOrigin>()
        .map(|state| state.0.lock().unwrap().clone());
    let expected = allowed.as_deref().map(|origin| origin.0.as_str());
    let is_local = expected.is_some_and(|origin| origin == actual_origin)
        || expected.is_some_and(|origin| committed.as_deref() == Some(origin));
    let is_remote = allow_remote
        && window
            .app_handle()
            .try_state::<AllowedHosts>()
            .is_some_and(|hosts| {
                let list = hosts.0.lock().unwrap();
                list.contains(&actual_origin)
                    || committed
                        .as_deref()
                        .is_some_and(|origin| list.iter().any(|item| item == origin))
            });
    if window.label() != MAIN_WINDOW || !(is_local || is_remote) {
        let expected_origin = expected.unwrap_or("<none>");
        let committed_origin = committed.as_deref().unwrap_or("<none>");
        return Err(format!(
            "Only available in an approved Lunee window (label={}, actual={actual_origin}, committed={committed_origin}, expected={expected_origin})",
            window.label()
        ));
    }
    Ok(())
}

fn require_local_window(window: &WebviewWindow) -> std::result::Result<(), String> {
    require_window_origin(window, false)
}

pub(crate) fn require_allowed_window(window: &WebviewWindow) -> std::result::Result<(), String> {
    require_window_origin(window, true)
}

#[tauri::command]
async fn list_font_families(window: WebviewWindow) -> std::result::Result<Vec<String>, String> {
    require_local_window(&window)?;
    tauri::async_runtime::spawn_blocking(fonts::family_names)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn launch_at_login(window: WebviewWindow) -> std::result::Result<bool, String> {
    require_local_window(&window)?;
    tauri::async_runtime::spawn_blocking(autostart::is_enabled)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn set_launch_at_login(
    window: WebviewWindow,
    enabled: bool,
) -> std::result::Result<bool, String> {
    require_local_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || autostart::set_enabled(enabled))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> Result<()> {
    #[cfg(unix)]
    hydrate_shell_path();
    let tag = side_by_side_tag();
    let mut builder = tauri::Builder::default();
    if tag.is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|arg| arg == autostart::LOGIN_ARG) {
                show_main_window(app);
            }
        }));
    }
    let app = builder
        .invoke_handler(tauri::generate_handler![
            files::save_download,
            files::open_host,
            files::sync_hosts,
            files::desktop_recovery,
            files::pick_files,
            files::read_granted_file,
            clipboard::clipboard_image,
            list_font_families,
            launch_at_login,
            set_launch_at_login
        ])
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin({
            let mut updater = tauri_plugin_updater::Builder::new();
            if let Some(pubkey) = option_env!("LUNEE_UPDATER_PUBKEY")
                .map(str::trim)
                .filter(|key| !key.is_empty())
            {
                updater = updater.pubkey(pubkey);
            }
            updater.build()
        })
        .setup(move |app| {
            let tag = tag.as_deref();
            #[cfg(not(target_os = "macos"))]
            app.manage(InstanceTag(tag.map(str::to_owned)));
            #[cfg(not(target_os = "macos"))]
            if let Some(dir) = lunee_home(app.handle()).filter(|_| tag.is_none()) {
                std::thread::spawn(move || remove_stale_instances(&dir.join("webview-instances")));
            }
            let handle_app = app.handle().clone();
            let core = tauri::async_runtime::block_on(crate::core::start());
            let (language_rx, lang) = match core {
                Ok(mut handle) => {
                    if let Some(core_arc) = handle.embedded_core.upgrade() {
                        core_arc.set_updater(Arc::new(crate::updater::DesktopUpdater::new(
                            handle_app.clone(),
                            Arc::downgrade(&core_arc),
                        )));
                    }
                    app.manage(handle.embedded_core.clone());
                    app.manage(CoreShutdown(Mutex::new(handle.shutdown.take())));
                    let language_rx = handle.language_rx.clone();
                    let initial_lang = language_rx.as_ref().and_then(|rx| rx.borrow().clone());
                    let lang = resolve_desktop_lang(initial_lang.as_deref());
                    core_window(&handle_app, handle, tag)?;
                    (language_rx, lang)
                }
                Err(err) => {
                    let saved_lang = saved_desktop_lang(&handle_app);
                    let explicit = explicit_desktop_lang(saved_lang.as_deref());
                    let lang = resolve_desktop_lang(saved_lang.as_deref());
                    error_window(&handle_app, &format!("{err:#}"), tag, explicit, lang)?;
                    (None, lang)
                }
            };
            let (open_item, quit_item) = build_tray(&handle_app, tag, lang)?;
            if let Some(mut language_rx) = language_rx {
                let tag = tag.map(str::to_owned);
                tauri::async_runtime::spawn(async move {
                    while language_rx.changed().await.is_ok() {
                        let pref = language_rx.borrow_and_update().clone();
                        let lang = resolve_desktop_lang(pref.as_deref());
                        let (open_text, quit_text) = tray_labels(lang, tag.as_deref());
                        let _ = open_item.set_text(open_text);
                        let _ = quit_item.set_text(quit_text);
                    }
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())?;
    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => show_main_window(app),
        RunEvent::ExitRequested { api, code, .. } => {
            if let Some(state) = app.try_state::<CoreShutdown>() {
                if let Some(shutdown) = state.0.lock().unwrap().take() {
                    api.prevent_exit();
                    let exit_app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = tokio::time::timeout(Duration::from_secs(3), shutdown.stop()).await;
                        exit_app.exit(code.unwrap_or(0));
                    });
                }
            }
        }
        _ => {}
    });
    Ok(())
}

fn side_by_side_tag() -> Option<String> {
    let requested = std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--new-instance");
    let configured = std::env::var_os("LUNEE_MULTI_INSTANCE");
    let executable = std::env::current_exe().ok();
    instance_tag(
        requested,
        configured.as_deref(),
        executable.as_deref().and_then(std::path::Path::file_stem),
    )
}

fn instance_tag(
    requested: bool,
    configured: Option<&OsStr>,
    stem: Option<&OsStr>,
) -> Option<String> {
    if requested || configured.is_some_and(|value| !value.is_empty() && value != "0") {
        return Some(format!("pid-{}", std::process::id()));
    }
    let stem = stem?.to_string_lossy();
    if stem.eq_ignore_ascii_case("lunee-desktop") {
        return None;
    }
    Some(
        stem.chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                    ch
                } else {
                    '-'
                }
            })
            .collect(),
    )
}

fn instance_title(base: &str, tag: Option<&str>) -> String {
    let Some(tag) = tag else {
        return base.into();
    };
    let label = tag
        .strip_prefix("lunee-desktop-")
        .or_else(|| tag.strip_prefix("lunee-"))
        .filter(|label| !label.is_empty())
        .unwrap_or(tag);
    format!("{base} ({label})")
}

fn core_window(
    app: &AppHandle,
    mut handle: CoreHandle,
    tag: Option<&str>,
) -> Result<WebviewWindow> {
    let url = Url::parse(&handle.url)?;
    let origin = url.origin();
    let local_origin = origin.ascii_serialization();
    if url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost")) {
        app.manage(LocalOrigin(local_origin.clone()));
        app.manage(CommittedOrigin(Mutex::new(local_origin.clone())));
        app.manage(LocalTarget {
            url: url.clone(),
            origin: local_origin.clone(),
        });
    }
    let initial_hosts = saved_recent_hosts(app);
    app.manage(AllowedHosts(Mutex::new(initial_hosts.clone())));
    app.manage(DroppedFiles(Mutex::new(HashMap::new())));
    app.manage(PendingAddHost(AtomicBool::new(false)));
    #[cfg(target_os = "windows")]
    let allowed_mic_origin = local_origin.clone();
    let initial_theme = handle
        .theme_rx
        .as_mut()
        .map(|theme| theme.borrow_and_update().clone())
        .unwrap_or_default();
    let restarted_from_update = handle
        .embedded_core
        .upgrade()
        .is_some_and(|core| core.restarted_from_update());
    let hidden = autostart::launched_at_login() && !restarted_from_update;
    let builder = window_builder(app, WebviewUrl::External(url), tag)
        .visible(false)
        .theme(native_theme(initial_theme.theme.as_deref()));
    let builder = if let Some(background) = window_background(&initial_theme) {
        builder.background_color(background)
    } else {
        builder
    };
    #[cfg(target_os = "windows")]
    let (builder, platform, chrome) = (
        builder.decorations(false).shadow(true).transparent(false),
        "windows",
        "custom",
    );
    #[cfg(target_os = "macos")]
    let (builder, platform, chrome) = (
        builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true),
        "macos",
        "overlay",
    );
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let (platform, chrome) = (std::env::consts::OS, "native");

    let embedded_core = handle.embedded_core.strong_count() > 0;
    let initial_hosts_json = hosts_snapshot_json(&local_origin, &local_origin, &initial_hosts);
    let window = builder
        .initialization_script(format!(
            r#"window.__LUNEE_DESKTOP__ = {{ platform: "{platform}", chrome: "{chrome}", maximized: false, fullscreen: false, embeddedCore: {embedded_core} }}; window.__LUNEE_HOSTS__ = {initial_hosts_json};"#
        ))
        .on_page_load({
            let local_origin = local_origin.clone();
            move |window, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                let loaded_origin = payload.url().origin().ascii_serialization();
                if let Some(committed) = window.app_handle().try_state::<CommittedOrigin>() {
                    *committed.0.lock().unwrap() = loaded_origin.clone();
                }
                let allowed = loaded_origin == local_origin
                    || window
                        .try_state::<AllowedHosts>()
                        .is_some_and(|hosts| hosts.0.lock().unwrap().contains(&loaded_origin));
                if !allowed {
                    return;
                }
                publish_hosts_snapshot(&window);
                if loaded_origin == local_origin {
                    if let Some(pending) = window.try_state::<PendingAddHost>() {
                        if pending.0.swap(false, Ordering::AcqRel) {
                            let _ = window
                                .eval("window.dispatchEvent(new Event('lunee:open-add-host'));");
                        }
                    }
                }
            }
        })
        .on_navigation({
            let app = app.clone();
            let local_origin = local_origin.clone();
            move |target| {
                if target.host_str() == Some(HOST_SWITCH_HOST) {
                    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                        if target.path() == "/local" {
                            let open_add = target
                                .query_pairs()
                                .any(|(key, value)| key == "add" && value == "1");
                            if let Some(pending) = app.try_state::<PendingAddHost>() {
                                pending.0.store(open_add, Ordering::Release);
                            }
                            if let Some(local) = app.try_state::<LocalTarget>() {
                                let local_url = local.url.clone();
                                let win = window.clone();
                                tauri::async_runtime::spawn(async move {
                                    let _ = win.set_title("Lunee");
                                    #[cfg(target_os = "macos")]
                                    {
                                        let w = win.clone();
                                        let _ = win.run_on_main_thread(move || {
                                            center_traffic_lights(&w);
                                        });
                                    }
                                    let _ = win.navigate(local_url);
                                });
                            }
                        } else if target.path() == "/switch" {
                            let requested = target
                                .query_pairs()
                                .find(|(key, _)| key == "origin")
                                .map(|(_, value)| value.into_owned());
                            if let Some(raw) = requested {
                                if let Ok((remote_url, remote_origin)) = validate_remote_origin(&raw)
                                {
                                    let allowed = app
                                        .try_state::<AllowedHosts>()
                                        .is_some_and(|hosts| {
                                            hosts.0.lock().unwrap().contains(&remote_origin)
                                        });
                                    if allowed {
                                        let title = remote_window_title(&remote_url);
                                        let win = window.clone();
                                        tauri::async_runtime::spawn(async move {
                                            let _ = win.set_title(&title);
                                            #[cfg(target_os = "macos")]
                                            {
                                                let w = win.clone();
                                                let _ = win.run_on_main_thread(move || {
                                                    center_traffic_lights(&w);
                                                });
                                            }
                                            let _ = win.navigate(remote_url);
                                        });
                                    }
                                }
                            }
                        }
                    }
                    return false;
                }
                let target_origin = target.origin().ascii_serialization();
                if target_origin == local_origin || target.as_str() == "about:blank" {
                    return true;
                }
                let allowed = app
                    .try_state::<AllowedHosts>()
                    .is_some_and(|hosts| hosts.0.lock().unwrap().contains(&target_origin));
                if allowed {
                    return true;
                }
                open_external(&app, target);
                false
            }
        })
        .on_new_window({
            let app = app.clone();
            let local_origin = local_origin.clone();
            move |target, _features| {
                let target_origin = target.origin().ascii_serialization();
                let allowed = target_origin == local_origin
                    || app
                        .try_state::<AllowedHosts>()
                        .is_some_and(|hosts| hosts.0.lock().unwrap().contains(&target_origin));
                if !allowed {
                    open_external(&app, &target);
                }
                NewWindowResponse::Deny
            }
        })
        .build()?;
    #[cfg(target_os = "macos")]
    center_traffic_lights(&window);
    placement::restore(&window, &handle.embedded_core);
    placement::remember(&window, handle.embedded_core.clone());
    watch_window_close(&window, handle.embedded_core.clone());
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    watch_window_state(&window);
    #[cfg(target_os = "windows")]
    allow_loopback_microphone(&window, allowed_mic_origin);
    if !hidden {
        window.show()?;
        let _ = window.set_focus();
    }
    if let Some(mut theme) = handle.theme_rx {
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            while theme.changed().await.is_ok() {
                let (mapped, background) = {
                    let theme = theme.borrow_and_update();
                    (
                        native_theme(theme.theme.as_deref()),
                        window_background(&theme),
                    )
                };
                let _ = window.set_theme(mapped);
                let _ = window.set_background_color(background);
            }
        });
    }
    if let Some(mut badge) = handle.badge_rx {
        let initial = *badge.borrow_and_update();
        let current_badge = Arc::new(Mutex::new(initial));
        app.manage(CurrentBadge(Arc::clone(&current_badge)));
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            while badge.changed().await.is_ok() {
                let state = *badge.borrow_and_update();
                *current_badge.lock().unwrap() = state;
                update_window_badge(&window, state);
            }
        });
    }
    if let Some(mut notifications) = handle.notify_rx {
        let app_for_action = app.clone();
        let core_for_action = handle.embedded_core;
        let _ = app.notification().on_action(move |performed| {
            show_main_window(&app_for_action);
            if let Some(thread_id) = performed
                .notification()
                .and_then(|data| data.extra().get("threadId"))
                .and_then(|value| value.as_str())
            {
                if let Some(core) = core_for_action.upgrade() {
                    core.emit_navigate(thread_id.to_owned());
                }
            }
        });
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                match notifications.recv().await {
                    Ok(params) => {
                        let mut builder = app
                            .notification()
                            .builder()
                            .title(params.title)
                            .body(params.body);
                        if let Some(thread_id) = params.thread_id {
                            builder = builder.extra("threadId", thread_id);
                        }
                        if let Err(error) = builder.show() {
                            eprintln!("Could not show desktop notification: {error}");
                        }
                    }
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                }
            }
        });
    }
    Ok(window)
}

fn parse_hex_color(hex: &str) -> Option<Color> {
    let hex = hex.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let [_, red, green, blue] = u32::from_str_radix(hex, 16).ok()?.to_be_bytes();
    Some(Color(red, green, blue, 255))
}

fn window_background(theme: &WindowTheme) -> Option<Color> {
    theme
        .background
        .as_deref()
        .and_then(parse_hex_color)
        .or(match theme.theme.as_deref() {
            Some("dark") => Some(Color(10, 10, 10, 255)),
            Some("light") => Some(Color(252, 252, 252, 255)),
            _ => None,
        })
}

fn native_theme(pref: Option<&str>) -> Option<Theme> {
    match pref {
        Some("dark") => Some(Theme::Dark),
        Some("light") => Some(Theme::Light),
        _ => None,
    }
}

fn error_window(
    app: &AppHandle,
    message: &str,
    tag: Option<&str>,
    explicit_lang: Option<&str>,
    fallback_lang: &str,
) -> Result<WebviewWindow> {
    let script = format!(
        "window.__LUNEE_ERROR__ = {}; window.__LUNEE_LANG__ = {}; window.__LUNEE_FALLBACK_LANG__ = {};",
        serde_json::to_string(message)?,
        serde_json::to_string(&explicit_lang)?,
        serde_json::to_string(fallback_lang)?,
    );
    let window = window_builder(app, WebviewUrl::App("error.html".into()), tag)
        .initialization_script(script)
        .build()?;
    Ok(window)
}

fn window_builder<'app>(
    app: &'app AppHandle,
    url: WebviewUrl,
    tag: Option<&str>,
) -> WebviewWindowBuilder<'app, Wry, AppHandle> {
    let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, url)
        .title(instance_title("Lunee", tag))
        .inner_size(placement::DEFAULT_SIZE.0, placement::DEFAULT_SIZE.1)
        .min_inner_size(900.0, 600.0)
        .center()
        .disable_drag_drop_handler();
    #[cfg(target_os = "macos")]
    {
        builder
    }
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(BROWSER_ARGS);
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(data) = webview_data_dir(app, tag) {
            return builder.data_directory(data);
        }
        builder
    }
}

/// wry's defaults plus a bounded HTTP cache: the page itself comes from the core, so the cache
/// would otherwise grow with nothing to gain. Every window sharing a profile needs the same
/// arguments.
#[cfg(target_os = "windows")]
pub(crate) const BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disk-cache-size=16777216";

/// Removes the window profiles of side-by-side builds and `--new-instance` windows that nobody
/// opened for two weeks. A profile still in use keeps its lock file and is left alone.
#[cfg(not(target_os = "macos"))]
fn remove_stale_instances(dir: &std::path::Path) {
    const STALE: Duration = Duration::from_secs(14 * 24 * 60 * 60);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_dir())
            || last_change(&path).is_none_or(|at| !at.elapsed().is_ok_and(|age| age >= STALE))
        {
            continue;
        }
        match std::fs::remove_file(path.join("EBWebView").join("lockfile")) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => continue,
            _ => {}
        }
        let _ = std::fs::remove_dir_all(&path);
    }
}

/// When a file in `dir` last changed, or the folder itself when it holds none.
#[cfg(not(target_os = "macos"))]
fn last_change(dir: &std::path::Path) -> Option<std::time::SystemTime> {
    let mut newest = None;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in std::fs::read_dir(&current).into_iter().flatten().flatten() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.is_dir() {
                stack.push(entry.path());
            } else {
                newest = newest.max(metadata.modified().ok());
            }
        }
    }
    newest.or_else(|| std::fs::symlink_metadata(dir).ok()?.modified().ok())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn webview_data_dir(app: &AppHandle, tag: Option<&str>) -> Option<PathBuf> {
    let dir = lunee_home(app)?;
    Some(match tag {
        Some(tag) => dir.join("webview-instances").join(tag),
        None => dir.join("webview"),
    })
}

/// Positions macOS traffic lights using the live window's titlebar views so they stay
/// vertically centred in the 48pt top bar across macOS releases (including macOS 26 Tahoe)
/// without relying on a deferred offscreen probe window.
#[cfg(target_os = "macos")]
pub(crate) fn center_traffic_lights(window: &WebviewWindow) {
    use objc2_app_kit::{NSView, NSWindow, NSWindowButton};
    use objc2_core_foundation::CGPoint;

    if window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let Ok(ns_window_ptr) = window.ns_window() else {
        return;
    };
    if ns_window_ptr.is_null() {
        return;
    }
    unsafe {
        let ns_window: &NSWindow = &*(ns_window_ptr as *const NSWindow);
        let Some(close) = ns_window.standardWindowButton(NSWindowButton::CloseButton) else {
            return;
        };
        let Some(mini) = ns_window.standardWindowButton(NSWindowButton::MiniaturizeButton) else {
            return;
        };
        let Some(zoom) = ns_window.standardWindowButton(NSWindowButton::ZoomButton) else {
            return;
        };
        let Some(title_bar) = close.superview() else {
            return;
        };
        let Some(container) = title_bar.superview() else {
            return;
        };
        let window_frame = ns_window.frame();
        if window_frame.size.height <= 0.0 {
            return;
        }
        let mut container_frame = NSView::frame(&container);
        container_frame.size.height = MACOS_TOPBAR_HEIGHT;
        container_frame.origin.y = window_frame.size.height - MACOS_TOPBAR_HEIGHT;
        container.setFrame(container_frame);

        let close_frame = NSView::frame(&close);
        let button_height = close_frame.size.height;
        let spacing = NSView::frame(&mini).origin.x - close_frame.origin.x;
        let center_in_container = container.bounds().origin.y + MACOS_TOPBAR_HEIGHT / 2.0;
        let center_in_title_bar = title_bar
            .convertPoint_fromView(CGPoint::new(0.0, center_in_container), Some(&container));
        let origin_y = center_in_title_bar.y - button_height / 2.0;
        for (index, button) in [close, mini, zoom].into_iter().enumerate() {
            let mut frame = NSView::frame(&button);
            if spacing > 0.0 {
                frame.origin.x = 16.0 + (index as f64) * spacing;
            }
            frame.origin.y = origin_y;
            button.setFrameOrigin(frame.origin);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn lunee_home(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("LUNEE_HOME") {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    app.path().home_dir().ok().map(|home| home.join(".lunee"))
}

fn watch_window_close(window: &WebviewWindow, core: Weak<Core>) {
    let w = window.clone();
    window.clone().on_window_event(move |event| {
        if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
            if let Some(granted) = w.app_handle().try_state::<DroppedFiles>() {
                files::grant_paths(&granted, paths);
            }
        }
        #[cfg(target_os = "macos")]
        if matches!(
            event,
            WindowEvent::Resized(_)
                | WindowEvent::Focused(true)
                | WindowEvent::ScaleFactorChanged { .. }
        ) {
            center_traffic_lights(&w);
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            if cfg!(target_os = "macos")
                || core.upgrade().is_some_and(|core| core.home.close_to_tray())
            {
                api.prevent_close();
                let _ = w.hide();
                report_hidden(&w, true);
            } else {
                for (label, remote) in w.app_handle().webview_windows() {
                    if label.starts_with("host-") {
                        let _ = remote.close();
                    }
                }
            }
        }
    });
}

#[cfg(target_os = "windows")]
fn allow_loopback_microphone(window: &WebviewWindow, allowed_origin: String) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
    use windows_core::PWSTR;

    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        let mut token = 0i64;
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
            if args.PermissionKind(&mut kind).is_ok()
                && kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
            {
                let mut raw_uri = PWSTR::null();
                if args.Uri(&mut raw_uri).is_ok() {
                    let uri = take_pwstr(raw_uri);
                    if Url::parse(&uri)
                        .is_ok_and(|parsed| parsed.origin().ascii_serialization() == allowed_origin)
                    {
                        let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                    }
                }
            }
            Ok(())
        }));
        let _ = core.add_PermissionRequested(&handler, &mut token);
    });
}

/// Tells the page about the window state its title bar depends on: maximized on Windows (the
/// caption button glyph), full screen on macOS (the traffic lights leave the title strip).
#[cfg(any(target_os = "windows", target_os = "macos"))]
fn watch_window_state(window: &WebviewWindow) {
    #[cfg(target_os = "windows")]
    let (field, read): (&str, fn(&WebviewWindow) -> bool) =
        ("maximized", |window| window.is_maximized().unwrap_or(false));
    #[cfg(target_os = "macos")]
    let (field, read): (&str, fn(&WebviewWindow) -> bool) = ("fullscreen", |window| {
        window.is_fullscreen().unwrap_or(false)
    });
    let last = AtomicBool::new(false);
    let target = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Resized(_) | WindowEvent::Moved(_)) {
            let current = read(&target);
            if last.swap(current, Ordering::Relaxed) != current {
                let _ = target.eval(format!(
                    r#"if (window.__LUNEE_DESKTOP__) {{ window.__LUNEE_DESKTOP__.{field} = {current}; }}
window.dispatchEvent(new CustomEvent("lunee:window-state", {{ detail: {{ {field}: {current} }} }}));"#
                ));
            }
        }
    });
}

fn normalize_desktop_lang(tag: &str) -> Option<&'static str> {
    let cleaned = tag
        .trim()
        .split(['.', '@'])
        .next()?
        .to_ascii_lowercase()
        .replace('_', "-");
    if cleaned.is_empty() {
        return None;
    }
    let mut parts = cleaned.split('-').filter(|part| !part.is_empty());
    let base = parts.next()?;
    match base {
        "zh" => {
            for sub in parts {
                if sub.len() == 1 {
                    break;
                }
                if matches!(sub, "hant" | "tw" | "hk" | "mo") {
                    return Some("zh-Hant");
                }
                if matches!(sub, "hans" | "cn" | "sg") {
                    return Some("zh");
                }
            }
            Some("zh")
        }
        "en" => Some("en"),
        "ja" => Some("ja"),
        "ko" => Some("ko"),
        "es" => Some("es"),
        "de" => Some("de"),
        "fr" => Some("fr"),
        _ => None,
    }
}

fn explicit_desktop_lang(pref: Option<&str>) -> Option<&'static str> {
    pref.filter(|value| !value.trim().eq_ignore_ascii_case("system"))
        .and_then(normalize_desktop_lang)
}

fn saved_desktop_lang(app: &AppHandle) -> Option<String> {
    let root = std::env::var_os("LUNEE_HOME")
        .filter(|dir| !dir.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| app.path().home_dir().ok().map(|home| home.join(".lunee")))?;
    let bytes = std::fs::read(root.join("state.json")).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("prefs")
        .and_then(|prefs| prefs.get("local"))
        .and_then(|local| local.get("language"))
        .and_then(|lang| lang.as_str())
        .map(str::to_owned)
}

pub(crate) fn validate_remote_origin(address: &str) -> std::result::Result<(Url, String), String> {
    let url = Url::parse(address.trim()).map_err(|e| e.to_string())?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Enter an HTTPS origin without a path or credentials".into());
    }
    let origin = url.origin().ascii_serialization();
    Ok((url, origin))
}

pub(crate) fn remote_window_title(url: &Url) -> String {
    let host = url.host_str().unwrap_or("remote");
    match url.port() {
        Some(port) => format!("Lunee · {host}:{port}"),
        None => format!("Lunee · {host}"),
    }
}

fn saved_recent_hosts(app: &AppHandle) -> Vec<String> {
    let Some(root) = std::env::var_os("LUNEE_HOME")
        .filter(|dir| !dir.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| app.path().home_dir().ok().map(|home| home.join(".lunee")))
    else {
        return Vec::new();
    };
    let Ok(bytes) = std::fs::read(root.join("state.json")) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Vec::new();
    };
    let mut hosts = Vec::new();
    if let Some(items) = value
        .get("prefs")
        .and_then(|prefs| prefs.get("local"))
        .and_then(|local| local.get("recentHosts"))
        .and_then(|list| list.as_array())
    {
        for item in items {
            if let Some(raw) = item.as_str() {
                if let Ok((_, origin)) = validate_remote_origin(raw) {
                    if !hosts.contains(&origin) {
                        hosts.push(origin);
                    }
                }
            }
        }
    }
    hosts
}

fn local_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(s) = std::str::from_utf8(&buf[..len]) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_owned();
                }
            }
        }
    }
    #[cfg(windows)]
    if let Some(name) = std::env::var_os("COMPUTERNAME").and_then(|v| v.into_string().ok()) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    "localhost".to_owned()
}

fn hosts_snapshot_json(local_origin: &str, active_origin: &str, hosts: &[String]) -> String {
    serde_json::json!({
        "localName": local_hostname(),
        "localOrigin": local_origin,
        "activeOrigin": active_origin,
        "hosts": hosts,
    })
    .to_string()
}

pub(crate) fn publish_hosts_snapshot(window: &WebviewWindow) {
    let Some(local) = window.try_state::<LocalTarget>() else {
        return;
    };
    let active_origin = window
        .url()
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_else(|_| local.origin.clone());
    let hosts = window
        .try_state::<AllowedHosts>()
        .map(|state| state.0.lock().unwrap().clone())
        .unwrap_or_default();
    let json = hosts_snapshot_json(&local.origin, &active_origin, &hosts);
    let _ = window.eval(format!(
        "window.__LUNEE_HOSTS__ = {json}; window.dispatchEvent(new Event('lunee:hosts-changed'));"
    ));
}

fn resolve_desktop_lang(pref: Option<&str>) -> &'static str {
    explicit_desktop_lang(pref).unwrap_or_else(system_lang)
}

fn system_lang() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        const MUI_LANGUAGE_NAME: u32 = 0x08;
        unsafe extern "system" {
            fn GetUserPreferredUILanguages(
                dw_flags: u32,
                pul_num_languages: *mut u32,
                pwsz_languages_buffer: *mut u16,
                pcch_languages_buffer: *mut u32,
            ) -> i32;
            fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
        }
        let mut num_languages = 0u32;
        let mut cch_buffer = 0u32;
        if unsafe {
            GetUserPreferredUILanguages(
                MUI_LANGUAGE_NAME,
                &mut num_languages,
                std::ptr::null_mut(),
                &mut cch_buffer,
            )
        } != 0
            && cch_buffer > 0
        {
            let mut buf = vec![0u16; cch_buffer as usize];
            if unsafe {
                GetUserPreferredUILanguages(
                    MUI_LANGUAGE_NAME,
                    &mut num_languages,
                    buf.as_mut_ptr(),
                    &mut cch_buffer,
                )
            } != 0
            {
                for entry in buf.split(|&ch| ch == 0) {
                    if entry.is_empty() {
                        continue;
                    }
                    let locale = String::from_utf16_lossy(entry);
                    if let Some(matched) = normalize_desktop_lang(&locale) {
                        return matched;
                    }
                }
            }
        }
        let mut buf = [0u16; 85];
        let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if len > 1 {
            let locale = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            if let Some(matched) = normalize_desktop_lang(&locale) {
                return matched;
            }
        }
        "en"
    }
    #[cfg(not(target_os = "windows"))]
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(value) = std::env::var(key) {
                if !value.is_empty() {
                    return normalize_desktop_lang(&value).unwrap_or("en");
                }
            }
        }
        "en"
    }
}

fn tray_labels(lang: &str, tag: Option<&str>) -> (String, String) {
    match lang {
        "zh" => (instance_title("打开 Lunee", tag), "退出".into()),
        "zh-Hant" => (instance_title("開啟 Lunee", tag), "結束".into()),
        "ja" => (instance_title("Lunee を開く", tag), "終了".into()),
        "ko" => (instance_title("Lunee 열기", tag), "종료".into()),
        "es" => (instance_title("Abrir Lunee", tag), "Salir".into()),
        "de" => (instance_title("Lunee öffnen", tag), "Beenden".into()),
        "fr" => (instance_title("Ouvrir Lunee", tag), "Quitter".into()),
        _ => (instance_title("Open Lunee", tag), "Quit".into()),
    }
}

struct CurrentBadge(Arc<Mutex<BadgeParams>>);

fn update_window_badge(window: &WebviewWindow, badge: BadgeParams) {
    #[cfg(target_os = "windows")]
    {
        let _ = window.set_overlay_icon(render_badge_icon(badge));
    }
    #[cfg(target_os = "macos")]
    {
        let fallback_window = window.clone();
        let _ = window.run_on_main_thread(move || {
            if !set_macos_dock_badge(badge) {
                let _ = fallback_window
                    .set_badge_count((badge.count > 0).then(|| i64::from(badge.count)));
            }
        });
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = window.set_badge_count((badge.count > 0).then(|| i64::from(badge.count)));
    }
}

#[cfg(any(target_os = "windows", test))]
fn render_badge_icon(badge: BadgeParams) -> Option<Image<'static>> {
    let rgba = badge::render_windows_badge_rgba(badge.count, badge.tone)?;
    let size = badge::WINDOWS_BADGE_SIZE as u32;
    Some(Image::new_owned(rgba, size, size))
}

#[cfg(target_os = "macos")]
fn set_macos_dock_badge(badge: BadgeParams) -> bool {
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{
        NSApplication, NSBitmapFormat, NSBitmapImageRep, NSCalibratedRGBColorSpace, NSImage,
        NSImageScaling, NSImageView, NSView,
    };
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};

    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    let app = NSApplication::sharedApplication(mtm);
    let dock = app.dockTile();
    if badge.count == 0 {
        dock.setBadgeLabel(None);
        dock.setContentView(None);
        dock.display();
        return true;
    }
    let build = || {
        let app_icon = app.applicationIconImage()?;
        let size = badge::MACOS_BADGE_SIZE;
        let rgba = badge::render_badge_rgba(size, badge.count, badge.tone)?;
        let rep = unsafe {
            NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bitmapFormat_bytesPerRow_bitsPerPixel(
                NSBitmapImageRep::alloc(),
                std::ptr::null_mut(),
                size as isize,
                size as isize,
                8,
                4,
                true,
                false,
                NSCalibratedRGBColorSpace,
                NSBitmapFormat::AlphaNonpremultiplied,
                (size * 4) as isize,
                32,
            )
        }?;
        let dst = rep.bitmapData();
        if dst.is_null() {
            return None;
        }
        unsafe {
            std::ptr::copy_nonoverlapping(rgba.as_ptr(), dst, rgba.len());
        }
        let badge_image =
            NSImage::initWithSize(NSImage::alloc(), CGSize::new(size as f64, size as f64));
        badge_image.addRepresentation(&rep);

        let tile_size = dock.size();
        let full_rect = CGRect::new(CGPoint::new(0.0, 0.0), tile_size);
        let container = NSView::initWithFrame(mtm.alloc(), full_rect);

        let base_view = NSImageView::imageViewWithImage(&app_icon, mtm);
        base_view.setFrame(full_rect);
        base_view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
        container.addSubview(&base_view);

        let badge_side = tile_size.width.min(tile_size.height) * 0.31;
        let inset = tile_size.width.min(tile_size.height) * 0.04;
        let badge_rect = CGRect::new(
            CGPoint::new(
                tile_size.width - badge_side - inset,
                tile_size.height - badge_side - inset,
            ),
            CGSize::new(badge_side, badge_side),
        );
        let badge_view = NSImageView::imageViewWithImage(&badge_image, mtm);
        badge_view.setFrame(badge_rect);
        badge_view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
        container.addSubview(&badge_view);
        Some(container)
    };
    let Some(container) = build() else {
        dock.setContentView(None);
        dock.display();
        return false;
    };
    dock.setBadgeLabel(None);
    dock.setContentView(Some(&container));
    dock.display();
    true
}

fn build_tray(
    app: &AppHandle,
    tag: Option<&str>,
    lang: &str,
) -> Result<(MenuItem<Wry>, MenuItem<Wry>)> {
    let (open_text, quit_text) = tray_labels(lang, tag);
    let open = MenuItemBuilder::with_id("open", open_text).build(app)?;
    let quit = MenuItemBuilder::with_id("quit", quit_text).build(app)?;
    let menu = MenuBuilder::new(app).items(&[&open, &quit]).build()?;

    let mut builder = TrayIconBuilder::with_id("tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .icon(tauri::image::Image::from_bytes(include_bytes!(
                "../icons/menu.png"
            ))?)
            .icon_as_template(true);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok((open, quit))
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(badge) = app.try_state::<CurrentBadge>() {
            let current = *badge.0.lock().unwrap();
            if current.count > 0 {
                update_window_badge(&window, current);
            }
        }
        report_hidden(&window, false);
    }
}

/// The WebView may keep reporting itself visible while its window is hidden in the tray, so the
/// page is told; it reports itself off screen and the core then leaves its pushes alone.
fn report_hidden(window: &WebviewWindow, hidden: bool) {
    let _ = window.eval(format!(
        r#"window.dispatchEvent(new CustomEvent("lunee:window-state", {{ detail: {{ hidden: {hidden} }} }}));"#
    ));
}

pub(crate) fn open_external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "javascript" | "data" | "vbscript" | "file") {
        return;
    }
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

#[cfg(unix)]
fn extract_shell_path(output: &str) -> Option<&str> {
    const START: &str = "__LUNEE_PATH__";
    const END: &str = "__LUNEE_END__";
    let start = output.find(START)? + START.len();
    let rest = &output[start..];
    let end = rest.find(END)?;
    let path = rest[..end].trim();
    (!path.is_empty()).then_some(path)
}

#[cfg(unix)]
fn merge_path_entries<I>(groups: I) -> Option<std::ffi::OsString>
where
    I: IntoIterator<Item = Vec<PathBuf>>,
{
    let mut seen = std::collections::HashSet::new();
    let mut merged = Vec::new();
    for group in groups {
        for dir in group {
            if !dir.is_absolute() || !seen.insert(dir.clone()) {
                continue;
            }
            merged.push(dir);
        }
    }
    if merged.is_empty() {
        return None;
    }
    std::env::join_paths(merged).ok()
}

#[cfg(unix)]
fn read_login_shell_path() -> Option<Vec<PathBuf>> {
    use std::{
        io::Read,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    let shell = std::env::var_os("SHELL")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            std::ffi::OsString::from(if cfg!(target_os = "macos") {
                "/bin/zsh"
            } else {
                "/bin/sh"
            })
        });
    let mut child = Command::new(shell)
        .args([
            "-ilc",
            "printf '%s%s%s' '__LUNEE_PATH__' \"$PATH\" '__LUNEE_END__'",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if child.try_wait().ok().flatten().is_some() {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let output = rx.recv_timeout(Duration::from_millis(250)).ok()?;
    let raw = extract_shell_path(&output)?;
    Some(
        std::env::split_paths(raw)
            .filter(|dir| dir.is_absolute())
            .collect(),
    )
}

#[cfg(unix)]
fn hydrate_shell_path() {
    let current_raw = std::env::var_os("PATH");
    let current: Vec<PathBuf> = current_raw
        .as_deref()
        .into_iter()
        .flat_map(|value| std::env::split_paths(value).collect::<Vec<_>>())
        .filter(|dir| dir.is_absolute())
        .collect();
    let shell_dirs = read_login_shell_path().unwrap_or_default();
    let fallback_dirs: Vec<PathBuf> = lunee_agent_api::detection::search_directories()
        .into_iter()
        .filter(|dir| dir.is_dir())
        .collect();
    if let Some(merged) = merge_path_entries([shell_dirs, current, fallback_dirs]) {
        if current_raw.as_deref() != Some(merged.as_os_str()) {
            std::env::set_var("PATH", merged);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn unused_window_profiles_go_after_two_weeks() {
        let root = tempfile_dir();
        let instances = root.join("webview-instances");
        let profile = |name: &str, days: u64| {
            let dir = instances.join(name).join("EBWebView").join("Default");
            std::fs::create_dir_all(&dir).unwrap();
            let file = std::fs::File::create(dir.join("Cache")).unwrap();
            file.set_modified(
                std::time::SystemTime::now() - Duration::from_secs(days * 24 * 60 * 60),
            )
            .unwrap();
        };
        profile("old-build", 20);
        profile("recent-build", 3);
        std::fs::write(instances.join("note.txt"), "kept").unwrap();
        remove_stale_instances(&instances);
        assert!(!instances.join("old-build").exists());
        assert!(instances.join("recent-build").exists());
        assert!(instances.join("note.txt").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(not(target_os = "macos"))]
    fn tempfile_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lunee-desktop-test-{}-{}",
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
    fn instance_tags_and_titles_distinguish_parallel_builds() {
        let normal = Some(OsStr::new("LuNeE-DeSkToP"));
        let pid_tag = format!("pid-{}", std::process::id());
        for configured in [None, Some(OsStr::new("")), Some(OsStr::new("0"))] {
            assert_eq!(instance_tag(false, configured, normal), None);
            assert_eq!(
                instance_tag(true, configured, normal).as_deref(),
                Some(pid_tag.as_str())
            );
        }
        assert_eq!(
            instance_tag(false, Some(OsStr::new("1")), normal).as_deref(),
            Some(pid_tag.as_str())
        );
        let tag = instance_tag(false, None, Some(OsStr::new("lunee-desktop-new build!_2")));
        assert_eq!(tag.as_deref(), Some("lunee-desktop-new-build-_2"));
        assert_eq!(
            instance_title("Lunee", tag.as_deref()),
            "Lunee (new-build-_2)"
        );
        assert_eq!(
            instance_title("Open Lunee", Some("lunee-dev")),
            "Open Lunee (dev)"
        );
        assert_eq!(instance_title("Lunee", Some("preview")), "Lunee (preview)");
        assert_eq!(instance_title("Lunee", None), "Lunee");
        assert_eq!(instance_title("Open Lunee", None), "Open Lunee");
    }

    #[test]
    fn tray_labels_and_badge_icon_match_language_and_counts() {
        assert_eq!(normalize_desktop_lang("zh-TW"), Some("zh-Hant"));
        assert_eq!(normalize_desktop_lang("zh_HK.UTF-8"), Some("zh-Hant"));
        assert_eq!(normalize_desktop_lang("zh-Hant-TW"), Some("zh-Hant"));
        assert_eq!(normalize_desktop_lang("zh-CN"), Some("zh"));
        assert_eq!(normalize_desktop_lang("zh-x-hk"), Some("zh"));
        assert_eq!(normalize_desktop_lang("zh-Hans-u-ca-chinese"), Some("zh"));
        assert_eq!(normalize_desktop_lang("ja_JP.UTF-8"), Some("ja"));
        assert_eq!(normalize_desktop_lang("ko-KR"), Some("ko"));
        assert_eq!(normalize_desktop_lang("es-MX"), Some("es"));
        assert_eq!(normalize_desktop_lang("de-AT"), Some("de"));
        assert_eq!(normalize_desktop_lang("fr-CA"), Some("fr"));
        assert_eq!(normalize_desktop_lang("pt-BR"), None);

        assert_eq!(resolve_desktop_lang(Some("zh")), "zh");
        assert_eq!(resolve_desktop_lang(Some("zh-Hant")), "zh-Hant");
        assert_eq!(resolve_desktop_lang(Some("zh-TW")), "zh-Hant");
        assert_eq!(resolve_desktop_lang(Some("ja")), "ja");
        assert_eq!(resolve_desktop_lang(Some("ko")), "ko");
        assert_eq!(resolve_desktop_lang(Some("es")), "es");
        assert_eq!(resolve_desktop_lang(Some("de")), "de");
        assert_eq!(resolve_desktop_lang(Some("fr")), "fr");
        assert_eq!(resolve_desktop_lang(Some("en")), "en");
        assert_eq!(resolve_desktop_lang(Some("system")), system_lang());

        assert_eq!(
            tray_labels("zh", Some("lunee-dev")),
            ("打开 Lunee (dev)".into(), "退出".into())
        );
        assert_eq!(
            tray_labels("zh-Hant", None),
            ("開啟 Lunee".into(), "結束".into())
        );
        assert_eq!(
            tray_labels("ja", None),
            ("Lunee を開く".into(), "終了".into())
        );
        assert_eq!(
            tray_labels("ko", None),
            ("Lunee 열기".into(), "종료".into())
        );
        assert_eq!(
            tray_labels("es", None),
            ("Abrir Lunee".into(), "Salir".into())
        );
        assert_eq!(
            tray_labels("de", None),
            ("Lunee öffnen".into(), "Beenden".into())
        );
        assert_eq!(
            tray_labels("fr", None),
            ("Ouvrir Lunee".into(), "Quitter".into())
        );
        assert_eq!(
            tray_labels("en", None),
            ("Open Lunee".into(), "Quit".into())
        );
        assert!(render_badge_icon(BadgeParams::default()).is_none());
        let single = render_badge_icon(BadgeParams {
            count: 3,
            tone: lunee_proto::rpc::BadgeTone::Attention,
        })
        .unwrap();
        assert_eq!((single.width(), single.height()), (32, 32));
        assert_eq!(single.rgba().len(), 32 * 32 * 4);
        assert!(single.rgba().as_chunks::<4>().0.iter().any(|px| px[3] > 0));
        let overflow = render_badge_icon(BadgeParams {
            count: 14,
            tone: lunee_proto::rpc::BadgeTone::Input,
        })
        .unwrap();
        assert_eq!(overflow.rgba().len(), 32 * 32 * 4);
        assert!(overflow
            .rgba()
            .as_chunks::<4>()
            .0
            .iter()
            .any(|&[r, g, b, a]| a > 220 && r > 220 && g > 215 && b > 200));
    }

    #[test]
    fn macos_menu_bar_template_icon_decodes_as_monochrome() {
        let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/menu.png")).unwrap();
        assert_eq!((icon.width(), icon.height()), (36, 36));
        assert!(icon
            .rgba()
            .as_chunks::<4>()
            .0
            .iter()
            .all(|&[r, g, b, a]| a == 0 || (r == 0 && g == 0 && b == 0)));
    }

    #[cfg(unix)]
    #[test]
    fn shell_path_extraction_and_merge_deduplicate() {
        let raw = "welcome banner\n__LUNEE_PATH__/opt/homebrew/bin:/usr/bin__LUNEE_END__\nbye\n";
        assert_eq!(extract_shell_path(raw), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(extract_shell_path("no markers"), None);

        let merged = merge_path_entries([
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("relative"),
            ],
            vec![
                PathBuf::from("/usr/bin"),
                PathBuf::from("/opt/homebrew/bin"),
            ],
            vec![PathBuf::from("/usr/local/bin")],
        ])
        .unwrap();
        let parts: Vec<_> = std::env::split_paths(&merged).collect();
        assert_eq!(
            parts,
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/usr/local/bin"),
            ]
        );
    }
}
