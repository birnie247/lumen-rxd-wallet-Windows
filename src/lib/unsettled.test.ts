import { describe, expect, it } from "vitest";
import { readUnsettled, unsettledKey } from "./unsettled";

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
