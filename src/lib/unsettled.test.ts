import { describe, expect, it } from "vitest";
import { entryFor, idsOf, readsBack, readUnsettled, unsettledKey } from "./unsettled";

describe("the record of payments not yet answered", () => {
  it("keys a wallet by chain and first address", () => {
    expect(unsettledKey("mainnet", "1Abc")).toBe("mainnet.1Abc");
  });

  it("takes over a bare transaction ID from an older version", () => {
    expect(readUnsettled("a".repeat(64), "mainnet.1Abc")).toEqual({ "mainnet.1Abc": { txid: "a".repeat(64) } });
  });

  it("reads today's form and drops what is not well formed", () => {
    const good = { txid: "b".repeat(64), coin: `${"c".repeat(64)}:1` };
    expect(readUnsettled({ "mainnet.1Abc": good, "testnet.mXyz": { txid: "nope" }, other: 7 }, "mainnet.1Abc"))
      .toEqual({ "mainnet.1Abc": good });
  });

  it("is empty for nothing, and for anything that is neither a map nor a transaction ID", () => {
    for (const stored of [undefined, null, 5, "short", [], true]) expect(readUnsettled(stored, "k")).toEqual({});
  });

  it("keeps an entry with no coin, and drops one whose coin is not a coin", () => {
    const txid = "b".repeat(64);
    const stored = {
      old: { txid },
      capitals: { txid, coin: `${"C".repeat(64)}:1` },
      noOutput: { txid, coin: "c".repeat(64) },
      notText: { txid, coin: 1 },
    };
    expect(readUnsettled(stored, "k")).toEqual({ old: { txid } });
  });

  it("does not read a transaction ID in capitals as one, bare or in an entry", () => {
    const capitals = "A".repeat(64);
    expect(readUnsettled(capitals, "k")).toEqual({});
    expect(readUnsettled({ k: { txid: capitals } }, "k")).toEqual({});
  });
});

describe("the earlier payments on an entry's coin", () => {
  const COIN = `${"c".repeat(64)}:1`;
  /** Nine payments, told apart by one digit each. */
  const [T1, T2, T3, ...MORE] = "123456789".split("").map((digit) => digit.repeat(64));

  it("keeps a well-formed list of them, up to eight", () => {
    const two = { txid: T3, coin: COIN, earlier: [T1, T2] };
    const eight = { txid: T1, coin: COIN, earlier: [T2, T3, ...MORE] };
    const none = { txid: T1, coin: COIN, earlier: [] };
    expect(eight.earlier).toHaveLength(8);
    expect(readUnsettled({ two, eight, none }, "k")).toStrictEqual({ two, eight, none });
  });

  it("reads an entry without its list when the list is not well formed", () => {
    const entry = { txid: T3, coin: COIN };
    const lists: Record<string, unknown> = {
      "not a list": T1,
      "a map": { 0: T1 },
      "an ID in capitals": [T1, "A".repeat(64)],
      "an ID that is too short": [T1, "2".repeat(63)],
      "an ID that is not text": [T1, 2],
      "more than eight": [T1, T2, T3, ...MORE],
    };
    for (const [why, earlier] of Object.entries(lists)) {
      expect(readUnsettled({ k: { ...entry, earlier } }, "k"), why).toStrictEqual({ k: entry });
    }
  });

  it("names every payment of an entry, the earlier ones first", () => {
    expect(idsOf({ txid: T1 })).toEqual([T1]);
    expect(idsOf({ txid: T3, coin: COIN, earlier: [T1, T2] })).toEqual([T1, T2, T3]);
  });

  it("puts a payment on record alone when nothing is, or another coin is", () => {
    const payment = { txid: T2, coin: COIN };
    expect(entryFor(payment, undefined)).toStrictEqual(payment);
    expect(entryFor(payment, { txid: T1, coin: `${"d".repeat(64)}:1`, earlier: [T3] })).toStrictEqual(payment);
    // A record from an older version names no coin.
    expect(entryFor(payment, { txid: T1 })).toStrictEqual(payment);
  });

  it("keeps the payments on record for the same coin, oldest first", () => {
    const second = entryFor({ txid: T2, coin: COIN }, { txid: T1, coin: COIN });
    expect(second).toStrictEqual({ txid: T2, coin: COIN, earlier: [T1] });
    expect(entryFor({ txid: T3, coin: COIN }, second)).toStrictEqual({ txid: T3, coin: COIN, earlier: [T1, T2] });
  });

  it("does not count the same payment, sent again, as an earlier one", () => {
    // The same signed payment, confirmed a second time: its own ID is no earlier one.
    expect(entryFor({ txid: T1, coin: COIN }, { txid: T1, coin: COIN })).toStrictEqual({ txid: T1, coin: COIN });
    const two = { txid: T2, coin: COIN, earlier: [T1] };
    expect(entryFor({ txid: T2, coin: COIN }, two)).toStrictEqual(two);
    expect(entryFor({ txid: T1, coin: COIN }, two)).toStrictEqual({ txid: T1, coin: COIN, earlier: [T2] });
  });

  it("keeps the newest eight", () => {
    const full = { txid: MORE[5], coin: COIN, earlier: [T1, T2, T3, ...MORE.slice(0, 5)] };
    expect(full.earlier).toHaveLength(8);
    const next = entryFor({ txid: "a".repeat(64), coin: COIN }, full);
    expect(next.earlier).toEqual([T2, T3, ...MORE]);
    expect(next.earlier).toHaveLength(8);
    expect(readsBack(next)).toBe(true);
  });

  it("says whether an entry would be read back as it is", () => {
    const entry = { txid: T3, coin: COIN };
    expect(readsBack(entry)).toBe(true);
    expect(readsBack({ ...entry, earlier: [T1, T2] })).toBe(true);
    // Dropped when read:
    expect(readsBack({ ...entry, coin: COIN.toUpperCase() })).toBe(false);
    expect(readsBack({ ...entry, txid: "A".repeat(64) })).toBe(false);
    // Read, but without the earlier payments:
    expect(readsBack({ ...entry, earlier: [T1, "A".repeat(64)] })).toBe(false);
    expect(readsBack({ ...entry, earlier: [T1, T2, T3, ...MORE] })).toBe(false);
  });
});
