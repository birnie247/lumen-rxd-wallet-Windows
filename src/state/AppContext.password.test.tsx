// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";

const RIGHT = "the right password";
const disk = vi.hoisted(() => new Map<string, unknown>());
const decrypt = vi.hoisted(() => ({ calls: 0, during: null as (() => void) | null }));
const svc = vi.hoisted(() => ({ broadcast: null as unknown as Mock<(...args: any[]) => any> }));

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
    decrypt.calls += 1;
    decrypt.during?.();
    if (password !== RIGHT) throw new Error("Incorrect password");
    return { mnemonic: TEST_MNEMONIC, coinType: 512 };
  },
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    buildPayment = () => PLAN;
    broadcastPayment = (plan: unknown) => svc.broadcast(plan);
    onConnection() {}
    async connect() {}
    async scan() {
      return {
        confirmed: 0n,
        unconfirmed: 0n,
        utxos: [],
        history: [],
        tokens: [],
        perAddress: {},
        listed: [],
        listedConfirmed: [],
        listedTokens: [],
        walletAddresses: [],
      };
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
    async provenChain() {
      return "mainnet";
    }
    get firstAddress() {
      return "1x";
    }
    get currentAddress() {
      return { address: "1x", path: "m", index: 0 };
    }
    get addresses() {
      return [];
    }
  },
}));

import { AppProvider, NotSentError, useApp } from "./AppContext";

const PLAN = { hex: "00", txid: "ab".repeat(32), to: "1y", amount: 1n, fee: 1n, change: 0n, outputs: [], coin: `${"c0".repeat(32)}:0` };

beforeEach(() => {
  disk.clear();
  disk.set("vault", { v: 1 });
  decrypt.calls = 0;
  decrypt.during = null;
  svc.broadcast = vi.fn(async () => PLAN.txid);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function mount() {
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
  return api as { current: ReturnType<typeof useApp> };
}

async function tryUnlock(api: { current: ReturnType<typeof useApp> }, password: string) {
  let error: unknown = null;
  await act(async () => {
    await api.current.unlock(password).catch((e) => (error = e));
  });
  return error instanceof Error ? error.message : null;
}

describe("wrong passwords", () => {
  it("gives three free tries, then makes the next one wait without checking it", async () => {
    const api = await mount();
    for (let i = 0; i < 3; i++) expect(await tryUnlock(api, "wrong")).toMatch(/Incorrect password/);
    expect(await tryUnlock(api, "wrong")).toMatch(/30 seconds/);
    const checked = decrypt.calls;
    expect(await tryUnlock(api, RIGHT)).toMatch(/Too many wrong passwords/);
    expect(decrypt.calls).toBe(checked);
  });

  it("keeps the wait when the app is closed and opened again", async () => {
    let api = await mount();
    for (let i = 0; i < 4; i++) await tryUnlock(api, "wrong");
    cleanup();
    api = await mount();
    expect(await tryUnlock(api, RIGHT)).toMatch(/Too many wrong passwords/);
    vi.setSystemTime(1_000_000 + 31_000);
    expect(await tryUnlock(api, RIGHT)).toBeNull();
    expect(api.current.phase).toBe("ready");
  });

  it("counts wrong passwords at Reveal phrase too, and the right one clears the count", async () => {
    const api = await mount();
    expect(await tryUnlock(api, RIGHT)).toBeNull();
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await api.current.revealMnemonic("wrong").catch(() => undefined);
      });
    }
    let message = "";
    await act(async () => {
      await api.current.revealMnemonic(RIGHT).catch((e: Error) => (message = e.message));
    });
    expect(message).toMatch(/Too many wrong passwords/);
    vi.setSystemTime(1_000_000 + 31_000);
    await act(async () => {
      expect(await api.current.revealMnemonic(RIGHT)).toBe(TEST_MNEMONIC);
    });
    expect(disk.has("passwordWait")).toBe(false);
  });
});

async function trySend(api: { current: ReturnType<typeof useApp> }, password: string) {
  let error: unknown = null;
  await act(async () => {
    const plan = await api.current.prepareSend("1y", 1n);
    await api.current.broadcastPayment(plan, password).catch((e) => (error = e));
  });
  return error;
}

describe("the password for a payment", () => {
  it("is checked before anything is sent: a wrong one leaves no trace of a payment", async () => {
    const api = await mount();
    await tryUnlock(api, RIGHT);
    const error = await trySend(api, "wrong");
    expect(svc.broadcast).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(NotSentError);
    expect(String(error)).toMatch(/Incorrect password/);
    expect(disk.has("unsettledPayment")).toBe(false);

    expect(await trySend(api, RIGHT)).toBeNull();
    expect(svc.broadcast).toHaveBeenCalledWith(PLAN);
  });

  it("counts towards the wait, and nothing is sent while the wait runs", async () => {
    const api = await mount();
    await tryUnlock(api, RIGHT);
    for (let i = 0; i < 4; i++) await trySend(api, "wrong");
    expect(String(await trySend(api, RIGHT))).toMatch(/Too many wrong passwords/);
    expect(svc.broadcast).not.toHaveBeenCalled();
    vi.setSystemTime(1_000_000 + 31_000);
    expect(await trySend(api, RIGHT)).toBeNull();
    expect(svc.broadcast).toHaveBeenCalledTimes(1);
  });

  it("sends nothing if the wallet locks while it is being checked", async () => {
    const api = await mount();
    await tryUnlock(api, RIGHT);
    decrypt.during = () => api.current.lock();
    const error = await trySend(api, RIGHT);
    expect(svc.broadcast).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(NotSentError);
    expect(disk.has("unsettledPayment")).toBe(false);
  });
});
