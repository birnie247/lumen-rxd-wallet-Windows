/**
 * Keep the recovery phrase out of screenshots, screen recordings and screen
 * sharing while it is on screen (Tauri's content protection: on Windows the
 * window is excluded from capture, on macOS its sharing type is set to none).
 *
 * useScreenCaptureBlock reports "pending" until the block has taken effect, so
 * the caller draws the phrase only after it. The block is released when the
 * last user goes away; React runs that after the phrase has left the page.
 * "unavailable" means the window refused, and the caller warns the user.
 */
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type CaptureBlock = "pending" | "blocked" | "unavailable";

let holders = 0;
let current: Promise<boolean> = Promise.resolve(false);

function setProtected(on: boolean): Promise<boolean> {
  current = (async () => {
    try {
      await getCurrentWindow().setContentProtected(on);
      return true;
    } catch {
      return false;
    }
  })();
  return current;
}

export function useScreenCaptureBlock(active: boolean): CaptureBlock {
  const [state, setState] = useState<CaptureBlock>("pending");
  useEffect(() => {
    if (!active) return;
    let live = true;
    holders += 1;
    const applied = holders === 1 ? setProtected(true) : current;
    void applied.then((ok) => {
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
