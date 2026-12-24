// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";
import { lineWords } from "../lib/lineState";
import { CHECKPOINT, proofCandidates, type ChainResult, type TxProof } from "../lib/spv";
import type { HistoryItem, PaymentPlan, ScanResult } from "../lib/walletService";

const RIGHT = "the right password";
const START = new Date("2026-12-24T12:00:00Z").getTime();
const MINUTE = 60_000;
const BASE = CHECKPOINT.height;

const disk = vi.hoisted(() => new Map<string, unknown>());
/** Holds back every save until the test lets it finish. */
const saving = vi.hoisted(() => ({ held: null as Promise<void> | null }));

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

/** What the app asked its services for, over all of them; the test settles each call. */
const svc = vi.hoisted(() => ({
  built: 0,
  calls: [] as string[],
  scans: [] as Pending<unknown>[],
  checks: [] as (Pending<unknown> & { fresh: boolean })[],
  proofs: [] as (Pending<unknown> & { rows: unknown[]; tip: number })[],
  onChange: null as (() => void) | null,
  onBlock: null as (() => void) | null,
  /** Calls of one check not yet settled, and the most there ever were at once. */
  running: 0,
  mostRunning: 0,
}));

/** The app's Rust storage commands, over an in-memory "disk". */
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { key: string; value?: unknown }) => {
    if (cmd === "storage_get") return disk.has(args.key) ? disk.get(args.key) : null;
    if (cmd === "storage_set") {
      await saving.held;
      return void disk.set(args.key, args.value);
    }
    if (cmd === "storage_delete") return void disk.delete(args.key);
    throw new Error(`unexpected command ${cmd}`);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/attention", () => ({
  windowFocused: async () => true,
  announceArrival: async () => undefined,
}));
vi.mock("../lib/crypto", () => ({
  decryptPayload: async (_blob: unknown, password: string) => {
    if (password !== "the right password") throw new Error("Incorrect password");
    return { mnemonic: TEST_MNEMONIC, coinType: 512 };
  },
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", () => {
  function pending<T extends object>(name: string, list: (Pending<unknown> & T)[], extra: T) {
    svc.calls.push(name);
    return new Promise((resolve, reject) => list.push({ resolve, reject, ...extra }));
  }
  /** The same, counted as a part of a check that is running. */
  function counted<T extends object>(name: string, list: (Pending<unknown> & T)[], extra: T) {
    svc.running += 1;
    svc.mostRunning = Math.max(svc.mostRunning, svc.running);
    return pending(name, list, extra).finally(() => (svc.running -= 1));
  }
  return {
    WalletService: class {
      constructor() {
        svc.built += 1;
      }
      scan = () => pending("scan", svc.scans, {});
      checkChain = (fresh: boolean) => counted("checkChain", svc.checks, { fresh });
      proveRows = (rows: unknown[], chain: { tip: number }) =>
        counted("proveRows", svc.proofs, { rows, tip: chain.tip });
      async watchBlocks(onBlock: () => void) {
        svc.calls.push("watchBlocks");
        svc.onBlock = onBlock;
      }
      async subscribe(onChange: () => void) {
        svc.onChange = onChange;
      }
      async probeForUsedAddresses() {
        return null;
      }
      buildPayment = () => PLAN;
      broadcastPayment = async (plan: PaymentPlan) => plan.txid;
      onConnection() {}
      async connect() {}
      expandTo() {}
      dispose() {}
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
  };
});

import { AppProvider, useApp } from "./AppContext";

type Api = { current: ReturnType<typeof useApp> };

const PLAN = { hex: "00", txid: "ab".repeat(32), to: "1y", amount: 1n, fee: 1n, change: 0n, outputs: [], coin: `${"c0".repeat(32)}:0` };
const NO_PROOF = "the server gave no proof";
const NO_ANSWER = "the server did not answer the check";

const id = (n: number) => n.toString(16).padStart(64, "0");

/** A bound payment received, in the block at `height`. */
function row(n: number, height: number): HistoryItem {
  return { txid: id(n), height, time: 0, direction: "received", net: 1000n, counterparty: null, bound: true };
}

function load(...history: HistoryItem[]): ScanResult {
  return {
    confirmed: 0n,
    unconfirmed: 0n,
    utxos: [],
    history,
    tokens: [],
    perAddress: {},
    listed: history.map((r) => r.txid),
    listedConfirmed: history.filter((r) => r.height > 0).map((r) => r.txid),
    listedTokens: [],
    walletAddresses: [],
  };
}

function passed(tip: number): ChainResult {
  return { ok: true, tip, tipHash: "", checked: tip - BASE, reason: "", merkleRoots: new Map() };
}

function failed(reason: string): ChainResult {
  return { ok: false, tip: 0, tipHash: "", checked: 0, reason, merkleRoots: new Map() };
}

/**
 * What the service answers for these rows against a chain that ends at `tip`: no
 * result for a row above it. The payments in `bad` have no proof.
 */
function results(rows: HistoryItem[], tip: number, bad: number[] = []): Map<string, TxProof> {
  return new Map(
    proofCandidates(rows)
      .filter(({ height }) => height <= tip)
      .map(({ txid, height }) => {
        const verified = !bad.some((n) => id(n) === txid);
        return [txid, { verified, reason: verified ? "" : NO_PROOF, height }];
      }),
  );
}

const count = (name: string) => svc.calls.filter((c) => c === name).length;
const words = (api: Api) => api.current.line && lineWords(api.current.line);
/** The mark on each row on screen, by the row's number. */
const marks = (api: Api) =>
  Object.fromEntries((api.current.scan?.history ?? []).map((r) => [parseInt(r.txid, 16), r.verified]));

const settleScan = (result: ScanResult) => act(async () => svc.scans.at(-1)!.resolve(result));
const failScan = () => act(async () => svc.scans.at(-1)!.reject(new Error("connection lost")));
const settleChain = (chain: ChainResult) => act(async () => svc.checks.at(-1)!.resolve(chain));
const settleProofs = (bad: number[] = []) =>
  act(async () => {
    const asked = svc.proofs.at(-1)!;
    asked.resolve(results(asked.rows as HistoryItem[], asked.tip, bad));
  });

/** The newest check passes to its end; the payments in `bad` have no proof. */
async function pass(tip: number, bad: number[] = []) {
  await settleChain(passed(tip));
  await settleProofs(bad);
}

/** A live update from the server, answered by a scan with these rows. */
async function liveUpdate(...rows: HistoryItem[]) {
  await act(async () => svc.onChange!());
  await settleScan(load(...rows));
}

const pressRefresh = (api: Api) => act(async () => void api.current.refresh());
const newBlock = () => act(async () => svc.onBlock!());
/** Time passes: the clock moves on, and a check that was held starts when its minute is up. */
const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
/** Whether a check is held, to start when a minute has passed since the last one started. */
const held = () => vi.getTimerCount() > 0;

async function atUnlock(): Promise<Api> {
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
  // From here on the app's one timer, for a held check, is the test's to move with the
  // clock. Not before: Testing Library's waitFor needs a real one.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  return api as Api;
}

/** Unlock, and leave the first scan to be settled. */
async function startUnlock(api: Api) {
  const before = count("scan");
  await act(async () => {
    void api.current.unlock(RIGHT);
    await vi.waitFor(() => expect(count("scan")).toBe(before + 1));
  });
}

/** An unlocked wallet with these rows; its first check is running, started at START. */
async function unlocked(...rows: HistoryItem[]): Promise<Api> {
  const api = await atUnlock();
  await startUnlock(api);
  vi.setSystemTime(START); // vi.waitFor moves a faked clock on
  await settleScan(load(...rows));
  expect(svc.onChange).not.toBeNull();
  return api;
}

function saveSettings(patch: object) {
  disk.set("settings", { network: "mainnet", customEndpoint: "", receiveIndex: 0, autoLockMinutes: 15, ...patch });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  disk.clear();
  disk.set("vault", { v: 1 });
  saving.held = null;
  Object.assign(svc, {
    built: 0,
    calls: [],
    scans: [],
    checks: [],
    proofs: [],
    onChange: null,
    onBlock: null,
    running: 0,
    mostRunning: 0,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("what the line says", () => {
  it("checks the chain after the first scan that works, and says checking until it has", async () => {
    const api = await atUnlock();
    await startUnlock(api);
    expect(count("checkChain")).toBe(0);
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(1);
    expect(words(api)).toBe("Checking the chain…");
    await settleChain(passed(BASE + 5));
    expect(words(api)).toBe("Checking the chain…");
    expect(api.current.chain).toBeNull();
    await settleProofs();
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 5 });
    expect(api.current.chain?.ok).toBe(true);
    expect(api.current.proofs).toEqual({ checked: 1, proven: 1 });
  });

  it("starts no check while no scan has worked, and says not refreshed", async () => {
    const api = await atUnlock();
    await startUnlock(api);
    await failScan();
    expect(words(api)).toBe("Not refreshed");
    await act(async () => svc.onChange!());
    await failScan();
    await newBlock();
    expect(words(api)).toBe("Not refreshed");
    expect(count("checkChain")).toBe(0);
    await liveUpdate(row(1, BASE + 1));
    expect(count("checkChain")).toBe(1);
    expect(words(api)).toBe("Checking the chain…");
  });

  it("is verified only while the chain passed, every proof held and the last refresh worked", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    expect(api.current.line?.kind).toBe("verified");
    await act(async () => svc.onChange!());
    await failScan();
    expect(words(api)).toBe("Not refreshed");
    await liveUpdate(row(1, BASE + 1));
    expect(api.current.line?.kind).toBe("verified");
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
  });

  it("is not verified when the check fails, and no row keeps a proof", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 1: true });
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    await settleChain(failed("the server did not answer the check"));
    expect(words(api)).toBe("Not verified");
    expect(api.current.chain?.reason).toBe("the server did not answer the check");
    expect(api.current.proofs).toBeNull();
    expect(marks(api)).toEqual({ 1: undefined });
    expect(count("proveRows")).toBe(1);
    // Nor does the next scan bring it back.
    await liveUpdate(row(1, BASE + 1));
    expect(marks(api)).toEqual({ 1: undefined });
  });

  it("is not verified when one proof failed, and marks that row", async () => {
    const api = await unlocked(row(2, BASE + 2), row(1, BASE + 1));
    await pass(BASE + 5, [1]);
    expect(words(api)).toBe("Not verified");
    expect(api.current.proofs).toEqual({ checked: 2, proven: 1 });
    expect(marks(api)).toEqual({ 2: true, 1: false });
    expect(api.current.scan?.history[1].verifyNote).toBe(NO_PROOF);
  });

  it("keeps the last result on screen while a new check runs", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(2);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 5 });
    await settleChain(passed(BASE + 6));
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 5 });
    expect(marks(api)).toEqual({ 1: true });
    await settleProofs();
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
  });
});

describe("the proofs on the rows", () => {
  it("puts the proofs on the rows and keeps them through the next scan", async () => {
    const api = await unlocked(row(2, BASE + 2), row(1, BASE - 1));
    expect(marks(api)).toEqual({ 2: undefined, 1: undefined });
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 2: true, 1: undefined });
    await liveUpdate(row(3, 0), row(2, BASE + 2), row(1, BASE - 1));
    expect(marks(api)).toEqual({ 3: undefined, 2: true, 1: undefined });
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
  });

  it("gives a payment that confirms a minute after a check its proof without a Refresh", async () => {
    const api = await unlocked(row(1, 0));
    await pass(BASE + 5);
    vi.setSystemTime(START + MINUTE);
    await liveUpdate(row(1, BASE + 1));
    expect(count("checkChain")).toBe(2);
    expect(marks(api)).toEqual({ 1: undefined });
    await pass(BASE + 6);
    expect(marks(api)).toEqual({ 1: true });
  });

  it("drops a proof when its row moves to another block, and checks again", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    vi.setSystemTime(START + MINUTE);
    await liveUpdate(row(1, BASE + 2));
    expect(marks(api)).toEqual({ 1: undefined });
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 1: true });
  });

  it("starts no check for a scan whose rows all have a result, or are older than the pinned block", async () => {
    const rows = [row(3, BASE + 2), row(2, BASE + 1), row(1, BASE - 1)];
    const api = await unlocked(...rows);
    await pass(BASE + 5, [2]); // a proof that failed is a result too
    await liveUpdate(...rows);
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
    expect(marks(api)).toEqual({ 3: true, 2: false, 1: undefined });
  });

  it("is verified, with no mark and no further check, when every payment is older than the pinned block", async () => {
    const api = await unlocked(row(1, BASE - 1));
    await pass(BASE + 5);
    expect(api.current.line?.kind).toBe("verified");
    expect(api.current.proofs).toEqual({ checked: 0, proven: 0 });
    expect(marks(api)).toEqual({ 1: undefined });
    await liveUpdate(row(1, BASE - 1));
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
  });

  it("starts no check for a ninth confirmed payment without a proof", async () => {
    const rows = [9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => row(n, BASE + n));
    const api = await unlocked(...rows);
    await pass(BASE + 20);
    expect(api.current.proofs).toEqual({ checked: 8, proven: 8 });
    expect(marks(api)).toMatchObject({ 9: true, 2: true, 1: undefined });
    await liveUpdate(...rows);
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
  });

  it("proves the rows on screen when the chain has passed, not those from when the check began", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await liveUpdate(row(2, BASE + 2), row(1, BASE + 1));
    await settleChain(passed(BASE + 5));
    expect(svc.proofs[0].rows).toHaveLength(2);
    await settleProofs();
    expect(marks(api)).toEqual({ 2: true, 1: true });
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
  });

  it("lets a check that is running prove a row that comes meanwhile, instead of starting over", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    await liveUpdate(row(2, BASE + 2), row(1, BASE + 1));
    await pass(BASE + 6);
    expect(marks(api)).toEqual({ 2: true, 1: true });
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
  });

  it("checks once more when a check ends and a newer row has no proof", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await settleChain(passed(BASE + 5));
    await liveUpdate(row(2, BASE + 2), row(1, BASE + 1));
    expect(count("checkChain")).toBe(1);
    await settleProofs();
    expect(marks(api)).toEqual({ 2: undefined, 1: true });
    // Not at once: a minute after the check that has just ended started.
    expect(count("checkChain")).toBe(1);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 2: true, 1: true });
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
  });
});

describe("a row above the checked tip", () => {
  it("leaves a row above the checked tip unmarked, and checks once more for it", async () => {
    const api = await unlocked(row(2, BASE + 6), row(1, BASE + 1));
    await pass(BASE + 5);
    // Its block was not checked: no proof of it failed, and the line stays as it is.
    expect(marks(api)).toEqual({ 2: undefined, 1: true });
    expect(api.current.proofs).toEqual({ checked: 1, proven: 1 });
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 5 });
    expect(count("checkChain")).toBe(1);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 6);
    expect(marks(api)).toEqual({ 2: true, 1: true });
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
  });

  it("does not check for ever when a row stays above the tip", async () => {
    const api = await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 1: undefined });
    expect(api.current.line?.kind).toBe("verified");
    expect(held()).toBe(false);
    // Nor for a scan that shows it there again.
    await wait(MINUTE);
    await liveUpdate(row(1, BASE + 6));
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
    // Refresh checks, as always, and that check is all the row gets.
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 6)));
    await pass(BASE + 5);
    expect(count("checkChain")).toBe(3);
    expect(held()).toBe(false);
  });

  it("checks at the next block for a row without a result, also within five minutes, and then waits for the block after it", async () => {
    const api = await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    await pass(BASE + 5);
    await wait(MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(3);
    await pass(BASE + 5);
    expect(held()).toBe(false);
    await wait(MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(4);
    await pass(BASE + 6);
    expect(marks(api)).toEqual({ 1: true });
    // Every row has its result again: a block within five minutes starts nothing.
    await wait(MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(4);
    expect(held()).toBe(false);
  });

  it("checks once more for a later row above the tip when the one before it got its proof", async () => {
    const api = await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    await pass(BASE + 6);
    expect(marks(api)).toEqual({ 1: true });
    // No block was announced in between.
    await wait(MINUTE);
    await liveUpdate(row(2, BASE + 7), row(1, BASE + 6));
    expect(count("checkChain")).toBe(3);
    await pass(BASE + 7);
    expect(marks(api)).toEqual({ 2: true, 1: true });
    expect(held()).toBe(false);
  });

  it("does not forget a block that was announced while the one further check ran", async () => {
    const api = await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(2);
    // Announced while the further check runs: it starts nothing now, but the row may be in it.
    await newBlock();
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 1: undefined });
    // So the row is not left to wait for a block that has come already: it asks once more.
    expect(held()).toBe(true);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(3);
    await pass(BASE + 6);
    expect(marks(api)).toEqual({ 1: true });
    expect(held()).toBe(false);
  });

  it("gives a row that came above the tip while a further check ran a further check of its own", async () => {
    const api = await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    // The further check for the first row reaches it, and meanwhile a scan shows a payment one block on.
    await settleChain(passed(BASE + 6));
    await liveUpdate(row(2, BASE + 7), row(1, BASE + 6));
    await settleProofs();
    expect(marks(api)).toEqual({ 2: undefined, 1: true });
    // That one was not above the tip when the check started: the check was not its further check.
    expect(held()).toBe(true);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(3);
    await pass(BASE + 7);
    expect(marks(api)).toEqual({ 2: true, 1: true });
    expect(held()).toBe(false);
  });

  it("lets a row above the tip ask again once a block was announced, also one that started no check", async () => {
    await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    await pass(BASE + 5);
    // The row that was left above the tip is gone, so the block finds every row with its result.
    await liveUpdate();
    await wait(MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(2);
    await liveUpdate(row(2, BASE + 6));
    expect(count("checkChain")).toBe(3);
  });
});

describe("Refresh", () => {
  it("checks again when the user presses Refresh, also within five minutes", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    await pressRefresh(api);
    expect(count("checkChain")).toBe(1); // not before its scan has settled
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5);
    // Also when its scan fails.
    await pressRefresh(api);
    await failScan();
    expect(count("checkChain")).toBe(3);
  });

  it("starts one check, not two, when the scan it asked for starts one itself", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    await pressRefresh(api);
    await settleScan(load(row(2, BASE + 2), row(1, BASE + 1)));
    expect(held()).toBe(false);
    await pass(BASE + 6);
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
    expect(marks(api)).toEqual({ 2: true, 1: true });
  });

  it("starts a check when it fails, also before any scan has worked", async () => {
    const api = await atUnlock();
    await startUnlock(api);
    await failScan();
    await pressRefresh(api);
    await failScan();
    expect(count("checkChain")).toBe(1);
    await settleChain(failed("the server did not answer the check"));
    expect(api.current.scan).toBeNull();
    expect(words(api)).toBe("Not verified");
  });

  it("asks for a check also when a newer scan replaced its own", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    await pressRefresh(api);
    const own = svc.scans.at(-1)!;
    await liveUpdate(row(1, BASE + 1));
    expect(count("checkChain")).toBe(1);
    await act(async () => own.resolve(load()));
    expect(count("checkChain")).toBe(2);
    expect(api.current.scan?.history).toHaveLength(1);
  });

  it("starts no second check beside one that is still running: after a Refresh the new one starts when the old one ends, and nothing of the old one is shown", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(1);
    await settleChain(passed(BASE + 5));
    expect(count("proveRows")).toBe(0);
    expect(count("checkChain")).toBe(2);
    expect(words(api)).toBe("Checking the chain…");
    expect(api.current.chain).toBeNull();
    await pass(BASE + 6);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
    expect(count("checkChain")).toBe(2);
  });

  it("waits for the proofs of a check that is still running, and shows none of them", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await settleChain(passed(BASE + 5));
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(1);
    await settleProofs();
    expect(count("checkChain")).toBe(2);
    expect(api.current.chain).toBeNull();
    expect(marks(api)).toEqual({ 1: undefined });
  });

  it("never has two checks running at once, whatever starts them", async () => {
    const api = await unlocked(row(1, BASE + 1));
    /** A live update, a new block and a Refresh in one turn. */
    const everything = async () => {
      await act(async () => {
        svc.onChange!();
        svc.onBlock!();
        void api.current.refresh();
      });
      await act(async () => {
        for (const scan of svc.scans.slice(-2)) scan.resolve(load(row(2, BASE + 2), row(1, BASE + 1)));
        svc.onBlock!();
      });
    };
    await everything(); // while the chain is checked
    await settleChain(failed("the server did not answer the check"));
    expect(count("checkChain")).toBe(2);
    await settleChain(passed(BASE + 5));
    await everything(); // while the rows are proven
    await settleProofs();
    expect(count("checkChain")).toBe(3);
    await pass(BASE + 6);
    await everything(); // while none runs
    expect(count("checkChain")).toBe(4);
    await pass(BASE + 7);
    expect(svc.mostRunning).toBe(1);
    expect(svc.running).toBe(0);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 7 });
  });
});

describe("a new block", () => {
  it("does not check at a new block within five minutes of a check that ended verified", async () => {
    await unlocked(row(1, BASE + 1));
    vi.setSystemTime(START + MINUTE); // counted from the end of the check
    await pass(BASE + 5);
    await newBlock();
    vi.setSystemTime(START + 6 * MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(1);
  });

  it("checks at a new block after five minutes, and when the clock was set back", async () => {
    await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    vi.setSystemTime(START + 5 * MINUTE + 1);
    await newBlock();
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 6);
    vi.setSystemTime(START);
    await newBlock();
    expect(count("checkChain")).toBe(3);
  });

  it("tries a failed check again at the next block", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await settleChain(failed("no independent server could confirm the chain tip"));
    vi.setSystemTime(START + MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5, [1]); // a failed proof is tried again too
    vi.setSystemTime(START + 2 * MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(3);
    await pass(BASE + 6);
    expect(api.current.line?.kind).toBe("verified");
  });

  it("tries again at the next block when a check fails after one that ended verified", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await pass(BASE + 5);
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    await settleChain(failed("the server did not answer the check"));
    vi.setSystemTime(START + MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(3);
  });

  it("asks for word of new blocks once a session", async () => {
    const api = await unlocked();
    await liveUpdate();
    expect(count("watchBlocks")).toBe(1);
    act(() => api.current.lock());
    await startUnlock(api);
    await settleScan(load());
    expect(count("watchBlocks")).toBe(2);
  });
});

describe("a minute between checks", () => {
  it("holds a check a new block asks for until a minute after the last one started", async () => {
    await unlocked(row(1, BASE + 1));
    await wait(10_000);
    await settleChain(failed(NO_ANSWER));
    await newBlock();
    expect(count("checkChain")).toBe(1);
    // Counted from the start of the last check, ten seconds before it ended.
    await wait(49_999);
    expect(count("checkChain")).toBe(1);
    await wait(1);
    expect(count("checkChain")).toBe(2);
  });

  it("holds a check a row asks for as well", async () => {
    const api = await unlocked(row(1, 0));
    await pass(BASE + 5);
    await wait(59_999);
    await liveUpdate(row(1, BASE + 1));
    expect(count("checkChain")).toBe(1);
    await wait(1);
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 1: true });
  });

  it("does not hold a Refresh", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await settleChain(failed(NO_ANSWER));
    await newBlock();
    expect(held()).toBe(true);
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(2);
    // Its check is also the one the block asked for: none starts beside it when the minute is up.
    expect(held()).toBe(false);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(2);
    await settleChain(failed(NO_ANSWER));
    // Nor is the next Refresh held, a minute or not.
    await pressRefresh(api);
    await failScan();
    expect(count("checkChain")).toBe(3);
    expect(svc.mostRunning).toBe(1);
  });

  it("starts the held check when the minute is up, once", async () => {
    await unlocked(row(1, BASE + 1));
    await settleChain(failed(NO_ANSWER));
    await newBlock();
    await wait(20_000);
    await newBlock();
    expect(vi.getTimerCount()).toBe(1);
    expect(count("checkChain")).toBe(1);
    await wait(40_000);
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
    await settleChain(failed(NO_ANSWER));
    await wait(10 * MINUTE);
    expect(count("checkChain")).toBe(2);
  });

  it("gives a server that announces a block every second, and never passes, one check a minute", async () => {
    await unlocked(row(1, BASE + 1));
    await settleChain(failed(NO_ANSWER));
    for (let second = 0; second < 5 * 60; second++) {
      await newBlock();
      await wait(1_000);
      if (svc.running > 0) await settleChain(failed(NO_ANSWER));
    }
    expect(count("checkChain")).toBe(1 + 5);
    expect(svc.mostRunning).toBe(1);
  });

  it("does not start a held check that no row asks for any more", async () => {
    await unlocked(row(1, 0));
    await pass(BASE + 5);
    await liveUpdate(row(1, BASE + 1));
    expect(held()).toBe(true);
    await liveUpdate(row(1, 0)); // its block was replaced: unconfirmed again
    await wait(MINUTE);
    expect(count("checkChain")).toBe(1);
    expect(held()).toBe(false);
  });

  it("drops a held check at a lock", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await settleChain(failed(NO_ANSWER));
    await newBlock();
    expect(held()).toBe(true);
    act(() => api.current.lock());
    expect(held()).toBe(false);
    // Nor does it start in the next session, whose first check waits for a scan that works.
    await startUnlock(api);
    await wait(MINUTE);
    expect(count("checkChain")).toBe(1);
  });
});

describe("asking the second operator", () => {
  /** For each check so far, whether the service was told to ask the second operator afresh. */
  const fresh = () => svc.checks.map((check) => check.fresh);

  it("asks afresh for the first check of a session, for Refresh and for a check a new block starts", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await settleChain(failed(NO_ANSWER));
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    await settleChain(failed(NO_ANSWER));
    await wait(MINUTE);
    await newBlock();
    expect(fresh()).toEqual([true, true, true]);
  });

  it("asks afresh for the check that takes a row's place when Refresh is pressed while it runs", async () => {
    const api = await unlocked(row(1, 0));
    await pass(BASE + 5);
    await wait(MINUTE);
    await liveUpdate(row(1, BASE + 1));
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    await settleChain(passed(BASE + 5));
    expect(fresh()).toEqual([true, false, true]);
  });

  it("uses the last answer for a check that a row without a result starts", async () => {
    await unlocked(row(1, 0));
    await pass(BASE + 5);
    await wait(MINUTE);
    await liveUpdate(row(1, BASE + 1)); // a scan shows it confirmed
    expect(fresh()).toEqual([true, false]);
    await settleChain(passed(BASE + 5));
    await liveUpdate(row(2, BASE + 2), row(1, BASE + 1)); // another comes while the proofs are fetched
    await settleProofs();
    await wait(MINUTE);
    expect(fresh()).toEqual([true, false, false]);
    await pass(BASE + 5);
    await wait(MINUTE);
    await liveUpdate(row(3, BASE + 6), row(2, BASE + 2), row(1, BASE + 1)); // and one above the checked tip
    expect(fresh()).toEqual([true, false, false, false]);
  });

  it("uses the last answer for the one further check of a row above the tip", async () => {
    await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    expect(fresh()).toEqual([true, false]);
  });

  it("a row's check does not renew the quiet time", async () => {
    await unlocked(row(1, 0));
    await pass(BASE + 5); // 0:00: the second operator was asked, and the check ended verified
    await wait(4 * MINUTE);
    await newBlock(); // 4:00: in the quiet time, and no scan has shown the payment in this block yet
    await wait(5_000);
    await liveUpdate(row(1, BASE + 6)); // 4:05: its row's check, with the answer of 0:00
    await pass(BASE + 6);
    expect(fresh()).toEqual([true, false]);
    await wait(4 * MINUTE - 5_000);
    // 8:00: the quiet time ended at 5:00, so this block starts its own check, when any wallet would.
    await newBlock();
    expect(fresh()).toEqual([true, false, true]);
    await pass(BASE + 7);
    await wait(5_000);
    // 8:05: a second payment, in that block. Its row's check has the answer of 8:00 to use.
    await liveUpdate(row(2, BASE + 7), row(1, BASE + 6));
    await wait(MINUTE);
    expect(fresh()).toEqual([true, false, true, false]);
  });

  it("a check that does not end verified ends the quiet time, also a row's", async () => {
    await unlocked(row(1, 0));
    await pass(BASE + 5);
    await wait(MINUTE);
    await liveUpdate(row(1, BASE + 1));
    await pass(BASE + 5, [1]);
    expect(fresh()).toEqual([true, false]);
    // Two minutes after the check that asked afresh and ended verified: but the last check did not.
    await wait(MINUTE);
    await newBlock();
    expect(fresh()).toEqual([true, false, true]);
  });

  it("a block in the quiet time starts a row's check for a row left above the tip", async () => {
    await unlocked(row(1, BASE + 6));
    await pass(BASE + 5);
    await wait(MINUTE);
    await pass(BASE + 5);
    expect(held()).toBe(false);
    // Two minutes after a check that ended verified: the block alone does not make the wallet ask afresh.
    await wait(MINUTE);
    await newBlock();
    expect(fresh()).toEqual([true, false, false]);
  });

  it("a block with no reason of its own leaves a held check to its row", async () => {
    const api = await unlocked(row(1, 0));
    await pass(BASE + 5);
    await liveUpdate(row(1, BASE + 1));
    expect(held()).toBe(true);
    // Within five minutes of a check that ended verified: only the row gives this block a reason to check.
    await newBlock();
    expect(vi.getTimerCount()).toBe(1);
    await wait(MINUTE);
    expect(fresh()).toEqual([true, false]);
    await pass(BASE + 5);
    expect(marks(api)).toEqual({ 1: true });
  });

  it("asks afresh when a block asked for a held check, whoever else did", async () => {
    await unlocked(row(2, 0), row(1, BASE + 1));
    await pass(BASE + 5, [1]);
    // A row asks first, then a block.
    await liveUpdate(row(2, BASE + 2), row(1, BASE + 1));
    await newBlock();
    await wait(MINUTE);
    expect(fresh()).toEqual([true, true]);
    await pass(BASE + 5, [1]);
    // A block asks first, then a row.
    await newBlock();
    await liveUpdate(row(3, BASE + 3), row(2, BASE + 2), row(1, BASE + 1));
    expect(vi.getTimerCount()).toBe(1);
    await wait(MINUTE);
    expect(fresh()).toEqual([true, true, true]);
  });
});

describe("a check that is still running", () => {
  it.each(["chain", "proofs"])("drops a check that is still running when the wallet locks (%s)", async (stage) => {
    const api = await unlocked(row(1, BASE + 1));
    if (stage === "proofs") await settleChain(passed(BASE + 5));
    const settleOld = async () => {
      if (stage === "chain") await act(async () => svc.checks[0].resolve(passed(BASE + 5)));
      // After a lock the service answers that the server gave no proof.
      else await act(async () => svc.proofs[0].resolve(results([row(1, BASE + 1)], BASE + 5, [1])));
    };
    act(() => api.current.lock());
    await startUnlock(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(2);
    await settleOld();
    expect(api.current.chain).toBeNull();
    expect(api.current.proofs).toBeNull();
    expect(words(api)).toBe("Checking the chain…");
    expect(marks(api)).toEqual({ 1: undefined });
    // The old one's end does not count as the end of the new one.
    vi.setSystemTime(START + 2 * MINUTE);
    await newBlock();
    expect(count("checkChain")).toBe(2);
    expect(held()).toBe(false);
    expect(count("proveRows")).toBe(stage === "chain" ? 0 : 1);
    await pass(BASE + 6);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
  });

  it("shows nothing of a check that ends while the wallet is locked", async () => {
    const api = await unlocked(row(1, BASE + 1));
    act(() => api.current.lock());
    await settleChain(passed(BASE + 5));
    expect(count("proveRows")).toBe(0);
    expect(api.current.chain).toBeNull();
    await startUnlock(api);
    expect(words(api)).toBe("Checking the chain…");
  });

  it("drops a check that is still running when the server changes", async () => {
    const api = await unlocked(row(1, BASE + 1));
    await act(async () => {
      void api.current.updateSettings({ customEndpoint: "wss://other.example" });
      await vi.waitFor(() => expect(count("scan")).toBe(2));
    });
    await act(async () => svc.checks[0].resolve(failed("the server did not answer the check")));
    expect(api.current.chain).toBeNull();
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(2);
    expect(words(api)).toBe("Checking the chain…");
    await pass(BASE + 6);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
  });

  it("holds up neither a refresh nor a payment while a check never ends", async () => {
    const api = await unlocked(row(1, BASE + 1));
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = api.current.refresh();
    });
    await settleScan(load(row(1, BASE + 1)));
    await act(() => refreshing);
    expect(api.current.scanning).toBe(false);
    await act(async () => {
      const plan = await api.current.prepareSend("1y", 1n);
      await expect(api.current.broadcastPayment(plan, RIGHT)).resolves.toEqual({ txid: PLAN.txid, fee: 1n });
    });
    expect(count("checkChain")).toBe(1);
    expect(svc.running).toBe(1);
  });
});

describe("where nothing is checked", () => {
  it("starts no check for a wrong password", async () => {
    const api = await atUnlock();
    await act(async () => {
      await expect(api.current.unlock("a wrong password")).rejects.toThrow("Incorrect password");
    });
    expect(svc.built).toBe(0);
    expect(svc.calls).toEqual([]);
  });

  it("checks nothing on testnet", async () => {
    saveSettings({ network: "testnet" });
    const api = await unlocked(row(1, BASE + 1));
    await pressRefresh(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(api.current.scan?.history).toHaveLength(1);
    expect(api.current.line).toBeNull();
    expect(count("checkChain")).toBe(0);
    expect(count("watchBlocks")).toBe(0);
  });

  it("does not check a testnet server while the switch to mainnet is still being saved", async () => {
    saveSettings({ network: "testnet" });
    const api = await unlocked(row(1, BASE + 1));
    let release!: () => void;
    saving.held = new Promise((resolve) => (release = resolve));
    await act(async () => void api.current.updateSettings({ network: "mainnet" }));
    expect(api.current.settings.network).toBe("mainnet");
    await liveUpdate(row(1, BASE + 1));
    expect(count("checkChain")).toBe(0);
    await act(async () => {
      release();
      await vi.waitFor(() => expect(count("scan")).toBe(3));
    });
    await settleScan(load(row(1, BASE + 1)));
    expect(count("checkChain")).toBe(1);
  });
});

describe("the end of a session", () => {
  it("forgets the check at a lock, checks afresh after the next unlock, and saves nothing", async () => {
    const api = await atUnlock();
    await startUnlock(api);
    const keys = [...disk.keys()].sort();
    await settleScan(load(row(1, BASE + 1)));
    await pass(BASE + 5);
    expect(api.current.line?.kind).toBe("verified");
    act(() => api.current.lock());
    expect(api.current.chain).toBeNull();
    expect(api.current.proofs).toBeNull();
    await startUnlock(api);
    await settleScan(load(row(1, BASE + 1)));
    expect(marks(api)).toEqual({ 1: undefined });
    expect(words(api)).toBe("Checking the chain…");
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 5);
    expect(api.current.line?.kind).toBe("verified");
    expect([...disk.keys()].sort()).toEqual(keys);
  });

  it("forgets at a lock that the last refresh failed", async () => {
    const api = await unlocked();
    await act(async () => svc.onChange!());
    await failScan();
    expect(words(api)).toBe("Not refreshed");
    act(() => api.current.lock());
    await startUnlock(api);
    expect(words(api)).toBe("Checking the chain…");
  });
});
