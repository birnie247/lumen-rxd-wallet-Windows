// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";

const services = vi.hoisted(() => [] as any[]);

vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/store", () => {
  const data = new Map<string, unknown>([["vault", { v: 1 }]]);
  const settings = () => ({
    network: "mainnet",
    customEndpoint: "",
    receiveIndex: 0,
    autoLockMinutes: 15,
    nameLookups: true,
    showMyNames: null,
    notifyArrivals: false,
    ...(data.get("settings") as object),
  });
  return {
    VAULT_KEY: "vault",
    SETTINGS_KEY: "settings",
    loadVault: async () => data.get("vault") ?? null,
    loadSettings: async () => settings(),
    loadSettingsChecked: async () => ({ settings: settings(), problems: [] }),
    loadKey: async (k: string) => data.get(k),
    saveKey: async (k: string, v: unknown) => void data.set(k, v),
    removeKey: async (k: string) => void data.delete(k),
  };
});

vi.mock("../lib/crypto", () => ({
  decryptPayload: async () => ({ mnemonic: TEST_MNEMONIC, coinType: 512 }),
  encryptPayload: async () => ({ v: 1 }),
}));

/** A WalletService whose scans finish only when the test says so. */
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    scans: { resolve: (v: unknown) => void }[] = [];
    probeForUsedAddresses = vi.fn(async () => null);
    subscribe = vi.fn(async () => undefined);
    dispose = vi.fn();
    endpoint: unknown;
    constructor(_hd: unknown, _receiveIndex: number, _network: string, endpoint: unknown) {
      this.endpoint = endpoint;
      services.push(this);
    }
    onConnection() {}
    async connect() {}
    scan() {
      return new Promise((resolve) => this.scans.push({ resolve }));
    }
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
import { loadSettings, saveKey, VAULT_KEY } from "../lib/store";

afterEach(() => {
  cleanup();
  services.length = 0;
});

const result = (n: bigint) => ({
  confirmed: n,
  unconfirmed: 0n,
  utxos: [],
  history: [],
  tokens: [],
  perAddress: {},
  listed: [],
  listedConfirmed: [],
  listedTokens: [],
  walletAddresses: [],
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

describe("locking during work", () => {
  it("a scan that finishes after lock leaves nothing behind, and the unlock stops there", async () => {
    const api = await mount();
    let unlocking!: Promise<void>;
    act(() => {
      unlocking = api.current.unlock("pw");
    });
    await waitFor(() => expect(services[0]?.scans.length).toBe(1));

    act(() => api.current.lock());
    await act(async () => {
      services[0].scans[0].resolve(result(5n));
      await unlocking;
    });

    expect(api.current.phase).toBe("unlock");
    expect(api.current.scan).toBeNull();
    expect(services[0].probeForUsedAddresses).not.toHaveBeenCalled();
    expect(services[0].subscribe).not.toHaveBeenCalled();
  });

  it("the scan started last wins, even when an older one finishes after it", async () => {
    const api = await mount();
    await act(async () => {
      const unlocking = api.current.unlock("pw");
      await vi.waitFor(() => expect(services[0]?.scans.length).toBe(1));
      services[0].scans[0].resolve(result(1n));
      await unlocking;
    });
    let older!: Promise<void>;
    let newer!: Promise<void>;
    act(() => {
      older = api.current.refresh();
    });
    await waitFor(() => expect(services[0].scans.length).toBe(2));
    act(() => {
      newer = api.current.refresh();
    });
    await waitFor(() => expect(services[0].scans.length).toBe(3));
    await act(async () => {
      services[0].scans[2].resolve(result(3n));
      await newer;
      services[0].scans[1].resolve(result(2n));
      await older;
    });
    expect(api.current.scan?.confirmed).toBe(3n);
  });

  it("creating a wallet never overwrites one already saved", async () => {
    const api = await mount();
    let message = "";
    await act(async () => {
      await api.current
        .createWallet(TEST_MNEMONIC, "a long enough password!", 512)
        .catch((e: Error) => (message = e.message));
    });
    expect(message).toMatch(/already/);
  });

  it("a scan from before a server switch cannot overwrite the new server's scan", async () => {
    const api = await mount();
    await act(async () => {
      const unlocking = api.current.unlock("pw");
      await vi.waitFor(() => expect(services[0]?.scans.length).toBe(1));
      services[0].scans[0].resolve(result(1n));
      await unlocking;
    });
    // A refresh starts on the first server...
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = api.current.refresh();
    });
    await waitFor(() => expect(services[0].scans.length).toBe(2));
    // ...the user switches server, and the new server's scan lands first.
    let switching!: Promise<void>;
    act(() => {
      switching = api.current.updateSettings({ customEndpoint: "wss://other.example:50022" });
    });
    await waitFor(() => expect(services[1]?.scans.length).toBe(1));
    await act(async () => {
      services[1].scans[0].resolve(result(2n));
      services[0].scans[1].resolve(result(9n));
      await Promise.all([refreshing, switching]);
    });
    expect(api.current.scan?.confirmed).toBe(2n);
  });
});

describe("the server an unlocked wallet connects to", () => {
  it.each([
    ["the default on mainnet when none is typed", "mainnet", "", "wss://rxdexplorer.com"],
    ["the typed one when there is one", "mainnet", "wss://my.node:50022", "wss://my.node:50022"],
    ["none on testnet when none is typed", "testnet", "", ""],
  ] as const)("is %s", async (_label, network, customEndpoint, expected) => {
    const api = await mount();
    await act(() => api.current.updateSettings({ network, customEndpoint }));
    await act(async () => {
      const unlocking = api.current.unlock("pw");
      await vi.waitFor(() => expect(services[0]?.scans.length).toBe(1));
      services[0].scans[0].resolve(result(1n));
      await unlocking;
    });
    expect(services[0].endpoint).toBe(expected);
  });
});

describe("erasing the wallet", () => {
  it("keeps the name-lookup choice when the wallet is erased", async () => {
    const api = await mount();
    await act(() => api.current.updateSettings({ nameLookups: false }));
    await act(() => api.current.erase());
    expect(api.current.phase).toBe("setup");
    expect((await loadSettings()).nameLookups).toBe(false);
    expect(api.current.settings.nameLookups).toBe(false);
  });

  it("keeps 'Show my names' off, and forgets on, when the wallet is erased", async () => {
    for (const [chosen, kept] of [
      [false, false],
      [true, null],
    ]) {
      await saveKey(VAULT_KEY, { v: 1 }); // an earlier erase removed it
      const api = await mount();
      await act(() => api.current.updateSettings({ showMyNames: chosen }));
      await act(() => api.current.erase());
      expect((await loadSettings()).showMyNames).toBe(kept);
      expect(api.current.settings.showMyNames).toBe(kept);
      cleanup();
    }
  });
});
