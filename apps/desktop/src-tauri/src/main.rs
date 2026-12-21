#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

fn main() {
    if let Err(err) = lunee_desktop_lib::run() {
        eprintln!("lunee-desktop: {err:#}");
        std::process::exit(1);
    }
}
