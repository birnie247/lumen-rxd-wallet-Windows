import { afterEach, describe, expect, it, vi } from "vitest";
import { p2pkhScript, scriptHash } from "@radiant-core/sdk";
import { tokenScriptHashesFor, type WalletService } from "./walletService";
import { GENESIS } from "./network";
import { makeWallet, RXD, utxoFor } from "../test/fixtures";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** An honest, empty mainnet server; `overrides` replace single methods. */
function quietServer(svc: WalletService) {
  vi.spyOn(svc.client, "connect").mockResolvedValue();
  vi.spyOn(svc.client, "request").mockImplementation(async (method: string) => {
    if (method === "server.features") return { genesis_hash: GENESIS.mainnet };
    throw new Error("not served");
  });
  vi.spyOn(svc.client, "getBalance").mockResolvedValue({ confirmed: 0n, unconfirmed: 0n });
  vi.spyOn(svc.client, "listUnspent").mockResolvedValue([]);
  vi.spyOn(svc.client, "getHistory").mockResolvedValue([]);
  vi.spyOn(svc.client, "getTransaction").mockRejectedValue(new Error("not served"));
}

describe("a failed request is an error, not an empty wallet", () => {
  it("rejects the scan when a balance request fails", async () => {
    const svc = makeWallet();
    quietServer(svc);
    vi.spyOn(svc.client, "getBalance").mockRejectedValue(new Error("Request timed out"));
    await expect(svc.scan()).rejects.toThrow(/timed out/);
  });

  it("rejects the scan when an address's history cannot be read during discovery", async () => {
    const svc = makeWallet();
    quietServer(svc);
    vi.spyOn(svc.client, "getHistory").mockRejectedValue(new Error("Connection closed"));
    await expect(svc.scan()).rejects.toThrow(/Connection closed/);
  });

  it("fetches a transaction again after a failed fetch", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const address = svc.addresses[0].address;
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address ? [{ tx_hash: "aa".repeat(32), height: 5 }] : [],
    );
    const get = vi.spyOn(svc.client, "getTransaction").mockRejectedValue(new Error("timeout"));
    await svc.scan();
    await svc.scan();
    expect(get.mock.calls.filter(([t]) => t === "aa".repeat(32)).length).toBe(2);
  });
});

describe("addresses beyond the receive index", () => {
  it("counts the balance and outputs of a used address the scan discovers", async () => {
    // Change on external #25: the receive index is back at 0 after a restore.
    const svc = makeWallet(0);
    quietServer(svc);
    const far = svc.hd.deriveRange(25, 1, 0)[0];
    const utxo = utxoFor(far, 5n * RXD);
    const first = svc.addresses[0].address; // paid from earlier, now empty
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === far.address || key === first ? [{ tx_hash: utxo.txid, height: 9 }] : [],
    );
    vi.spyOn(svc.client, "getBalance").mockImplementation(async (key: string) =>
      key === far.address ? { confirmed: 5n * RXD, unconfirmed: 0n } : { confirmed: 0n, unconfirmed: 0n },
    );
    vi.spyOn(svc.client, "listUnspent").mockImplementation(async (key: string) =>
      key === far.address ? [{ ...utxo }] : [],
    );
    const scan = await svc.scan();
    expect(scan.confirmed).toBe(5n * RXD);
    expect(scan.utxos.map((u) => u.address)).toEqual([far.address]);
  });
});

describe("unconfirmed rows", () => {
  it("lists unconfirmed transactions first", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const address = svc.addresses[0].address;
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address
        ? [
            { tx_hash: "cc".repeat(32), height: 100 },
            { tx_hash: "dd".repeat(32), height: 0 },
          ]
        : [],
    );
    vi.spyOn(svc as any, "parseTx").mockResolvedValue({
      outputs: [{ satoshis: 5000, script: { toHex: () => p2pkhScript(address) } }],
      inputs: [],
    });
    vi.spyOn(svc as any, "resolveTime").mockImplementation(async (h: unknown) =>
      (h as number) > 0 ? 1_700_000_000 : undefined,
    );
    const scan = await svc.scan();
    expect(scan.history.map((h) => h.height)).toEqual([0, 100]);
  });

  it("treats the server's height -1 (unconfirmed parent) as unconfirmed", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const address = svc.addresses[0].address;
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address ? [{ tx_hash: "bb".repeat(32), height: -1 }] : [],
    );
    // Pretend the body is a payment to us so the row is kept.
    vi.spyOn(svc as any, "parseTx").mockResolvedValue({
      outputs: [{ satoshis: 5000, script: { toHex: () => p2pkhScript(address) } }],
      inputs: [],
    });
    const scan = await svc.scan();
    expect(scan.history.map((h) => h.height)).toEqual([0]);
  });
});

describe("the transactions the server listed", () => {
  it("lists every transaction the server named, also one it could not read", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const address = svc.addresses[0].address;
    // A payment to this wallet, which the server hands over, and one it only names.
    const readable = svc.buildPayment([utxoFor(svc.addresses[0], 10n * RXD)], address, RXD);
    const withheld = "aa".repeat(32);
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address
        ? [
            { tx_hash: readable.txid, height: 5 },
            { tx_hash: withheld, height: 6 },
          ]
        : [],
    );
    vi.spyOn(svc.client, "getTransaction").mockImplementation(async (txid: string) => {
      if (txid === readable.txid) return readable.hex;
      throw new Error("not served");
    });
    const scan = await svc.scan();
    expect(scan.history.map((h) => h.txid)).toEqual([readable.txid]);
    expect([...scan.listed].sort()).toEqual([readable.txid, withheld].sort());
  });

  it("lists more transactions than the history shows", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const address = svc.addresses[0].address;
    const ids = Array.from({ length: 201 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address ? ids.map((tx_hash, i) => ({ tx_hash, height: i + 1 })) : [],
    );
    // Pretend each body is a payment to us so its row is kept.
    vi.spyOn(svc as any, "parseTx").mockResolvedValue({
      outputs: [{ satoshis: 5000, script: { toHex: () => p2pkhScript(address) } }],
      inputs: [],
    });
    vi.spyOn(svc as any, "resolveTime").mockResolvedValue(1_700_000_000);
    const scan = await svc.scan();
    expect(scan.history).toHaveLength(200);
    expect([...scan.listed].sort()).toEqual(ids);
  });

  it("names the listed transactions that are in a block, also beyond the rows it describes", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const address = svc.addresses[0].address;
    // 201 transactions in blocks, and two that are in none yet (the second has an unconfirmed parent).
    const inBlocks = Array.from({ length: 201 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    const waiting = ["e0".repeat(32), "e1".repeat(32)];
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address
        ? [
            ...inBlocks.map((tx_hash, i) => ({ tx_hash, height: i + 1 })),
            { tx_hash: waiting[0], height: 0 },
            { tx_hash: waiting[1], height: -1 },
          ]
        : [],
    );
    // Pretend each body is a payment to us so its row is kept.
    const parseTx = vi.spyOn(svc as any, "parseTx").mockResolvedValue({
      outputs: [{ satoshis: 5000, script: { toHex: () => p2pkhScript(address) } }],
      inputs: [],
    });
    vi.spyOn(svc as any, "resolveTime").mockResolvedValue(1_700_000_000);
    const scan = await svc.scan();
    // The 200 rows are the two that wait and the 198 newest in blocks: three in blocks have no row.
    expect(scan.history).toHaveLength(200);
    expect(scan.history.filter((row) => row.height > 0)).toHaveLength(198);
    expect(scan.listed).toHaveLength(203);
    expect([...scan.listedConfirmed].sort()).toEqual(inBlocks);

    // Nor does it take a row at all: now no body can be read.
    parseTx.mockResolvedValue(null);
    const unread = await svc.scan();
    expect(unread.history).toEqual([]);
    expect([...unread.listedConfirmed].sort()).toEqual(inBlocks);
  });
});

describe("live updates", () => {
  function notify(svc: WalletService, hash: string) {
    (svc.client as any).onMessage(
      JSON.stringify({ jsonrpc: "2.0", method: "blockchain.scripthash.subscribe", params: [hash, "s"] }),
    );
  }

  it("rescans when any of the wallet's addresses changes, not only the last one subscribed", async () => {
    vi.useFakeTimers();
    const svc = makeWallet(2);
    vi.spyOn(svc.client, "request").mockResolvedValue(null);
    const onChange = vi.fn();
    await svc.subscribe(onChange);
    notify(svc, scriptHash(p2pkhScript(svc.addresses[0].address)));
    await vi.advanceTimersByTimeAsync(2500);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("also watches each address's token scripthashes", async () => {
    vi.useFakeTimers();
    const svc = makeWallet();
    const request = vi.spyOn(svc.client, "request").mockResolvedValue(null);
    const onChange = vi.fn();
    await svc.subscribe(onChange);
    const subscribed = request.mock.calls.map(([, sh]) => sh);
    for (const t of tokenScriptHashesFor(svc.addresses[0].address)) {
      expect(subscribed).toContain(t.hash);
    }
    notify(svc, tokenScriptHashesFor(svc.addresses[0].address)[1].hash);
    await vi.advanceTimersByTimeAsync(2500);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("subscribes again, and refreshes, when the client reconnects by itself", async () => {
    vi.useFakeTimers();
    const svc = makeWallet();
    let sockets = 0;
    vi.spyOn(svc.client as any, "openSocket").mockImplementation(async function (this: any) {
      sockets++;
      this.ws = { readyState: 1, send: vi.fn(), close: vi.fn() };
    });
    const request = vi.spyOn(svc.client, "request").mockResolvedValue(null);
    const onChange = vi.fn();
    await svc.connect();
    await svc.subscribe(onChange);
    const subscribed = request.mock.calls.length;
    expect(subscribed).toBeGreaterThan(0);

    (svc.client as any).onClose(); // the socket drops; the SDK reconnects after a back-off
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sockets).toBe(2);
    expect(request.mock.calls.length).toBe(2 * subscribed);
    expect(onChange).toHaveBeenCalled(); // payments missed while down are picked up
    svc.dispose();
  });
});

describe("after dispose (lock)", () => {
  it("never reopens the connection, whatever is still running", async () => {
    const svc = makeWallet();
    const open = vi.spyOn(svc.client as any, "openSocket").mockResolvedValue(undefined);
    svc.dispose();
    await expect(svc.client.request("server.version")).rejects.toThrow(/locked/i);
    await expect(svc.client.getBalance(svc.addresses[0].address)).rejects.toThrow(/locked/i);
    await expect(svc.scan()).rejects.toThrow(/locked/i);
    expect(open).not.toHaveBeenCalled();
  });
});
