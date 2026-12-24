// @vitest-environment jsdom
// The features that meet in the app state, in one wallet: a payment's record
// and the order of a send (safer sending), the names check, the arrival note
// and the chain check. Each has its own tests; these are about them together.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";
import { CHECKPOINT, proofCandidates, type ChainResult, type TxProof } from "../lib/spv";
import type { OwnName, OwnNamesResult } from "../lib/ownNames";
import type { HistoryItem, ScanResult, WalletAddress } from "../lib/walletService";

const RIGHT = "the right password";
const START = new Date("2026-12-24T12:00:00Z").getTime();
const MINUTE = 60_000;
const BASE = CHECKPOINT.height;

/**
 * The real timer, kept from before any test fakes the app's: one turn of it
 * lets everything the app has started run on until it waits for a stand-in.
 * The clock the app reads stays where the test put it.
 */
const realSetTimeout = globalThis.setTimeout;
const turn = () => new Promise<void>((done) => realSetTimeout(done, 0));

const disk = vi.hoisted(() => new Map<string, unknown>());
/** Whether saving the record of payments fails, as when the disk is full. */
const store = vi.hoisted(() => ({ recordFails: false }));

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

/** What the app asked for, in order, over all its services; the test settles each call. */
const svc = vi.hoisted(() => ({
  disposed: 0,
  calls: [] as string[],
  scans: [] as Pending<unknown>[],
  checks: [] as (Pending<unknown> & { fresh: boolean })[],
  proofs: [] as (Pending<unknown> & { rows: unknown[]; tip: number })[],
  names: [] as (Pending<unknown> & { asked: string[]; signal: AbortSignal })[],
  /** Questions whether the server has a payment. */
  known: [] as (Pending<unknown> & { txid: string })[],
  /** Payments handed to the server, each with the record as it was stored at that moment. */
  sends: [] as (Pending<unknown> & { txid: string; onRecord: unknown })[],
  /** What each review was built from. */
  builds: [] as { utxos: unknown; mustSpend: unknown }[],
  /** What the question about the window's focus is answered with. */
  focus: false as boolean | Promise<boolean>,
  /** What the search for used addresses finds. */
  search: null as number | null | Promise<number | null>,
  onChange: null as (() => void) | null,
}));

/** The app's Rust storage commands, over an in-memory "disk" that keeps a copy, as the real file does. */
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { key: string; value?: unknown }) => {
    const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
    if (cmd === "storage_get") return disk.has(args.key) ? copy(disk.get(args.key)) : null;
    if (cmd === "storage_set") {
      if (args.key === "unsettledPayment") {
        // Tauri rejects with the command's error string.
        if (store.recordFails) throw "The wallet file could not be read or saved";
        svc.calls.push("record saved");
      }
      return void disk.set(args.key, copy(args.value));
    }
    if (cmd === "storage_delete") return void disk.delete(args.key);
    throw new Error(`unexpected command ${cmd}`);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/attention", () => ({
  windowFocused: async () => {
    svc.calls.push("windowFocused");
    return svc.focus;
  },
  announceArrival: async () => void svc.calls.push("announceArrival"),
}));
vi.mock("../lib/crypto", () => ({
  decryptPayload: async () => ({ mnemonic: TEST_MNEMONIC, coinType: 512 }),
  encryptPayload: async () => ({ v: 1 }),
}));
vi.mock("../lib/walletService", async (importOriginal) => {
  function pending<T extends object>(name: string, list: (Pending<unknown> & T)[], extra: T) {
    svc.calls.push(name);
    return new Promise((resolve, reject) => list.push({ resolve, reject, ...extra }));
  }
  return {
    // How a coin is spelled is the real module's own.
    coinOf: (await importOriginal<typeof import("../lib/walletService")>()).coinOf,
    WalletService: class {
      network: string;
      client: { endpoint: string };
      constructor(_hd: unknown, _receiveIndex: number, network: string, endpoint: string) {
        this.network = network;
        this.client = { endpoint };
      }
      scan = () => pending("scan", svc.scans, {});
      checkChain = (fresh: boolean) => pending("checkChain", svc.checks, { fresh });
      proveRows = (rows: unknown[], chain: { tip: number }) =>
        pending("proveRows", svc.proofs, { rows, tip: chain.tip });
      paymentKnown = (txid: string) => pending("paymentKnown", svc.known, { txid });
      buildPayment = (utxos: unknown, _to: string, _amount: bigint, mustSpend?: string) => {
        svc.calls.push("buildPayment");
        svc.builds.push({ utxos, mustSpend });
        return PLAN;
      };
      broadcastPayment = (plan: { txid: string }) =>
        pending("broadcast", svc.sends, { txid: plan.txid, onRecord: disk.get("unsettledPayment") });
      async watchBlocks() {
        svc.calls.push("watchBlocks");
      }
      async subscribe(onChange: () => void) {
        svc.calls.push("subscribe");
        svc.onChange = onChange;
      }
      async probeForUsedAddresses() {
        return svc.search;
      }
      async provenChain() {
        return "mainnet";
      }
      onConnection() {}
      async connect() {}
      expandTo() {}
      dispose() {
        svc.disposed += 1;
      }
      maxSendable() {
        return 0n;
      }
      get firstAddress() {
        return "1FirstOfThisWallet";
      }
      get currentAddress() {
        return { address: "1receive0", path: "m", index: 0 };
      }
      get addresses() {
        return [];
      }
    },
  };
});
// Only the part that asks servers is stood in for.
vi.mock("../lib/ownNames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ownNames")>()),
  findOwnNames: vi.fn(),
}));

import { findOwnNames } from "../lib/ownNames";
import { AppProvider, NotSentError, useApp } from "./AppContext";

const find = findOwnNames as Mock<typeof findOwnNames>;

type Api = { current: ReturnType<typeof useApp> };

const id = (n: number) => n.toString(16).padStart(64, "0");

/** The record's key of the wallet that is open, on the chain its server serves. */
const KEY = "mainnet.1FirstOfThisWallet";
/** A coin of the wallet's, and the transaction that made it. */
const COIN_TX = "c0".repeat(32);
const COIN = `${COIN_TX}:0`;
const COIN_UTXO = { txid: COIN_TX, vout: 0, value: 10n, address: "1receive0" };
/** An earlier payment on that coin that got no clear answer. */
const EARLIER = "ab".repeat(32);
/** The payment every review here builds. */
const PLAN = { hex: "00", txid: "cd".repeat(32), to: "1y", amount: 1n, fee: 1n, change: 0n, outputs: [], coin: COIN };

/** A bound payment received, in the block at `height` (0: not in a block yet). */
function row(n: number, height: number): HistoryItem {
  return { txid: id(n), height, time: 0, direction: "received", net: 1000n, counterparty: null, bound: true };
}
/** The wallet's own payment PLAN, as a server lists it that takes its change for money received. */
const OWN_ROW: HistoryItem = { ...row(0, 0), txid: PLAN.txid };

const address = (name: string, change: number, used: boolean): WalletAddress => ({
  address: name,
  change,
  index: 0,
  used,
});
/** Asked about as ["1receive0"]. */
const ADDRESSES = [address("1receive0", 0, true), address("1change0", 1, false)];
/** The change address has been used since: asked about as ["1receive0", "1change0"]. */
const MORE = [address("1receive0", 0, true), address("1change0", 1, true)];

/** A scan with these rows. `more`: coins, and transactions the server lists without a row. */
function load(
  history: HistoryItem[],
  walletAddresses = ADDRESSES,
  confirmed = 0n,
  more: { utxos?: unknown[]; listed?: string[] } = {},
): ScanResult {
  return {
    confirmed,
    unconfirmed: 0n,
    utxos: (more.utxos ?? []) as ScanResult["utxos"],
    history,
    tokens: [],
    perAddress: {},
    listed: [...history.map((r) => r.txid), ...(more.listed ?? [])],
    listedConfirmed: history.filter((r) => r.height > 0).map((r) => r.txid),
    listedTokens: [],
    walletAddresses,
  };
}

function passed(tip: number): ChainResult {
  return { ok: true, tip, tipHash: "", checked: tip - BASE, reason: "", merkleRoots: new Map() };
}

/** What the service answers for these rows against a chain that ends at `tip`: every one proven. */
function results(rows: HistoryItem[], tip: number): Map<string, TxProof> {
  return new Map(
    proofCandidates(rows)
      .filter(({ height }) => height <= tip)
      .map(({ txid, height }) => [txid, { verified: true, reason: "", height }]),
  );
}

const ALICE: OwnName = { name: "alice.rxd", paysYou: true, address: "1receive0", inGrace: false };
const BOB: OwnName = { name: "bob.rxd", paysYou: true, address: "1receive0", inGrace: false };
const ok = (...names: OwnName[]): OwnNamesResult => ({ status: "ok", names });

const count = (name: string) => svc.calls.filter((c) => c === name).length;
/** The mark on each row on screen, by the row's number. */
const marks = (api: Api) =>
  Object.fromEntries((api.current.scan?.history ?? []).map((r) => [parseInt(r.txid, 16), r.verified]));

/** Do this, then let the app run on until it waits for a stand-in again. */
const run = (step: () => void) =>
  act(async () => {
    step();
    await turn();
  });
const settleScan = (result: ScanResult) => run(() => svc.scans.at(-1)!.resolve(result));
const settleChain = (chain: ChainResult) => run(() => svc.checks.at(-1)!.resolve(chain));
const settleProofs = () =>
  run(() => {
    const asked = svc.proofs.at(-1)!;
    asked.resolve(results(asked.rows as HistoryItem[], asked.tip));
  });
/** The newest chain check passes to its end, every row proven. */
async function pass(tip: number) {
  await settleChain(passed(tip));
  await settleProofs();
}
const settleNames = (result: OwnNamesResult) => run(() => svc.names.at(-1)!.resolve(result));
/** The server answers the newest question whether it has a payment. */
const answerKnown = (has: boolean) => run(() => svc.known.at(-1)!.resolve(has));
/** The server answers for the payment it was handed, with its ID. */
const answerSend = () =>
  run(() => {
    const sent = svc.sends.at(-1)!;
    sent.resolve(sent.txid);
  });
/** A live update from the server: a scan starts. */
const liveScan = () => run(() => svc.onChange!());
const pressRefresh = (api: Api) => run(() => void api.current.refresh());
/** Time passes: the clock moves on, and whatever was waiting for it starts. */
const wait = (ms: number) => run(() => void vi.advanceTimersByTime(ms));

/** What a call the test does not wait for came to: its value, or the error that stopped it. */
type Outcome = { value?: unknown };
function follow(call: Promise<unknown>): Outcome {
  const outcome: Outcome = {};
  call.then(
    (value) => (outcome.value = value),
    (error) => (outcome.value = error),
  );
  return outcome;
}
/** Ask for a payment to review. */
async function startReview(api: Api): Promise<Outcome> {
  let outcome!: Outcome;
  await run(() => (outcome = follow(api.current.prepareSend("1y", 1n))));
  return outcome;
}
/** Confirm the reviewed payment with the password. */
async function startSend(api: Api): Promise<Outcome> {
  let outcome!: Outcome;
  await run(() => (outcome = follow(api.current.broadcastPayment(PLAN, RIGHT))));
  return outcome;
}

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
  await run(() => {});
  expect(api.current?.phase).toBe("unlock");
  return api as Api;
}

/** Unlock, and leave the first scan to be settled. */
async function startUnlock(api: Api) {
  const before = count("scan");
  await run(() => void api.current.unlock(RIGHT));
  expect(count("scan")).toBe(before + 1);
}

/** An unlocked wallet with these rows: its first chain check and its first names check are running. */
async function unlocked(rows: HistoryItem[]): Promise<Api> {
  const api = await atUnlock();
  await startUnlock(api);
  await settleScan(load(rows));
  expect(svc.onChange).not.toBeNull();
  return api;
}

/** The same, with the first chain check passed (every row proven) and the first names check answered. */
async function settled(rows: HistoryItem[], tip: number): Promise<Api> {
  const api = await unlocked(rows);
  await pass(tip);
  await settleNames(ok(ALICE));
  return api;
}

/** An earlier payment on COIN is on record with no clear answer. */
function onRecord() {
  const record = { [KEY]: { txid: EARLIER, coin: COIN, at: Date.now() } };
  disk.set("unsettledPayment", record);
  return record;
}

beforeEach(() => {
  // The clock and the app's timers are the test's to move.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START });
  disk.clear();
  disk.set("vault", { v: 1 });
  // Never auto-lock, and notifications on: the question about the focus shows when an arrival was noted.
  disk.set("settings", {
    network: "mainnet",
    customEndpoint: "",
    receiveIndex: 0,
    autoLockMinutes: 0,
    notifyArrivals: true,
  });
  store.recordFails = false;
  Object.assign(svc, {
    disposed: 0,
    calls: [],
    scans: [],
    checks: [],
    proofs: [],
    names: [],
    known: [],
    sends: [],
    builds: [],
    focus: false,
    search: null,
    onChange: null,
  });
  find.mockReset();
  // It answers only when the test says so, even after it was told to stop.
  find.mockImplementation((asked, _own, options) => {
    svc.calls.push("findOwnNames");
    return new Promise((resolve, reject) =>
      svc.names.push({
        resolve: resolve as (value: unknown) => void,
        reject,
        asked: [...asked],
        signal: options!.signal!,
      }),
    );
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("a scan that is put on screen", () => {
  it("takes its steps in order, each once", async () => {
    const api = await unlocked([row(1, BASE + 1)]);
    // On the way in: the names check, then the chain check, each started and none waited for.
    expect(svc.calls).toEqual(["scan", "findOwnNames", "checkChain", "subscribe", "watchBlocks"]);
    expect(svc.checks[0].fresh).toBe(true);
    expect(svc.names[0].asked).toEqual(["1receive0"]);
    expect(api.current.arrivalPending).toBe(false);

    await pass(BASE + 6);
    await settleNames(ok(ALICE));
    expect(marks(api)).toStrictEqual({ 1: true });
    await wait(2 * MINUTE); // so that a row's check is not held
    svc.calls.length = 0;

    // The server pushes a change: a payment in a checked block, and the change address is used now.
    await liveScan();
    await settleScan(load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n));
    // The arrival is noted (the focus is asked about), then the names check starts, then the chain check.
    expect(svc.calls).toEqual(["scan", "windowFocused", "findOwnNames", "checkChain", "announceArrival"]);
    // On screen with the proofs the last check gave: row 1 keeps its mark, row 2 has none yet.
    expect(api.current.scan?.confirmed).toBe(7n);
    expect(marks(api)).toStrictEqual({ 2: undefined, 1: true });
    expect(api.current.arrivalPending).toBe(true);
    expect(svc.names.at(-1)!.asked).toEqual(["1receive0", "1change0"]);
    expect(svc.checks.at(-1)!.fresh).toBe(false); // a row's check

    // The same scan once more: nothing is noted, asked or checked a second time.
    svc.calls.length = 0;
    await liveScan();
    await settleScan(load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n));
    expect(svc.calls).toEqual(["scan"]);
  });

  it("does none of it for a scan that a newer one replaced", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    await wait(2 * MINUTE);
    svc.calls.length = 0;
    await liveScan();
    await liveScan();
    const [older, newer] = svc.scans.slice(-2);
    await run(() => older.resolve(load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n)));
    expect(svc.calls).toEqual(["scan", "scan"]);
    expect(api.current.scan?.confirmed).toBe(0n);
    expect(api.current.arrivalPending).toBe(false);
    await run(() => newer.resolve(load([row(1, BASE + 1)])));
    expect(svc.calls).toEqual(["scan", "scan"]);
    expect(marks(api)).toStrictEqual({ 1: true });
  });

  it("notes arrivals by how far the unlock was when the scan started, not when it ended", async () => {
    let found!: (highest: number | null) => void;
    svc.search = new Promise((resolve) => (found = resolve));
    const api = await atUnlock();
    await startUnlock(api);
    await settleScan(load([row(1, BASE + 1)]));
    // The search for used addresses is still out, and Refresh is pressed.
    expect(svc.calls).toEqual(["scan", "findOwnNames", "checkChain"]);
    await pressRefresh(api);
    // The search ends and finds nothing to add: from here on the unlock has settled.
    await run(() => found(null));
    expect(svc.calls).toEqual(["scan", "findOwnNames", "checkChain", "scan", "subscribe", "watchBlocks"]);

    // Refresh's scan started before that: what it brings was there already.
    await settleScan(load([row(2, 0), row(1, BASE + 1)]));
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
    expect(count("windowFocused")).toBe(0);

    // A scan that starts now brings an arrival.
    await liveScan();
    await settleScan(load([row(3, 0), row(2, 0), row(1, BASE + 1)]));
    expect(api.current.arrivalPending).toBe(true);
    expect(count("windowFocused")).toBe(1);
  });
});

describe("a chain check beside the rest", () => {
  it("changes only the rows' marks when it ends", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    // Long enough for the names to be asked about again, if anything asked for the user.
    await wait(11 * MINUTE);
    await liveScan();
    await settleScan(load([row(2, BASE + 3), row(1, BASE + 1)], ADDRESSES, 7n));
    expect(count("checkChain")).toBe(2);
    // While that check's proofs are fetched, a newer scan is put on screen.
    await settleChain(passed(BASE + 6));
    await liveScan();
    await settleScan(load([row(3, 0), row(2, BASE + 3), row(1, BASE + 1)], ADDRESSES, 9n));
    expect(api.current.arrivalPending).toBe(true);
    const others = () => ["scan", "findOwnNames", "windowFocused", "announceArrival"].map(count);
    const before = others();

    await settleProofs();
    // The newer scan's balance and rows stay: the check brought only the marks.
    expect(marks(api)).toStrictEqual({ 3: undefined, 2: true, 1: true });
    expect(api.current.scan?.confirmed).toBe(9n);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
    expect(api.current.ownNames).toEqual([ALICE]);
    expect(api.current.arrivalPending).toBe(true);
    expect(others()).toEqual(before);
  });

  it("ends while the names check and the question about the focus never answer", async () => {
    svc.focus = new Promise<boolean>(() => {});
    const api = await unlocked([row(1, BASE + 1)]);
    await pass(BASE + 6);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
    await wait(2 * MINUTE);
    await liveScan();
    await settleScan(load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n));
    expect(api.current.arrivalPending).toBe(true);
    expect([count("windowFocused"), count("announceArrival"), count("findOwnNames")]).toEqual([1, 0, 1]);
    await pass(BASE + 6);
    expect(marks(api)).toStrictEqual({ 2: true, 1: true });
  });

  it("never ends, and arrivals are noted and names shown all the same", async () => {
    const api = await unlocked([row(1, BASE + 1)]);
    await settleNames(ok(ALICE));
    expect(api.current.ownNames).toEqual([ALICE]);
    await liveScan();
    await settleScan(load([row(2, 0), row(1, BASE + 1)], MORE, 7n));
    expect(api.current.arrivalPending).toBe(true);
    expect(count("announceArrival")).toBe(1);
    expect(svc.names.at(-1)!.asked).toEqual(["1receive0", "1change0"]);
    await settleNames(ok(ALICE, BOB));
    expect(api.current.ownNames).toEqual([ALICE, BOB]);
    expect(count("checkChain")).toBe(1);
    expect(api.current.chain).toBeNull();
  });

  it("never ends, and a review that has to ask the server and a send go through all the same", async () => {
    const api = await unlocked([row(1, BASE + 1)]);
    onRecord();
    const reviewing = await startReview(api);
    await answerKnown(false);
    await settleScan(load([row(1, BASE + 1)], ADDRESSES, 0n, { utxos: [COIN_UTXO] }));
    expect(reviewing.value).toBe(PLAN);
    expect(svc.builds).toEqual([{ utxos: [COIN_UTXO], mustSpend: COIN }]);

    const sending = await startSend(api);
    await answerSend();
    expect(sending.value).toEqual({ txid: PLAN.txid, fee: 1n });
    expect(count("checkChain")).toBe(1);
    expect(api.current.chain).toBeNull();
  });

  it("runs to its end while a payment is being sent and a review waits for that", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    const sending = await startSend(api);
    const reviewing = await startReview(api);
    expect(count("broadcast")).toBe(1);

    await pressRefresh(api);
    await settleScan(load([row(1, BASE + 1)]));
    expect(count("checkChain")).toBe(2);
    await pass(BASE + 7);
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 7 });
    // Neither had ended by then.
    expect([sending.value, reviewing.value]).toEqual([undefined, undefined]);

    await answerSend();
    expect(sending.value).toEqual({ txid: PLAN.txid, fee: 1n });
    expect(reviewing.value).toBe(PLAN);
  });
});

describe("Refresh", () => {
  it("checks the chain afresh at once, and asks for the names when that is due", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    // Ten seconds on: a block's or a row's check would be held, and the names were asked a moment ago.
    await wait(10_000);
    svc.calls.length = 0;
    await pressRefresh(api);
    await settleScan(load([row(1, BASE + 1)]));
    expect(svc.calls).toEqual(["scan", "checkChain"]);
    expect(svc.checks.at(-1)!.fresh).toBe(true);
    await pass(BASE + 7);

    // Eleven minutes on the same list is asked about again, because the user asked.
    await wait(11 * MINUTE);
    svc.calls.length = 0;
    await pressRefresh(api);
    await settleScan(load([row(1, BASE + 1)]));
    expect(svc.calls).toEqual(["scan", "checkChain", "findOwnNames"]);
    expect(svc.checks.at(-1)!.fresh).toBe(true);
    expect(svc.names.at(-1)!.asked).toEqual(["1receive0"]);
  });
});

describe("the way in", () => {
  it("does each thing once, also when the search for used addresses widens the wallet", async () => {
    svc.search = 3;
    const api = await atUnlock();
    await startUnlock(api);
    await settleScan(load([row(1, BASE + 1)]));
    // The widened wallet's scan brings a payment that was there already.
    await settleScan(load([row(2, BASE + 2), row(1, BASE + 1)]));
    expect(svc.calls).toEqual(["scan", "findOwnNames", "checkChain", "scan", "subscribe", "watchBlocks"]);
    expect(svc.checks[0].fresh).toBe(true);
    expect(api.current.arrivalPending).toBe(false);
    expect(api.current.settings.receiveIndex).toBe(3);

    // From here on a new payment is an arrival.
    await liveScan();
    await settleScan(load([row(3, 0), row(2, BASE + 2), row(1, BASE + 1)]));
    expect(api.current.arrivalPending).toBe(true);
    expect(count("windowFocused")).toBe(1);
  });
});

describe("a lock", () => {
  it("forgets what every feature kept of the session, lets nothing of it back, and leaves the payment record", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    // Within the minute: the row's check is held. The names check for the new list runs, and a scan too.
    await liveScan();
    await settleScan(load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n));
    await liveScan();
    expect(count("checkChain")).toBe(1);
    expect(vi.getTimerCount()).toBe(2); // the held check, and the names' own timer
    expect(api.current.line).toEqual({ kind: "verified", tip: BASE + 6 });
    expect(api.current.ownNames).toEqual([ALICE]);
    expect(api.current.arrivalPending).toBe(true);
    const record = onRecord();

    await run(() => api.current.lock());
    expect(api.current.phase).toBe("unlock");
    expect(api.current.scan).toBeNull();
    expect(api.current.chain).toBeNull();
    expect(api.current.proofs).toBeNull();
    expect(api.current.line).toEqual({ kind: "checking" });
    expect(api.current.ownNames).toEqual([]);
    expect(api.current.arrivalPending).toBe(false);
    expect(svc.names.at(-1)!.signal.aborted).toBe(true);
    expect(svc.disposed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(disk.get("unsettledPayment")).toEqual(record);

    // What the old session still had out comes back, and time passes: nothing is shown or asked.
    const calls = [...svc.calls];
    await settleScan(load([row(9, BASE + 4)], MORE, 99n));
    await settleNames(ok(BOB));
    await wait(10 * MINUTE);
    expect(svc.calls).toEqual(calls);
    expect(api.current.scan).toBeNull();
    expect(api.current.chain).toBeNull();
    expect(api.current.ownNames).toEqual([]);
    expect(api.current.arrivalPending).toBe(false);
    expect(disk.get("unsettledPayment")).toEqual(record);

    // A new session starts from nothing: its first check asks afresh, the list is sent once more,
    // the old proofs are gone and what is there was there already.
    svc.calls.length = 0;
    await startUnlock(api);
    await settleScan(load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n));
    expect(svc.calls).toEqual(["scan", "findOwnNames", "checkChain", "subscribe", "watchBlocks"]);
    expect(svc.checks.at(-1)!.fresh).toBe(true);
    expect(marks(api)).toStrictEqual({ 2: undefined, 1: undefined });
    expect(api.current.arrivalPending).toBe(false);
    expect(api.current.ownNames).toEqual([]);
  });

  it("throws away a chain check that was running, with the names check beside it", async () => {
    const api = await unlocked([row(1, BASE + 1)]);
    await settleChain(passed(BASE + 6)); // its proofs are being fetched
    expect(count("proveRows")).toBe(1);
    await run(() => api.current.lock());
    const calls = [...svc.calls];
    await settleProofs();
    await settleNames(ok(ALICE));
    await wait(10 * MINUTE);
    expect(svc.calls).toEqual(calls);
    expect(api.current.scan).toBeNull();
    expect(api.current.chain).toBeNull();
    expect(api.current.proofs).toBeNull();
    expect(api.current.ownNames).toEqual([]);

    // The next session checks the chain for itself: the old check no longer counts as running.
    svc.calls.length = 0;
    await startUnlock(api);
    await settleScan(load([row(1, BASE + 1)]));
    expect(svc.calls).toEqual(["scan", "findOwnNames", "checkChain", "subscribe", "watchBlocks"]);
    expect(svc.checks.at(-1)!.fresh).toBe(true);
  });

  it("ends a review whose own refresh is still out with 'Wallet is locked', and the payment stays on record", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    const record = onRecord();
    const reviewing = await startReview(api);
    await answerKnown(false);
    expect(count("scan")).toBe(2); // the review's own refresh
    await run(() => api.current.lock());
    // The service refuses once the wallet has locked.
    await run(() => svc.scans.at(-1)!.reject(new Error("the client is locked")));
    expect((reviewing.value as Error).message).toBe("Wallet is locked");
    expect(svc.builds).toEqual([]);
    expect(disk.get("unsettledPayment")).toEqual(record);
    expect(api.current.scan).toBeNull();
    expect(api.current.arrivalPending).toBe(false);
  });
});

describe("the refresh a review makes for an earlier payment", () => {
  it("is built from, but is not put on screen, notes no arrival, and starts no names check and no chain check", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    await wait(2 * MINUTE); // so that a row's check would not be held
    onRecord();
    svc.calls.length = 0;

    const reviewing = await startReview(api);
    await answerKnown(false);
    // What the refresh finds: a payment in a checked block, on an address not asked about before.
    const refreshed = load([row(2, BASE + 3), row(1, BASE + 1)], MORE, 7n, { utxos: [COIN_UTXO] });
    await settleScan(refreshed);
    expect(svc.calls).toEqual(["paymentKnown", "scan", "buildPayment"]);
    expect(reviewing.value).toBe(PLAN);
    expect(svc.builds).toEqual([{ utxos: refreshed.utxos, mustSpend: COIN }]);
    // The screen is as it was.
    expect(api.current.scan?.confirmed).toBe(0n);
    expect(marks(api)).toStrictEqual({ 1: true });
    expect(api.current.arrivalPending).toBe(false);

    // The server's own notice of the same change goes the app's way: each step, once.
    svc.calls.length = 0;
    await liveScan();
    await settleScan(refreshed);
    expect(svc.calls).toEqual(["scan", "windowFocused", "findOwnNames", "checkChain", "announceArrival"]);
    expect(api.current.scan?.confirmed).toBe(7n);
    expect(marks(api)).toStrictEqual({ 2: undefined, 1: true });
    expect(api.current.arrivalPending).toBe(true);
    expect(svc.names.at(-1)!.asked).toEqual(["1receive0", "1change0"]);
    expect(svc.checks.at(-1)!.fresh).toBe(false);
  });

  it("leaves an arrival it was the first to see to the app's own scan, which announces it", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    onRecord();
    svc.calls.length = 0;

    const reviewing = await startReview(api);
    await answerKnown(false);
    // The coin is gone and the server knows the coin: something else spent it. A payment came in meanwhile.
    const after = load([row(2, 0), row(1, BASE + 1)], ADDRESSES, 5n, { listed: [COIN_TX] });
    await settleScan(after);
    await answerKnown(false); // asked once more before the payment is let go
    expect(svc.calls).toEqual(["paymentKnown", "scan", "paymentKnown", "scan", "buildPayment"]);
    expect(reviewing.value).toBe(PLAN);
    expect(disk.has("unsettledPayment")).toBe(false);
    expect(api.current.arrivalPending).toBe(false);

    // The scan that brings the screen up to date.
    await settleScan(after);
    expect(api.current.scan?.confirmed).toBe(5n);
    expect(api.current.arrivalPending).toBe(true);
    expect(count("announceArrival")).toBe(1);
  });
});

describe("a payment that is sent", () => {
  it("is on record, and marked as seen, by the time the server is asked to send it", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    svc.calls.length = 0;
    const sending = await startSend(api);
    expect(svc.calls).toEqual(["record saved", "broadcast"]);
    expect(svc.sends[0].onRecord).toEqual({ [KEY]: { txid: PLAN.txid, coin: COIN, at: START } });

    // Before the server answers, it lists the payment as money received: that is no arrival.
    await liveScan();
    await settleScan(load([OWN_ROW, row(1, BASE + 1)]));
    expect(api.current.scan?.history).toHaveLength(2);
    expect(api.current.arrivalPending).toBe(false);
    expect(count("windowFocused")).toBe(0);

    await answerSend();
    expect(sending.value).toEqual({ txid: PLAN.txid, fee: 1n });
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("is not sent, and not marked as seen, when its record cannot be saved", async () => {
    const api = await settled([row(1, BASE + 1)], BASE + 6);
    store.recordFails = true;
    const sending = await startSend(api);
    expect(sending.value).toBeInstanceOf(NotSentError);
    expect((sending.value as Error).message).toBe("Couldn't save the payment record, so nothing was sent.");
    expect(count("broadcast")).toBe(0);

    // Its ID was not marked: a payment with that ID in a later scan counts like any other.
    await liveScan();
    await settleScan(load([OWN_ROW, row(1, BASE + 1)]));
    expect(api.current.arrivalPending).toBe(true);
  });
});
