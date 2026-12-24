import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HDWallet } from "@radiant-core/sdk";
import { WalletService } from "./walletService";
import { GENESIS } from "./network";
import { NO_SERVER_MESSAGE } from "./servers";
import { TEST_MNEMONIC } from "../test/fixtures";

afterEach(() => vi.restoreAllMocks());

function wallet(network: "mainnet" | "testnet") {
  const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network, coinType: 512 });
  return new WalletService(hd, 0, network, network === "testnet" ? "wss://t.example" : "wss://m.example");
}

/** A server that says it serves `genesis` (or says nothing) and has no activity. */
function serverOn(svc: WalletService, genesis: string | undefined) {
  vi.spyOn(svc.client, "connect").mockResolvedValue();
  vi.spyOn(svc.client, "request").mockImplementation(async (method: string) => {
    if (method === "server.features") return genesis ? { genesis_hash: genesis } : {};
    throw new Error("not served");
  });
  const balance = vi
    .spyOn(svc.client, "getBalance")
    .mockResolvedValue({ confirmed: 0n, unconfirmed: 0n });
  vi.spyOn(svc.client, "listUnspent").mockResolvedValue([]);
  const history = vi.spyOn(svc.client, "getHistory").mockResolvedValue([]);
  return { balance, history };
}

describe("the server must be on the wallet's chain", () => {
  it("testnet mode refuses a mainnet server before reading any balance", async () => {
    const svc = wallet("testnet");
    const { balance, history } = serverOn(svc, GENESIS.mainnet);
    await expect(svc.scan()).rejects.toThrow(/mainnet/);
    expect(balance).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  });

  it("mainnet mode refuses a testnet server", async () => {
    const svc = wallet("mainnet");
    serverOn(svc, GENESIS.testnet);
    await expect(svc.scan()).rejects.toThrow(/different chain|testnet/);
  });

  it("refuses a server that does not say which chain it serves", async () => {
    const svc = wallet("mainnet");
    serverOn(svc, undefined);
    await expect(svc.scan()).rejects.toThrow(/which chain/);
  });

  it("scans normally on a server of the selected chain", async () => {
    const svc = wallet("mainnet");
    const { balance } = serverOn(svc, GENESIS.mainnet);
    await expect(svc.scan()).resolves.toMatchObject({ confirmed: 0n });
    expect(balance).toHaveBeenCalled();
  });

  it("checks again after the client reconnects", async () => {
    const svc = wallet("mainnet");
    serverOn(svc, GENESIS.mainnet);
    await svc.scan();
    const request = svc.client.request as unknown as ReturnType<typeof vi.fn>;
    const asked = () => request.mock.calls.filter(([m]) => m === "server.features").length;
    expect(asked()).toBe(1);
    await svc.scan();
    expect(asked()).toBe(1); // same socket: not asked again
    svc.client.onReconnect?.();
    await svc.scan();
    expect(asked()).toBe(2);
  });

  it("reports the chain the server showed, and asks again after a reconnect", async () => {
    const svc = wallet("mainnet");
    serverOn(svc, GENESIS.mainnet);
    const request = svc.client.request as unknown as ReturnType<typeof vi.fn>;
    const asked = () => request.mock.calls.filter(([m]) => m === "server.features").length;
    await expect(svc.provenChain()).resolves.toBe("mainnet");
    await expect(svc.provenChain()).resolves.toBe("mainnet");
    expect(asked()).toBe(1);
    svc.client.onReconnect?.();
    await expect(svc.provenChain()).resolves.toBe("mainnet");
    expect(asked()).toBe(2);
  });

  it.each(["testnet", "regtest"] as const)("tells a testnet wallet its server is on %s", async (chain) => {
    const svc = wallet("testnet");
    serverOn(svc, GENESIS[chain]);
    await expect(svc.provenChain()).resolves.toBe(chain);
  });
});

describe("the wallet's identity", () => {
  it("gives the first receive address as the wallet's identity", () => {
    const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 512 });
    const svc = new WalletService(hd, 3, "mainnet", "wss://m.example");
    expect(svc.firstAddress).toBe(hd.deriveKey(0).address);
    svc.advanceAddress();
    expect(svc.firstAddress).toBe(hd.deriveKey(0).address);
  });
});

/** A socket constructor that records each address, and whose sockets never open. */
function recordingSocket() {
  const opened: string[] = [];
  class Socket {
    constructor(url: string) {
      opened.push(url);
    }
    addEventListener(type: string, listener: (ev: unknown) => void) {
      if (type === "error") queueMicrotask(() => listener({}));
    }
    close() {}
  }
  return { opened, ctor: Socket as never };
}

describe("the server the wallet connects to", () => {
  // If the injected socket were ever ignored, the test must fail, not go online.
  beforeEach(() => {
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor() {
          throw new Error("used the real WebSocket");
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens its socket to the endpoint it was given", async () => {
    const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 512 });
    const { opened, ctor } = recordingSocket();
    const svc = new WalletService(hd, 0, "mainnet", "wss://rxdexplorer.com", ctor);
    await expect(svc.scan()).rejects.toThrow(/WebSocket error/);
    expect(opened).toEqual(["wss://rxdexplorer.com"]);
  });

  it("never opens a socket when it was given no endpoint", async () => {
    const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "testnet", coinType: 512 });
    const { opened, ctor } = recordingSocket();
    const svc = new WalletService(hd, 0, "testnet", "", ctor);
    await expect(svc.scan()).rejects.toThrow(NO_SERVER_MESSAGE);
    expect(opened).toEqual([]);
  });
});
