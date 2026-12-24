// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { HistoryView } from "./HistoryView";
import { CHECKPOINT } from "../lib/spv";

afterEach(cleanup);

const PROVEN = "Merkle proof verified against a header chain checked back to this build's checkpoint.";
const UNREAD = "This payment could not be read in full, so no proof was asked for it.";
const ABOVE_TIP =
  "This payment is listed in a block the checked chain does not reach yet, so no proof could be asked for it.";
/** The classes of the mark for a proof that failed, which the "not checked" mark shares. */
const WARN_MARK =
  "inline-flex items-center gap-1 rounded-full bg-warn/15 px-2 py-0.5 text-[10.5px] font-semibold text-warn";

type Row = {
  txid?: string;
  height?: number;
  time?: number;
  bound?: boolean;
  verified?: boolean;
  verifyNote?: string;
};
/** What the last check left: a chain that passed to `tip` (or did not: `chainOk`), or none; and the network. */
type State = { tip?: number; chainOk?: boolean; network?: string };

/** Shows a history of these payments, each confirmed at block 512,000 unless it says otherwise. */
function showAll(rows: Row[], state: State = {}) {
  const history = rows.map((row) => ({
    txid: "ab".repeat(32),
    height: 512_000,
    time: 0,
    direction: "received",
    net: 1n,
    counterparty: null,
    bound: true,
    ...row,
  }));
  app.current = {
    scan: { history },
    settings: { network: state.network ?? "mainnet" },
    line: null,
    chain: state.tip === undefined ? null : { ok: state.chainOk ?? true, tip: state.tip },
    proofs: null,
  };
  render(<HistoryView />);
}

/** Shows a history of one payment. */
const show = (row: Row, state: State = {}) => showAll([row], state);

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
    expect(mark.title).toBe(UNREAD);
    // The place and the shape of the mark for a proof that failed.
    expect(mark.className).toBe(WARN_MARK);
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

  it("marks a row that is listed above the checked tip as not checked, and says why", () => {
    show({}, { tip: 511_999 });
    const mark = screen.getByText("not checked");
    expect(mark.title).toBe(ABOVE_TIP);
    expect(mark.className).toBe(WARN_MARK);
    expect(mark.parentElement).toBe(screen.getByText("Received RXD"));
    expect(screen.queryByText(/proven/)).toBeNull();
  });

  it.each<[string, State]>([
    ["is in the block of the checked tip", { tip: 512_000 }],
    ["is below the checked tip", { tip: 512_004 }],
    ["is on testnet, where nothing is checked", { tip: 511_999, network: "testnet" }],
    ["is above the tip of a chain that did not pass", { tip: 511_999, chainOk: false }],
    ["has no check behind it yet", {}],
  ])("draws no mark on a row with no result yet that %s", (_, state) => {
    show({}, state);
    expect(screen.getByText("Received RXD")).toBeTruthy();
    expect(screen.queryByText("not checked")).toBeNull();
  });

  it("marks every row above the tip, also beyond the eight a proof is asked for: nine of nine", () => {
    const nine = Array.from({ length: 9 }, (_, i) => ({ txid: `${i}`.repeat(64), height: 512_009 - i }));
    showAll(nine, { tip: 511_999 });
    const marks = screen.getAllByText("not checked");
    expect(marks).toHaveLength(9);
    expect(marks.every((mark) => mark.title === ABOVE_TIP)).toBe(true);
  });

  it("marks a payment above the checked tip even when eight newer-looking payments come before it", () => {
    // A server that hands over no header above its own tip leaves that row without a date,
    // so it is sorted last: behind the eight rows a proof is asked for.
    const eight = Array.from({ length: 8 }, (_, i) => ({
      txid: `${i}`.repeat(64),
      height: 511_999 - i,
      time: 1_800_000_000 - i * 300,
      verified: true,
    }));
    showAll([...eight, { txid: "9".repeat(64), height: 512_000, time: 0 }], { tip: 511_999 });
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(9);
    expect(rows[8].textContent).toContain("Unknown date");
    expect(within(rows[8]).getByText("not checked").title).toBe(ABOVE_TIP);
    expect(screen.getAllByText("not checked")).toHaveLength(1);
    expect(screen.getAllByText("proven")).toHaveLength(8);
  });

  it("draws one mark, with its own reason, on a row above the tip that could not be read in full", () => {
    show({ bound: false }, { tip: 511_999 });
    expect(screen.getAllByText("not checked")).toHaveLength(1);
    expect(screen.getByText("not checked").title).toBe(UNREAD);
  });

  it.each<[string, Row]>([
    ["proven", { verified: true }],
    ["not proven", { verified: false, verifyNote: "the server gave no proof" }],
  ])("never draws it beside the mark of a row that has a result: %s", (text, row) => {
    show(row, { tip: 511_999 });
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText("not checked")).toBeNull();
  });
});
