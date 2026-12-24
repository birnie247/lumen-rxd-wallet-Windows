mod lock_signal;
mod storage;

use tauri::Manager;
use tauri_plugin_notification::NotificationExt;

/// What the notification says. Fixed here, so that the page cannot put an
/// amount, an address or a name into a notification.
const ARRIVAL_TITLE: &str = "Lumen RXD Wallet";
const ARRIVAL_BODY: &str = "New activity in your wallet";

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Shows the one fixed notification and asks the main window for attention
/// (a flashing taskbar button on Windows, a bouncing Dock icon on a Mac).
/// Takes nothing from the page. A failure to show is not reported.
#[tauri::command]
fn announce_arrival(app: tauri::AppHandle) {
    let _ = app
        .notification()
        .builder()
        .title(ARRIVAL_TITLE)
        .body(ARRIVAL_BODY)
        .show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}

/// Brings the main window to the front. It opens nothing and unlocks nothing.
fn bring_forward(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The app's own pages: `tauri://localhost` (macOS), `http://tauri.localhost`
/// (Windows), and the Vite dev server in debug builds.
fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || (cfg!(debug_assertions)
                    && url.host_str() == Some("localhost")
                    && url.port() == Some(1420))
        }
        _ => false,
    }
}

/// Refuses any navigation away from the app. A page from elsewhere would get
/// no IPC access, but it would still render inside the wallet's own window,
/// where it could pose as the wallet. External links go through the opener
/// plugin to the default browser instead.
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|_webview, url| is_app_url(url))
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // First, as the plugin requires. A second copy of the app (another
        // launch, or the portable exe next to the installed one) would share
        // wallet.json, and its saves could undo this one's: it focuses this
        // window and exits instead.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            bring_forward(app);
        }))
        .plugin(navigation_guard())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // The folder tauri-plugin-store used, so existing wallets open as before.
            let dir = app.path().app_data_dir()?;
            app.manage(storage::WalletFile::new(&dir));
            lock_signal::watch(app.handle());
            // A click on the notification, while it is on screen. Windows only:
            // on a Mac the system decides what a click does.
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                app.notification()
                    .on_action(move |_| bring_forward(&handle))?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_version,
            announce_arrival,
            storage::storage_get,
            storage::storage_set,
            storage::storage_delete
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lumen RXD Wallet");
}
