// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { TEST_MNEMONIC } from "../test/fixtures";

type AnyFn = Mock<(...args: any[]) => any>;
const RIGHT = "the right password";
const disk = vi.hoisted(() => new Map<string, unknown>());
/** What the store saved and what the server was sent, in the order it happened. */
const calls = vi.hoisted(() => [] as string[]);
/** Which store commands fail, as when the disk is full: none, unless a test says so. */
const store = vi.hoisted(() => ({ fails: (_cmd: string, _key: string): boolean => false }));
const svc = vi.hoisted(() => ({
  firstAddress: "",
  provenChain: null as unknown as AnyFn,
  paymentKnown: null as unknown as AnyFn,
  buildPayment: null as unknown as AnyFn,
  buildTokenTransfer: null as unknown as AnyFn,
  broadcastPayment: null as unknown as AnyFn,
}));

/**
 * The app's Rust storage commands, over an in-memory "disk". Like the real
 * file it keeps a copy, and a change takes a moment: one that nobody waited
 * for has not happened yet.
 */
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: { key: string; value?: unknown }) => {
    const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
    if (cmd !== "storage_get") await new Promise((written) => setTimeout(written));
    // Tauri rejects with the command's error string.
    if (store.fails(cmd, args.key)) throw "The wallet file could not be read or saved";
    if (cmd === "storage_get") return disk.has(args.key) ? copy(disk.get(args.key)) : null;
    if (cmd === "storage_set") {
      disk.set(args.key, copy(args.value));
      return void calls.push(`save ${args.key}`);
    }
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
    provenChain = () => svc.provenChain();
    paymentKnown = (txid: string) => svc.paymentKnown(txid);
    buildPayment = (...a: unknown[]) => svc.buildPayment(...a);
    buildTokenTransfer = (...a: unknown[]) => svc.buildTokenTransfer(...a);
    broadcastPayment = (p: unknown) => svc.broadcastPayment(p);
    onConnection() {}
    async connect() {}
    async scan() {
      return { confirmed: 0n, unconfirmed: 0n, utxos: [], history: [], tokens: [], perAddress: {} };
    }
    async probeForUsedAddresses() {
      return null;
    }
    async subscribe() {}
    dispose() {}
    maxSendable() {
      return 0n;
    }
    get firstAddress() {
      return svc.firstAddress;
    }
    get currentAddress() {
      return { address: "1x", path: "m", index: 0, wif: "secret" };
    }
    get addresses() {
      return [];
    }
  },
}));

import { AppProvider, EarlierPaymentSentError, NotSentError, friendly, useApp } from "./AppContext";

type Api = { current: ReturnType<typeof useApp> };

/** Stands in for the first receive address of the wallet that is open. */
const FIRST = "1FirstOfThisWallet";
const KEY = `mainnet.${FIRST}`;
const PLAN = { hex: "00", txid: "ab".repeat(32), to: "1y", amount: 1n, fee: 1n, change: 0n, outputs: [], coin: `${"c0".repeat(32)}:0` };
/** What is on record for PLAN while it has no clear answer. */
const RECORD = { txid: PLAN.txid, coin: PLAN.coin };
/** Another payment's record, for a wallet or chain that is not open. */
const THEIRS = { txid: "11".repeat(32), coin: `${"22".repeat(32)}:1` };
const TIMED_OUT = "Request timed out: blockchain.transaction.broadcast";
const wentOut = (txid: string) =>
  `Your previous payment went out after all (transaction ${txid}). Check your balance before sending again.`;

beforeEach(() => {
  disk.clear();
  disk.set("vault", { v: 1 });
  calls.length = 0;
  store.fails = () => false;
  svc.firstAddress = FIRST;
  svc.provenChain = vi.fn(async () => "mainnet");
  svc.paymentKnown = vi.fn();
  svc.buildPayment = vi.fn(() => PLAN);
  svc.buildTokenTransfer = vi.fn();
  svc.broadcastPayment = vi.fn(async () => {
    calls.push("broadcast");
    throw new Error(TIMED_OUT);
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
  return api as Api;
}

/** Ask for a payment to review: the plan, or the error that stopped it. */
async function review(api: Api): Promise<unknown> {
  let outcome: unknown;
  await act(async () => {
    outcome = await api.current.prepareSend("1y", 1n).catch((e: unknown) => e);
  });
  return outcome;
}

/** Confirm a reviewed payment with the password: the result, or the error that stopped it. */
async function confirm(api: Api, plan = PLAN): Promise<unknown> {
  let outcome: unknown;
  await act(async () => {
    outcome = await api.current.broadcastPayment(plan, RIGHT).catch((e: unknown) => e);
  });
  return outcome;
}

/** Review a payment and confirm it. The server gives no answer, unless a test says otherwise. */
async function send(api: Api): Promise<unknown> {
  expect(await review(api)).toBe(PLAN);
  return confirm(api);
}

/**
 * Review a payment and confirm it, up to where the server has it and has not
 * answered. Gives the two ways the send can end, and its outcome once it has.
 */
async function sendInFlight(api: Api) {
  expect(await review(api)).toBe(PLAN);
  let answer!: (txid: string) => void;
  let fail!: (e: Error) => void;
  svc.broadcastPayment.mockImplementation(
    () =>
      new Promise<string>((resolve, reject) => {
        calls.push("broadcast");
        answer = resolve;
        fail = reject;
      }),
  );
  let outcome!: Promise<unknown>;
  await act(async () => {
    outcome = api.current.broadcastPayment(PLAN, RIGHT).catch((e: unknown) => e);
    await waitFor(() => expect(svc.broadcastPayment).toHaveBeenCalled());
  });
  return { answer, fail, outcome };
}

/** Long enough for anything that is not waiting for an answer to have happened. */
async function meanwhile() {
  for (let turn = 0; turn < 5; turn++) await new Promise((next) => setTimeout(next));
}

describe("a payment that is sent", () => {
  it("saves the record before the server is called", async () => {
    const api = await unlocked();
    await send(api);
    expect(calls).toEqual(["save unsettledPayment", "broadcast"]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
  });

  it("sends nothing when the record cannot be saved", async () => {
    const api = await unlocked();
    // The save is refused; or the file cannot even be read, to add the record to it.
    for (const failing of ["storage_set", "storage_get"]) {
      expect(await review(api)).toBe(PLAN);
      store.fails = (cmd, key) => cmd === failing && key === "unsettledPayment";
      const error = await confirm(api);
      store.fails = () => false;
      expect(error).toBeInstanceOf(NotSentError);
      expect((error as Error).message).toBe("Couldn't save the payment record, so nothing was sent.");
      // And the review shows it word for word.
      expect(friendly(error)).toBe("Couldn't save the payment record, so nothing was sent.");
    }
    expect(svc.broadcastPayment).not.toHaveBeenCalled();
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("sends nothing when the record it would save could not be read back", async () => {
    // A backstop: the wallet service spells a coin in lowercase. One in capitals would be dropped when read.
    const plan = { ...PLAN, coin: `${"C0".repeat(32)}:0` };
    const api = await unlocked();
    const error = await confirm(api, plan);
    expect(error).toBeInstanceOf(NotSentError);
    expect((error as Error).message).toBe("Couldn't save the payment record, so nothing was sent.");
    expect(calls).toEqual([]);
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("sends nothing, and records nothing, when the server's chain cannot be checked", async () => {
    const api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    for (const refusal of [
      "This server is on testnet, not this wallet's mainnet. Choose a mainnet server in Settings.",
      "WebSocket error connecting to wss://m.example",
    ]) {
      svc.provenChain.mockRejectedValue(new Error(refusal));
      const error = await confirm(api);
      expect(error).toBeInstanceOf(NotSentError);
      // The review shows it as it shows this error today.
      expect(friendly(error)).toBe(friendly(new Error(refusal)));
    }
    expect(calls).toEqual([]);
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("removes the record when the server answers with the transaction ID", async () => {
    svc.broadcastPayment.mockImplementation(async () => {
      calls.push("broadcast");
      return PLAN.txid;
    });
    const api = await unlocked();
    expect(await send(api)).toEqual({ txid: PLAN.txid, fee: PLAN.fee });
    expect(calls).toEqual(["save unsettledPayment", "broadcast"]);
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("removes only its own record when the server answers", async () => {
    const later = { txid: "ee".repeat(32), coin: PLAN.coin };
    svc.broadcastPayment.mockImplementation(async () => {
      disk.set("unsettledPayment", { [KEY]: later });
      return PLAN.txid;
    });
    const api = await unlocked();
    await send(api);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: later });
  });

  it("removes the record when the answer arrives after the wallet has locked", async () => {
    const api = await unlocked();
    const flight = await sendInFlight(api);
    act(() => api.current.lock());
    expect(api.current.phase).toBe("unlock");
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });

    let outcome: unknown;
    await act(async () => {
      flight.answer(PLAN.txid);
      outcome = await flight.outcome;
    });
    expect(outcome).toEqual({ txid: PLAN.txid, fee: PLAN.fee });
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("reports the payment as sent when its record cannot be removed afterwards", async () => {
    const api = await unlocked();
    const flight = await sendInFlight(api);
    store.fails = (cmd, key) => cmd !== "storage_get" && key === "unsettledPayment";
    let outcome: unknown;
    await act(async () => {
      flight.answer(PLAN.txid);
      outcome = await flight.outcome;
    });
    store.fails = () => false;
    expect(outcome).toEqual({ txid: PLAN.txid, fee: PLAN.fee });
    // The record stays: the next review asks, hears it was sent, and says so.
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
    svc.paymentKnown.mockResolvedValue(true);
    expect(await review(api)).toBeInstanceOf(EarlierPaymentSentError);
  });

  it("keeps the record when the broadcast times out, when the wallet locks meanwhile, and when the server refuses", async () => {
    const outcomes: [string, (api: Api) => void][] = [
      [TIMED_OUT, () => {}],
      ["Connection closed", (api) => api.current.lock()],
      ["the transaction was rejected by network rules: min relay fee not met (code 66)", () => {}],
    ];
    for (const [message, meanwhile] of outcomes) {
      disk.delete("unsettledPayment");
      const api = await unlocked();
      svc.broadcastPayment.mockImplementation(async () => {
        meanwhile(api);
        throw new Error(message);
      });
      const error = await send(api);
      expect(error).not.toBeInstanceOf(NotSentError);
      expect((error as Error).message).toBe(message);
      expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
      cleanup();
    }
  });

  it("is not asked about, and stays on record, while it is still being sent", async () => {
    const api = await unlocked();
    const flight = await sendInFlight(api);
    // The server has not seen it yet. By the time the send has timed out, it has.
    let sending = true;
    svc.paymentKnown.mockImplementation(async () => !sending);

    // Another review is started meanwhile: from the keyboard, or from a fresh form.
    let second!: Promise<unknown>;
    await act(async () => {
      second = api.current.prepareSend("1y", 1n).catch((e: unknown) => e);
      await meanwhile();
    });
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });

    let outcomes: unknown[] = [];
    await act(async () => {
      sending = false;
      flight.fail(new Error(TIMED_OUT));
      outcomes = [await flight.outcome, await second];
    });
    expect((outcomes[0] as Error).message).toBe(TIMED_OUT);
    // Only now is it asked about, by the review that waited: it is on record, and nothing new is built.
    expect(outcomes[1]).toBeInstanceOf(EarlierPaymentSentError);
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid]]);
    expect(svc.buildPayment).toHaveBeenCalledTimes(1);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });

    // And by the next review.
    expect(await review(api)).toBeInstanceOf(EarlierPaymentSentError);
    expect(svc.paymentKnown).toHaveBeenCalledTimes(2);
  });

  it("lets a review that was started meanwhile go on once the server has answered", async () => {
    const api = await unlocked();
    const flight = await sendInFlight(api);
    svc.paymentKnown.mockResolvedValue(true);
    let second!: Promise<unknown>;
    await act(async () => {
      second = api.current.prepareSend("1y", 1n).catch((e: unknown) => e);
      await meanwhile();
    });
    expect(svc.buildPayment).toHaveBeenCalledTimes(1);

    let outcomes: unknown[] = [];
    await act(async () => {
      flight.answer(PLAN.txid);
      outcomes = [await flight.outcome, await second];
    });
    // The payment is out and off the record: there is nothing to ask about, or to say went out.
    expect(outcomes).toEqual([{ txid: PLAN.txid, fee: PLAN.fee }, PLAN]);
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(disk.has("unsettledPayment")).toBe(false);
  });
});

describe("a payment that got no clear answer", () => {
  it("is still asked about after a lock and unlock, and after the app is closed and opened again", async () => {
    let api = await unlocked();
    await send(api);
    act(() => api.current.lock());
    await act(async () => {
      await api.current.unlock(RIGHT);
    });
    svc.paymentKnown.mockRejectedValue(new Error("Request timed out"));
    expect(await review(api)).toBeInstanceOf(Error);
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid]]);

    cleanup();
    api = await unlocked();
    svc.paymentKnown = vi.fn(async () => false);
    expect(await review(api)).toBe(PLAN);
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid]]);
    expect(disk.has("unsettledPayment")).toBe(false); // the server never saw it: forgotten
  });

  it("tells the user the earlier payment went out, and forgets it only when told to", async () => {
    const api = await unlocked();
    await send(api);
    svc.paymentKnown.mockResolvedValue(true);
    svc.buildPayment.mockClear();
    for (let asked = 0; asked < 2; asked++) {
      const error = await review(api);
      expect(error).toBeInstanceOf(EarlierPaymentSentError);
      expect((error as EarlierPaymentSentError).txid).toBe(PLAN.txid);
      expect((error as Error).message).toBe(wentOut(PLAN.txid));
      expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
    }
    expect(svc.buildPayment).not.toHaveBeenCalled();

    await act(() => api.current.forgetEarlierPayment("ee".repeat(32))); // not the one on record
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
    await act(() => api.current.forgetEarlierPayment(PLAN.txid));
    expect(disk.has("unsettledPayment")).toBe(false);
    expect(await review(api)).toBe(PLAN);
  });

  it("is said to have gone out in the whole sentence, while a server's text that long is still cut", () => {
    const error = new EarlierPaymentSentError(PLAN.txid);
    expect(friendly(error)).toBe(wentOut(PLAN.txid));
    expect(friendly(new Error(error.message))).toBe(`${error.message.slice(0, 160)}…`);
  });

  it("stays on record, and blocks new payments, while the server cannot say", async () => {
    const api = await unlocked();
    await send(api);
    svc.paymentKnown.mockRejectedValue(new Error("Request timed out"));
    svc.buildPayment.mockClear();
    const error = await review(api);
    expect((error as Error).message).toMatch(/timed out/);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
  });

  it("is asked about before a token transfer is built, too", async () => {
    disk.set("unsettledPayment", { [KEY]: RECORD });
    const api = await unlocked();
    svc.paymentKnown.mockResolvedValue(true);
    let error: unknown;
    await act(async () => {
      error = await api.current.prepareTransfer({} as never, "1y").catch((e: unknown) => e);
    });
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid]]);
    expect(svc.buildTokenTransfer).not.toHaveBeenCalled();
  });

  it("cannot be looked for, and nothing new is built, while the server's chain is not known", async () => {
    const api = await unlocked();
    svc.provenChain.mockRejectedValue(new Error("Request timed out: server.features"));
    // With nothing on record too: which record is this wallet's depends on the chain.
    expect(((await review(api)) as Error).message).toMatch(/timed out/);
    disk.set("unsettledPayment", { [KEY]: RECORD });
    expect(((await review(api)) as Error).message).toMatch(/timed out/);
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
  });

  it("neither reads nor removes another chain's record", async () => {
    // Under the same address on two other chains: testnet and regtest do share addresses.
    const others = { [KEY]: THEIRS, [`regtest.${FIRST}`]: { txid: "33".repeat(32) } };
    disk.set("unsettledPayment", others);
    svc.provenChain.mockResolvedValue("testnet");
    const api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual(others);

    // Its own payment on this chain comes and goes beside them.
    await confirm(api);
    expect(disk.get("unsettledPayment")).toEqual({ ...others, [`testnet.${FIRST}`]: RECORD });
    svc.paymentKnown.mockResolvedValue(false);
    expect(await review(api)).toBe(PLAN);
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid]]);
    expect(disk.get("unsettledPayment")).toEqual(others);
  });

  it("neither reads nor removes another wallet's record", async () => {
    const others = { "mainnet.1FirstOfAnotherWallet": THEIRS };
    disk.set("unsettledPayment", others);
    const api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual(others);

    // Its own payment comes, and goes when the server answers, beside it.
    await confirm(api);
    expect(disk.get("unsettledPayment")).toEqual({ ...others, [KEY]: RECORD });
    await act(() => api.current.forgetEarlierPayment(THEIRS.txid));
    expect(disk.get("unsettledPayment")).toEqual({ ...others, [KEY]: RECORD });
    svc.broadcastPayment.mockResolvedValue(PLAN.txid);
    await confirm(api);
    expect(disk.get("unsettledPayment")).toEqual(others);
  });

  it("takes over a bare transaction ID written by an older version", async () => {
    disk.set("unsettledPayment", PLAN.txid);
    let api = await unlocked();
    svc.paymentKnown.mockRejectedValue(new Error("Request timed out"));
    expect(await review(api)).toBeInstanceOf(Error);
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid]]);
    // Stored at once, with no coin, as this wallet's on this chain...
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { txid: PLAN.txid } });

    // ...so a session on another chain can no longer take it over, and drop it as never seen there.
    cleanup();
    svc.provenChain.mockResolvedValue("testnet");
    api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    expect(svc.paymentKnown).toHaveBeenCalledTimes(1);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { txid: PLAN.txid } });
  });

  it("removes every record when the wallet is erased", async () => {
    disk.set("unsettledPayment", {
      [KEY]: RECORD,
      [`testnet.${FIRST}`]: THEIRS,
      "mainnet.1FirstOfAnotherWallet": THEIRS,
    });
    const api = await unlocked();
    await act(() => api.current.erase());
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("does not expose signing keys through the app state", async () => {
    const api = await unlocked();
    expect(api.current.currentAddress).not.toHaveProperty("wif");
  });
});
