// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({
  useApp: () => app.current,
  friendly: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { UnlockView } from "./UnlockView";

afterEach(cleanup);

describe("Unlock", () => {
  it("shows a stored wait as soon as it opens, so restarting the app does not skip it", async () => {
    const unlock = vi.fn();
    app.current = { unlock, erase: vi.fn(), passwordWaitMs: async () => 30_000 };
    render(<UnlockView />);
    await act(async () => {});
    fireEvent.change(screen.getByPlaceholderText("••••••••••••"), { target: { value: "pw" } });
    const button = screen.getByRole("button", { name: /Locked/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.textContent).toMatch(/30s/);
  });

  it("starts the countdown when a wrong password begins a wait", async () => {
    let wait = 0;
    const unlock = vi.fn(async () => {
      wait = 30_000;
      throw new Error("Incorrect password. Too many wrong passwords: try again in 30 seconds.");
    });
    app.current = { unlock, erase: vi.fn(), passwordWaitMs: async () => wait };
    render(<UnlockView />);
    fireEvent.change(screen.getByPlaceholderText("••••••••••••"), { target: { value: "pw" } });
    await act(async () => {
      fireEvent.submit(screen.getByPlaceholderText("••••••••••••").closest("form")!);
    });
    expect(screen.getByText(/try again in 30 seconds/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Locked/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
