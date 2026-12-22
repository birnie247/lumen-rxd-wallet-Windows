mod lock_signal;
mod storage;

use tauri::Manager;

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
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
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(navigation_guard())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // The folder tauri-plugin-store used, so existing wallets open as before.
            let dir = app.path().app_data_dir()?;
            app.manage(storage::WalletFile::new(&dir));
            lock_signal::watch(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_version,
            storage::storage_get,
            storage::storage_set,
            storage::storage_delete
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lumen RXD Wallet");
}
