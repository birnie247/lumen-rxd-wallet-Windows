// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";
import type { HistoryItem, PaymentPlan, ScanResult, TokenHolding } from "../lib/walletService";

type AnyFn = Mock<(...args: any[]) => any>;
const RIGHT = "the right password";
const disk = vi.hoisted(() => new Map<string, unknown>());
const svc = vi.hoisted(() => ({
  scan: null as unknown as AnyFn,
  probe: null as unknown as AnyFn,
  broadcast: null as unknown as AnyFn,
  /** What the app asked to be called with on a live update. */
  onChange: null as (() => void) | null,
}));
/** Holds back a save of the settings until the test lets it finish. */
const settingsSave = vi.hoisted(() => ({ held: null as Promise<void> | null, started: 0 }));
const attention = vi.hoisted(() => ({
  windowFocused: null as unknown as AnyFn,
  announceArrival: null as unknown as AnyFn,
}));

/** The app's Rust storage commands, over an in-memory "disk". */
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { key: string; value?: unknown }) => {
    if (cmd === "storage_get") return disk.has(args.key) ? disk.get(args.key) : null;
    if (cmd === "storage_set") {
      if (args.key === "settings") {
        settingsSave.started += 1;
        await settingsSave.held;
      }
      return void disk.set(args.key, args.value);
    }
    if (cmd === "storage_delete") return void disk.delete(args.key);
    throw new Error(`unexpected command ${cmd}`);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/attention", () => ({
  windowFocused: () => attention.windowFocused(),
  announceArrival: () => attention.announceArrival(),
}));
vi.mock("../lib/crypto", () => ({
  decryptPayload: async () => ({ mnemonic: TEST_MNEMONIC, coinType: 512 }),
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    scan = () => svc.scan();
    probeForUsedAddresses = () => svc.probe();
    broadcastPayment = (p: unknown) => svc.broadcast(p);
    onConnection() {}
    async connect() {}
    async subscribe(onChange: () => void) {
      svc.onChange = onChange;
    }
    expandTo() {}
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

import { AppProvider, useApp } from "./AppContext";

type Api = { current: ReturnType<typeof useApp> };

const id = (n: number) => n.toString(16).padStart(64, "0");

/** A bound payment received, not yet in a block. */
function received(n: number): HistoryItem {
  return { txid: id(n), height: 0, time: 0, direction: "received", net: 1000n, counterparty: null, bound: true };
}

function token(txid: string): TokenHolding {
  return {
    txid,
    vout: 0,
    value: 1n,
    script: "",
    kind: "ft",
    refDisplay: `${id(999)}:0`,
    ownerAddress: "1x",
    mintedConfirmed: false,
  };
}

/** A scan that lists these rows and tokens. A token's own transaction is not listed. */
function load(history: HistoryItem[], tokens: TokenHolding[] = []): ScanResult {
  return {
    confirmed: 0n,
    unconfirmed: 0n,
    utxos: [],
    history,
    tokens,
    perAddress: {},
    listed: history.map((row) => row.txid),
    listedConfirmed: history.filter((row) => row.height > 0).map((row) => row.txid),
    listedTokens: tokens.map((t) => `${t.txid}:${t.vout}`),
    walletAddresses: [],
  };
}

/** A promise the test settles when it wants to. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function saveSettings(patch: object) {
  disk.set("settings", { network: "mainnet", customEndpoint: "", receiveIndex: 0, autoLockMinutes: 15, ...patch });
}

beforeEach(() => {
  disk.clear();
  disk.set("vault", { v: 1 });
  svc.scan = vi.fn(async () => load([received(1)]));
  svc.probe = vi.fn(async () => null);
  svc.broadcast = vi.fn(async (plan: PaymentPlan) => plan.txid);
  svc.onChange = null;
  settingsSave.held = null;
  settingsSave.started = 0;
  attention.windowFocused = vi.fn(async () => false);
  attention.announceArrival = vi.fn(async () => undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function unlocked(): Promise<Api> {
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
  expect(svc.onChange).not.toBeNull();
  return api as Api;
}

/** A live update from the server, answered by this scan. */
async function liveUpdate(result: ScanResult) {
  svc.scan.mockResolvedValueOnce(result);
  await act(async () => svc.onChange!());
}

describe("what is there at the unlock", () => {
  it("says nothing for what is in the wallet when it is unlocked", async () => {
    saveSettings({ notifyArrivals: true });
    const api = await unlocked();
    await liveUpdate(load([received(1)]));
    expect(api.current.scan?.history).toHaveLength(1);
    expect(api.current.arrivalPending).toBe(false);
    expect(attention.announceArrival).not.toHaveBeenCalled();
  });

  it("says nothing for what the second scan after the address search adds", async () => {
    svc.probe.mockResolvedValue(5);
    svc.scan
      .mockResolvedValueOnce(load([received(1)]))
      .mockResolvedValueOnce(load([received(1), received(2)], [token(id(3))]));
    const api = await unlocked();
    expect(svc.scan).toHaveBeenCalledTimes(2);
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
  });

  it("counts a Refresh pressed during the unlock's second scan as from before the unlock settled", async () => {
    const second = deferred<ScanResult>();
    const refresh = deferred<ScanResult>();
    svc.probe.mockResolvedValue(5);
    svc.scan
      .mockResolvedValueOnce(load([received(1)]))
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(refresh.promise);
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
    let unlocking!: Promise<void>;
    act(() => {
      unlocking = api.current!.unlock(RIGHT);
    });
    await waitFor(() => expect(svc.scan).toHaveBeenCalledTimes(2));
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = api.current!.refresh();
    });
    const found = load([received(1), received(2)]);
    await act(async () => {
      second.resolve(found);
      await unlocking; // the unlock has settled; the Refresh is still running
    });
    await act(async () => {
      refresh.resolve(found);
      await refreshing;
    });
    expect(api.current!.scan?.history).toHaveLength(2);
    expect(api.current!.arrivalPending).toBe(false);
  });

  it("does not settle a widened wallet when its second scan fails: the next scan that works says nothing, the one after it can", async () => {
    svc.probe.mockResolvedValue(5);
    svc.scan
      .mockResolvedValueOnce(load([received(1)]))
      .mockRejectedValueOnce(new Error("connection lost"));
    const api = await unlocked();
    expect(svc.scan).toHaveBeenCalledTimes(2);
    svc.scan.mockResolvedValueOnce(load([received(1), received(2)], [token(id(3))]));
    await act(async () => {
      await api.current.refresh();
    });
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
    await liveUpdate(load([received(1), received(2), received(4)], [token(id(3))]));
    expect(api.current.arrivalPending).toBe(true);
  });

  it("takes the first load that works as the first load when the wallet was offline at unlock", async () => {
    svc.scan.mockRejectedValueOnce(new Error("offline"));
    const api = await unlocked();
    expect(api.current.scan).toBeNull();
    await act(async () => {
      await api.current.refresh();
    });
    expect(api.current.scan?.history).toHaveLength(1);
    expect(api.current.arrivalPending).toBe(false);
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
  });
});

describe("what is there at the next unlock", () => {
  it("says nothing for the first load that works, when that unlock was offline", async () => {
    const api = await unlocked();
    act(() => api.current.lock());
    svc.scan.mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await api.current.unlock(RIGHT);
    });
    svc.scan.mockResolvedValueOnce(load([received(1), received(2)]));
    await act(async () => {
      await api.current.refresh();
    });
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
  });

  it("says nothing for what its second scan adds", async () => {
    const api = await unlocked();
    act(() => api.current.lock());
    svc.probe.mockResolvedValue(5);
    svc.scan
      .mockResolvedValueOnce(load([received(1)]))
      .mockResolvedValueOnce(load([received(1), received(2)]));
    await act(async () => {
      await api.current.unlock(RIGHT);
    });
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
  });
});

describe("the unlock before this one", () => {
  it("does not make a Refresh during this unlock's address search count as settled", async () => {
    const api = await unlocked();
    act(() => api.current.lock());
    const search = deferred<null>();
    svc.probe.mockReturnValueOnce(search.promise);
    let unlocking!: Promise<void>;
    await act(async () => {
      unlocking = api.current.unlock(RIGHT);
      await vi.waitFor(() => expect(svc.probe).toHaveBeenCalledTimes(2));
    });
    svc.scan.mockResolvedValueOnce(load([received(1), received(2)]));
    await act(async () => {
      await api.current.refresh();
    });
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
    await act(async () => {
      search.resolve(null);
      await unlocking;
    });
  });

  it("does not unsettle this one when its address search ends late", async () => {
    const api = await unlocked();
    act(() => api.current.lock());
    // This unlock widens the wallet, and the wallet locks while that is saved.
    const save = deferred<void>();
    settingsSave.held = save.promise;
    svc.probe.mockResolvedValueOnce(5);
    let earlier!: Promise<void>;
    await act(async () => {
      earlier = api.current.unlock(RIGHT);
      await vi.waitFor(() => expect(settingsSave.started).toBe(1));
    });
    act(() => api.current.lock());
    await act(async () => {
      await api.current.unlock(RIGHT);
    });
    const arrived = load([received(1), received(2)]);
    svc.scan.mockResolvedValue(arrived);
    await act(async () => {
      save.resolve();
      await earlier;
    });
    await liveUpdate(arrived);
    expect(api.current.arrivalPending).toBe(true);
  });
});

describe("the pulse", () => {
  it("raises the pulse for a payment that arrives later", async () => {
    const api = await unlocked();
    expect(api.current.arrivalPending).toBe(false);
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
  });

  it("raises the pulse once for a new token", async () => {
    const api = await unlocked();
    const withToken = load([received(1)], [token(id(2))]);
    await liveUpdate(withToken);
    expect(api.current.arrivalPending).toBe(true);
    act(() => api.current.arrivalShown());
    await liveUpdate(withToken);
    expect(api.current.arrivalPending).toBe(false);
  });

  it("clears the pulse when the card has shown it", async () => {
    const api = await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
    act(() => api.current.arrivalShown());
    expect(api.current.arrivalPending).toBe(false);
  });

  it("drops a held pulse when the wallet locks", async () => {
    const api = await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
    act(() => api.current.lock());
    expect(api.current.arrivalPending).toBe(false);
    // What came in while it was locked is simply there after the next unlock.
    svc.scan.mockResolvedValue(load([received(1), received(2), received(3)]));
    await act(async () => {
      await api.current.unlock(RIGHT);
    });
    expect(api.current.scan?.history).toHaveLength(3);
    expect(api.current.arrivalPending).toBe(false);
  });

  it("does not look at a scan that a newer one replaced", async () => {
    const api = await unlocked();
    const older = deferred<ScanResult>();
    const newer = deferred<ScanResult>();
    svc.scan.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await act(async () => {
      svc.onChange!();
      svc.onChange!();
    });
    await act(async () => older.resolve(load([received(1), received(2)])));
    expect(api.current.arrivalPending).toBe(false);
    // Not counted as seen either: the newer scan announces the same payment.
    await act(async () => newer.resolve(load([received(1), received(2)])));
    expect(api.current.arrivalPending).toBe(true);
  });

  it("says nothing for a token the wallet sends to itself, even when the scan after it lists the token but not yet the transaction", async () => {
    const api = await unlocked();
    const plan = { hex: "00", txid: id(7), to: "1x", fee: 1n, token: token(id(6)), coin: `${id(5)}:0` };
    svc.scan.mockResolvedValueOnce(load([received(1)], [token(plan.txid)]));
    await act(async () => {
      await api.current.broadcastPayment(plan, RIGHT);
    });
    expect(api.current.scan?.tokens).toHaveLength(1);
    expect(api.current.arrivalPending).toBe(false);
  });

  it("already knows the wallet's own payment while the server is still being asked to broadcast it", async () => {
    const api = await unlocked();
    const plan = { hex: "00", txid: id(7), to: "1x", fee: 1n, token: token(id(6)), coin: `${id(5)}:0` };
    const reply = deferred<string>();
    svc.broadcast.mockReturnValueOnce(reply.promise);
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = api.current.broadcastPayment(plan, RIGHT);
      await vi.waitFor(() => expect(svc.broadcast).toHaveBeenCalled());
    });
    await liveUpdate(load([received(1)], [token(plan.txid)]));
    expect(api.current.arrivalPending).toBe(false);
    await act(async () => {
      reply.resolve(plan.txid);
      await sending;
    });
  });
});

describe("the notification outside the window", () => {
  const START = new Date("2026-01-01T12:00:00Z").getTime();

  it("tells the system when the window is not in front and the switch is on", async () => {
    saveSettings({ notifyArrivals: true });
    const api = await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
    expect(attention.announceArrival).toHaveBeenCalledTimes(1);
  });

  it("does not tell the system when the window is in front", async () => {
    saveSettings({ notifyArrivals: true });
    attention.windowFocused.mockResolvedValue(true);
    const api = await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
    expect(attention.windowFocused).toHaveBeenCalledTimes(1);
    expect(attention.announceArrival).not.toHaveBeenCalled();
  });

  it("does not tell the system when the switch is off", async () => {
    const api = await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    expect(api.current.arrivalPending).toBe(true);
    expect(attention.windowFocused).not.toHaveBeenCalled();
    expect(attention.announceArrival).not.toHaveBeenCalled();
  });

  it("tells the system once for five arrivals in ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    saveSettings({ notifyArrivals: true });
    await unlocked();
    const rows = [received(1)];
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(START + i * 2_000);
      rows.push(received(2 + i));
      await liveUpdate(load([...rows]));
    }
    expect(attention.windowFocused).toHaveBeenCalledTimes(1); // not even asked inside the minute
    expect(attention.announceArrival).toHaveBeenCalledTimes(1);
  });

  it("tells the system once for two arrivals while the focus is still being asked", async () => {
    saveSettings({ notifyArrivals: true });
    const focus = deferred<boolean>();
    attention.windowFocused.mockReturnValue(focus.promise);
    await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    await liveUpdate(load([received(1), received(2), received(3)]));
    expect(attention.windowFocused).toHaveBeenCalledTimes(2);
    await act(async () => focus.resolve(false));
    expect(attention.announceArrival).toHaveBeenCalledTimes(1);
  });

  it("tells the system again after a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    saveSettings({ notifyArrivals: true });
    await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    vi.setSystemTime(START + 59_999);
    await liveUpdate(load([received(1), received(2), received(3)]));
    expect(attention.announceArrival).toHaveBeenCalledTimes(1);
    vi.setSystemTime(START + 60_000);
    await liveUpdate(load([received(1), received(2), received(3), received(4)]));
    expect(attention.announceArrival).toHaveBeenCalledTimes(2);
  });

  it("tells the system again after the computer's clock is set back", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    saveSettings({ notifyArrivals: true });
    await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    vi.setSystemTime(START - 3_600_000);
    await liveUpdate(load([received(1), received(2), received(3)]));
    expect(attention.announceArrival).toHaveBeenCalledTimes(2);
  });

  it("does not use up the minute on an arrival seen in a focused window", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    saveSettings({ notifyArrivals: true });
    await unlocked();
    attention.windowFocused.mockResolvedValueOnce(true);
    await liveUpdate(load([received(1), received(2)]));
    expect(attention.announceArrival).not.toHaveBeenCalled();
    vi.setSystemTime(START + 1_000);
    await liveUpdate(load([received(1), received(2), received(3)]));
    expect(attention.announceArrival).toHaveBeenCalledTimes(1);
  });

  it("tells the system nothing when the wallet locks while the focus is being asked", async () => {
    saveSettings({ notifyArrivals: true });
    const focus = deferred<boolean>();
    attention.windowFocused.mockReturnValue(focus.promise);
    const api = await unlocked();
    await liveUpdate(load([received(1), received(2)]));
    expect(attention.windowFocused).toHaveBeenCalledTimes(1);
    act(() => api.current.lock());
    await act(async () => focus.resolve(false));
    expect(attention.announceArrival).not.toHaveBeenCalled();
  });

  it("keeps the notification choice when the wallet is erased", async () => {
    saveSettings({ notifyArrivals: true });
    const api = await unlocked();
    await act(() => api.current.erase());
    expect(api.current.phase).toBe("setup");
    expect(api.current.settings.notifyArrivals).toBe(true);
    expect(disk.get("settings")).toMatchObject({ notifyArrivals: true });
  });
});
