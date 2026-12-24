// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import { TEST_MNEMONIC } from "../test/fixtures";

const disk = new Map<string, unknown>();
const dispose = vi.hoisted(() => vi.fn());

vi.mock("../lib/crypto", () => ({
  decryptPayload: async () => ({ mnemonic: TEST_MNEMONIC, coinType: 512 }),
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    dispose = dispose;
    onConnection() {}
    async connect() {}
    async scan() {
      return {
        confirmed: 5n,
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
    checkChain = () => new Promise(() => {});
    async proveRows() {
      return new Map();
    }
    async watchBlocks() {}
    maxSendable() {
      return 0n;
    }
    get currentAddress() {
      return { address: "1x", path: "m", index: 0 };
    }
    get addresses() {
      return [];
    }
  },
}));

import { AppProvider, useApp } from "./AppContext";

beforeEach(() => {
  disk.clear();
  dispose.mockClear();
  // The app's Rust storage commands over an in-memory "disk", and Tauri's own
  // event mock: listen and emit are the real ones.
  mockIPC(
    (cmd, args) => {
      const { key, value } = args as { key: string; value?: unknown };
      if (cmd === "storage_get") return disk.get(key) ?? null;
      if (cmd === "storage_set") return void disk.set(key, value);
      if (cmd === "storage_delete") return void disk.delete(key);
      throw new Error(`unexpected command ${cmd}`);
    },
    { shouldMockEvents: true },
  );
});
afterEach(cleanup);

async function mount(phase: "setup" | "unlock") {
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
  await waitFor(() => expect(api.current?.phase).toBe(phase));
  return api as { current: ReturnType<typeof useApp> };
}

function saveWallet(autoLockMinutes: number) {
  disk.set("vault", { v: 1 });
  disk.set("settings", { network: "mainnet", customEndpoint: "", receiveIndex: 0, autoLockMinutes });
}

/** What Rust sends when the computer goes to sleep or its screen is locked. */
const computerLocks = () => act(() => emit("lock-wallet"));

describe("when the computer sleeps or its screen is locked", () => {
  it.each([
    ["15 minutes", 15],
    ["Never", 0],
  ])("an open wallet locks, with auto-lock set to %s", async (_label, minutes) => {
    saveWallet(minutes);
    const api = await mount("unlock");
    await act(() => api.current.unlock("pw"));
    expect(api.current.phase).toBe("ready");
    expect(api.current.scan?.confirmed).toBe(5n);

    await computerLocks();

    expect(api.current.phase).toBe("unlock");
    expect(api.current.scan).toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("Setup stays on Setup: there is no wallet to unlock", async () => {
    const api = await mount("setup");
    await computerLocks();
    expect(api.current.phase).toBe("setup");
  });

  it("a wallet that was already locked can be unlocked afterwards, and stays open", async () => {
    saveWallet(15);
    const api = await mount("unlock");
    await computerLocks();
    expect(api.current.phase).toBe("unlock");
    await act(() => api.current.unlock("pw"));
    expect(api.current.phase).toBe("ready");
  });
});
