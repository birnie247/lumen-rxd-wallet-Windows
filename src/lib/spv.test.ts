import type { ElectrumClient } from "@radiant-core/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import chain from "../test/chain.json";
import pinned from "../test/pinned.json";
import type { ChainResult, Checkpoint } from "./spv";
import spvSource from "./spv.ts?raw";
import type { HistoryItem } from "./walletService";

/** The module remembers the chain it verified, so every test gets a fresh copy. */
let spv: typeof import("./spv");
/** The tests' own pinned block, the first one in the fixture. */
let PINNED: Checkpoint;
/** An hour after the pinned block, in milliseconds. */
let NOW: number;

beforeEach(async () => {
  vi.resetModules();
  spv = await import("./spv");
  const { height, hash, time } = spv.parseHeader(H(479444), 479444);
  PINNED = { height, hash, time };
  NOW = (time + 3600) * 1000;
});

/** The real header at a height, hex. */
const H = (height: number) => chain.headers[height - chain.start];

const { txid: TXID, merkle: BRANCH } = chain.proof;

/** The same hex with the digit at `index` changed. */
const changeDigit = (hex: string, index: number) =>
  hex.slice(0, index) + (hex[index] === "0" ? "1" : "0") + hex.slice(index + 1);

/** The same header with one byte of its nonce changed. */
const changeNonce = (header: string) => changeDigit(header, 153);

/** The answer to `blockchain.block.headers` that carries these headers. */
const batch = (headers: string[]) => ({ count: headers.length, hex: headers.join("") });

/** The fixture's headers from a height, as many as asked for. */
const headersFrom = (height: number, count: number) =>
  chain.headers.slice(height - chain.start, height - chain.start + count);

type Call = [method: string, ...params: unknown[]];

/**
 * A server with the fixture's chain that claims `tip`. `change` may replace an
 * answer: whatever it returns is served, unless that is undefined.
 */
function serving(tip: number, change?: (...call: Call) => unknown) {
  const asked: Call[] = [];
  const client = {
    request: async (...call: Call) => {
      asked.push(call);
      const changed = change?.(...call);
      if (changed !== undefined) return changed;
      const [method, ...params] = call;
      switch (method) {
        case "blockchain.headers.subscribe":
          return { height: tip };
        case "blockchain.block.header":
          return H(Number(params[0]));
        case "blockchain.block.headers":
          return batch(headersFrom(Number(params[0]), Number(params[1])));
        case "blockchain.transaction.get_merkle":
          return { merkle: chain.proof.merkle, pos: chain.proof.pos };
        default:
          throw new Error(`not served: ${method}`);
      }
    },
  } as unknown as ElectrumClient;
  return { client, asked };
}

/** Replaces every batch of headers, given the real ones. */
const changeBatch =
  (edit: (headers: string[], from: number) => string[]) =>
  (...[method, from, count]: Call) =>
    method === "blockchain.block.headers"
      ? batch(edit(headersFrom(Number(from), Number(count)), Number(from)))
      : undefined;

function row(height: number, bound = true): HistoryItem {
  return {
    txid: height.toString(16).padStart(64, "0"),
    height,
    time: 0,
    direction: "received",
    net: 1n,
    counterparty: null,
    bound,
  };
}

describe("headers", () => {
  it("hashes a real header with double SHA-512/256 and reads its fields", () => {
    expect(spv.parseHeader(H(479445), 479445)).toMatchObject({
      height: 479445,
      hash: "00000000000000f453716d93ed7880cad423b32446885813fceee3422dcb4cd5",
      prev: "00000000000001330169b0b0b5479122625765c95011117628a02a8b7d3ec9b6",
      merkleRoot: "4211b888ea2297aecfaf77e23c0967d1c1ac2ba298c7003356cff20722a632b0",
      bits: 0x1a017660,
      meetsTarget: true,
    });
    expect(spv.parseHeader(changeNonce(H(479445)), 479445).meetsTarget).toBe(false);
  });

  it("expands compact bits, and gives no target for a negative or too easy one", () => {
    expect(spv.targetFromBits(0x1a017660)).toBe(0x017660n * 2n ** 184n);
    expect(spv.targetFromBits(0x1d00ffff)).toBe(0xffffn << 208n);
    expect(spv.targetFromBits(0x04923456)).toBe(0n);
    expect(spv.targetFromBits(0x2100ffff)).toBe(0n);
  });

  it("pins a block that is the real header in pinned.json", () => {
    expect(pinned.height).toBe(spv.CHECKPOINT.height);
    expect(spv.parseHeader(pinned.header, spv.CHECKPOINT.height)).toMatchObject({
      hash: spv.CHECKPOINT.hash,
      time: spv.CHECKPOINT.time,
      meetsTarget: true,
    });
  });
});

describe("Merkle proofs", () => {
  const corrupted = BRANCH.map((hash, i) => (i === 3 ? changeDigit(hash, 0) : hash));
  const roots = () => new Map([[479445, spv.parseHeader(H(479445), 479445).merkleRoot]]);

  it("folds a real Merkle proof to its block's root, and a corrupted one to another", async () => {
    const root = roots().get(479445);
    expect(await spv.merkleRootFromProof(TXID, BRANCH, 0)).toBe(root);
    expect(await spv.merkleRootFromProof(TXID, corrupted, 0)).not.toBe(root);
  });

  it("proves a transaction against a checked header, and refuses a proof that does not match it", async () => {
    const honest = serving(479455);
    expect(await spv.verifyTransaction(honest.client, TXID, 479445, roots())).toEqual({
      verified: true,
      reason: "",
      height: 479445,
    });
    expect(honest.asked).toEqual([["blockchain.transaction.get_merkle", TXID, 479445]]);

    const lying = serving(479455, () => ({ merkle: corrupted, pos: 0 }));
    const refused = await spv.verifyTransaction(lying.client, TXID, 479445, roots());
    expect(refused).toMatchObject({ verified: false, height: 479445 });
    expect(refused.reason).toMatch(/^proof hashes to /);
  });

  it("refuses a proof for a block that was not checked, without asking the server", async () => {
    const { client, asked } = serving(479455);
    const above = spv.CHECKPOINT.height + 1;
    expect(await spv.verifyTransaction(client, TXID, above, roots())).toEqual({
      verified: false,
      reason: "block header was not part of the verified chain",
      height: above,
    });
    const below = spv.CHECKPOINT.height - 1;
    expect(await spv.verifyTransaction(client, TXID, below, roots())).toEqual({
      verified: false,
      reason: "block predates this build's checkpoint, so its header is unverified",
      height: below,
    });
    expect(asked).toEqual([]);
  });

  it("says the server gave no proof, never the server's own words", async () => {
    const noProof = { verified: false, reason: "the server gave no proof", height: 479445 };
    const refusing = serving(479455, () => {
      throw new Error("<b>server text</b>");
    });
    expect(await spv.verifyTransaction(refusing.client, TXID, 479445, roots())).toEqual(noProof);
    const garbage = serving(479455, () => ({ merkle: ["zz"], pos: 0 }));
    expect(await spv.verifyTransaction(garbage.client, TXID, 479445, roots())).toEqual(noProof);
  });
});

describe("the chain check", () => {
  it("verifies real headers from the tests' own pinned block to the tip", async () => {
    const result = await spv.syncChain(serving(479455).client, NOW, PINNED);
    expect(result).toMatchObject({
      ok: true,
      tip: 479455,
      tipHash: spv.parseHeader(H(479455), 479455).hash,
      checked: 11,
      reason: "",
    });
    expect([...result.merkleRoots]).toEqual(
      chain.headers.map((header, i) => {
        const height = chain.start + i;
        return [height, spv.parseHeader(header, height).merkleRoot];
      }),
    );
  });

  it("starts the next check from the tip the last one verified, and from the pinned block again when the server no longer has that tip", async () => {
    await spv.syncChain(serving(479450).client, NOW, PINNED);

    const next = serving(479455);
    const extended = await spv.syncChain(next.client, NOW, PINNED);
    expect(extended).toMatchObject({ ok: true, tip: 479455, checked: 11 });
    expect(extended.merkleRoots.size).toBe(12);
    expect(next.asked).toEqual([
      ["blockchain.headers.subscribe"],
      ["blockchain.block.header", 479450],
      ["blockchain.block.headers", 479451, 5],
    ]);

    const reorged = serving(479455, (method, height) =>
      method === "blockchain.block.header" && height === 479455 ? H(479454) : undefined,
    );
    const again = await spv.syncChain(reorged.client, NOW, PINNED);
    expect(again).toMatchObject({ ok: true, tip: 479455, checked: 11 });
    expect(reorged.asked).toEqual([
      ["blockchain.headers.subscribe"],
      ["blockchain.block.header", 479455],
      ["blockchain.block.header", 479444],
      ["blockchain.block.headers", 479445, 11],
    ]);
  });

  it("does not start from a chain remembered for another pinned block", async () => {
    await spv.syncChain(serving(479450).client, NOW, PINNED);

    const { hash, time } = spv.parseHeader(H(479446), 479446);
    const { client, asked } = serving(479455);
    const result = await spv.syncChain(client, NOW, { height: 479446, hash, time });
    expect(result).toMatchObject({ ok: true, tip: 479455, checked: 9 });
    expect(result.merkleRoots.has(479445)).toBe(false);
    expect(asked).toEqual([
      ["blockchain.headers.subscribe"],
      ["blockchain.block.header", 479446],
      ["blockchain.block.headers", 479447, 9],
    ]);
  });

  it("does not start from a chain remembered for another bound", async () => {
    await spv.syncChain(serving(479450).client, NOW, PINNED);

    const { client, asked } = serving(479455);
    const result = await spv.syncChain(client, NOW, PINNED, 1n);
    expect(result).toMatchObject({ ok: false, tip: 479446 });
    expect(asked).toContainEqual(["blockchain.block.header", 479444]);
  });

  it("refuses a pinned block whose hash the server's header does not have", async () => {
    const { client, asked } = serving(479455, (method) =>
      method === "blockchain.block.header" ? H(479445) : undefined,
    );
    const result = await spv.syncChain(client, NOW, PINNED);
    expect(result).toMatchObject({ ok: false, checked: 0 });
    expect(result.reason).toMatch(/^checkpoint header hashes to /);
    expect(asked.map(([method]) => method)).not.toContain("blockchain.block.headers");
  });

  it("stops at a header that misses its own target", async () => {
    const { client } = serving(
      479455,
      changeBatch((headers, from) =>
        headers.map((header, i) => (from + i === 479449 ? changeNonce(header) : header)),
      ),
    );
    const result = await spv.syncChain(client, NOW, PINNED);
    expect(result).toMatchObject({
      ok: false,
      tip: 479448,
      checked: 4,
      reason: "header 479449 does not meet its own proof-of-work target",
    });
    expect(result.merkleRoots.size).toBe(0);
  });

  it("stops at a header that does not name the one before it", async () => {
    const { client } = serving(
      479455,
      changeBatch((headers, from) => headers.filter((_, i) => from + i !== 479449)),
    );
    expect(await spv.syncChain(client, NOW, PINNED)).toMatchObject({
      ok: false,
      tip: 479448,
      reason: "header 479449 does not build on 479448 — reorg or forged chain",
    });
  });

  it("stops at a header whose target is beyond the bound", async () => {
    expect(await spv.syncChain(serving(479455).client, NOW, PINNED, 1n)).toMatchObject({
      ok: false,
      tip: 479446,
      reason: "header 479447 lowers difficulty beyond this build's tolerance",
    });
  });

  // No header in the fixture tells a bound of 2 from one of 3, so the line itself
  // is pinned: this number bounds how cheaply a chain could be forged.
  it("allows a target at most 2 times the pinned block's when a caller gives no bound", () => {
    const line = spvSource.split(/\r?\n/).find((text) => text.startsWith("const MAX_TARGET_FACTOR"));
    expect(line).toBe("const MAX_TARGET_FACTOR = 2n;");
  });

  it("refuses a tip behind the pinned block", async () => {
    expect(await spv.syncChain(serving(479443).client, NOW, PINNED)).toMatchObject({
      ok: false,
      reason: "server tip 479443 is behind this build's checkpoint 479444",
    });
  });

  it("refuses a tip beyond what the time since the pinned block allows, before any header", async () => {
    const { client, asked } = serving(PINNED.height + 10_000_000);
    const result = await spv.syncChain(client, (PINNED.time + 86_400) * 1000, PINNED);
    expect(result).toMatchObject({
      ok: false,
      reason: `the server claims block ${PINNED.height + 10_000_000}, more than the time since this build's checkpoint allows`,
    });
    expect(asked).toEqual([["blockchain.headers.subscribe"]]);
  });

  it("ends at the first batch of garbage", async () => {
    const { client, asked } = serving(PINNED.height + 3 * 2016, (method, _from, count) =>
      method === "blockchain.block.headers"
        ? { count, hex: "00".repeat(80 * Number(count)) }
        : undefined,
    );
    const result = await spv.syncChain(client, (PINNED.time + 365 * 86_400) * 1000, PINNED);
    expect(result.ok).toBe(false);
    expect(asked.filter(([method]) => method === "blockchain.block.headers")).toEqual([
      ["blockchain.block.headers", 479445, 2016],
    ]);
  });

  it("says so when fewer headers come than the tip needs", async () => {
    const { client } = serving(479455, changeBatch((headers) => headers.slice(0, 5)));
    expect(await spv.syncChain(client, NOW, PINNED)).toMatchObject({
      ok: false,
      tip: 479449,
      checked: 5,
      reason: "only 5 of 11 headers were returned",
    });
  });
});

describe("what a check covers and shows", () => {
  it("picks the newest 8 bound, confirmed rows at or above the pinned block", () => {
    const top = spv.CHECKPOINT.height;
    const recent = Array.from({ length: 10 }, (_, i) => row(top + 100 - i));
    const atPinned = row(top);
    expect(
      spv.proofCandidates([
        row(0),
        row(top + 105, false),
        ...recent.slice(0, 3),
        atPinned,
        row(top - 1),
      ]),
    ).toEqual([...recent.slice(0, 3), atPinned]);
    expect(spv.proofCandidates(recent)).toEqual(recent.slice(0, 8));
  });

  it("is not verified without another operator's tip, or with tips more than 2 blocks apart", () => {
    const tip = spv.CHECKPOINT.height + 20_000;
    const passed: ChainResult = {
      ok: true,
      tip,
      tipHash: "00".repeat(32),
      checked: 20_000,
      reason: "",
      merkleRoots: new Map(),
    };
    expect(spv.anchorChain(passed, null)).toMatchObject({
      ok: false,
      reason: "no independent server could confirm the chain tip",
    });
    expect(spv.anchorChain(passed, tip + 3)).toMatchObject({
      ok: false,
      reason: `the checked chain ends at block ${tip}, but an independent server is at ${tip + 3}`,
    });
    expect(spv.anchorChain(passed, tip - 3).ok).toBe(false);
    expect(spv.anchorChain(passed, tip + 2)).toEqual(passed);
    expect(spv.anchorChain(passed, tip - 2)).toEqual(passed);

    const failed = { ...passed, ok: false, reason: "the chain check's own reason" };
    expect(spv.anchorChain(failed, null)).toEqual(failed);
  });

  it("keeps a proof on its row, drops one made at another height or for a row that is not bound, and shows none without a passing check", () => {
    const top = spv.CHECKPOINT.height;
    const proven = row(top + 10);
    const refused = row(top + 15);
    const moved = row(top + 20);
    const unbound = row(top + 5, false);
    const unchecked = row(top + 1);
    const rows = [proven, refused, moved, unbound, unchecked];
    const reason = "the server gave no proof";
    const snapshot = {
      tip: top + 30,
      proofs: new Map([
        [proven.txid, { verified: true, reason: "", height: proven.height }],
        [refused.txid, { verified: false, reason, height: refused.height }],
        [moved.txid, { verified: true, reason: "", height: moved.height - 1 }],
        [unbound.txid, { verified: true, reason: "", height: unbound.height }],
      ]),
    };
    const shown = spv.applySpv(rows, snapshot);
    expect(shown).toEqual([
      { ...proven, verified: true },
      { ...refused, verified: false, verifyNote: reason },
      moved,
      unbound,
      unchecked,
    ]);
    // Marks from an earlier check do not outlive it.
    expect(spv.applySpv(shown, null)).toEqual(rows);
    expect(spv.applySpv(shown, { tip: top + 31, proofs: new Map() })).toEqual(rows);
  });

  it("words the count of proofs", () => {
    expect(spv.describeProofs(null, 3)).toBe("transactions not proven yet");
    expect(spv.describeProofs({ checked: 0, proven: 0 }, 0)).toBe("nothing confirmed to prove yet");
    expect(spv.describeProofs({ checked: 0, proven: 0 }, 4)).toBe("transactions not proven yet");
    expect(spv.describeProofs({ checked: 3, proven: 3 }, 3)).toBe(
      "3 of 3 confirmed transactions proven",
    );
    expect(spv.describeProofs({ checked: 1, proven: 1 }, 1)).toBe(
      "1 of 1 confirmed transaction proven",
    );
    expect(spv.describeProofs({ checked: 4, proven: 2 }, 4)).toBe(
      "2 of 4 confirmed transactions proven",
    );
    expect(spv.describeProofs({ checked: 8, proven: 8 }, 20)).toBe(
      "8 of 8 confirmed transactions proven (newest 8 checked)",
    );
  });
});
