//! Locks the wallet with the computer. When the computer goes to sleep, its
//! screen is locked or another user is switched to, the page gets an event, and
//! locks the wallet if it is open (AppContext.tsx). Tauri reports none of these,
//! so this asks the system.

use tauri::{AppHandle, Emitter};

/// Call from `setup`: on the main thread, with the window created. If the
/// system refuses, the app still opens, with the inactivity lock alone.
pub fn watch(app: &AppHandle) {
    let page = app.clone();
    let on_lock = move || {
        let _ = page.emit("lock-wallet", ());
    };
    #[cfg(windows)]
    if let Some(Ok(hwnd)) = tauri::Manager::get_webview_window(app, "main").map(|w| w.hwnd()) {
        let _ = platform::watch(hwnd, on_lock);
    }
    #[cfg(target_os = "macos")]
    platform::watch(on_lock);
}

#[cfg(windows)]
mod platform {
    use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Power::RegisterSuspendResumeNotification;
    use windows::Win32::System::RemoteDesktop::{
        WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION,
    };
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        DEVICE_NOTIFY_WINDOW_HANDLE, PBT_APMSUSPEND, WM_POWERBROADCAST, WM_WTSSESSION_CHANGE,
        WTS_CONSOLE_DISCONNECT, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK,
    };

    type OnLock = Box<dyn Fn()>;

    /// Nothing here is ever undone: the window lives as long as the app.
    pub fn watch(hwnd: HWND, on_lock: impl Fn() + 'static) -> windows::core::Result<()> {
        let on_lock: Box<OnLock> = Box::new(Box::new(on_lock));
        unsafe {
            SetWindowSubclass(hwnd, Some(window_proc), 0, Box::into_raw(on_lock) as usize).ok()?;
            // A PC with Modern Standby reports sleep only to windows that ask.
            let sleep =
                RegisterSuspendResumeNotification(HANDLE(hwnd.0), DEVICE_NOTIFY_WINDOW_HANDLE);
            sleep.and(WTSRegisterSessionNotification(
                hwnd,
                NOTIFY_FOR_THIS_SESSION,
            ))
        }
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        event: WPARAM,
        lparam: LPARAM,
        _id: usize,
        on_lock: usize,
    ) -> LRESULT {
        let locks = match message {
            WM_POWERBROADCAST => event.0 as u32 == PBT_APMSUSPEND,
            // Switching users and closing Remote Desktop have events of their
            // own. Windows does not promise that a lock is reported with them.
            WM_WTSSESSION_CHANGE => matches!(
                event.0 as u32,
                WTS_SESSION_LOCK | WTS_CONSOLE_DISCONNECT | WTS_REMOTE_DISCONNECT
            ),
            _ => false,
        };
        if locks {
            (*(on_lock as *const OnLock))();
        }
        DefSubclassProc(hwnd, message, event, lparam)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::rc::Retained;
    use objc2::runtime::NSObject;
    use objc2::{define_class, msg_send, sel, AnyThread, DefinedClass};
    use objc2_app_kit::{
        NSWorkspace, NSWorkspaceSessionDidResignActiveNotification,
        NSWorkspaceWillSleepNotification,
    };
    use objc2_foundation::{
        ns_string, NSDistributedNotificationCenter, NSNotification,
        NSNotificationSuspensionBehavior,
    };

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and this has no Drop.
        #[unsafe(super(NSObject))]
        #[ivars = Box<dyn Fn()>]
        struct Observer;

        impl Observer {
            #[unsafe(method(lockWallet:))]
            fn lock_wallet(&self, _notification: &NSNotification) {
                (self.ivars())();
            }
        }
    );

    pub fn watch(on_lock: impl Fn() + 'static) {
        let on_lock: Box<dyn Fn()> = Box::new(on_lock);
        let observer = Observer::alloc().set_ivars(on_lock);
        let observer: Retained<Observer> = unsafe { msg_send![super(observer), init] };
        unsafe {
            // Sleep and switching users are reported on the workspace's own center only.
            for name in [
                NSWorkspaceWillSleepNotification,
                NSWorkspaceSessionDidResignActiveNotification,
            ] {
                NSWorkspace::sharedWorkspace()
                    .notificationCenter()
                    .addObserver_selector_name_object(
                        &observer,
                        sel!(lockWallet:),
                        Some(name),
                        None,
                    );
            }
            // Apple does not document this name, though other apps rely on it too.
            // Unless asked for immediately, macOS holds it back while another app
            // is in front.
            NSDistributedNotificationCenter::defaultCenter()
                .addObserver_selector_name_object_suspensionBehavior(
                    &observer,
                    sel!(lockWallet:),
                    Some(ns_string!("com.apple.screenIsLocked")),
                    None,
                    NSNotificationSuspensionBehavior::DeliverImmediately,
                );
        }
        // The centers do not keep an observer alive, and this one lives as long as the app.
        std::mem::forget(observer);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::platform::watch;
    use std::cell::Cell;
    use std::rc::Rc;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, WPARAM};
    use windows::Win32::System::RemoteDesktop::WTSUnRegisterSessionNotification;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, SendMessageW, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND,
        PBT_APMSUSPEND, WM_POWERBROADCAST, WM_WTSSESSION_CHANGE, WTS_CONSOLE_DISCONNECT,
        WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
    };

    /// A real, hidden window being watched, and how often it asked for a lock.
    fn watched_window() -> (HWND, Rc<Cell<u32>>) {
        let hwnd = unsafe {
            CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                None,
                Default::default(),
                0,
                0,
                0,
                0,
                None,
                None,
                None,
                None,
            )
        }
        .unwrap();
        let locks = Rc::new(Cell::new(0));
        let count = locks.clone();
        watch(hwnd, move || count.set(count.get() + 1)).unwrap();
        (hwnd, locks)
    }

    fn send(hwnd: HWND, message: u32, event: u32) {
        unsafe { SendMessageW(hwnd, message, Some(WPARAM(event as usize)), None) };
    }

    #[test]
    fn going_to_sleep_asks_for_a_lock() {
        let (hwnd, locks) = watched_window();
        send(hwnd, WM_POWERBROADCAST, PBT_APMSUSPEND);
        assert_eq!(locks.get(), 1);
    }

    #[test]
    fn locking_the_session_asks_for_a_lock() {
        let (hwnd, locks) = watched_window();
        send(hwnd, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK);
        assert_eq!(locks.get(), 1);
    }

    #[test]
    fn switching_users_or_closing_remote_desktop_asks_for_a_lock() {
        let (hwnd, locks) = watched_window();
        send(hwnd, WM_WTSSESSION_CHANGE, WTS_CONSOLE_DISCONNECT);
        assert_eq!(locks.get(), 1);
        send(hwnd, WM_WTSSESSION_CHANGE, WTS_REMOTE_DISCONNECT);
        assert_eq!(locks.get(), 2);
    }

    /// Both messages number their events from the same small range: waking up is
    /// 7, like a session lock.
    #[test]
    fn waking_up_and_unlocking_do_not() {
        let (hwnd, locks) = watched_window();
        send(hwnd, WM_POWERBROADCAST, PBT_APMRESUMESUSPEND);
        send(hwnd, WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC);
        send(hwnd, WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK);
        assert_eq!(locks.get(), 0);
    }

    #[test]
    fn windows_is_asked_to_report_session_locks() {
        let (hwnd, _) = watched_window();
        // Windows refuses this for a window that was never registered.
        unsafe { WTSUnRegisterSessionNotification(hwnd) }.unwrap();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::platform::watch;
    use objc2_app_kit::{
        NSWorkspace, NSWorkspaceSessionDidResignActiveNotification,
        NSWorkspaceWillSleepNotification,
    };
    use std::cell::Cell;
    use std::rc::Rc;

    /// One test for both: an observer is never removed, so it would also hear
    /// what another test posts. Screen lock has none: posting
    /// `com.apple.screenIsLocked` would tell every app on the Mac.
    #[test]
    fn going_to_sleep_and_switching_users_ask_for_a_lock() {
        let locks = Rc::new(Cell::new(0));
        let count = locks.clone();
        watch(move || count.set(count.get() + 1));
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        unsafe { center.postNotificationName_object(NSWorkspaceWillSleepNotification, None) };
        assert_eq!(locks.get(), 1);
        unsafe {
            center.postNotificationName_object(NSWorkspaceSessionDidResignActiveNotification, None)
        };
        assert_eq!(locks.get(), 2);
    }
}
