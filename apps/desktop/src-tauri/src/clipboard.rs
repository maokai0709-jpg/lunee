use tauri::{ipc::Response, WebviewWindow};

use super::require_local_window;

/// The clipboard image as PNG, or nothing when there is none. WebKitGTK before 2.54.1 withholds
/// clipboard images from the page, and the AppImage carries the older copy of its build system.
#[tauri::command]
pub async fn clipboard_image(window: WebviewWindow) -> Result<Response, String> {
    require_local_window(&window)?;
    #[cfg(target_os = "linux")]
    let image = {
        let (reply, image) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || read(reply))
            .map_err(|error| error.to_string())?;
        tokio::time::timeout(std::time::Duration::from_secs(5), image)
            .await
            .map_err(|_| "The clipboard did not answer in time".to_owned())?
            .map_err(|_| "The clipboard did not answer".to_owned())??
    };
    #[cfg(not(target_os = "linux"))]
    let image = Vec::new();
    Ok(Response::new(image))
}

#[cfg(target_os = "linux")]
fn read(reply: tokio::sync::oneshot::Sender<Result<Vec<u8>, String>>) {
    use gtk::gdk;

    let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
    clipboard.request_contents(&gdk::Atom::intern("image/png"), |clipboard, png| {
        if png.length() > 0 {
            let _ = reply.send(Ok(png.data()));
            return;
        }
        clipboard.request_image(|_, image| {
            let _ = reply.send(match image {
                Some(image) => image
                    .save_to_bufferv("png", &[])
                    .map_err(|error| error.to_string()),
                None => Ok(Vec::new()),
            });
        });
    });
}
