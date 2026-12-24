import { describe, expect, it } from "vitest";
import { aDayOld, afterAnswer, entryFor, idsOf, readsBack, readUnsettled, unsettledKey } from "./unsettled";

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

/** One coin, when an entry was written, and sixty-six payments told apart by their number. */
const COIN = `${"c".repeat(64)}:1`;
const AT = 1_800_000_000_000;
const IDS = Array.from({ length: 66 }, (_, n) => (n + 1).toString(16).padStart(64, "0"));
const [T1, T2, T3] = IDS;

describe("the earlier payments on an entry's coin", () => {
  it("keeps a well-formed list of them, up to sixty-four", () => {
    const two = { txid: T3, coin: COIN, earlier: [T1, T2] };
    const most = { txid: IDS[64], coin: COIN, earlier: IDS.slice(0, 64) };
    const none = { txid: T1, coin: COIN, earlier: [] };
    expect(most.earlier).toHaveLength(64);
    expect(readUnsettled({ two, most, none }, "k")).toStrictEqual({ two, most, none });
  });

  it("reads an entry without its list when the list is not well formed", () => {
    const entry = { txid: T3, coin: COIN };
    const lists: Record<string, unknown> = {
      "not a list": T1,
      "a map": { 0: T1 },
      "an ID in capitals": [T1, "A".repeat(64)],
      "an ID that is too short": [T1, "2".repeat(63)],
      "an ID that is not text": [T1, 2],
      "more than sixty-four": IDS.slice(0, 65),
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
    const alone = { ...payment, at: AT };
    expect(entryFor(payment, undefined, AT)).toStrictEqual(alone);
    expect(entryFor(payment, { txid: T1, coin: `${"d".repeat(64)}:1`, earlier: [T3] }, AT)).toStrictEqual(alone);
    // A record from an older version names no coin.
    expect(entryFor(payment, { txid: T1 }, AT)).toStrictEqual(alone);
  });

  it("keeps the payments on record for the same coin, oldest first", () => {
    const second = entryFor({ txid: T2, coin: COIN }, { txid: T1, coin: COIN, at: AT }, AT + 1);
    expect(second).toStrictEqual({ txid: T2, coin: COIN, earlier: [T1], at: AT + 1 });
    expect(entryFor({ txid: T3, coin: COIN }, second, AT + 2)).toStrictEqual({
      txid: T3,
      coin: COIN,
      earlier: [T1, T2],
      at: AT + 2,
    });
  });

  it("does not count the same payment, sent again, as an earlier one", () => {
    // The same signed payment, confirmed a second time: its own ID is no earlier one.
    const one = { txid: T1, coin: COIN, at: AT };
    expect(entryFor({ txid: T1, coin: COIN }, one, AT)).toStrictEqual(one);
    const two = { txid: T2, coin: COIN, earlier: [T1], at: AT };
    expect(entryFor({ txid: T2, coin: COIN }, two, AT)).toStrictEqual(two);
    expect(entryFor({ txid: T1, coin: COIN }, two, AT)).toStrictEqual({ txid: T1, coin: COIN, earlier: [T2], at: AT });
  });

  it("keeps sixty-four earlier payments, and lets the oldest go for the sixty-fifth", () => {
    // Sixty-four payments on the coin: the latest, and the sixty-three before it.
    const onRecord = { txid: IDS[63], coin: COIN, earlier: IDS.slice(0, 63), at: AT };
    const next = entryFor({ txid: IDS[64], coin: COIN }, onRecord, AT);
    expect(next.earlier).toEqual(IDS.slice(0, 64));
    expect(readsBack(next)).toBe(true);
    const oneMore = entryFor({ txid: IDS[65], coin: COIN }, next, AT);
    expect(oneMore.earlier).toHaveLength(64);
    expect(oneMore.earlier).toEqual(IDS.slice(1, 65));
    expect(readsBack(oneMore)).toBe(true);
  });

  it("says whether an entry would be read back as it is", () => {
    const entry = { txid: T3, coin: COIN, at: AT };
    expect(readsBack(entry)).toBe(true);
    expect(readsBack({ ...entry, earlier: [T1, T2] })).toBe(true);
    expect(readsBack({ ...entry, earlier: [T1, T2], answered: true })).toBe(true);
    // Dropped when read:
    expect(readsBack({ ...entry, coin: COIN.toUpperCase() })).toBe(false);
    expect(readsBack({ ...entry, txid: "A".repeat(64) })).toBe(false);
    // Read, but without the earlier payments:
    expect(readsBack({ ...entry, earlier: [T1, "A".repeat(64)] })).toBe(false);
    expect(readsBack({ ...entry, earlier: IDS.slice(0, 65) })).toBe(false);
    // Read, but without the time it was written:
    expect(readsBack({ ...entry, at: -1 })).toBe(false);
    expect(readsBack({ ...entry, at: Number.NaN })).toBe(false);
  });
});

describe("when an entry was written, and that its payment was answered", () => {
  it("reads both", () => {
    const entry = { txid: T3, coin: COIN, earlier: [T1, T2], answered: true, at: AT };
    const atZero = { txid: T1, at: 0 };
    expect(readUnsettled({ entry, atZero }, "k")).toStrictEqual({ entry, atZero });
  });

  it("reads an entry without the one that is not well formed", () => {
    const entry = { txid: T3, coin: COIN, earlier: [T1, T2] };
    for (const answered of [false, "true", 1, null, {}]) {
      expect(readUnsettled({ k: { ...entry, answered, at: AT } }, "k"), `answered: ${String(answered)}`).toStrictEqual({
        k: { ...entry, at: AT },
      });
    }
    for (const at of [-1, Number.NaN, Number.POSITIVE_INFINITY, String(AT), null, true]) {
      expect(readUnsettled({ k: { ...entry, answered: true, at } }, "k"), `at: ${String(at)}`).toStrictEqual({
        k: { ...entry, answered: true },
      });
    }
  });

  it("writes the time on a new payment's entry, and never that it was answered", () => {
    expect(entryFor({ txid: T1, coin: COIN }, undefined, AT)).toStrictEqual({ txid: T1, coin: COIN, at: AT });
    // On the coin of an answered entry: every ID on record is carried over, the answer is not.
    const answered = { txid: T2, coin: COIN, earlier: [T1], answered: true as const, at: AT };
    expect(entryFor({ txid: T3, coin: COIN }, answered, AT + 5)).toStrictEqual({
      txid: T3,
      coin: COIN,
      earlier: [T1, T2],
      at: AT + 5,
    });
  });

  it("marks an answered entry that names earlier payments, and leaves nothing of one that names none", () => {
    const entry = { txid: T3, coin: COIN, earlier: [T1, T2], at: AT };
    const marked = afterAnswer(entry);
    expect(marked).toStrictEqual({ ...entry, answered: true });
    expect(readsBack(marked!)).toBe(true);
    expect(afterAnswer({ txid: T3, coin: COIN, at: AT })).toBeUndefined();
    expect(afterAnswer({ txid: T3, coin: COIN, earlier: [], at: AT })).toBeUndefined();
  });

  it("is a day old after twenty-four hours, or with no time on record", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const entry = { txid: T1, coin: COIN, at: AT };
    expect(aDayOld(entry, AT)).toBe(false);
    expect(aDayOld(entry, AT + DAY - 1)).toBe(false);
    expect(aDayOld(entry, AT + DAY)).toBe(true);
    // The clock was set back since it was written: it looks younger, never a day old.
    expect(aDayOld(entry, AT - 10 * DAY)).toBe(false);
    expect(aDayOld({ txid: T1, coin: COIN }, AT)).toBe(true);
  });
});
