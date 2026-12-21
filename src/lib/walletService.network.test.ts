import { afterEach, describe, expect, it, vi } from "vitest";
import { HDWallet } from "@radiant-core/sdk";
import { WalletService } from "./walletService";
import { GENESIS } from "./network";
import { TEST_MNEMONIC } from "../test/fixtures";

afterEach(() => vi.restoreAllMocks());

function wallet(network: "mainnet" | "testnet") {
  const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network, coinType: 512 });
  return new WalletService(hd, 0, network, network === "testnet" ? "wss://t.example" : undefined);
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
});
