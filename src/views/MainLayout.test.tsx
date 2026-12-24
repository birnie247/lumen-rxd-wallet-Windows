// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
vi.mock("./OverviewView", () => ({ OverviewView: () => <p>overview tab</p> }));
vi.mock("./HistoryView", () => ({ HistoryView: () => <p>history tab</p> }));
vi.mock("./TokensView", () => ({ TokensView: () => <p>tokens tab</p> }));
vi.mock("./AddressesView", () => ({ AddressesView: () => <p>addresses tab</p> }));
vi.mock("./SettingsView", () => ({ SettingsView: () => <p>settings tab</p> }));

import { MainLayout } from "./MainLayout";

beforeEach(() => {
  // The check failed, and no scan has worked yet.
  app.current = {
    settings: { network: "mainnet", customEndpoint: "" },
    online: true,
    scan: null,
    scanning: false,
    refresh: vi.fn(),
    lock: vi.fn(),
    error: null,
    clearError: vi.fn(),
    chain: { ok: false, tip: 0, reason: "no independent server could confirm the chain tip" },
    proofs: null,
    line: { kind: "off", cause: "unverified" },
  };
});
afterEach(cleanup);

describe("A failed chain check", () => {
  it("shows the failed check above every tab, also before a first scan has worked", () => {
    render(<MainLayout />);
    for (const tab of ["Overview", "History", "Tokens", "Addresses", "Settings"]) {
      fireEvent.click(screen.getByRole("button", { name: tab }));
      const view = screen.getByText(`${tab.toLowerCase()} tab`);
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not verify the chain");
      expect(alert.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("keeps the notice out of the scrolling area, so that it is in view wherever the page is scrolled to", () => {
    render(<MainLayout />);
    for (const tab of ["Overview", "History"]) {
      fireEvent.click(screen.getByRole("button", { name: tab }));
      const scrolling = screen.getByText(`${tab.toLowerCase()} tab`).closest(".overflow-y-auto");
      const alert = screen.getByRole("alert");
      expect(scrolling).not.toBeNull();
      expect(scrolling!.contains(alert)).toBe(false);
      // Its next neighbour in the column: under the header, above the tab.
      expect(alert.nextElementSibling).toBe(scrolling);
    }
  });

  it("opens Settings from Change server", () => {
    render(<MainLayout />);
    expect(screen.getByRole("heading").textContent).toBe("Overview");
    fireEvent.click(screen.getByRole("button", { name: "Change server" }));
    expect(screen.getByRole("heading").textContent).toBe("Settings");
    expect(screen.getByText("settings tab")).toBeTruthy();
  });
});
