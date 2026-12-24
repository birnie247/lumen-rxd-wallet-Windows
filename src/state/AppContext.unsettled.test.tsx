// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";

type AnyFn = Mock<(...args: any[]) => any>;
const RIGHT = "the right password";
const disk = vi.hoisted(() => new Map<string, unknown>());
const svc = vi.hoisted(() => ({
  paymentKnown: null as unknown as AnyFn,
  buildPayment: null as unknown as AnyFn,
  broadcastPayment: null as unknown as AnyFn,
}));

/** The app's Rust storage commands, over an in-memory "disk". */
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { key: string; value?: unknown }) => {
    if (cmd === "storage_get") return disk.has(args.key) ? disk.get(args.key) : null;
    if (cmd === "storage_set") return void disk.set(args.key, args.value);
    if (cmd === "storage_delete") return void disk.delete(args.key);
    throw new Error(`unexpected command ${cmd}`);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/crypto", () => ({
  decryptPayload: async (_blob: unknown, password: string) => {
    if (password !== RIGHT) throw new Error("Incorrect password");
    return { mnemonic: TEST_MNEMONIC, coinType: 512 };
  },
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    paymentKnown = (txid: string) => svc.paymentKnown(txid);
    buildPayment = (...a: unknown[]) => svc.buildPayment(...a);
    broadcastPayment = (p: unknown) => svc.broadcastPayment(p);
    onConnection() {}
    async connect() {}
    async scan() {
      return { confirmed: 0n, unconfirmed: 0n, utxos: [], history: [], tokens: [], perAddress: {}, listed: [], listedTokens: [], walletAddresses: [] };
    }
    async probeForUsedAddresses() {
      return null;
    }
    async subscribe() {}
    dispose() {}
    checkChain = () => new Promise(() => {});
    async proveRows() {
      return new Map();
    }
    async watchBlocks() {}
    maxSendable() {
      return 0n;
    }
    get currentAddress() {
      return { address: "1x", path: "m", index: 0, wif: "secret" };
    }
    get addresses() {
      return [];
    }
  },
}));

import { AppProvider, useApp } from "./AppContext";

const PLAN = { hex: "00", txid: "ab".repeat(32), to: "1y", amount: 1n, fee: 1n, change: 0n, outputs: [], coin: `${"c0".repeat(32)}:0` };

beforeEach(() => {
  disk.clear();
  disk.set("vault", { v: 1 });
  svc.paymentKnown = vi.fn();
  svc.buildPayment = vi.fn(() => PLAN);
  svc.broadcastPayment = vi.fn(async () => {
    throw new Error("Request timed out: blockchain.transaction.broadcast");
  });
});
afterEach(cleanup);

async function unlocked() {
  const api: { current: ReturnType<typeof useApp> | null } = { current: null };
  function Probe() {
    api.current = useApp();
    return null;
  }
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(api.current?.phase).toBe("unlock"));
  await act(async () => {
    await api.current!.unlock(RIGHT);
  });
  return api as { current: ReturnType<typeof useApp> };
}

async function failedBroadcast(api: { current: ReturnType<typeof useApp> }) {
  await act(async () => {
    const plan = await api.current.prepareSend("1y", 1n);
    await api.current.broadcastPayment(plan, RIGHT).catch(() => undefined);
  });
}

describe("a payment whose broadcast failed", () => {
  it("is still checked after a lock and unlock, and refuses a second payment if it went out", async () => {
    const api = await unlocked();
    await failedBroadcast(api);
    act(() => api.current.lock());
    await act(async () => {
      await api.current.unlock(RIGHT);
    });
    svc.paymentKnown.mockResolvedValue(true);
    svc.buildPayment.mockClear();
    let message = "";
    await act(async () => {
      await api.current.prepareSend("1y", 1n).catch((e: Error) => (message = e.message));
    });
    expect(svc.paymentKnown).toHaveBeenCalledWith(PLAN.txid);
    expect(message).toMatch(/went out after all/);
    expect(svc.buildPayment).not.toHaveBeenCalled();
  });

  it("is still checked after the app is closed and opened again", async () => {
    let api = await unlocked();
    await failedBroadcast(api);
    cleanup();
    api = await unlocked();
    svc.paymentKnown.mockResolvedValue(false);
    await act(async () => {
      await api.current.prepareSend("1y", 1n);
    });
    expect(svc.paymentKnown).toHaveBeenCalledWith(PLAN.txid);
    expect(disk.has("unsettledPayment")).toBe(false); // the server never saw it: cleared
  });

  it("stays unsettled, and blocks new payments, while the server cannot say", async () => {
    const api = await unlocked();
    await failedBroadcast(api);
    svc.paymentKnown.mockRejectedValue(new Error("Request timed out"));
    let message = "";
    await act(async () => {
      await api.current.prepareSend("1y", 1n).catch((e: Error) => (message = e.message));
    });
    expect(message).toMatch(/timed out/);
    expect(disk.get("unsettledPayment")).toBe(PLAN.txid);
  });

  it("does not expose signing keys through the app state", async () => {
    const api = await unlocked();
    expect(api.current.currentAddress).not.toHaveProperty("wif");
  });
});
