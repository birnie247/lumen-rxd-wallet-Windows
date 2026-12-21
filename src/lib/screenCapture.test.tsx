// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

/** A window whose protection changes only when each native call completes. */
const win = vi.hoisted(() => ({
  protectedNow: false,
  pending: [] as { on: boolean; done: () => void }[],
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setContentProtected: (on: boolean) =>
      new Promise<void>((resolve) => {
        const entry = {
          on,
          done: () => {
            win.protectedNow = on;
            win.pending = win.pending.filter((e) => e !== entry);
            resolve();
          },
        };
        win.pending.push(entry);
      }),
  }),
}));

import { useScreenCaptureBlock } from "./screenCapture";
import { SeedWords } from "../components/SeedWords";

afterEach(async () => {
  cleanup();
  // Finish every queued call, so the next test starts with nothing in flight.
  for (let i = 0; i < 5 && win.pending.length > 0; i++) {
    for (const c of [...win.pending]) await act(async () => c.done());
  }
  win.protectedNow = false;
});

function Phrase() {
  const capture = useScreenCaptureBlock(true);
  return <SeedWords words={["abandon", "about"]} capture={capture} />;
}

/** Complete native calls in the given order (indexes into calls made so far). */
async function complete(order: number[]) {
  const calls = [...win.pending];
  for (const i of order) {
    await act(async () => calls[i]?.done());
  }
}

describe("screen-capture block", () => {
  it("cannot end up released when a release completes after the next block", async () => {
    const first = render(<Phrase />);
    await act(async () => {});
    await complete([0]);
    first.unmount(); // release
    render(<Phrase />); // block again straight away
    await act(async () => {});
    // Let every call made so far complete, the release last if it is allowed to.
    for (let round = 0; round < 3; round++) {
      const calls = [...win.pending];
      for (const c of calls.reverse()) await act(async () => c.done());
      await act(async () => {});
    }
    expect(win.protectedNow).toBe(true);
    expect(screen.getAllByTestId("seed-word")).toHaveLength(2);
  });

  it("warns on macOS, where recent screen-capture tools can ignore the block", async () => {
    const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
    );
    render(<Phrase />);
    await act(async () => {});
    await complete([0]);
    expect(screen.getByText(/Do not share or record your screen/)).toBeTruthy();
    ua.mockRestore();
  });

  it("does not warn on Windows once the block has taken effect", async () => {
    render(<Phrase />);
    await act(async () => {});
    await complete([0]);
    expect(screen.queryByText(/Do not share or record your screen/)).toBeNull();
  });
});
