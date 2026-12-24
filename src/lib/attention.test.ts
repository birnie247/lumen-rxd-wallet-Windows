// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const win = vi.hoisted(() => ({ isMinimized: vi.fn(), isFocused: vi.fn(), onFocusChanged: vi.fn() }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { announceArrival, onWindowFocus, windowFocused } from "./attention";

let pageHasFocus: MockInstance<() => boolean>;

beforeEach(() => {
  pageHasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  win.isMinimized.mockReset().mockResolvedValue(false);
  win.isFocused.mockReset();
  win.onFocusChanged.mockReset();
  invoke.mockReset();
});
afterEach(() => pageHasFocus.mockRestore());

describe("the window's focus", () => {
  it("says a minimised window is not in front, even when the page says it has the focus", async () => {
    win.isMinimized.mockResolvedValue(true);
    pageHasFocus.mockReturnValue(true);
    expect(await windowFocused()).toBe(false);
  });

  it("goes on to the page's focus when the window is not minimised", async () => {
    win.isMinimized.mockResolvedValue(false);
    pageHasFocus.mockReturnValue(true);
    expect(await windowFocused()).toBe(true);
    expect(win.isMinimized).toHaveBeenCalledTimes(1);
  });

  it("goes on as before when it cannot be told whether the window is minimised", async () => {
    win.isMinimized.mockRejectedValue(new Error("no window"));
    pageHasFocus.mockReturnValue(true);
    expect(await windowFocused()).toBe(true);
    expect(win.isMinimized).toHaveBeenCalledTimes(1);
  });

  it("counts as focused when the page has the focus, whatever the window says", async () => {
    pageHasFocus.mockReturnValue(true);
    win.isFocused.mockResolvedValue(false);
    expect(await windowFocused()).toBe(true);
  });

  it("does not count as focused when neither the page nor the window has the focus", async () => {
    win.isFocused.mockResolvedValue(false);
    expect(await windowFocused()).toBe(false);
  });

  it("asks the window when the page does not have the focus", async () => {
    win.isFocused.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await windowFocused()).toBe(false);
    expect(await windowFocused()).toBe(true);
  });

  it("answers yes when the focus cannot be read", async () => {
    win.isFocused.mockRejectedValue(new Error("no window"));
    expect(await windowFocused()).toBe(true);
  });

  it("passes focus changes on, and stops when told to", async () => {
    const unlisten = vi.fn();
    win.onFocusChanged.mockResolvedValue(unlisten);
    const callback = vi.fn();
    const stop = await onWindowFocus(callback);
    const handler = win.onFocusChanged.mock.calls[0][0];
    handler({ payload: true });
    handler({ payload: false });
    expect(callback.mock.calls).toEqual([[true], [false]]);
    expect(unlisten).not.toHaveBeenCalled();
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});

describe("the notification", () => {
  it("asks the app for the fixed notification, with no text of its own", async () => {
    invoke.mockResolvedValue(undefined);
    await announceArrival();
    expect(invoke.mock.calls).toEqual([["announce_arrival"]]);
  });

  it("does not fail when the app refuses", async () => {
    invoke.mockRejectedValue(new Error("unknown command"));
    await expect(announceArrival()).resolves.toBeUndefined();
  });
});
