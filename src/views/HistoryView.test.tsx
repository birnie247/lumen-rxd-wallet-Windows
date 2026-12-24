// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { HistoryView } from "./HistoryView";

afterEach(cleanup);

/** Shows a history of one confirmed payment. */
function show(marks: { verified?: boolean; verifyNote?: string }) {
  const item = {
    txid: "ab".repeat(32),
    height: 512_000,
    time: 0,
    direction: "received",
    net: 1n,
    counterparty: null,
    bound: true,
    ...marks,
  };
  app.current = {
    scan: { history: [item] },
    settings: { network: "mainnet" },
    line: null,
    chain: null,
    proofs: null,
  };
  render(<HistoryView />);
}

describe("The mark on a history row", () => {
  it("marks a proven row", () => {
    show({ verified: true });
    const mark = screen.getByText("proven");
    expect(mark.title).toBe(
      "Merkle proof verified against a header chain checked back to this build's checkpoint",
    );
    expect(mark.classList.contains("text-good")).toBe(true);
    expect(screen.queryByText("not proven")).toBeNull();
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
  });
});
