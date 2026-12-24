// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { OwnName } from "../lib/ownNames";
import { makeWallet, OTHER_ADDRESS } from "../test/fixtures";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerAddressUrl: () => "" }));

import { AddressesView } from "./AddressesView";

const NOW = Date.UTC(2026, 11, 24, 12);
const DAY = 86_400;
const inDays = (days: number) => NOW / 1000 + days * DAY;

const CURRENT = makeWallet().currentAddress;
const paying = (more: { expires?: number; inGrace?: boolean } = {}): OwnName => ({
  name: "alice.rxd",
  paysYou: true,
  address: CURRENT.address,
  inGrace: false,
  ...more,
});
const ELSEWHERE: OwnName = { name: "shop.rxd", paysYou: false, address: OTHER_ADDRESS };

const SAME_ADDRESS = "A name always pays the same address, so people who pay it can see each other's payments.";
const ANYONE = "Anyone can send a name to your wallet. Hand out only a name you registered yourself.";

const checkOwnNames = vi.fn();
function setNames(ownNames: OwnName[]) {
  app.current = {
    settings: { network: "mainnet", receiveIndex: 0 },
    scan: { perAddress: {} },
    addresses: [{ ...CURRENT, change: 0 }],
    newAddress: vi.fn(),
    ownNames,
    checkOwnNames,
  };
}
/** Renders the tab with these names and returns the "Your names" card. */
function card(...names: OwnName[]): HTMLElement {
  setNames(names);
  render(<AddressesView />);
  return screen.getByText("Your names").closest("section")!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  checkOwnNames.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Addresses: your names", () => {
  it("asks for the names when the tab opens", () => {
    setNames([]);
    const view = render(<AddressesView />);
    expect(checkOwnNames).toHaveBeenCalledTimes(1);

    // Each call can bring a new list: that must not cause another call.
    setNames([paying()]);
    view.rerender(<AddressesView />);
    expect(screen.getByText("alice.rxd")).toBeTruthy();
    expect(checkOwnNames).toHaveBeenCalledTimes(1);
  });

  it("draws no card when there are no names", () => {
    setNames([]);
    render(<AddressesView />);
    expect(screen.getByText(CURRENT.address)).toBeTruthy();
    expect(screen.queryByText("Your names")).toBeNull();
  });

  it("lists a name that pays this wallet, with its address, its date and a copy button", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const names = card(paying({ expires: Date.UTC(2028, 2, 14, 12) / 1000 }));
    expect(within(names).getByText("alice.rxd")).toBeTruthy();
    expect(names.textContent).toContain(`Pays ${CURRENT.address}, an address in this wallet`);
    expect(within(names).getByText(CURRENT.address).className).toContain("font-mono");
    expect(within(names).getByText("Registered until 14 March 2028")).toBeTruthy();
    expect(names.textContent).not.toContain("Expires");
    await act(async () => {
      fireEvent.click(within(names).getByTitle("Copy"));
    });
    expect(writeText).toHaveBeenCalledWith("alice.rxd");
  });

  it("shows no date for a name without an expiry", () => {
    expect(card(paying()).textContent).not.toMatch(/Registered until|Expires/);
  });

  it("warns within thirty days of the expiry", () => {
    const warning = (days: number) => {
      const text = card(paying({ expires: inDays(days) })).textContent!;
      cleanup();
      return /Expires.*yet\./.exec(text)?.[0];
    };
    expect(warning(12)).toBe("Expires in 12 days. Lumen cannot renew names yet.");
    expect(warning(1)).toBe("Expires in 1 day. Lumen cannot renew names yet.");
    expect(warning(0.5)).toBe("Expires today. Lumen cannot renew names yet.");
    expect(warning(29.5)).toBe("Expires in 29 days. Lumen cannot renew names yet.");
    expect(warning(31)).toBeUndefined();
  });

  it("says a name is in its grace period", () => {
    const names = card(paying({ expires: inDays(-3), inGrace: true }));
    expect(within(names).getByText("This name has expired and is in its 30 day grace period.")).toBeTruthy();
    expect(names.textContent).not.toContain("Expires");
    expect(within(names).getByTitle("Copy")).toBeTruthy();
  });

  it("shows an ended name without its date and without a copy button", () => {
    const names = card(paying({ expires: inDays(-40) }));
    expect(within(names).getByText("alice.rxd")).toBeTruthy();
    expect(within(names).getByText("This name's registration has ended.")).toBeTruthy();
    expect(names.textContent).not.toMatch(/Registered until|Expires/);
    expect(within(names).queryByTitle("Copy")).toBeNull();
  });

  it("shows a name held here that pays elsewhere, quietly and without a copy button", () => {
    const names = card(ELSEWHERE);
    expect(names.textContent).toContain(
      `You hold shop.rxd, but it pays ${OTHER_ADDRESS}, which is not in this wallet. Payments to it do not arrive here.`,
    );
    expect(within(names).queryByTitle("Copy")).toBeNull();
    expect(within(names).queryByText(SAME_ADDRESS)).toBeNull();
    expect(within(names).queryByText(ANYONE)).toBeNull();
  });

  it("says that a name always pays the same address, and to hand out only a name you registered", () => {
    const names = card(paying(), ELSEWHERE);
    expect(within(names).getByText(SAME_ADDRESS)).toBeTruthy();
    expect(within(names).getByText(ANYONE)).toBeTruthy();
  });
});
