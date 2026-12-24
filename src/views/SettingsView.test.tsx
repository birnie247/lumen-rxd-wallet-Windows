// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";

const window_ = vi.hoisted(() => ({ calls: [] as boolean[], release: null as null | (() => void) }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setContentProtected: (on: boolean) => {
      window_.calls.push(on);
      return new Promise<void>((resolve) => (window_.release = resolve));
    },
  }),
}));
const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({
  useApp: () => app.current,
  friendly: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn() }));

import { SettingsView } from "./SettingsView";

afterEach(cleanup);

function setApp(overrides: Record<string, unknown> = {}) {
  app.current = {
    settings: { network: "mainnet", customEndpoint: "", receiveIndex: 0, autoLockMinutes: 15, notifyArrivals: false },
    updateSettings: vi.fn(),
    revealMnemonic: vi.fn(async () => TEST_MNEMONIC),
    changePassword: vi.fn(),
    erase: vi.fn(),
    ...overrides,
  };
}

describe("Settings", () => {
  it("reveals the phrase only once screen capture is blocked, with no copy button", async () => {
    setApp();
    render(<SettingsView />);
    fireEvent.click(screen.getByText("Reveal"));
    const dialog = screen.getByText("Recovery phrase", { selector: "h3" }).closest("div")!.parentElement!;
    fireEvent.change(within(dialog).getByLabelText("Password"), { target: { value: "pw" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByText("Reveal"));
    });
    expect(window_.calls).toEqual([true]);
    expect(screen.queryAllByTestId("seed-word")).toHaveLength(0);
    await act(async () => window_.release?.());
    expect(screen.getAllByTestId("seed-word")).toHaveLength(12);
    expect(within(dialog).queryByTitle("Copy")).toBeNull();
  });

  it("refuses an unencrypted ws:// server before saving it", async () => {
    const updateSettings = vi.fn();
    setApp({ updateSettings });
    render(<SettingsView />);
    fireEvent.change(screen.getByPlaceholderText("wss://rxdexplorer.com"), {
      target: { value: "ws://electrumx.example.org:50001" },
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Apply & reconnect"));
    });
    expect(screen.getByText(/must start with wss:\/\//)).toBeTruthy();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("turns arrival notifications on from the Notifications section", () => {
    const updateSettings = vi.fn();
    setApp({ updateSettings });
    render(<SettingsView />);
    const section = screen.getByText("Notifications", { selector: "h2" }).closest("section")!;
    const checkbox = within(section).getByLabelText<HTMLInputElement>("Tell me when a payment arrives");
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenCalledWith({ notifyArrivals: true });
    expect(within(section).getByText(/No amount, address or name is shown\./)).toBeTruthy();
  });

  it("shows the default server as the placeholder on mainnet and none on testnet", () => {
    setApp();
    render(<SettingsView />);
    expect(screen.getByPlaceholderText("wss://rxdexplorer.com")).toBeTruthy();
    expect(screen.getByText("default: wss://rxdexplorer.com")).toBeTruthy();

    fireEvent.click(screen.getByText("Testnet"));
    expect(screen.getByPlaceholderText("wss://host:port")).toBeTruthy();
    expect(screen.queryByText(/^default:/)).toBeNull();
  });
});
