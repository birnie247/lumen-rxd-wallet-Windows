import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HDWallet, type ElectrumClient } from "@radiant-core/sdk";
import { detectCoinType, detectCoinTypeWith } from "./coinTypes";
import { GENESIS } from "./network";
import { NO_SERVER_MESSAGE } from "./servers";
import { TEST_MNEMONIC } from "../test/fixtures";

const coin0 = new Set(
  [0, 1].flatMap((change) =>
    HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 0 })
      .deriveRange(0, 20, change)
      .map((k) => k.address),
  ),
);

function fakeClient(
  history: (address: string) => Promise<unknown[]>,
  genesis: string = GENESIS.mainnet,
): ElectrumClient {
  return {
    request: vi.fn(async (method: string) => {
      if (method === "server.features") return { genesis_hash: genesis };
      throw new Error("not served");
    }),
    getHistory: vi.fn(history),
  } as unknown as ElectrumClient;
}

describe("coin-type detection", () => {
  it("picks the coin type that has activity", async () => {
    const client = fakeClient(async (a) => (coin0.has(a) ? [{ tx_hash: "aa", height: 1 }] : []));
    await expect(detectCoinTypeWith(client, TEST_MNEMONIC, "mainnet")).resolves.toMatchObject({
      coinType: 0,
      found: true,
    });
  });

  it("fails when lookups fail, instead of reading them as 'no activity'", async () => {
    const client = fakeClient(async (a) => {
      if (coin0.has(a)) throw new Error("Request timed out");
      return [];
    });
    await expect(detectCoinTypeWith(client, TEST_MNEMONIC, "mainnet")).rejects.toThrow(/timed out/);
  });

  it("says when nothing was found", async () => {
    const client = fakeClient(async () => []);
    await expect(detectCoinTypeWith(client, TEST_MNEMONIC, "mainnet")).resolves.toMatchObject({
      coinType: 512,
      found: false,
    });
  });

  it("refuses a server on another chain", async () => {
    const client = fakeClient(async () => [], GENESIS.testnet);
    await expect(detectCoinTypeWith(client, TEST_MNEMONIC, "mainnet")).rejects.toThrow(/testnet/);
  });
});

describe("the server detection asks", () => {
  const opened: string[] = [];
  beforeEach(() => {
    opened.length = 0;
    // Records each address; its sockets never open.
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor(url: string) {
          opened.push(url);
        }
        addEventListener(type: string, listener: (ev: unknown) => void) {
          if (type === "error") queueMicrotask(() => listener({}));
        }
        close() {}
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is the endpoint it was given", async () => {
    await expect(detectCoinType(TEST_MNEMONIC, "mainnet", "wss://rxdexplorer.com")).rejects.toThrow(/WebSocket error/);
    expect(opened).toEqual(["wss://rxdexplorer.com"]);
  });

  it("refuses to detect on a network with no server", async () => {
    await expect(detectCoinType(TEST_MNEMONIC, "testnet", "")).rejects.toThrow(NO_SERVER_MESSAGE);
    expect(opened).toEqual([]);
  });
});
