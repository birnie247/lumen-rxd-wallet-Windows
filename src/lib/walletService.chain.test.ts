import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HDWallet, p2pkhScript, scriptHash } from "@radiant-core/sdk";
import chain from "../test/chain.json";
import { TEST_MNEMONIC } from "../test/fixtures";
import { GENESIS } from "./network";
import { CHECKPOINT, parseHeader, syncChain, type ChainResult } from "./spv";
import { WalletService, tokenScriptHashesFor, type HistoryItem } from "./walletService";

vi.mock("./spv", async (original) => ({
  ...(await original<typeof import("./spv")>()),
  syncChain: vi.fn(),
}));

const RADIANT4PEOPLE = "wss://electrumx2.radiant4people.com:50022";
const RADIANTCORE = "wss://electrumx.radiantcore.org:443";
const TIP_REQUEST = { method: "blockchain.headers.subscribe", params: [] };

const { txid: TXID, merkle, pos } = chain.proof;
const T = CHECKPOINT.height + 5;
const PASSED: ChainResult = {
  ok: true,
  tip: T,
  tipHash: "ab".repeat(32),
  checked: 5,
  reason: "",
  merkleRoots: new Map([[T, parseHeader(chain.headers[1], T).merkleRoot]]),
};

/** Every stand-in socket opened, in order: to another operator, unless a test puts the wallet's own server on them. */
let peers: Peer[];

/** A stand-in socket: the test opens it, answers on it or fails it. */
class Peer {
  readyState = 0;
  closed = false;
  sent: { id: number; method: string; params: unknown[] }[] = [];
  private listeners: Record<string, ((ev: unknown) => void)[]> = {};

  constructor(readonly url: string) {
    peers.push(this);
  }
  addEventListener(type: string, listener: (ev: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  private emit(type: string, ev: unknown = {}) {
    for (const listener of this.listeners[type] ?? []) listener(ev);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  /** As a browser's socket does, one closed while connecting reports an error first. */
  close() {
    if (this.closed) return;
    this.closed = true;
    const connecting = this.readyState === 0;
    this.readyState = 3;
    queueMicrotask(() => {
      if (connecting) this.emit("error");
      this.emit("close");
    });
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  answer(result: unknown) {
    const { id } = this.sent[this.sent.length - 1];
    this.emit("message", { data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
  }
  fail() {
    this.readyState = 3;
    this.emit("error");
    this.emit("close");
  }
  /** The server starts closing it: `closeArrives()` ends that. */
  startClosing() {
    this.readyState = 2;
  }
  closeArrives() {
    this.readyState = 3;
    this.emit("close");
  }
}

/** Let everything that is due now happen, without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

const messages = (peer: Peer) => peer.sent.map(({ method, params }) => ({ method, params }));

/** A mainnet wallet whose own server is a quiet stand-in that also gives the fixture's proof. */
function makeService() {
  const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 512 });
  const svc = new WalletService(hd, 0, "mainnet", "wss://rxdexplorer.com", Peer as never);
  vi.spyOn(svc.client, "connect").mockResolvedValue();
  const request = vi.spyOn(svc.client, "request").mockImplementation(async (method: string) => {
    if (method === "server.features") return { genesis_hash: GENESIS.mainnet };
    if (method === "blockchain.transaction.get_merkle") return { merkle, pos };
    throw new Error("not served");
  });
  vi.spyOn(svc.client, "getBalance").mockResolvedValue({ confirmed: 0n, unconfirmed: 0n });
  vi.spyOn(svc.client, "listUnspent").mockResolvedValue([]);
  vi.spyOn(svc.client, "getHistory").mockResolvedValue([]);
  return { svc, request };
}

/** Run a check that the first operator answers with `result`, on a new or a kept connection. */
async function checkAnswered(svc: WalletService, result: unknown, fresh = true): Promise<ChainResult> {
  const check = svc.checkChain(fresh);
  await settle();
  const peer = peers[peers.length - 1];
  if (peer.readyState === 0) peer.open();
  await settle();
  peer.answer(result);
  return check;
}

const row = (txid: string, height: number, bound = true): HistoryItem => ({
  txid,
  height,
  time: 0,
  direction: "received",
  net: 1n,
  counterparty: null,
  bound,
});

beforeEach(() => {
  peers = [];
  vi.useFakeTimers();
  vi.mocked(syncChain).mockReset().mockResolvedValue(PASSED);
  // If the injected socket were ever ignored, the test must fail, not go online.
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor() {
        throw new Error("used the real WebSocket");
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("checking the chain", () => {
  it("is verified when the chain passes and another operator's tip is within 2 blocks", async () => {
    const { svc } = makeService();
    expect(await checkAnswered(svc, { height: T + 2 })).toEqual(PASSED);
    expect(syncChain).toHaveBeenCalledWith(svc.client);
  });

  it("is not verified when no other operator answers", async () => {
    const { svc } = makeService();
    const check = svc.checkChain(true);
    await settle();
    peers[0].fail();
    await settle();
    peers[1].fail();
    expect(await check).toMatchObject({
      ok: false,
      reason: "no independent server could confirm the chain tip",
    });
    expect(peers).toHaveLength(2);
  });

  it("is not verified when the tips are more than 2 blocks apart, and says both block numbers", async () => {
    const { svc } = makeService();
    expect(await checkAnswered(svc, { height: T + 3 })).toMatchObject({
      ok: false,
      reason: `the checked chain ends at block ${T}, but an independent server is at ${T + 3}`,
    });
  });

  it("says the server did not answer the check, never the server's own words", async () => {
    const { svc } = makeService();
    vi.mocked(syncChain).mockRejectedValue(new Error("<b>server text</b>"));
    expect(await checkAnswered(svc, { height: T })).toEqual({
      ok: false,
      tip: 0,
      tipHash: "",
      checked: 0,
      reason: "the server did not answer the check",
      merkleRoots: new Map(),
    });
  });

  it("scans while a check waits for the other operator", async () => {
    const { svc } = makeService();
    const check = svc.checkChain(true);
    await settle();
    expect(peers).toHaveLength(1);
    await expect(svc.scan()).resolves.toMatchObject({ confirmed: 0n });
    expect(peers[0].readyState).toBe(0); // still waiting
    svc.dispose();
    await check;
  });
});

describe("asking another operator for the tip", () => {
  it("asks radiant4people first, and radiantcore only when that does not answer", async () => {
    const { svc } = makeService();
    const check = svc.checkChain(true);
    await settle();
    expect(peers.map((p) => p.url)).toEqual([RADIANT4PEOPLE]);
    peers[0].fail();
    await settle();
    expect(peers.map((p) => p.url)).toEqual([RADIANT4PEOPLE, RADIANTCORE]);
    peers[1].open();
    await settle();
    peers[1].answer({ height: T });
    expect((await check).ok).toBe(true);
  });

  it("gives a server five seconds to connect and five to answer", async () => {
    const { svc } = makeService();
    const done = vi.fn();
    void svc.checkChain(true).then(done);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(peers).toHaveLength(1);
    expect(peers[0].closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(peers[0].closed).toBe(true);
    expect(peers).toHaveLength(2);

    peers[1].open();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(peers[1].closed).toBe(false);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(peers[1].closed).toBe(true);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it.each([[null], [{}], [{ height: 0 }], [{ height: "x" }]])(
    "takes the next operator after an answer without a usable height: %j",
    async (unusable) => {
      const { svc } = makeService();
      const check = svc.checkChain(true);
      await settle();
      peers[0].open();
      await settle();
      peers[0].answer(unusable);
      await settle();
      expect(peers[0].closed).toBe(true);
      expect(peers[1].url).toBe(RADIANTCORE);
      peers[1].open();
      await settle();
      peers[1].answer({ height: T });
      expect((await check).ok).toBe(true);
    },
  );

  it("sends the other operator nothing but the request for the chain tip", async () => {
    const { svc, request } = makeService();
    const result = await checkAnswered(svc, { height: T });
    await svc.proveRows([row(TXID, T)], result);
    await vi.advanceTimersByTimeAsync(600_000); // no keep-alive either
    expect(peers.map(messages)).toEqual([[TIP_REQUEST]]);
    expect(request).toHaveBeenCalledWith("blockchain.transaction.get_merkle", TXID, T);
  });

  it("keeps the connection to the other operator for the next check, and opens a new one after one that did not answer", async () => {
    const { svc } = makeService();
    await checkAnswered(svc, { height: T });
    expect((await checkAnswered(svc, { height: T })).ok).toBe(true);
    expect(peers).toHaveLength(1);
    expect(messages(peers[0])).toEqual([TIP_REQUEST, TIP_REQUEST]);

    // The third time it does not answer, and the next operator refuses.
    const check = svc.checkChain(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(peers[0].closed).toBe(true);
    peers[1].fail();
    expect((await check).ok).toBe(false);

    expect((await checkAnswered(svc, { height: T })).ok).toBe(true);
    expect(peers.map((p) => p.url)).toEqual([RADIANT4PEOPLE, RADIANTCORE, RADIANT4PEOPLE]);
  });
});

describe("the second connection and the lock", () => {
  it("closes a connection that is still connecting when the wallet locks, and opens no other", async () => {
    const { svc } = makeService();
    const check = svc.checkChain(true);
    await settle();
    svc.dispose();
    expect(peers[0].closed).toBe(true);
    peers[0].open();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(peers).toHaveLength(1);
    expect(peers[0].sent).toEqual([]);
    expect((await check).ok).toBe(false);
  });

  it("closes a connection whose socket was not made yet when the wallet locked", async () => {
    const { svc } = makeService();
    const check = svc.checkChain(true);
    svc.dispose(); // in the same turn: the SDK makes the socket a moment later
    await settle();
    expect(peers.filter((p) => !p.closed)).toEqual([]);
    expect(peers.flatMap(messages)).toEqual([]);
    expect((await check).ok).toBe(false);
  });

  it("asks no other operator when the wallet locks while it waits for an answer", async () => {
    const { svc } = makeService();
    const check = svc.checkChain(true);
    await settle();
    peers[0].open();
    await settle();
    expect(messages(peers[0])).toEqual([TIP_REQUEST]);
    svc.dispose();
    expect((await check).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(peers).toHaveLength(1);
    expect(peers[0].closed).toBe(true);
  });

  it("closes the second connection on dispose, and it never comes back", async () => {
    const { svc } = makeService();
    expect((await checkAnswered(svc, { height: T })).ok).toBe(true);
    expect(peers[0].closed).toBe(false);
    svc.dispose();
    expect(peers[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await svc.checkChain(true);
    expect(peers).toHaveLength(1);
  });
});

describe("a kept connection that is not open", () => {
  it("leaves no connection open after the lock when the server was closing the kept one", async () => {
    const { svc } = makeService();
    await checkAnswered(svc, { height: T });
    peers[0].startClosing();
    const check = svc.checkChain(true);
    await settle();
    peers[0].closeArrives();
    peers[1].open();
    await settle();
    expect(peers).toHaveLength(2); // the new connection is the one that is used
    expect(messages(peers[1])).toEqual([TIP_REQUEST]);
    svc.dispose();
    expect(peers.slice(1).filter((p) => !p.closed)).toEqual([]);
    expect((await check).ok).toBe(false);
  });

  it("gives each of two checks that overlap its answer, and the lock closes what they opened", async () => {
    const { svc } = makeService();
    const first = svc.checkChain(true);
    await settle();
    const second = svc.checkChain(true); // the first is still connecting
    await settle();
    expect(peers[0].closed).toBe(true);
    const open = peers.filter((p) => !p.closed);
    expect(open.map((p) => p.url).sort()).toEqual([RADIANTCORE, RADIANT4PEOPLE].sort());
    for (const peer of open) peer.open();
    await settle();
    for (const peer of open) peer.answer({ height: T });
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect(peers[0].sent).toEqual([]);
    svc.dispose();
    expect(peers.filter((p) => !p.closed)).toEqual([]);
  });
});

describe("a check that a row started", () => {
  it("asks no second operator for a check a row started within six minutes of the last answer", async () => {
    const { svc } = makeService();
    await checkAnswered(svc, { height: T + 1 });
    // Five and a half minutes old: past the five minutes in which a new block starts no check of its own.
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
    const check = svc.checkChain(false);
    await settle();
    expect(peers.map(messages)).toEqual([[TIP_REQUEST]]);
    expect(await check).toEqual(PASSED);
    // Six minutes old, to the millisecond: still the answer of the time it came, not of its last use.
    await vi.advanceTimersByTimeAsync(30_000);
    const atSix = svc.checkChain(false);
    await settle();
    expect(peers.map(messages)).toEqual([[TIP_REQUEST]]);
    expect(await atSix).toEqual(PASSED);
    expect(syncChain).toHaveBeenCalledTimes(3);
  });

  it("asks again when the kept answer is older than six minutes, or would fail the check", async () => {
    const { svc } = makeService();
    await checkAnswered(svc, { height: T });
    await vi.advanceTimersByTimeAsync(6 * 60_000 + 1);
    expect((await checkAnswered(svc, { height: T }, false)).ok).toBe(true);
    expect(messages(peers[0])).toEqual([TIP_REQUEST, TIP_REQUEST]);

    // The chain is now three blocks past the answer just kept: only a new one can pass it.
    vi.mocked(syncChain).mockResolvedValue({ ...PASSED, tip: T + 3 });
    expect((await checkAnswered(svc, { height: T + 3 }, false)).ok).toBe(true);
    expect(messages(peers[0])).toEqual([TIP_REQUEST, TIP_REQUEST, TIP_REQUEST]);
    expect(peers).toHaveLength(1);
  });

  it("asks again when the clock was set back since the last answer", async () => {
    const { svc } = makeService();
    await checkAnswered(svc, { height: T });
    vi.setSystemTime(Date.now() - 60_000);
    expect((await checkAnswered(svc, { height: T }, false)).ok).toBe(true);
    expect(messages(peers[0])).toEqual([TIP_REQUEST, TIP_REQUEST]);
  });

  it("asks afresh for any other check, however new the kept answer is", async () => {
    const { svc } = makeService();
    await checkAnswered(svc, { height: T });
    expect((await checkAnswered(svc, { height: T + 3 })).ok).toBe(false);
    expect(messages(peers[0])).toEqual([TIP_REQUEST, TIP_REQUEST]);
  });

  it("asks no second operator for a row's check when the header walk itself failed", async () => {
    const { svc } = makeService();
    const failed: ChainResult = {
      ...PASSED,
      ok: false,
      reason: `header ${T} does not meet its own proof-of-work target`,
      merkleRoots: new Map(),
    };
    // With no answer kept.
    vi.mocked(syncChain).mockResolvedValue(failed);
    const first = svc.checkChain(false);
    await settle();
    expect(peers).toEqual([]);
    expect(await first).toEqual(failed);

    // With a new one kept: no answer could make that chain pass.
    vi.mocked(syncChain).mockResolvedValue(PASSED);
    await checkAnswered(svc, { height: T });
    vi.mocked(syncChain).mockResolvedValue(failed);
    const second = svc.checkChain(false);
    await settle();
    expect(peers.map(messages)).toEqual([[TIP_REQUEST]]);
    expect(await second).toEqual(failed);

    // Nor when the server did not answer the walk at all.
    vi.mocked(syncChain).mockRejectedValue(new Error("<b>server text</b>"));
    expect(await svc.checkChain(false)).toMatchObject({ ok: false, reason: "the server did not answer the check" });
    expect(peers.map(messages)).toEqual([[TIP_REQUEST]]);
  });

  it("keeps an answer the chain did not pass with, and forgets every answer on dispose", async () => {
    const { svc } = makeService();
    // Three blocks ahead of the chain: that check fails, and the chain then catches up.
    expect((await checkAnswered(svc, { height: T + 3 })).ok).toBe(false);
    vi.mocked(syncChain).mockResolvedValue({ ...PASSED, tip: T + 2 });
    const check = svc.checkChain(false);
    await settle();
    expect(peers.map(messages)).toEqual([[TIP_REQUEST]]);
    expect((await check).ok).toBe(true);

    svc.dispose();
    expect(await svc.checkChain(false)).toMatchObject({
      ok: false,
      reason: "no independent server could confirm the chain tip",
    });
  });
});

describe("proving rows", () => {
  it("proves the newest rows and gives each its result", async () => {
    const { svc, request } = makeService();
    const other = "cd".repeat(32); // the server's branch does not lead from this one to the root
    const more = Array.from({ length: 7 }, (_, i) => row(`${i}`.repeat(64), T));
    const proofs = await svc.proveRows([row(TXID, T), row(other, T), ...more], PASSED);
    expect(proofs.get(TXID)).toEqual({ verified: true, reason: "", height: T });
    expect(proofs.get(other)).toMatchObject({ verified: false, height: T });
    expect([...proofs.keys()]).toEqual([TXID, other, ...more.slice(0, 6).map((r) => r.txid)]);
    expect(request).toHaveBeenCalledTimes(8);
  });

  it("asks for no proof of a row that is not bound, is pending or is below the pinned block, nor of any row when the chain did not pass", async () => {
    const { svc, request } = makeService();
    const rows = [row(TXID, T, false), row(TXID, 0), row(TXID, CHECKPOINT.height - 1)];
    expect(await svc.proveRows(rows, PASSED)).toEqual(new Map());
    expect(await svc.proveRows([row(TXID, T)], { ...PASSED, ok: false })).toEqual(new Map());
    expect(request).not.toHaveBeenCalled();
  });

  it("asks for no proof of a row above the checked tip", async () => {
    const { svc, request } = makeService();
    const eight = Array.from({ length: 8 }, (_, i) => row(`${i}`.repeat(64), T));
    const proofs = await svc.proveRows([row(TXID, T + 1), ...eight], PASSED);
    // Not checked is not failed: it has no result. It is still one of the newest 8,
    // so the ninth row does not take its place.
    expect([...proofs.keys()]).toEqual(eight.slice(0, 7).map((r) => r.txid));
    expect(request).toHaveBeenCalledTimes(7);
  });
});

describe("word of new blocks", () => {
  it("tells of a new block, and asks for new blocks again after a reconnect", async () => {
    const { svc, request } = makeService();
    vi.mocked(svc.client.connect).mockRestore();
    let sockets = 0;
    vi.spyOn(svc.client as any, "openSocket").mockImplementation(async function (this: any) {
      sockets++;
      this.ws = { readyState: 1, send: vi.fn(), close: vi.fn() };
    });
    const asked = () => request.mock.calls.filter(([m]) => m === "blockchain.headers.subscribe");
    const notify = () =>
      (svc.client as any).onMessage(
        JSON.stringify({ jsonrpc: "2.0", method: "blockchain.headers.subscribe", params: [{ height: T }] }),
      );
    const onBlock = vi.fn();
    await svc.connect();
    await svc.watchBlocks(onBlock); // the stand-in refuses the request: swallowed
    expect(asked()).toEqual([["blockchain.headers.subscribe"]]);
    notify();
    expect(onBlock).toHaveBeenCalledTimes(1);

    (svc.client as any).onClose(); // the socket drops; the SDK reconnects after a back-off
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sockets).toBe(2);
    expect(asked()).toHaveLength(2);
    notify();
    expect(onBlock).toHaveBeenCalledTimes(2);

    svc.dispose();
    notify();
    expect(onBlock).toHaveBeenCalledTimes(2);
  });

  it("asks for new blocks, and subscribes its addresses, when a connection that failed at first comes up", async () => {
    const { svc, request } = makeService();
    vi.mocked(svc.client.connect).mockRestore();
    request.mockRestore(); // the wallet's own connection is the real client, on stand-in sockets
    const onChange = vi.fn();
    const onBlock = vi.fn();

    // Offline: the unlock's connection fails, and so does everything it then asks for.
    const connecting = expect(svc.connect()).rejects.toThrow("WebSocket error");
    await settle();
    peers[0].fail();
    await connecting;
    const asking = Promise.all([svc.subscribe(onChange), svc.watchBlocks(onBlock)]);
    await settle();
    peers[1].fail();
    await asking;
    expect(peers.flatMap(messages)).toEqual([]);

    // Online: the SDK tries again after a back-off, and this time the socket opens.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(peers).toHaveLength(3);
    peers[2].open();
    await settle();
    const sent = (method: string) => messages(peers[2]).filter((m) => m.method === method);
    expect(sent("blockchain.headers.subscribe")).toEqual([TIP_REQUEST]);
    expect(sent("blockchain.scripthash.subscribe").map((m) => m.params[0]).sort()).toEqual(
      svc.addresses
        .flatMap(({ address }) => [
          scriptHash(p2pkhScript(address)),
          ...tokenScriptHashesFor(address).map((t) => t.hash),
        ])
        .sort(),
    );
    expect(peers[2].sent).toHaveLength(7);

    // What the server said while the wallet was away is read, and word of blocks arrives.
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    (svc.client as any).onMessage(
      JSON.stringify({ jsonrpc: "2.0", method: "blockchain.headers.subscribe", params: [{ height: T }] }),
    );
    expect(onBlock).toHaveBeenCalledTimes(1);
    svc.dispose();
  });
});
