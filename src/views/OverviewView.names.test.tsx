// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { OwnName } from "../lib/ownNames";
import { makeWallet, OTHER_ADDRESS } from "../test/fixtures";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
vi.mock("../lib/explorer", () => ({
  openExternal: vi.fn(),
  explorerTxUrl: () => "",
  explorerAddressUrl: () => "",
}));
vi.mock("./SendPanel", () => ({ SendPanel: () => null }));

import { MainLayout } from "./MainLayout";
import { OverviewView } from "./OverviewView";

const CURRENT = makeWallet().currentAddress;
const paying = (name: string, more: { expires?: number; inGrace?: boolean } = {}): OwnName => ({
  name,
  paysYou: true,
  address: CURRENT.address,
  inGrace: false,
  ...more,
});
const elsewhere = (name: string): OwnName => ({ name, paysYou: false, address: OTHER_ADDRESS });
const anHourAgo = () => Math.floor(Date.now() / 1000) - 3600;

const checkOwnNames = vi.fn();
function setNames(ownNames: OwnName[]) {
  app.current = {
    settings: { network: "mainnet", customEndpoint: "", receiveIndex: 0 },
    scan: { confirmed: 0n, unconfirmed: 0n, perAddress: {}, utxos: [], tokens: [], history: [], walletAddresses: [] },
    currentAddress: CURRENT,
    addresses: [{ ...CURRENT, change: 0 }],
    newAddress: vi.fn(),
    ownNames,
    checkOwnNames,
    arrivalPending: false,
    arrivalShown: vi.fn(),
    chain: null,
    proofs: null,
    line: { kind: "checking" },
  };
}

beforeEach(() => checkOwnNames.mockClear());
afterEach(cleanup);

describe("Overview: the names that pay this wallet", () => {
  it("asks for the names when the Overview opens", () => {
    setNames([]);
    const view = render(<OverviewView onOpenAddresses={vi.fn()} />);
    expect(checkOwnNames).toHaveBeenCalledTimes(1);

    // Each call can bring a new list: that must not cause another call.
    setNames([paying("alice.rxd")]);
    view.rerender(<OverviewView onOpenAddresses={vi.fn()} />);
    expect(screen.getByText("1 name pays this wallet")).toBeTruthy();
    expect(checkOwnNames).toHaveBeenCalledTimes(1);
  });

  it("counts the names that pay this wallet, without showing one", () => {
    setNames([paying("alice.rxd"), paying("bob.rxd", { expires: anHourAgo(), inGrace: true }), elsewhere("shop.rxd")]);
    const { container } = render(<OverviewView onOpenAddresses={vi.fn()} />);
    expect(screen.getByRole("button", { name: "2 names pay this wallet" })).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/alice|bob|shop/);
  });

  it("says '1 name pays this wallet' for one", () => {
    setNames([paying("alice.rxd")]);
    render(<OverviewView onOpenAddresses={vi.fn()} />);
    expect(screen.getByRole("button", { name: "1 name pays this wallet" })).toBeTruthy();
  });

  it("leaves an ended name out of the count", () => {
    setNames([paying("alice.rxd"), paying("bob.rxd", { expires: anHourAgo() })]);
    render(<OverviewView onOpenAddresses={vi.fn()} />);
    expect(screen.getByText("1 name pays this wallet")).toBeTruthy();
  });

  it("shows no line when no name pays this wallet", () => {
    setNames([elsewhere("shop.rxd"), paying("bob.rxd", { expires: anHourAgo() })]);
    render(<OverviewView onOpenAddresses={vi.fn()} />);
    expect(screen.getByText("Total balance")).toBeTruthy();
    expect(screen.queryByText(/this wallet$/)).toBeNull();
  });

  it("opens Addresses when the count is clicked", () => {
    setNames([paying("alice.rxd")]);
    const onOpenAddresses = vi.fn();
    render(<OverviewView onOpenAddresses={onOpenAddresses} />);
    fireEvent.click(screen.getByText("1 name pays this wallet"));
    expect(onOpenAddresses).toHaveBeenCalledTimes(1);
  });

  it("switches the main window to the Addresses tab", () => {
    setNames([paying("alice.rxd")]);
    render(<MainLayout />);
    fireEvent.click(screen.getByText("1 name pays this wallet"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Addresses");
    expect(screen.getByText("alice.rxd")).toBeTruthy();
  });
});
