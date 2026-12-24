// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { HistoryView } from "./HistoryView";
import { CHECKPOINT } from "../lib/spv";

afterEach(cleanup);

const PROVEN = "Merkle proof verified against a header chain checked back to this build's checkpoint.";

/** Shows a history of one payment, confirmed at block 512,000 unless `row` says otherwise. */
function show(
  row: { height?: number; bound?: boolean; verified?: boolean; verifyNote?: string },
  state: { tip?: number; chainOk?: boolean; network?: string } = {},
) {
  const item = {
    txid: "ab".repeat(32),
    height: 512_000,
    time: 0,
    direction: "received",
    net: 1n,
    counterparty: null,
    bound: true,
    ...row,
  };
  app.current = {
    scan: { history: [item] },
    settings: { network: state.network ?? "mainnet" },
    line: null,
    chain: state.tip === undefined ? null : { ok: state.chainOk ?? true, tip: state.tip },
    proofs: null,
  };
  render(<HistoryView />);
}

describe("The mark on a history row", () => {
  it("marks a proven row", () => {
    show({ verified: true });
    const mark = screen.getByText("proven");
    expect(mark.title).toBe(PROVEN);
    expect(mark.classList.contains("text-good")).toBe(true);
    expect(screen.queryByText("not proven")).toBeNull();
  });

  it.each([
    [1, 512_000, "1 block deep at the last check."],
    [5, 512_004, "5 blocks deep at the last check."],
  ])("says that a proven row was %i deep under the checked tip", (_, tip, depth) => {
    show({ verified: true }, { tip });
    expect(screen.getByText("proven").title).toBe(`${PROVEN} ${depth}`);
  });

  it("says no depth for a chain that did not pass", () => {
    show({ verified: true }, { tip: 512_004, chainOk: false });
    expect(screen.getByText("proven").title).toBe(PROVEN);
  });

  it("marks a row whose proof failed with the words not proven", () => {
    show({ verified: false, verifyNote: "the server sent no usable proof" });
    const mark = screen.getByText("not proven");
    expect(mark.title).toBe("the server sent no usable proof");
    expect(mark.classList.contains("text-warn")).toBe(true);
    expect(screen.queryByText("proven")).toBeNull();
  });

  it("draws no mark on a row that was not checked", () => {
    show({});
    expect(screen.getByText("Received RXD")).toBeTruthy();
    expect(screen.queryByText(/proven/)).toBeNull();
    expect(screen.queryByText("not checked")).toBeNull();
  });

  it.each([
    ["above the pinned block", 512_000],
    ["in the pinned block", CHECKPOINT.height],
  ])("marks a confirmed row that could not be read in full as not checked: %s", (_, height) => {
    show({ height, bound: false });
    const mark = screen.getByText("not checked");
    expect(mark.title).toBe("This payment could not be read in full, so no proof was asked for it.");
    // The place and the shape of the mark for a proof that failed.
    expect(mark.className).toBe(
      "inline-flex items-center gap-1 rounded-full bg-warn/15 px-2 py-0.5 text-[10.5px] font-semibold text-warn",
    );
    expect(mark.parentElement).toBe(screen.getByText("Received RXD"));
    expect(screen.queryByText(/proven/)).toBeNull();
  });

  it.each<[string, number, string?]>([
    ["is not confirmed", 0],
    ["is older than the pinned block", CHECKPOINT.height - 1],
    ["is on testnet, where nothing is checked", 512_000, "testnet"],
  ])("does not call a row not checked that could not be read in full but %s", (_, height, network) => {
    show({ height, bound: false }, { network });
    expect(screen.getByText("Received RXD")).toBeTruthy();
    expect(screen.queryByText("not checked")).toBeNull();
  });
});
