// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));

import { ChainDetails, ChainLine, ChainNotice, chainSentence } from "./ChainProof";
import { CHECKPOINT, type ChainResult } from "../lib/spv";
import type { LineState } from "../lib/lineState";
import type { HistoryItem } from "../lib/walletService";

const passed: ChainResult = {
  ok: true,
  tip: 512_340,
  tipHash: "ab".repeat(32),
  checked: 40,
  reason: "",
  merkleRoots: new Map(),
};
const failed: ChainResult = {
  ...passed,
  ok: false,
  reason: "no independent server could confirm the chain tip",
};

/** A payment at this height; 0 is one that is not confirmed. */
const row = (height: number): HistoryItem => ({
  txid: height.toString(16).padStart(64, "0"),
  height,
  time: 0,
  direction: "received",
  net: 1n,
  counterparty: null,
  bound: true,
});
const recent = [3, 2, 1].map((above) => row(CHECKPOINT.height + above));

const VERIFIED: LineState = { kind: "verified", tip: 512_340 };
const CHECKING: LineState = { kind: "checking" };
const UNVERIFIED: LineState = { kind: "off", cause: "unverified" };
const STALE: LineState = { kind: "off", cause: "stale" };

const FAILED_SENTENCE =
  "Could not verify the chain: no independent server could confirm the chain tip. Nothing here is proven: your balance and history are what the server reports.";
const PASSED_SENTENCE =
  "Chain verified to block 512,340 — 3 of 3 confirmed transactions proven. Your balance is what the server reports; it is not proven.";
const TOKENS_NOTE = "Tokens are not proven: the Tokens tab shows what the server reports.";
const DEPTH_NOTE =
  "A payment only a block or two deep is proven weakly: one forged block is far cheaper than many. For a large payment, wait for more blocks.";
const BALANCE = "Your balance is what the server reports; it is not proven.";

/** A confirmed payment at this height that could not be read in full. */
const unread = (height: number): HistoryItem => ({ ...row(height), bound: false });

const refresh = vi.fn();

function setApp(overrides: Record<string, unknown> = {}) {
  app.current = {
    chain: passed,
    proofs: { checked: 3, proven: 3 },
    line: VERIFIED,
    scan: { history: recent, utxos: [], perAddress: {} },
    scanning: false,
    settings: { network: "mainnet", customEndpoint: "wss://node.example:50022" },
    refresh,
    ...overrides,
  };
}
const setFailed = (overrides: Record<string, unknown> = {}) =>
  setApp({ chain: failed, proofs: null, line: UNVERIFIED, ...overrides });

beforeEach(() => {
  vi.resetAllMocks();
  setApp();
});
afterEach(cleanup);

/** The dialog's rows, by name. */
const rows = () =>
  Object.fromEntries(
    screen.getAllByRole("term").map((name) => [name.textContent, name.nextElementSibling?.textContent]),
  );

describe("chainSentence", () => {
  it("says nothing before a check has finished", () => {
    expect(chainSentence({ chain: null, proofs: null, history: recent })).toBeNull();
  });

  it("says why the chain could not be verified, and that nothing is proven", () => {
    expect(chainSentence({ chain: failed, proofs: null, history: recent })).toBe(FAILED_SENTENCE);
  });

  it("counts the proofs of a verified chain, and says the balance is not proven", () => {
    expect(chainSentence({ chain: passed, proofs: { checked: 3, proven: 3 }, history: recent })).toBe(
      PASSED_SENTENCE,
    );
  });

  it("puts a failed proof before what it says of the chain", () => {
    expect(
      chainSentence({ chain: passed, proofs: { checked: 1, proven: 0 }, history: [recent[0]] }),
    ).toBe(
      "0 of 1 confirmed transaction proven. The chain itself is verified to block 512,340. Your balance is what the server reports; it is not proven.",
    );
  });

  it("says so when every confirmed payment is older than the pinned block", () => {
    expect(
      chainSentence({
        chain: passed,
        proofs: { checked: 0, proven: 0 },
        history: [row(CHECKPOINT.height - 1)],
      }),
    ).toBe(
      "Chain verified to block 512,340 — transactions not proven yet. None of your confirmed payments could be checked on this computer. Your balance is what the server reports; it is not proven.",
    );
  });

  it("does not call a payment uncheckable that confirmed since the last check", () => {
    expect(
      chainSentence({ chain: passed, proofs: { checked: 0, proven: 0 }, history: [recent[0]] }),
    ).toBe(
      "Chain verified to block 512,340 — transactions not proven yet. Your balance is what the server reports; it is not proven.",
    );
  });

  it("has nothing to prove in a wallet with no confirmed payment", () => {
    expect(
      chainSentence({ chain: passed, proofs: { checked: 0, proven: 0 }, history: [row(0)] }),
    ).toBe(
      "Chain verified to block 512,340 — nothing confirmed to prove yet. Your balance is what the server reports; it is not proven.",
    );
  });

  it("says, before the sentence about the balance, how many confirmed payments could not be read in full", () => {
    const one = [unread(CHECKPOINT.height + 4), ...recent];
    expect(chainSentence({ chain: passed, proofs: { checked: 3, proven: 3 }, history: one })).toBe(
      `Chain verified to block 512,340 — 3 of 3 confirmed transactions proven (newest 3 checked). 1 confirmed payment could not be read in full and was not checked. ${BALANCE}`,
    );
    const two = [unread(CHECKPOINT.height + 4), ...recent, unread(CHECKPOINT.height)];
    expect(chainSentence({ chain: passed, proofs: { checked: 3, proven: 2 }, history: two })).toBe(
      `2 of 3 confirmed transactions proven (newest 3 checked). The chain itself is verified to block 512,340. 2 confirmed payments could not be read in full and were not checked. ${BALANCE}`,
    );
  });

  it("says, last before the sentence about the balance, how many confirmed payments are listed above the checked tip", () => {
    const one = [row(512_341), ...recent];
    expect(chainSentence({ chain: passed, proofs: { checked: 3, proven: 3 }, history: one })).toBe(
      `Chain verified to block 512,340 — 3 of 3 confirmed transactions proven (newest 3 checked). 1 confirmed payment is listed in a block the checked chain does not reach yet and was not checked. ${BALANCE}`,
    );
    // After the sentence about those that could not be read, and under a proof that failed as well.
    const more = [row(512_342), row(512_341), unread(512_341), ...recent];
    expect(chainSentence({ chain: passed, proofs: { checked: 3, proven: 2 }, history: more })).toBe(
      `2 of 3 confirmed transactions proven (newest 3 checked). The chain itself is verified to block 512,340. 1 confirmed payment could not be read in full and was not checked. 2 confirmed payments are listed in blocks the checked chain does not reach yet and were not checked. ${BALANCE}`,
    );
  });

  it("counts as above the tip every payment above it, also beyond the eight a proof is asked for, but none in the tip's block or below it, and none when the chain failed", () => {
    const waiting = [row(512_340), row(512_339)];
    expect(chainSentence({ chain: passed, proofs: { checked: 0, proven: 0 }, history: waiting })).toBe(
      `Chain verified to block 512,340 — transactions not proven yet. ${BALANCE}`,
    );
    const nine = Array.from({ length: 9 }, (_, i) => row(512_349 - i));
    expect(chainSentence({ chain: passed, proofs: { checked: 0, proven: 0 }, history: nine })).toBe(
      `Chain verified to block 512,340 — transactions not proven yet. 9 confirmed payments are listed in blocks the checked chain does not reach yet and were not checked. ${BALANCE}`,
    );
    expect(chainSentence({ chain: failed, proofs: null, history: [row(512_341)] })).toBe(FAILED_SENTENCE);
  });

  it("counts no payment as not checked that is unconfirmed or older than the pinned block, nor any when the chain failed", () => {
    const history = [unread(0), ...recent, unread(CHECKPOINT.height - 1)];
    expect(chainSentence({ chain: passed, proofs: { checked: 3, proven: 3 }, history })).toBe(
      `Chain verified to block 512,340 — 3 of 3 confirmed transactions proven (newest 3 checked). ${BALANCE}`,
    );
    expect(
      chainSentence({ chain: failed, proofs: null, history: [unread(CHECKPOINT.height + 4), ...recent] }),
    ).toBe(FAILED_SENTENCE);
  });
});

describe("The line in the balance card", () => {
  it.each<[string, LineState, string, string]>([
    ["verified", VERIFIED, "Chain verified to block 512,340", "text-good"],
    ["checking", CHECKING, "Checking the chain…", "text-muted"],
    ["not verified", UNVERIFIED, "Not verified", "text-warn"],
    ["not refreshed", STALE, "Not refreshed", "text-warn"],
  ])("draws the line with its words, and Details opens the dialog: %s", (_, line, words, colour) => {
    setApp({ line });
    const { container } = render(<ChainLine />);
    expect(screen.getByText(words)).toBeTruthy();
    expect(container.querySelector("svg")!.classList.contains(colour)).toBe(true);
    expect(screen.queryByRole("heading")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByRole("heading").textContent).toBe(words);
    fireEvent.click(screen.getByText("Close"));
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("says testnet is not checked, in plain text", () => {
    setApp({ line: null, chain: null, proofs: null });
    const { container } = render(
      <>
        <ChainNotice onChangeServer={vi.fn()} />
        <ChainLine />
      </>,
    );
    expect(container.textContent).toBe("Not checked on testnet");
    expect(container.querySelector("svg")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("The notice", () => {
  it("puts a failed check on the page without a click", () => {
    setFailed();
    render(<ChainNotice onChangeServer={vi.fn()} />);
    const notice = within(screen.getByRole("alert"));
    expect(notice.getByText("Not verified")).toBeTruthy();
    expect(notice.getByText(FAILED_SENTENCE)).toBeTruthy();
  });

  it("puts a failed proof on the page too, with the count first", () => {
    setApp({ proofs: { checked: 3, proven: 2 }, line: UNVERIFIED });
    render(<ChainNotice onChangeServer={vi.fn()} />);
    const notice = within(screen.getByRole("alert"));
    expect(notice.getByText("Not verified")).toBeTruthy();
    expect(
      notice.getByText(
        "2 of 3 confirmed transactions proven. The chain itself is verified to block 512,340. Your balance is what the server reports; it is not proven.",
      ),
    ).toBeTruthy();
  });

  it.each<[string, LineState | null]>([
    ["verified", VERIFIED],
    ["checking", CHECKING],
    ["not refreshed", STALE],
    ["testnet", null],
  ])("shows no notice while the chain is verified, checking or not refreshed, or on testnet: %s", (_, line) => {
    setApp({ line });
    const { container } = render(<ChainNotice onChangeServer={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });

  it("opens the dialog from See details, and asks for Settings from Change server", () => {
    setFailed();
    const onChangeServer = vi.fn();
    render(<ChainNotice onChangeServer={onChangeServer} />);
    fireEvent.click(screen.getByRole("button", { name: "See details" }));
    expect(screen.getByRole("heading").textContent).toBe("Not verified");
    expect(onChangeServer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Change server" }));
    expect(onChangeServer).toHaveBeenCalledTimes(1);
  });

  it("keeps its dialog open when a refresh inside it verifies the chain", () => {
    setFailed();
    const view = render(<ChainNotice onChangeServer={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "See details" }));
    setApp();
    act(() => view.rerender(<ChainNotice onChangeServer={vi.fn()} />));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("heading").textContent).toBe("Chain verified to block 512,340");
  });
});

describe("The dialog", () => {
  it("heads the dialog with the state's words, and holds the sentence, the note on tokens and the four rows", () => {
    setApp({
      scan: {
        history: recent,
        utxos: [...Array.from({ length: 9 }, () => ({})), { refs: ["ref"] }],
        perAddress: { a: { txCount: 1 }, b: { txCount: 2 }, c: { txCount: 1 }, d: { txCount: 5 }, e: { txCount: 0 } },
      },
    });
    render(<ChainDetails onClose={vi.fn()} />);
    expect(screen.getByRole("heading").textContent).toBe("Chain verified to block 512,340");
    expect(screen.getByText(PASSED_SENTENCE)).toBeTruthy();
    // Directly under the line about tokens: how much a proof in the newest blocks is worth.
    expect(screen.getByText(TOKENS_NOTE).nextElementSibling?.textContent).toBe(DEPTH_NOTE);
    expect(rows()).toEqual({
      Network: "Radiant mainnet",
      "Connected to": "node.example:50022",
      "Chain tip": "512,340",
      UTXOs: "9 spendable outputs, 4 addresses",
    });
  });

  it("counts one output and one address in the singular", () => {
    setApp({ scan: { history: [], utxos: [{}], perAddress: { a: { txCount: 1 } } } });
    render(<ChainDetails onClose={vi.fn()} />);
    expect(rows().UTXOs).toBe("1 spendable output, 1 address");
  });

  it("has no sentence, no tip and no outputs to show before a check and a scan", () => {
    setApp({ chain: null, proofs: null, line: CHECKING, scan: null });
    render(<ChainDetails onClose={vi.fn()} />);
    expect(screen.queryByText(/not proven\.$/)).toBeNull();
    expect(screen.getByText(TOKENS_NOTE)).toBeTruthy();
    expect(rows()).toEqual({
      Network: "Radiant mainnet",
      "Connected to": "node.example:50022",
      "Chain tip": "Not checked yet",
    });
  });

  it("has no sentence about payments while no scan has worked, though the chain passed", () => {
    setApp({ scan: null, proofs: { checked: 0, proven: 0 } });
    render(<ChainDetails onClose={vi.fn()} />);
    expect(screen.getByRole("heading").textContent).toBe("Chain verified to block 512,340");
    // The history is unknown: "nothing confirmed to prove yet" would be a claim about it.
    expect(screen.queryByText(/to prove|proven yet|not proven\.$/)).toBeNull();
    expect(screen.getByText(TOKENS_NOTE).previousElementSibling).toBeNull();
    expect(rows()["Chain tip"]).toBe("512,340");
  });

  it("still says why the chain failed while no scan has worked", () => {
    setFailed({ scan: null });
    render(<ChainDetails onClose={vi.fn()} />);
    expect(screen.getByText(FAILED_SENTENCE)).toBeTruthy();
  });

  it("claims no chain tip for a check that failed, refreshes, and closes", () => {
    setFailed();
    const onClose = vi.fn();
    const view = render(<ChainDetails onClose={onClose} />);
    expect(rows()["Chain tip"]).toBe("Not verified");
    expect(screen.queryByText(/512,340/)).toBeNull();

    const button = () => screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    fireEvent.click(button());
    expect(refresh).toHaveBeenCalledTimes(1);
    setFailed({ scanning: true });
    act(() => view.rerender(<ChainDetails onClose={onClose} />));
    expect(button().disabled).toBe(true);

    fireEvent.click(screen.getByText("Close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
