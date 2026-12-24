/**
 * The only place that talks to the system about the window's focus and about
 * notifications. The notification's text is fixed in the app's Rust code, so
 * nothing about a payment can reach the system from here.
 */
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Whether the wallet's window has the focus. True when that cannot be told.
 * The page is asked first: on Windows the window's own flag is false while the
 * web view inside it holds the focus, which is whenever the wallet is in use.
 */
export async function windowFocused(): Promise<boolean> {
  if (document.hasFocus()) return true;
  try {
    return await getCurrentWindow().isFocused();
  } catch {
    return true;
  }
}

/**
 * Calls back when the window gains or loses the focus. Resolves to a function
 * that stops it. Rejects when the window cannot be listened to.
 */
export async function onWindowFocus(callback: (focused: boolean) => void): Promise<() => void> {
  return getCurrentWindow().onFocusChanged(({ payload }) => callback(payload));
}

/** Asks the app to show its one fixed notification and to ask for attention. Never rejects. */
export async function announceArrival(): Promise<void> {
  try {
    await invoke("announce_arrival");
  } catch {
    // Best-effort: the pulse inside the window does not depend on it.
  }
}
