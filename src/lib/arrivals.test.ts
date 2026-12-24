import { describe, expect, it } from "vitest";
import { alreadyThere, arrivals, type Load, type Seen } from "./arrivals";
import type { HistoryItem, TokenHolding } from "./walletService";

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const C = "cc".repeat(32);

function row(
  txid: string,
  height: number,
  direction: HistoryItem["direction"] = "received",
  bound = true,
): HistoryItem {
  const net = direction === "received" ? 1000n : -1000n;
  return { txid, height, time: 0, direction, net, counterparty: null, bound };
}

function holding(txid: string, vout = 0): TokenHolding {
  return {
    txid,
    vout,
    value: 1n,
    script: "",
    kind: "ft",
    refDisplay: `${C}:0`,
    ownerAddress: "",
    mintedConfirmed: true,
  };
}

const EMPTY: Load = { history: [], tokens: [], listed: [], listedTokens: [] };

/** An unlock that found one payment, in block 100. */
const UNLOCKED: Load = { ...EMPTY, history: [row(A, 100)], listed: [A] };

describe("payments", () => {
  it("says nothing for the first load", () => {
    const load: Load = {
      history: [row(A, 100), row(B, 0)],
      tokens: [holding(C)],
      listed: [A, B],
      listedTokens: [`${C}:0`],
    };
    const seen = alreadyThere(null, load);
    expect(seen).toEqual({ ids: new Set([A, B, C]), tokens: new Set([`${C}:0`]), floor: 100 });
    expect(arrivals(seen, load).arrived).toBe(false);
  });

  it("counts what a second load before the unlock settled adds as already there", () => {
    const second: Load = {
      history: [row(A, 100), row(B, 120)],
      tokens: [holding(C)],
      listed: [A, B],
      listedTokens: [`${C}:0`],
    };
    const seen = alreadyThere(alreadyThere(null, UNLOCKED), second);
    expect(seen).toEqual({ ids: new Set([A, B, C]), tokens: new Set([`${C}:0`]), floor: 120 });
    expect(arrivals(seen, second).arrived).toBe(false);
    // What only the earlier load had stays seen, and the floor does not drop.
    expect(alreadyThere(seen, EMPTY)).toEqual(seen);
  });

  it("fires once for a new payment received", () => {
    const load: Load = { ...EMPTY, history: [row(B, 0), row(A, 100)], listed: [A, B] };
    const first = arrivals(alreadyThere(null, UNLOCKED), load);
    expect(first.arrived).toBe(true);
    expect(arrivals(first.seen, load).arrived).toBe(false);
  });

  it("fires for a payment in a block above the floor", () => {
    const load: Load = { ...EMPTY, history: [row(B, 101), row(A, 100)], listed: [A, B] };
    expect(arrivals(alreadyThere(null, UNLOCKED), load).arrived).toBe(true);
  });

  it("does not fire for the wallet's own payment", () => {
    const load: Load = { ...EMPTY, history: [row(B, 0, "sent"), row(A, 100)], listed: [A, B] };
    const after = arrivals(alreadyThere(null, UNLOCKED), load);
    expect(after.arrived).toBe(false);
    expect(after.seen.ids.has(B)).toBe(true);
  });

  it("does not fire for a transfer to itself", () => {
    const load: Load = { ...EMPTY, history: [row(B, 0, "self"), row(A, 100)], listed: [A, B] };
    const after = arrivals(alreadyThere(null, UNLOCKED), load);
    expect(after.arrived).toBe(false);
    expect(after.seen.ids.has(B)).toBe(true);
  });

  it("makes a row that is not bound wait, and fires once it is", () => {
    const unread: Load = { ...EMPTY, history: [row(B, 0, "received", false)], listed: [A, B] };
    const waiting = arrivals(alreadyThere(null, UNLOCKED), unread);
    expect(waiting.arrived).toBe(false);
    expect(waiting.seen.ids.has(B)).toBe(false);

    const read: Load = { ...EMPTY, history: [row(B, 0)], listed: [A, B] };
    const after = arrivals(waiting.seen, read);
    expect(after.arrived).toBe(true);
    expect(arrivals(after.seen, read).arrived).toBe(false);
  });

  it("does not fire for an old payment that enters the list late", () => {
    for (const height of [99, 100]) {
      const load: Load = { ...EMPTY, history: [row(A, 100), row(B, height)], listed: [A, B] };
      const after = arrivals(alreadyThere(null, UNLOCKED), load);
      expect(after.arrived).toBe(false);
      expect(after.seen.ids.has(B)).toBe(true);
    }
  });

  it("fires once for a pending payment that then confirms", () => {
    const pending: Load = { ...EMPTY, history: [row(B, 0), row(A, 100)], listed: [A, B] };
    const first = arrivals(alreadyThere(null, UNLOCKED), pending);
    expect(first.arrived).toBe(true);
    const confirmed: Load = { ...EMPTY, history: [row(B, 500), row(A, 100)], listed: [A, B] };
    expect(arrivals(first.seen, confirmed).arrived).toBe(false);
  });

  it("does not fire for a transaction the server listed at unlock but the wallet could not read then", () => {
    const seen = alreadyThere(null, { ...UNLOCKED, listed: [A, B] });
    const load: Load = { ...EMPTY, history: [row(B, 0), row(A, 100)], listed: [A, B] };
    expect(arrivals(seen, load).arrived).toBe(false);
  });

  it("never raises the floor after the unlock has settled", () => {
    const load: Load = { ...EMPTY, history: [row(B, 500), row(A, 100)], listed: [A, B] };
    expect(arrivals(alreadyThere(null, UNLOCKED), load).seen.floor).toBe(100);
  });
});

describe("tokens", () => {
  it("fires once for a token on a transaction none of the wallet's addresses is part of", () => {
    const load: Load = { ...UNLOCKED, tokens: [holding(B, 1)], listedTokens: [`${B}:1`] };
    const first = arrivals(alreadyThere(null, UNLOCKED), load);
    expect(first.arrived).toBe(true);
    expect(first.seen.tokens.has(`${B}:1`)).toBe(true);
    expect(arrivals(first.seen, load).arrived).toBe(false);
  });

  it("does not fire for a token on a transaction the wallet sent", () => {
    for (const direction of ["sent", "self"] as const) {
      const load: Load = {
        history: [row(B, 0, direction), row(A, 100)],
        tokens: [holding(B)],
        listed: [A, B],
        listedTokens: [`${B}:0`],
      };
      const after = arrivals(alreadyThere(null, UNLOCKED), load);
      expect(after.arrived).toBe(false);
      expect(after.seen.tokens.has(`${B}:0`)).toBe(true);
    }
  });

  it("fires once for a token that comes with RXD from someone else", () => {
    const load: Load = {
      history: [row(B, 0), row(A, 100)],
      tokens: [holding(B)],
      listed: [A, B],
      listedTokens: [`${B}:0`],
    };
    const first = arrivals(alreadyThere(null, UNLOCKED), load);
    expect(first.arrived).toBe(true);
    expect(first.seen.tokens.has(`${B}:0`)).toBe(true);
    expect(arrivals(first.seen, load).arrived).toBe(false);
  });

  it("makes a token wait while its transaction's row is missing or not bound", () => {
    const listed: Load = {
      history: [row(A, 100)],
      tokens: [holding(B)],
      listed: [A, B],
      listedTokens: [`${B}:0`],
    };
    const missing = arrivals(alreadyThere(null, UNLOCKED), listed);
    expect(missing.arrived).toBe(false);
    expect(missing.seen.tokens.has(`${B}:0`)).toBe(false);

    const unread: Load = { ...listed, history: [row(B, 0, "received", false)] };
    const notBound = arrivals(missing.seen, unread);
    expect(notBound.arrived).toBe(false);
    expect(notBound.seen.tokens.has(`${B}:0`)).toBe(false);

    const read: Load = { ...listed, history: [row(B, 0)] };
    const after = arrivals(notBound.seen, read);
    expect(after.arrived).toBe(true);
    expect(after.seen.tokens.has(`${B}:0`)).toBe(true);
    expect(arrivals(after.seen, read).arrived).toBe(false);
  });

  it("does not fire again when a received transaction's token output shows up on a later load", () => {
    const payment: Load = { ...EMPTY, history: [row(B, 0), row(A, 100)], listed: [A, B] };
    const first = arrivals(alreadyThere(null, UNLOCKED), payment);
    expect(first.arrived).toBe(true);

    const withToken: Load = { ...payment, tokens: [holding(B)], listedTokens: [`${B}:0`] };
    const after = arrivals(first.seen, withToken);
    expect(after.arrived).toBe(false);
    expect(after.seen.tokens.has(`${B}:0`)).toBe(true);
  });

  it("does not fire twice for two token outputs of one transaction seen on different loads", () => {
    const throughItsRow: Load = { ...EMPTY, history: [row(B, 0), row(A, 100)], listed: [A, B] };
    for (const base of [throughItsRow, UNLOCKED]) {
      const one: Load = { ...base, tokens: [holding(B, 0)], listedTokens: [`${B}:0`] };
      const first = arrivals(alreadyThere(null, UNLOCKED), one);
      expect(first.arrived).toBe(true);

      const two: Load = {
        ...base,
        tokens: [holding(B, 0), holding(B, 1)],
        listedTokens: [`${B}:0`, `${B}:1`],
      };
      const after = arrivals(first.seen, two);
      expect(after.arrived).toBe(false);
      expect(after.seen.tokens.has(`${B}:1`)).toBe(true);
    }
  });

  it("does not fire again when an unlisted token's transaction is later listed with a received row", () => {
    const unlisted: Load = { ...UNLOCKED, tokens: [holding(B)], listedTokens: [`${B}:0`] };
    const first = arrivals(alreadyThere(null, UNLOCKED), unlisted);
    expect(first.arrived).toBe(true);
    expect(first.seen.ids.has(B)).toBe(true);

    const listed: Load = { ...unlisted, history: [row(B, 0), row(A, 100)], listed: [A, B] };
    expect(arrivals(first.seen, listed).arrived).toBe(false);
  });

  it("does not fire for an old token that enters the list late with its received row", () => {
    for (const height of [99, 100]) {
      const load: Load = {
        history: [row(A, 100), row(B, height)],
        tokens: [holding(B)],
        listed: [A, B],
        listedTokens: [`${B}:0`],
      };
      const after = arrivals(alreadyThere(null, UNLOCKED), load);
      expect(after.arrived).toBe(false);
      expect(after.seen.ids.has(B)).toBe(true);
      expect(after.seen.tokens.has(`${B}:0`)).toBe(true);
    }
  });

  it("does not fire for a token output the index listed at unlock but the wallet could not read then", () => {
    const seen = alreadyThere(null, { ...UNLOCKED, listedTokens: [`${B}:0`] });
    const load: Load = { ...UNLOCKED, tokens: [holding(B)], listedTokens: [`${B}:0`] };
    expect(arrivals(seen, load).arrived).toBe(false);
  });

  it("does not fire for a second output of a token transaction that was there at unlock", () => {
    const atUnlock: Load = { ...UNLOCKED, tokens: [holding(B, 0)], listedTokens: [`${B}:0`] };
    const load: Load = {
      ...UNLOCKED,
      tokens: [holding(B, 0), holding(B, 1)],
      listedTokens: [`${B}:0`, `${B}:1`],
    };
    const after = arrivals(alreadyThere(null, atUnlock), load);
    expect(after.arrived).toBe(false);
    expect(after.seen.tokens.has(`${B}:1`)).toBe(true);
  });

  it("does not fire for a transaction known at unlock through its token output and listed with a received row later", () => {
    const atUnlock: Load = { ...UNLOCKED, tokens: [holding(B)], listedTokens: [`${B}:0`] };
    for (const height of [0, 101]) {
      const load: Load = { ...atUnlock, history: [row(B, height), row(A, 100)], listed: [A, B] };
      expect(arrivals(alreadyThere(null, atUnlock), load).arrived).toBe(false);
    }
  });

  it("says nothing when an unbound row that looked received, with a token output, turns out to be the wallet's own payment", () => {
    const unread: Load = {
      history: [row(B, 0, "received", false), row(A, 100)],
      tokens: [holding(B)],
      listed: [A, B],
      listedTokens: [`${B}:0`],
    };
    const waiting = arrivals(alreadyThere(null, UNLOCKED), unread);
    expect(waiting.arrived).toBe(false);
    expect(waiting.seen.ids.has(B)).toBe(false);
    expect(waiting.seen.tokens.has(`${B}:0`)).toBe(false);

    const read: Load = { ...unread, history: [row(B, 0, "sent"), row(A, 100)] };
    const after = arrivals(waiting.seen, read);
    expect(after.arrived).toBe(false);
    expect(after.seen.ids.has(B)).toBe(true);
    expect(after.seen.tokens.has(`${B}:0`)).toBe(true);
  });
});

it("does not change what it was given", () => {
  const seen: Seen = { ids: new Set([A]), tokens: new Set([`${A}:0`]), floor: 100 };
  const load: Load = {
    history: [row(B, 500)],
    tokens: [holding(C)],
    listed: [B],
    listedTokens: [`${C}:0`],
  };
  alreadyThere(seen, load);
  arrivals(seen, load);
  expect(seen).toEqual({ ids: new Set([A]), tokens: new Set([`${A}:0`]), floor: 100 });
  expect(load).toEqual({
    history: [row(B, 500)],
    tokens: [holding(C)],
    listed: [B],
    listedTokens: [`${C}:0`],
  });
});
