// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";
import type { OwnName, OwnNamesResult } from "../lib/ownNames";
import { DEFAULT_SETTINGS } from "../lib/settings";

const MINUTE = 60_000;
const RIGHT = "the right password";
const OTHER_SERVER = "wss://electrumx.radiantcore.org:443";

const disk = vi.hoisted(() => new Map<string, unknown>());
const saves = vi.hoisted(() => ({ all: [] as unknown[], wait: null as Promise<void> | null }));
/** What the next scan finds, and the receive address on display. */
const wallet = vi.hoisted(() => ({
  addresses: [] as unknown[],
  current: "",
  push: () => {},
  wait: null as Promise<void> | null,
}));

/** The app's Rust storage commands, over an in-memory "disk". */
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { key: string; value?: unknown }) => {
    if (cmd === "storage_get") return disk.has(args.key) ? disk.get(args.key) : null;
    if (cmd === "storage_set") {
      await saves.wait;
      saves.all.push(args);
      return void disk.set(args.key, args.value);
    }
    if (cmd === "storage_delete") return void disk.delete(args.key);
    throw new Error(`unexpected command ${cmd}`);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/crypto", () => ({
  decryptPayload: async () => ({ mnemonic: TEST_MNEMONIC, coinType: 512 }),
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    network: string;
    client: { endpoint: string };
    constructor(_hd: unknown, _receiveIndex: number, network: string, endpoint: string) {
      this.network = network;
      this.client = { endpoint };
    }
    onConnection() {}
    async connect() {}
    async scan() {
      await wallet.wait;
      return {
        confirmed: 0n,
        unconfirmed: 0n,
        utxos: [],
        history: [],
        tokens: [],
        perAddress: {},
        listed: [],
        listedTokens: [],
        walletAddresses: wallet.addresses,
      };
    }
    async probeForUsedAddresses() {
      return null;
    }
    async subscribe(onChange: () => void) {
      wallet.push = onChange;
    }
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
      return { address: wallet.current, path: "m", index: 0 };
    }
    get addresses() {
      return [];
    }
  },
}));
// Only the part that asks servers is stood in for.
vi.mock("../lib/ownNames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ownNames")>()),
  findOwnNames: vi.fn(),
}));

import { findOwnNames } from "../lib/ownNames";
import { AppProvider, useApp } from "./AppContext";

const find = findOwnNames as Mock<typeof findOwnNames>;

const address = (name: string, change: number, index: number, used: boolean) => ({
  address: name,
  change,
  index,
  used,
});
const ALICE: OwnName = { name: "alice.rxd", paysYou: true, address: "1receive0", inGrace: false };
const BOB: OwnName = { name: "bob.rxd", paysYou: true, address: "1receive0", inGrace: false };
const ok = (...names: OwnName[]): OwnNamesResult => ({ status: "ok", names });
const UNAVAILABLE: OwnNamesResult = { status: "unavailable" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  disk.clear();
  disk.set("vault", { v: 1 });
  // Never auto-lock: these tests leave the wallet alone for hours.
  saveSettings({});
  saves.all = [];
  saves.wait = null;
  wallet.current = "1receive1";
  wallet.wait = null;
  wallet.addresses = [
    address("1receive0", 0, 0, true),
    address("1receive1", 0, 1, false),
    address("1receive2", 0, 2, false),
    address("1change0", 1, 0, true),
    address("1change1", 1, 1, false),
  ];
  find.mockReset();
  find.mockResolvedValue(ok(ALICE));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function saveSettings(patch: Partial<typeof DEFAULT_SETTINGS>) {
  disk.set("settings", { ...DEFAULT_SETTINGS, autoLockMinutes: 0, ...patch });
}

type Api = { current: ReturnType<typeof useApp> };

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const unlock = (api: Api) => act(() => api.current.unlock(RIGHT));
/** A scan the server causes: a pushed change, or a reconnect. */
const serverScan = () => act(async () => wallet.push());
const refresh = (api: Api) => act(() => api.current.refresh());
const openPage = (api: Api) => act(async () => api.current.checkOwnNames());
const lock = (api: Api) => act(async () => api.current.lock());
const change = (api: Api, patch: Parameters<Api["current"]["updateSettings"]>[0]) =>
  act(() => api.current.updateSettings(patch));

async function started(): Promise<Api> {
  const api = { current: null } as unknown as Api;
  function Probe() {
    api.current = useApp();
    return null;
  }
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await pass(0);
  expect(api.current.phase).toBe("unlock");
  return api;
}

async function unlocked(): Promise<Api> {
  const api = await started();
  await unlock(api);
  expect(api.current.phase).toBe("ready");
  return api;
}

/** The next check answers only when the test says so, even after it was told to stop. */
function heldCheck(): (r: OwnNamesResult) => Promise<void> {
  let answer!: (r: OwnNamesResult) => void;
  find.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  return (r) => act(async () => answer(r));
}

const signalOf = (call: number) => find.mock.calls[call][2]!.signal!;

describe("the names this wallet holds", () => {
  it("asks after the first scan and shows what was confirmed", async () => {
    const api = await unlocked();
    expect(find).toHaveBeenCalledTimes(1);
    const [asked, own] = find.mock.calls[0];
    expect(asked).toEqual(["1receive1", "1receive0", "1change0"]);
    expect(own).toEqual(new Set(["1receive0", "1receive1", "1receive2", "1change0", "1change1"]));
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("counts a name that pays an unused address the gap walk looked at as the wallet's, and never asks about that address", async () => {
    find.mockImplementation(async (_asked, own) =>
      ok(
        own.has("1receive2")
          ? { ...ALICE, address: "1receive2" }
          : { name: ALICE.name, paysYou: false, address: "1receive2" },
      ),
    );
    const api = await unlocked();
    expect(api.current.ownNames).toEqual([{ ...ALICE, address: "1receive2" }]);
    expect(find.mock.calls[0][0]).not.toContain("1receive2");
  });

  it("asks nothing on another operator's server until the switch is turned on, and asks at once when it is", async () => {
    saveSettings({ customEndpoint: OTHER_SERVER });
    const api = await unlocked();
    await openPage(api);
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
    expect(api.current.ownNames).toEqual([]);
    await change(api, { showMyNames: true });
    expect(find).toHaveBeenCalledTimes(1);
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("sends nothing while a change to the default server is still being saved", async () => {
    saveSettings({ customEndpoint: OTHER_SERVER });
    const api = await unlocked();
    let saved!: () => void;
    saves.wait = new Promise((resolve) => (saved = resolve));
    let changed!: Promise<void>;
    await act(async () => {
      changed = api.current.updateSettings({ customEndpoint: "" });
    });
    expect(api.current.settings.customEndpoint).toBe(""); // the wallet is still on the other server
    await openPage(api);
    await serverScan();
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
    await act(async () => {
      saved();
      await changed;
    });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when that save fails, also after a lock and unlock", async () => {
    saveSettings({ customEndpoint: OTHER_SERVER });
    const api = await unlocked();
    saves.wait = Promise.reject(new Error("the disk is full"));
    await act(() =>
      expect(api.current.updateSettings({ customEndpoint: "" })).rejects.toThrow("the disk is full"),
    );
    saves.wait = null;
    expect(api.current.settings.customEndpoint).toBe(""); // the wallet is still on the other server
    await openPage(api);
    await serverScan();
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
    await lock(api);
    await unlock(api);
    expect(api.current.phase).toBe("ready");
    await openPage(api);
    expect(find).not.toHaveBeenCalled();
  });

  it("asks nothing while name lookups are off", async () => {
    saveSettings({ nameLookups: false, showMyNames: true });
    const api = await unlocked();
    await openPage(api);
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
  });

  it("asks nothing while Show my names is off", async () => {
    saveSettings({ showMyNames: false });
    const api = await unlocked();
    await openPage(api);
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
  });

  it("asks nothing on testnet", async () => {
    saveSettings({ network: "testnet", customEndpoint: "wss://testnet.example", showMyNames: true });
    const api = await unlocked();
    await openPage(api);
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
  });

  it("asks nothing about testnet addresses while the wallet changes to mainnet", async () => {
    saveSettings({ network: "testnet", customEndpoint: "wss://testnet.example", showMyNames: true });
    const api = await unlocked();
    let saved!: () => void;
    saves.wait = new Promise((resolve) => (saved = resolve));
    let changed!: Promise<void>;
    await act(async () => {
      changed = api.current.updateSettings({ network: "mainnet", customEndpoint: "" });
    });
    expect(api.current.settings.network).toBe("mainnet"); // the testnet wallet is still open
    await openPage(api);
    await refresh(api);
    expect(find).not.toHaveBeenCalled();
    await act(async () => {
      saved();
      await changed;
    });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("asks nothing before the first scan", async () => {
    let scanned!: () => void;
    wallet.wait = new Promise((resolve) => (scanned = resolve));
    const api = await started();
    let opened!: Promise<void>;
    await act(async () => {
      opened = api.current.unlock(RIGHT);
    });
    expect(api.current.phase).toBe("ready");
    expect(api.current.scan).toBeNull();
    await openPage(api);
    expect(find).not.toHaveBeenCalled();
    await act(async () => {
      scanned();
      await opened;
    });
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("does not ask again within ten minutes of a check that worked", async () => {
    const api = await unlocked();
    await pass(9 * MINUTE);
    await refresh(api);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(1);
    await pass(MINUTE);
    expect(find).toHaveBeenCalledTimes(1);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("asks again after a Refresh once ten minutes have passed", async () => {
    const api = await unlocked();
    await pass(11 * MINUTE);
    await refresh(api);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("sends nothing for scans the server causes, however much time has passed", async () => {
    const api = await unlocked();
    const before = api.current.scan;
    await pass(11 * MINUTE);
    await serverScan();
    expect(api.current.scan).not.toBe(before); // the scan was applied
    await pass(60 * MINUTE);
    await serverScan();
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("does not try a failed check again for a scan the server causes", async () => {
    find.mockResolvedValueOnce(UNAVAILABLE);
    await unlocked();
    await pass(11 * MINUTE);
    await serverScan();
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("counts a new receive address as the wallet's before a scan has listed it", async () => {
    const api = await unlocked();
    wallet.current = "1receive9";
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(2);
    const [asked, own] = find.mock.calls[1];
    expect(asked[0]).toBe("1receive9");
    expect(own.has("1receive9")).toBe(true);
  });

  it("tries a failed check again when a page opens a minute later", async () => {
    find.mockResolvedValueOnce(UNAVAILABLE);
    const api = await unlocked();
    expect(api.current.ownNames).toEqual([]);
    await pass(59_000);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(1);
    await pass(1_000);
    expect(find).toHaveBeenCalledTimes(1);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(2);
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("sends nothing while the wallet is left alone", async () => {
    const expires = Date.now() / 1000 + 30 * 60; // so the timer runs for an expiry too
    find.mockResolvedValue(ok({ ...ALICE, expires } as OwnName));
    const api = await unlocked();
    await pass(120 * MINUTE);
    expect(api.current.phase).toBe("ready");
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("asks again when the asked addresses changed", async () => {
    await unlocked();
    wallet.addresses = [...wallet.addresses, address("1receive3", 0, 3, true)];
    await serverScan();
    expect(find).toHaveBeenCalledTimes(2);
    expect(find.mock.calls[1][0]).toEqual(["1receive1", "1receive0", "1receive3", "1change0"]);
  });

  it("does not send a list again when scans the server causes go back to it", async () => {
    await unlocked();
    const listA = wallet.addresses;
    const listB = [...listA, address("1receive3", 0, 3, true)];
    for (const list of [listB, listA, listB, listA]) {
      wallet.addresses = list;
      await serverScan();
    }
    expect(find.mock.calls.map(([asked]) => asked)).toEqual([
      ["1receive1", "1receive0", "1change0"],
      ["1receive1", "1receive0", "1receive3", "1change0"],
    ]);
  });

  it("runs one check at a time, and another right after when one is due", async () => {
    const answer = heldCheck();
    const api = await unlocked();
    wallet.addresses = [...wallet.addresses, address("1receive3", 0, 3, true)];
    await refresh(api);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(1);
    find.mockResolvedValue(ok(ALICE, BOB));
    await answer(ok(ALICE));
    expect(find).toHaveBeenCalledTimes(2);
    expect(find.mock.calls[1][0]).toContain("1receive3");
    expect(api.current.ownNames).toEqual([ALICE, BOB]);
  });

  it("keeps a name already shown when a later check is unavailable", async () => {
    const api = await unlocked();
    find.mockResolvedValue(UNAVAILABLE);
    await pass(10 * MINUTE);
    await refresh(api);
    expect(find).toHaveBeenCalledTimes(2);
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("shows a name in its grace period from the moment it expires", async () => {
    const expiring = { ...ALICE, expires: Date.now() / 1000 + 5 * 60 } as OwnName;
    find.mockResolvedValue(ok(expiring));
    const api = await unlocked();
    await pass(5 * MINUTE - 1);
    expect(api.current.ownNames).toEqual([expiring]);
    await pass(1);
    expect(api.current.ownNames).toEqual([{ ...expiring, inGrace: true }]);
  });

  it("hides names confirmed more than sixty minutes ago, and shows them again after the check a page opening starts", async () => {
    const api = await unlocked();
    await pass(60 * MINUTE);
    expect(api.current.ownNames).toEqual([ALICE]);
    await pass(1);
    expect(api.current.ownNames).toEqual([]);
    expect(find).toHaveBeenCalledTimes(1);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(2);
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("shows no names past sixty minutes to a page that opens before the timer has fired", async () => {
    const api = await unlocked();
    vi.setSystemTime(Date.now() + 61 * MINUTE); // the clock moves; no timer runs
    heldCheck();
    await openPage(api);
    expect(api.current.ownNames).toEqual([]);
  });

  it("stops a running check and hides the names when a switch is turned off", async () => {
    const api = await unlocked();
    await pass(10 * MINUTE);
    const answer = heldCheck();
    await refresh(api);
    await change(api, { nameLookups: false });
    expect(signalOf(1).aborted).toBe(true);
    expect(api.current.ownNames).toEqual([]);
    await answer(ok(BOB));
    expect(api.current.ownNames).toEqual([]);
    expect(find).toHaveBeenCalledTimes(2);
    await change(api, { nameLookups: true });
    expect(find).toHaveBeenCalledTimes(3);
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("drops the names when the wallet locks", async () => {
    const api = await unlocked();
    expect(vi.getTimerCount()).toBe(1); // the one that hides the names in time
    await lock(api);
    expect(api.current.ownNames).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await openPage(api);
    expect(find).toHaveBeenCalledTimes(1);
    // The last check is forgotten too: the next unlock asks at once, and shows nothing before the answer.
    const answer = heldCheck();
    await unlock(api);
    expect(find).toHaveBeenCalledTimes(2);
    expect(api.current.ownNames).toEqual([]);
    await answer(ok(ALICE));
    expect(api.current.ownNames).toEqual([ALICE]);
  });

  it("throws away the answer of a check that was running when the wallet locked", async () => {
    const answerOld = heldCheck();
    const api = await unlocked();
    await lock(api);
    expect(signalOf(0).aborted).toBe(true);
    const answerNew = heldCheck();
    await unlock(api);
    expect(find).toHaveBeenCalledTimes(2);
    await answerOld(ok(ALICE));
    expect(api.current.ownNames).toEqual([]);
    expect(find).toHaveBeenCalledTimes(2);
    await answerNew(ok(BOB));
    expect(api.current.ownNames).toEqual([BOB]);
  });

  it("throws away an answer that comes while the wallet is locked", async () => {
    const answer = heldCheck();
    const api = await unlocked();
    await lock(api);
    await answer(ok(ALICE));
    expect(api.current.ownNames).toEqual([]);
    heldCheck();
    await unlock(api);
    expect(api.current.ownNames).toEqual([]);
  });

  it("saves nothing about names", async () => {
    const api = await unlocked();
    expect(api.current.ownNames).toEqual([ALICE]);
    await change(api, { showMyNames: true });
    await refresh(api);
    await lock(api);
    expect(saves.all.length).toBeGreaterThan(0);
    expect(JSON.stringify([saves.all, [...disk]])).not.toMatch(/alice|1receive0/);
  });
});
