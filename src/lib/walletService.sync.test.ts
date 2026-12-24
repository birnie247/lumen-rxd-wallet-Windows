import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTx, p2pkhScript, radiantjs, scriptHash, type DerivedKey } from "@radiant-core/sdk";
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

describe("what was read in full, and what the server listed", () => {
  /** A signed payment of 1 RXD to `to`, from output `vout` of transaction `txid`. */
  function pay(from: DerivedKey, to: string, txid: string, vout = 0) {
    return buildTx({
      address: from.address,
      wif: from.wif,
      inputs: [{ txid, vout, value: RXD + 2_000_000n, script: p2pkhScript(from.address) }],
      outputs: [{ script: p2pkhScript(to), value: RXD }],
      feeRate: 10_000n,
      addChange: false,
    });
  }

  /** The wallet's first address has `listed` in its history; `txs` are the bodies the server gives. */
  function serve(svc: WalletService, listed: string[], txs: Record<string, string>) {
    quietServer(svc);
    const address = svc.addresses[0].address;
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) =>
      key === address ? listed.map((tx_hash) => ({ tx_hash, height: 5 })) : [],
    );
    vi.spyOn(svc.client, "getTransaction").mockImplementation(async (txid: string) => {
      if (!txs[txid]) throw new Error("not served");
      return txs[txid];
    });
  }

  /** A payment to the wallet from someone else, and the transaction it spends from. */
  function incoming(vout = 0) {
    const svc = makeWallet();
    const payer = svc.hd.deriveRange(500, 1, 0)[0]; // far outside what the scan looks at
    const prev = pay(payer, payer.address, "ab".repeat(32));
    const tx = pay(payer, svc.addresses[0].address, prev.txid, vout);
    return { svc, prev, tx };
  }

  it("marks a row bound when every previous transaction was read", async () => {
    const { svc, prev, tx } = incoming();
    serve(svc, [tx.txid], { [tx.txid]: tx.hex, [prev.txid]: prev.hex });
    const scan = await svc.scan();
    expect(scan.history).toMatchObject([{ txid: tx.txid, direction: "received", net: RXD, bound: true }]);
  });

  it("marks a row not bound when a previous transaction cannot be read", async () => {
    const { svc, tx } = incoming();
    serve(svc, [tx.txid], { [tx.txid]: tx.hex });
    const scan = await svc.scan();
    expect(scan.history).toMatchObject([{ txid: tx.txid, direction: "received", net: RXD, bound: false }]);
  });

  it("marks a row not bound when a previous transaction's bytes do not hash to its ID", async () => {
    const { svc, prev, tx } = incoming();
    serve(svc, [tx.txid], { [tx.txid]: tx.hex, [prev.txid]: tx.hex });
    const scan = await svc.scan();
    expect(scan.history).toMatchObject([{ txid: tx.txid, bound: false }]);
  });

  it("marks a row not bound when a previous transaction has no output at the input's index", async () => {
    const { svc, prev, tx } = incoming(7);
    serve(svc, [tx.txid], { [tx.txid]: tx.hex, [prev.txid]: prev.hex });
    const scan = await svc.scan();
    expect(scan.history).toMatchObject([{ txid: tx.txid, bound: false }]);
  });

  it("marks a mined (coinbase) row bound: it has no previous transaction", async () => {
    const svc = makeWallet();
    const hex =
      "01000000" + "01" + "00".repeat(32) + "ffffffff" + "020101" + "ffffffff" +
      "01" + "00e1f50500000000" + "19" + p2pkhScript(svc.addresses[0].address) + "00000000";
    const txid: string = new radiantjs.Transaction(hex).id;
    serve(svc, [txid], { [txid]: hex });
    const scan = await svc.scan();
    expect(scan.history).toMatchObject([{ txid, net: RXD, bound: true }]);
  });

  it("lists every transaction the server named, also one it could not read", async () => {
    const { svc, prev, tx } = incoming();
    const unread = "cd".repeat(32);
    serve(svc, [tx.txid, unread], { [tx.txid]: tx.hex, [prev.txid]: prev.hex });
    const scan = await svc.scan();
    expect(scan.history.map((h) => h.txid)).toEqual([tx.txid]);
    expect(scan.listed).toEqual([tx.txid, unread]);
  });

  it("lists more transactions than it reads into rows", async () => {
    const svc = makeWallet();
    const ids = Array.from({ length: 201 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    serve(svc, ids, {});
    expect((await svc.scan()).listed).toEqual(ids);
  });

  it("asks the token indexes before the RXD histories", async () => {
    const svc = makeWallet();
    quietServer(svc);
    const addresses = new Set(svc.addresses.map((k) => k.address));
    const tokenHashes = new Set([...addresses].flatMap((a) => tokenScriptHashesFor(a).map((t) => t.hash)));
    const asked: string[] = [];
    vi.spyOn(svc.client, "listUnspent").mockImplementation(async (key: string) => {
      if (tokenHashes.has(key)) asked.push("token index");
      return [];
    });
    vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) => {
      if (addresses.has(key)) asked.push("history");
      return [];
    });
    await svc.scan();
    // Each address's history is asked for twice: by the address walk, then for the list itself.
    expect(asked).toEqual([
      ...Array(addresses.size).fill("history"),
      ...Array(tokenHashes.size).fill("token index"),
      ...Array(addresses.size).fill("history"),
    ]);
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
