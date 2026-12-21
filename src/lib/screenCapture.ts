/**
 * Keep the recovery phrase out of screenshots, screen recordings and screen
 * sharing while it is on screen (Tauri's content protection: on Windows the
 * window is excluded from capture, on macOS its sharing type is set to none).
 *
 * useScreenCaptureBlock reports "pending" until the block has taken effect, so
 * the caller draws the phrase only after it. The block is released when the
 * last user goes away; React runs that after the phrase has left the page.
 * "unavailable" means the window refused, and the caller warns the user.
 *
 * On macOS, screen-capture tools built on ScreenCaptureKit can ignore the
 * block, so the phrase screens always warn there (see captureMayBeSeen).
 */
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type CaptureBlock = "pending" | "blocked" | "unavailable";

let holders = 0;
let inFlight = 0;
let tail: Promise<unknown> = Promise.resolve();
let current: Promise<boolean> = Promise.resolve(false);

/**
 * Calls complete in the order they are made: a release that finished after
 * the next block would leave the window capturable with a phrase on screen.
 * The first call goes out at once; later ones wait for the one before.
 */
function setProtected(on: boolean): Promise<boolean> {
  const call = async (): Promise<boolean> => {
    try {
      await getCurrentWindow().setContentProtected(on);
      return true;
    } catch {
      return false;
    }
  };
  const result = inFlight === 0 ? call() : tail.then(call);
  inFlight += 1;
  tail = result.then(() => {
    inFlight -= 1;
  });
  return result;
}

export function useScreenCaptureBlock(active: boolean): CaptureBlock {
  const [state, setState] = useState<CaptureBlock>("pending");
  useEffect(() => {
    if (!active) return;
    let live = true;
    holders += 1;
    if (holders === 1) current = setProtected(true);
    void current.then((ok) => {
      if (live) setState(ok ? "blocked" : "unavailable");
    });
    return () => {
      live = false;
      setState("pending");
      holders -= 1;
      if (holders === 0) void setProtected(false);
    };
  }, [active]);
  return state;
}

/** macOS, where the block cannot be relied on (see above). */
export function captureMayBeSeen(): boolean {
  return typeof navigator !== "undefined" && /Macintosh|Mac OS X/.test(navigator.userAgent);
}
