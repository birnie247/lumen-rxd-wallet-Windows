// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { HDWallet } from "@radiant-core/sdk";
import type { PaymentPlan } from "../lib/walletService";
import { coin, OTHER_ADDRESS, RXD, spentBy, TEST_MNEMONIC, utxoFor } from "../test/fixtures";

type AnyFn = Mock<(...args: any[]) => any>;
const RIGHT = "the right password";
/** What the clock says in these tests: every record written here was written then. */
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const disk = vi.hoisted(() => new Map<string, unknown>());
/** What the store saved and what the server was sent, in the order it happened. */
const calls = vi.hoisted(() => [] as string[]);
/**
 * Which store commands fail, as when the disk is full, and which are held up
 * on their way to the disk, and until when: none, unless a test says so.
 */
const store = vi.hoisted(() => ({
  fails: (_cmd: string, _key: string): boolean => false,
  held: (_cmd: string, _key: string): Promise<void> | undefined => undefined,
}));
const svc = vi.hoisted(() => ({
  firstAddress: "",
  provenChain: null as unknown as AnyFn,
  paymentKnown: null as unknown as AnyFn,
  buildPayment: null as unknown as AnyFn,
  buildTokenTransfer: null as unknown as AnyFn,
  broadcastPayment: null as unknown as AnyFn,
  scan: null as unknown as AnyFn,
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
    await store.held(cmd, args.key);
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
vi.mock("../lib/walletService", async (importOriginal) => ({
  // How a coin is spelled is the real module's own.
  coinOf: (await importOriginal<typeof import("../lib/walletService")>()).coinOf,
  WalletService: class {
    provenChain = () => svc.provenChain();
    paymentKnown = (txid: string) => svc.paymentKnown(txid);
    buildPayment = (...a: unknown[]) => svc.buildPayment(...a);
    buildTokenTransfer = (...a: unknown[]) => svc.buildTokenTransfer(...a);
    broadcastPayment = (p: unknown) => svc.broadcastPayment(p);
    scan = () => svc.scan();
    onConnection() {}
    async connect() {}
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

/**
 * The real wallet service, on the public test phrase, to build and sign the
 * payments of the last tests here: what they spend is the point there. It has
 * no server, so it never connects. Everything the app state asks of a server
 * still goes to the stand-in above.
 */
const { WalletService: RealWalletService } =
  await vi.importActual<typeof import("../lib/walletService")>("../lib/walletService");
const builder = new RealWalletService(
  HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 512 }),
  0,
  "mainnet",
  "",
);

/** Stands in for the first receive address of the wallet that is open. */
const FIRST = "1FirstOfThisWallet";
const KEY = `mainnet.${FIRST}`;
const PLAN = { hex: "00", txid: "ab".repeat(32), to: "1y", amount: 1n, fee: 1n, change: 0n, outputs: [], coin: `${"c0".repeat(32)}:0` };
/** What is on record for PLAN while it has no clear answer. */
const RECORD = { txid: PLAN.txid, coin: PLAN.coin, at: NOW };
/** The transaction that made PLAN's coin. */
const PLAN_COIN_TX = "c0".repeat(32);
/** Another payment's record, for a wallet or chain that is not open. */
const THEIRS = { txid: "11".repeat(32), coin: `${"22".repeat(32)}:1` };
const TIMED_OUT = "Request timed out: blockchain.transaction.broadcast";
/**
 * What a refresh finds: the wallet's coins, the transactions the server listed
 * for it, and which of those it lists in a block. It describes no history
 * row: nothing here may depend on one.
 */
const scanOf = (utxos: unknown[] = [], listed: string[] = [], inBlock: string[] = []) => ({
  confirmed: 0n,
  unconfirmed: 0n,
  utxos,
  history: [],
  tokens: [],
  perAddress: {},
  listed,
  listedConfirmed: inBlock,
  listedTokens: [],
  walletAddresses: [],
});
const wentOut = (txid: string) =>
  `Your previous payment went out after all (transaction ${txid}). Check your balance before sending again.`;
const earlierWentOut = (txid: string) =>
  `An earlier payment of yours went out after all (transaction ${txid}). The payments you made after it used the same coin and did not go through. Check your history before sending again.`;
const COULD_NOT_REFRESH = "Couldn't check your earlier payment: the wallet could not refresh. Try again.";
const DO_NOT_AGREE = "Couldn't check your earlier payment: the server's answers do not agree. Try again.";
const COIN_NOT_KNOWN =
  "Couldn't check your earlier payment: this server does not know the coin it spent yet. Try again in a few minutes, or use another server.";
const WAIT_FOR_A_BLOCK =
  "The wallet cannot tell yet which of your recent payments the network accepted. Try again after the next block (a few minutes).";

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  disk.clear();
  disk.set("vault", { v: 1 });
  calls.length = 0;
  store.fails = () => false;
  store.held = () => undefined;
  svc.firstAddress = FIRST;
  svc.provenChain = vi.fn(async () => "mainnet");
  svc.paymentKnown = vi.fn();
  svc.buildPayment = vi.fn(() => PLAN);
  svc.buildTokenTransfer = vi.fn();
  svc.broadcastPayment = vi.fn(async () => {
    calls.push("broadcast");
    throw new Error(TIMED_OUT);
  });
  svc.scan = vi.fn(async () => scanOf());
});
afterEach(() => {
  cleanup();
  vi.mocked(Date.now).mockRestore();
});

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
async function review(api: Api, to = "1y", amount = 1n): Promise<unknown> {
  let outcome: unknown;
  await act(async () => {
    outcome = await api.current.prepareSend(to, amount).catch((e: unknown) => e);
  });
  return outcome;
}

/** Confirm a reviewed payment with the password: the result, or the error that stopped it. */
async function confirm(api: Api, plan: PaymentPlan = PLAN): Promise<unknown> {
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
 * Confirm a reviewed payment, up to where the server has it and has not
 * answered. Gives the two ways the send can end, and its outcome once it has.
 */
async function confirmInFlight(api: Api, plan: PaymentPlan = PLAN) {
  let answer!: (txid: string) => void;
  let fail!: (e: Error) => void;
  const sent = svc.broadcastPayment.mock.calls.length;
  svc.broadcastPayment.mockImplementationOnce(
    () =>
      new Promise<string>((resolve, reject) => {
        calls.push("broadcast");
        answer = resolve;
        fail = reject;
      }),
  );
  let outcome!: Promise<unknown>;
  await act(async () => {
    outcome = api.current.broadcastPayment(plan, RIGHT).catch((e: unknown) => e);
    await waitFor(() => expect(svc.broadcastPayment).toHaveBeenCalledTimes(sent + 1));
  });
  return { answer, fail, outcome };
}

/** Review a payment and confirm it, up to where the server has it and has not answered. */
async function sendInFlight(api: Api) {
  expect(await review(api)).toBe(PLAN);
  return confirmInFlight(api);
}

/** A review started now, and not waited for: whether it has ended, and with what. */
function startReview(api: Api, to = "1y", amount = 1n) {
  const started = { ended: false, outcome: undefined as unknown };
  const done = api.current
    .prepareSend(to, amount)
    .catch((e: unknown) => e)
    .then((outcome) => Object.assign(started, { ended: true, outcome }));
  return Object.assign(started, { done });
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

    // Another review is started meanwhile: from the form under the open review, should anything reach it, or from a fresh form.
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

describe("the guard on a payment being sent", () => {
  /** The server has not seen a payment while it is being sent. Once `out.sending` is false, it has. */
  function serverSeesItLater() {
    const out = { sending: true };
    svc.paymentKnown.mockImplementation(async () => !out.sending);
    return out;
  }

  it("holds a review that starts while a payment's password and chain are still being checked", async () => {
    const api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    // The connection is being re-opened: the server is slow to say which chain it is on.
    let proven!: (chain: string) => void;
    const slow = new Promise<string>((answer) => (proven = answer));
    svc.provenChain.mockClear();
    svc.provenChain.mockImplementation(() => slow);
    let fail!: (e: Error) => void;
    svc.broadcastPayment.mockImplementation(
      () =>
        new Promise<string>((_, reject) => {
          calls.push("broadcast");
          fail = reject;
        }),
    );
    const out = serverSeesItLater();

    let sent!: Promise<unknown>;
    const reviews: ReturnType<typeof startReview>[] = [];
    await act(async () => {
      sent = api.current.broadcastPayment(PLAN, RIGHT).catch((e: unknown) => e); // Confirm
      reviews.push(startReview(api)); // at once, from a fresh form: its password is still being checked
      await meanwhile();
      reviews.push(startReview(api)); // and now it is waiting to hear the chain
      await meanwhile();
      proven("mainnet");
      await waitFor(() => expect(svc.broadcastPayment).toHaveBeenCalled());
      await meanwhile();
    });
    // The payment is with the server. Neither review built another, or asked about this one.
    expect(svc.buildPayment).toHaveBeenCalledTimes(1);
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(reviews.map((r) => r.ended)).toEqual([false, false]);
    expect(svc.provenChain).toHaveBeenCalledTimes(1); // only the payment asked for the chain
    expect(calls).toEqual(["save unsettledPayment", "broadcast"]);

    let outcome: unknown;
    await act(async () => {
      out.sending = false;
      fail(new Error(TIMED_OUT));
      outcome = await sent;
      await Promise.all(reviews.map((r) => r.done));
    });
    expect((outcome as Error).message).toBe(TIMED_OUT);
    expect(reviews.map((r) => r.outcome instanceof EarlierPaymentSentError)).toEqual([true, true]);
    expect(svc.buildPayment).toHaveBeenCalledTimes(1);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
  });

  it("does not remove the record of a payment that started while the review was asking for the chain", async () => {
    const api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    // Each caller gets its own answer about the chain, when the test gives it.
    const chain: ((name: string) => void)[] = [];
    svc.provenChain.mockImplementation(() => new Promise<string>((answer) => chain.push(answer)));
    let fail!: (e: Error) => void;
    svc.broadcastPayment.mockImplementation(
      () =>
        new Promise<string>((_, reject) => {
          calls.push("broadcast");
          fail = reject;
        }),
    );
    const out = serverSeesItLater();

    let second!: ReturnType<typeof startReview>;
    let sent!: Promise<unknown>;
    await act(async () => {
      second = startReview(api); // nothing is being sent yet: it goes on to ask for the chain
      await waitFor(() => expect(chain).toHaveLength(1));
      sent = api.current.broadcastPayment(PLAN, RIGHT).catch((e: unknown) => e); // the payment reviewed before is confirmed
      await waitFor(() => expect(chain).toHaveLength(2));
      chain[1]("mainnet"); // the payment's answer first: on record, then to the server
      await waitFor(() => expect(svc.broadcastPayment).toHaveBeenCalled());
      chain[0]("mainnet"); // and only now the review's
      await meanwhile();
    });
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(second.ended).toBe(false);

    await act(async () => {
      out.sending = false;
      fail(new Error(TIMED_OUT));
      await sent;
      await second.done;
    });
    expect(second.outcome).toBeInstanceOf(EarlierPaymentSentError);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
  });

  /** Another payment, reviewed before, on the same coin. */
  const NEWER = { ...PLAN, txid: "ef".repeat(32) };

  it("refuses a second send while one is being sent", async () => {
    const api = await unlocked();
    const first = await sendInFlight(api);
    // A payment reviewed before is confirmed beside it. Its password is not even looked at.
    let refused: unknown;
    await act(async () => {
      refused = await api.current.broadcastPayment(NEWER, "not the password").catch((e: unknown) => e);
    });
    expect(refused).toBeInstanceOf(NotSentError);
    expect((refused as Error).message).toBe("Another payment is still being sent. Wait for it to finish.");
    expect(friendly(refused)).toBe("Another payment is still being sent. Wait for it to finish.");
    expect(disk.has("passwordWait")).toBe(false);
    // Nothing more was recorded or sent.
    expect(calls).toEqual(["save unsettledPayment", "broadcast"]);
    expect(svc.broadcastPayment).toHaveBeenCalledTimes(1);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });

    // The refused one took nothing from the first one's guard: a review still waits for it.
    const out = serverSeesItLater();
    let second!: ReturnType<typeof startReview>;
    await act(async () => {
      second = startReview(api);
      await meanwhile();
    });
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(second.ended).toBe(false);
    await act(async () => {
      out.sending = false;
      first.fail(new Error(TIMED_OUT));
      await first.outcome;
      await second.done;
    });
    expect(second.outcome).toBeInstanceOf(EarlierPaymentSentError);

    // Once the first has ended, a payment can be sent again.
    await confirm(api, NEWER);
    expect(svc.broadcastPayment).toHaveBeenCalledTimes(2);
  });

  it("stops a waiting review when the wallet locks, and removes nothing", async () => {
    const api = await unlocked();
    const flight = await sendInFlight(api);
    // This stand-in still answers after a lock, which the real service refuses to.
    svc.paymentKnown.mockResolvedValue(false);
    let second!: ReturnType<typeof startReview>;
    await act(async () => {
      second = startReview(api);
      await meanwhile();
    });
    act(() => api.current.lock());
    await act(async () => {
      flight.fail(new Error("Connection closed"));
      await flight.outcome;
      await second.done;
    });
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: RECORD });
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(svc.buildPayment).toHaveBeenCalledTimes(1);
    expect((second.outcome as Error).message).toBe("Wallet is locked");
  });

  it("holds no review back after a send that stopped before anything was sent", async () => {
    const api = await unlocked();
    expect(await review(api)).toBe(PLAN);
    /** A review started now: what it gave, or "held" if it is still waiting a moment later. */
    const reviewNow = async () => {
      let outcome: unknown = "held";
      await act(async () => {
        const started = startReview(api);
        await meanwhile();
        if (started.ended) outcome = started.outcome;
      });
      return outcome;
    };

    // A wrong password.
    let error: unknown;
    await act(async () => {
      error = await api.current.broadcastPayment(PLAN, "wrong").catch((e: unknown) => e);
    });
    expect(error).toBeInstanceOf(NotSentError);
    expect(await reviewNow()).toBe(PLAN);

    // The server's chain cannot be checked.
    svc.provenChain.mockRejectedValueOnce(new Error("Request timed out: server.features"));
    expect(await confirm(api)).toBeInstanceOf(NotSentError);
    expect(await reviewNow()).toBe(PLAN);

    // The record cannot be saved.
    store.fails = (cmd, key) => cmd === "storage_set" && key === "unsettledPayment";
    expect(await confirm(api)).toBeInstanceOf(NotSentError);
    store.fails = () => false;
    expect(await reviewNow()).toBe(PLAN);
    expect(svc.broadcastPayment).not.toHaveBeenCalled();
  });
});

describe("updates of the payment record", () => {
  /** Another payment, on the same coin as PLAN. */
  const NEWER = { ...PLAN, txid: "ef".repeat(32) };

  it("two updates of the record at once both land", async () => {
    // PLAN is on record, and the user has just been told that it went out.
    disk.set("unsettledPayment", { [KEY]: RECORD });
    const api = await unlocked();
    // Forgetting it is slow on its way to the disk...
    let land!: () => void;
    const slow = new Promise<void>((arrived) => (land = arrived));
    store.held = (cmd, key) => (cmd === "storage_delete" && key === "unsettledPayment" ? slow : undefined);
    let forgotten!: Promise<void>;
    let sent!: Promise<unknown>;
    await act(async () => {
      forgotten = api.current.forgetEarlierPayment(PLAN.txid);
      await meanwhile();
      // ...and meanwhile another payment is confirmed, which has to be put on record.
      sent = api.current.broadcastPayment(NEWER, RIGHT).catch((e: unknown) => e);
      await meanwhile();
    });
    // It waits its turn: read now, the record would still name PLAN, and the
    // slow update would then wipe what was written from it.
    expect(calls).toEqual([]);
    await act(async () => {
      land();
      await forgotten;
      await sent;
    });
    // Both landed, in the order they were asked for: PLAN is forgotten, and NEWER is on record alone.
    expect(calls).toEqual(["save unsettledPayment", "broadcast"]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { txid: NEWER.txid, coin: NEWER.coin, at: NOW } });
  });

  it("an update that fails is reported to its own caller, and does not hold up the next", async () => {
    disk.set("unsettledPayment", { [KEY]: RECORD });
    const api = await unlocked();
    store.fails = (cmd, key) => cmd === "storage_delete" && key === "unsettledPayment";
    let failed: unknown;
    let sent!: Promise<unknown>;
    await act(async () => {
      const forgotten = api.current.forgetEarlierPayment(PLAN.txid).catch((e: unknown) => e);
      sent = api.current.broadcastPayment(NEWER, RIGHT).catch((e: unknown) => e);
      failed = await forgotten;
      await sent;
    });
    expect(String(failed)).toMatch(/could not be read or saved/);
    // The payment was put on record all the same, with the one that could not be forgotten, and sent.
    expect(calls).toEqual(["save unsettledPayment", "broadcast"]);
    expect(disk.get("unsettledPayment")).toEqual({
      [KEY]: { txid: NEWER.txid, coin: NEWER.coin, earlier: [PLAN.txid], at: NOW },
    });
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
    // The server knows the coin: the transaction that made it is in the history. The coin itself is gone.
    svc.scan.mockResolvedValue(scanOf([], [PLAN_COIN_TX]));
    expect(await review(api)).toBe(PLAN);
    // Never seen, its coin spent with no trace of the payment, and never seen when asked once more: forgotten.
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid], [PLAN.txid]]);
    expect(disk.has("unsettledPayment")).toBe(false);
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
    // So is the longer one, for a payment that later ones were tried after.
    const earlier = new EarlierPaymentSentError(PLAN.txid, true);
    expect(earlier.message).toBe(earlierWentOut(PLAN.txid));
    expect(friendly(earlier)).toBe(earlierWentOut(PLAN.txid));
    expect(earlier.txid).toBe(PLAN.txid);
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
    // The server knows the coin, and something else spent it.
    svc.scan.mockResolvedValue(scanOf([], [PLAN_COIN_TX]));
    expect(await review(api)).toBe(PLAN);
    // Asked about its own payment only: when reviewing, and once more before forgetting it.
    expect(svc.paymentKnown.mock.calls).toEqual([[PLAN.txid], [PLAN.txid]]);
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

/** The coins of the wallet whose real payments the tests below build. An earlier payment spends the small one. */
const SMALL = { ...utxoFor(builder.addresses[0], RXD), txid: "b0".repeat(32) };
const LARGE = utxoFor(builder.addresses[0], 10n * RXD);
/** An earlier payment that got no answer, as it is on record: it spends the small coin. */
const T1 = "e1".repeat(32);
const EARLIER = { txid: T1, coin: coin(SMALL) };
/** A second payment on that coin, after T1: both are on record. */
const P2 = "f2".repeat(32);
const BOTH = { txid: P2, coin: coin(SMALL), earlier: [T1] };
/** Some other transaction of the wallet's. */
const OTHER_TX = "77".repeat(32);

/** The server has the payments `known`, and has never seen any other. */
const serverHas = (...known: string[]) =>
  svc.paymentKnown.mockImplementation(async (txid: string) => known.includes(txid));

/** In this block payments are built and signed for real, and the server has seen none unless a test says so. */
function buildsRealPayments() {
  beforeEach(() => {
    svc.paymentKnown.mockResolvedValue(false);
    svc.buildPayment.mockImplementation((...args: Parameters<typeof builder.buildPayment>) =>
      builder.buildPayment(...args),
    );
  });
}

/** A payment of `amount`, built and signed for review. */
async function planFor(api: Api, amount: bigint): Promise<PaymentPlan> {
  const outcome = await review(api, OTHER_ADDRESS, amount);
  if (outcome instanceof Error) throw outcome;
  return outcome as PaymentPlan;
}

describe("an earlier payment the server has never seen", () => {
  buildsRealPayments();

  it("makes the next payment spend the earlier payment's coin when the server has never seen it", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    // Left to itself, the wallet pays this from its large coin: beside the earlier payment.
    expect(spentBy(builder.buildPayment([LARGE, SMALL], OTHER_ADDRESS, RXD / 2n).hex)).toEqual([coin(LARGE)]);

    const plan = await planFor(api, RXD / 2n);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1]]);
    expect(spentBy(plan.hex)).toEqual([coin(SMALL)]);
    expect(plan.coin).toBe(coin(SMALL));
    // The earlier payment stays on record until this one is sent...
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
    // ...and then this one is, with the same coin, and the earlier one with it.
    await confirm(api, plan);
    expect(disk.get("unsettledPayment")).toEqual({
      [KEY]: { txid: plan.txid, coin: coin(SMALL), earlier: [T1], at: NOW },
    });
  });

  it("says the earlier payment went out when the history lists it and the server has it when asked once more", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    // Never seen at first. By the refresh the coin is gone and the payment is in the history; asked again, the server has it.
    svc.paymentKnown.mockResolvedValueOnce(false).mockResolvedValue(true);
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockResolvedValue(scanOf([LARGE], [OTHER_TX, T1]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect((error as EarlierPaymentSentError).txid).toBe(T1);
    expect((error as Error).message).toBe(wentOut(T1));
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [T1]]);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    // The balance the user is told to check is the one after the payment.
    await waitFor(() => expect(api.current.scan?.utxos).toEqual([LARGE]));
    // On record until the user has been told, as when the server knows the payment.
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
    await act(() => api.current.forgetEarlierPayment(T1));
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("does not take the history's word alone that a payment went out", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    // The coin is gone and the history names the payment. Asked twice, the server does not have it:
    // it may have the ID from the wallet's own question, and nothing more.
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockResolvedValue(scanOf([LARGE], [SMALL.txid, T1]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).not.toBeInstanceOf(EarlierPaymentSentError);
    expect((error as Error).message).toBe(DO_NOT_AGREE);
    // And the review shows it word for word.
    expect(friendly(error)).toBe(DO_NOT_AGREE);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [T1]]);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
  });

  it("asks once more before it forgets, and finds a payment that arrived in between", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    // Never seen. Then its coin is gone, while the history does not list it yet. Asked again, the server has it.
    svc.paymentKnown.mockResolvedValueOnce(false).mockResolvedValue(true);
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockResolvedValue(scanOf([LARGE], [OTHER_TX]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect((error as EarlierPaymentSentError).txid).toBe(T1);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [T1]]);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    // On record until the user has been told.
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
    await act(() => api.current.forgetEarlierPayment(T1));
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("forgets when the server knows the coin and something else spent it", async () => {
    // Written this moment: how old it is does not matter while the server knows the coin.
    disk.set("unsettledPayment", { [KEY]: { ...EARLIER, at: NOW } });
    // The same wallet on a phone has paid with the coin since. The transaction that made the coin is
    // in the history, the coin is gone, another coin is there, and the earlier payment is not listed.
    svc.scan
      .mockResolvedValueOnce(scanOf([SMALL], [SMALL.txid]))
      .mockResolvedValue(scanOf([LARGE], [SMALL.txid, OTHER_TX]));
    const api = await unlocked();
    const plan = await planFor(api, RXD / 2n);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [T1]]);
    expect(disk.has("unsettledPayment")).toBe(false);
    // Built from the coins the refresh found, and none of them is required.
    expect(spentBy(plan.hex)).toEqual([coin(LARGE)]);
    expect(svc.buildPayment.mock.lastCall?.[3]).toBeUndefined();
    // The form's coins catch up with what the review was built from.
    await waitFor(() => expect(api.current.scan?.utxos).toEqual([LARGE]));
  });

  it("keeps the record, and says so, when the server does not know the coin either", async () => {
    // The wallet received the small coin, and paid from it a minute ago. No answer; it reached the network.
    const fresh = { ...EARLIER, at: NOW - 60_000 };
    disk.set("unsettledPayment", { [KEY]: fresh });
    // This server is further behind than the coin is old. It shows neither the coin, nor the transaction
    // that made it, nor the payment: just what it would show if something else had spent the coin.
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL], [LARGE.txid, SMALL.txid]))
      .mockResolvedValue(scanOf([LARGE], [LARGE.txid]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(COIN_NOT_KNOWN);
    // And the review shows it word for word.
    expect(friendly(error)).toBe(COIN_NOT_KNOWN);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [T1]]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: fresh });

    // A minute short of a day old, and written "in the future" because the clock was set back since: kept too.
    for (const at of [NOW - DAY + 60_000, NOW + 60 * 60_000]) {
      disk.set("unsettledPayment", { [KEY]: { ...EARLIER, at } });
      expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(COIN_NOT_KNOWN);
      expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { ...EARLIER, at } });
    }
    expect(svc.buildPayment).not.toHaveBeenCalled();
  });

  it("lets go of a payment on a coin the server does not know once the record is a day old", async () => {
    disk.set("unsettledPayment", { [KEY]: { ...EARLIER, at: NOW - DAY } });
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL], [LARGE.txid, SMALL.txid]))
      .mockResolvedValue(scanOf([LARGE], [LARGE.txid]));
    const api = await unlocked();
    const plan = await planFor(api, RXD / 2n);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [T1]]);
    expect(disk.has("unsettledPayment")).toBe(false);
    expect(spentBy(plan.hex)).toEqual([coin(LARGE)]);
    expect(svc.buildPayment.mock.lastCall?.[3]).toBeUndefined();
    await waitFor(() => expect(api.current.scan?.utxos).toEqual([LARGE]));

    // So is one with no time on record.
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(LARGE)]);
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("decides nothing when the refresh fails", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockRejectedValue(new Error("Request timed out"));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(COULD_NOT_REFRESH);
    // And the review shows it word for word.
    expect(friendly(error)).toBe(COULD_NOT_REFRESH);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });

    // The payment waits until a refresh works. Then it is built on the earlier one's coin.
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(SMALL)]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
  });

  it("says the wallet is locked when it locked during the refresh", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    // The wallet locks while the refresh is asking, and the service refuses from then on.
    svc.scan.mockImplementation(async () => {
      api.current.lock();
      throw new Error("Wallet locked");
    });
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(api.current.phase).toBe("unlock");
    expect((error as Error).message).toBe("Wallet is locked");
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
  });

  it("a review that waited on a send that failed builds on the same coin, and the record stays", async () => {
    // The wallet pays from its only coin.
    svc.scan.mockResolvedValue(scanOf([SMALL]));
    const api = await unlocked();
    const first = await planFor(api, RXD / 2n);
    const flight = await confirmInFlight(api, first);
    // A review is started while that payment is being sent: it waits.
    let second!: ReturnType<typeof startReview>;
    await act(async () => {
      second = startReview(api, OTHER_ADDRESS, RXD / 4n);
      await meanwhile();
    });
    expect(second.ended).toBe(false);
    expect(svc.paymentKnown).not.toHaveBeenCalled();
    expect(svc.buildPayment).toHaveBeenCalledTimes(1);

    // The send fails. The server has never seen the payment, and a larger coin has arrived.
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    await act(async () => {
      flight.fail(new Error(TIMED_OUT));
      await flight.outcome;
      await second.done;
    });
    // The review that waited is built on the coin of the payment that failed...
    expect(svc.paymentKnown.mock.calls).toEqual([[first.txid]]);
    expect(second.outcome).not.toBeInstanceOf(Error);
    expect(spentBy((second.outcome as PaymentPlan).hex)).toEqual([coin(SMALL)]);
    // ...and that payment stays on record.
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { txid: first.txid, coin: coin(SMALL), at: NOW } });
  });

  it("treats an old record with no coin as before", async () => {
    disk.set("unsettledPayment", { [KEY]: { txid: T1 } });
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    const plan = await planFor(api, RXD / 2n);
    // Never seen: forgotten without a refresh, and the payment is built as the wallet chooses.
    expect(svc.paymentKnown.mock.calls).toEqual([[T1]]);
    expect(disk.has("unsettledPayment")).toBe(false);
    expect(svc.scan).toHaveBeenCalledTimes(1); // when the wallet was unlocked
    expect(spentBy(plan.hex)).toEqual([coin(LARGE)]);
    expect(svc.buildPayment.mock.lastCall?.[3]).toBeUndefined();
  });

  it("keeps to the coin while it is unspent, also when the history already lists the payment", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    // The coins and the history are two answers of the server, and may be a moment apart.
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL], [T1]));
    const api = await unlocked();
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(SMALL)]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
  });

  it("reads the server's IDs whatever their letter case", async () => {
    const fresh = { ...EARLIER, at: NOW };
    disk.set("unsettledPayment", { [KEY]: fresh });
    // The coin is still there, spelled in capitals: the next payment spends it.
    svc.scan.mockResolvedValue(scanOf([LARGE, { ...SMALL, txid: SMALL.txid.toUpperCase() }]));
    const api = await unlocked();
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(SMALL)]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: fresh });

    // The coin is gone, and the history names the payment in capitals: it is listed.
    svc.scan.mockResolvedValue(scanOf([LARGE], [T1.toUpperCase()]));
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(DO_NOT_AGREE);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: fresh });

    // Several payments. The server names one of them in capitals as in a block, and has it: it went out.
    disk.set("unsettledPayment", { [KEY]: BOTH });
    serverHas(T1);
    svc.scan.mockResolvedValue(scanOf([LARGE], [T1.toUpperCase()], [T1.toUpperCase()]));
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect((error as EarlierPaymentSentError).txid).toBe(T1);

    // The transaction that made the coin is named in capitals: the server knows the coin.
    serverHas();
    disk.set("unsettledPayment", { [KEY]: fresh });
    svc.scan.mockResolvedValue(scanOf([LARGE], [SMALL.txid.toUpperCase()]));
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(LARGE)]);
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("makes a token transfer pay its fee with the earlier payment's coin, too", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    // A coin has arrived since the wallet was unlocked: the refresh finds both.
    svc.scan.mockResolvedValueOnce(scanOf([SMALL])).mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    const token = { kind: "nft" };
    await act(() => api.current.prepareTransfer(token as never, OTHER_ADDRESS));
    expect(svc.buildTokenTransfer.mock.calls).toEqual([[[LARGE, SMALL], token, OTHER_ADDRESS, coin(SMALL)]]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: EARLIER });
  });
});

describe("several payments on one coin", () => {
  buildsRealPayments();

  /** Both on record, and the server answered for the second one with its ID. */
  const ANSWERED = { ...BOTH, answered: true, at: NOW };

  it("makes a third payment conflict with both earlier ones", async () => {
    // The wallet pays from its only coin, and gets no answer.
    svc.scan.mockResolvedValue(scanOf([SMALL]));
    const api = await unlocked();
    const first = await planFor(api, RXD / 2n);
    await confirm(api, first);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { txid: first.txid, coin: coin(SMALL), at: NOW } });

    // A larger coin arrives. The server has not seen the payment, nor does it see the next one.
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    await act(() => api.current.refresh());
    const second = await planFor(api, RXD / 4n);
    await confirm(api, second);
    expect(disk.get("unsettledPayment")).toEqual({
      [KEY]: { txid: second.txid, coin: coin(SMALL), earlier: [first.txid], at: NOW },
    });
    const third = await planFor(api, 2n * RXD);

    // Asked about the first before the second review, and about both before the third.
    expect(svc.paymentKnown.mock.calls).toEqual([[first.txid], [first.txid], [second.txid]]);
    expect(third.coin).toBe(coin(SMALL));
    // Three payments, and each spends that coin: no two of them can confirm.
    expect(new Set([first.txid, second.txid, third.txid]).size).toBe(3);
    expect([first, second, third].map((plan) => spentBy(plan.hex))).toEqual([
      [coin(SMALL)],
      [coin(SMALL)],
      [coin(SMALL), coin(LARGE)],
    ]);
    // And all three are on record once the third is sent.
    await confirm(api, third);
    expect(disk.get("unsettledPayment")).toEqual({
      [KEY]: { txid: third.txid, coin: coin(SMALL), earlier: [first.txid, second.txid], at: NOW },
    });
  });

  it("asks about every payment on record, the oldest first, and keeps them all with the next one", async () => {
    // Nine payments on the coin, none answered: the eight before, and the latest.
    const nine = "123456789".split("").map((digit) => digit.repeat(64));
    disk.set("unsettledPayment", { [KEY]: { txid: nine[8], coin: coin(SMALL), earlier: nine.slice(0, 8) } });
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    const tenth = await planFor(api, RXD / 2n);
    expect(svc.paymentKnown.mock.calls).toEqual(nine.map((txid) => [txid]));
    expect(spentBy(tenth.hex)).toEqual([coin(SMALL)]);
    await confirm(api, tenth);
    expect(disk.get("unsettledPayment")).toEqual({
      [KEY]: { txid: tenth.txid, coin: coin(SMALL), earlier: nine, at: NOW },
    });
  });

  it("keeps the earlier payments on record when a later one on their coin is answered", async () => {
    disk.set("unsettledPayment", { [KEY]: EARLIER });
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    const second = await planFor(api, RXD / 2n);
    // This server, still behind, takes the second payment and answers with its ID.
    svc.broadcastPayment.mockImplementation(async () => {
      calls.push("broadcast");
      return second.txid;
    });
    expect(await confirm(api, second)).toEqual({ txid: second.txid, fee: second.fee });
    // The answer does not say which of the two the network will confirm: both stay on record.
    expect(disk.get("unsettledPayment")).toEqual({
      [KEY]: { txid: second.txid, coin: coin(SMALL), earlier: [T1], at: NOW, answered: true },
    });
  });

  it("removes the record at once when an answered payment has no earlier ones", async () => {
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    const plan = await planFor(api, RXD / 2n);
    let whileSent: unknown;
    svc.broadcastPayment.mockImplementation(async () => {
      whileSent = disk.get("unsettledPayment");
      return plan.txid;
    });
    expect(await confirm(api, plan)).toEqual({ txid: plan.txid, fee: plan.fee });
    expect(whileSent).toEqual({ [KEY]: { txid: plan.txid, coin: plan.coin, at: NOW } });
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("asks to wait for a block while none of the payments on a coin is confirmed", async () => {
    disk.set("unsettledPayment", { [KEY]: ANSWERED });
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL], [SMALL.txid]));
    const api = await unlocked();

    // The server has the second payment, not yet in a block. That does not say which of them will confirm.
    serverHas(P2);
    svc.scan.mockResolvedValue(scanOf([LARGE], [SMALL.txid, P2]));
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).not.toBeInstanceOf(EarlierPaymentSentError);
    expect((error as Error).message).toBe(WAIT_FOR_A_BLOCK);
    // And the review shows it word for word.
    expect(friendly(error)).toBe(WAIT_FOR_A_BLOCK);
    // Asked about every one of them, though it had the last.
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2]]);

    // The same while this server still shows the coin unspent: it has one of the payments.
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL], [SMALL.txid]));
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(WAIT_FOR_A_BLOCK);

    // It had neither, the coin is gone, and the history names one of them. Asked for that one once more, it has it.
    svc.paymentKnown.mockReset();
    svc.paymentKnown.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    svc.scan.mockResolvedValue(scanOf([LARGE], [SMALL.txid, T1]));
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(WAIT_FOR_A_BLOCK);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1]]);

    // It has neither and lists neither, the coin is gone, and asked once more it has one.
    svc.paymentKnown.mockReset();
    svc.paymentKnown.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    svc.scan.mockResolvedValue(scanOf([LARGE], [SMALL.txid]));
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(WAIT_FOR_A_BLOCK);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1]]);

    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });
  });

  it("says an earlier payment went out, and that the later ones did not, when the earlier one confirms", async () => {
    disk.set("unsettledPayment", { [KEY]: ANSWERED });
    // The first payment is in a block: the rest of the network had it before the second.
    serverHas(T1);
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL]))
      .mockResolvedValue(scanOf([LARGE], [SMALL.txid, T1], [T1]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect((error as EarlierPaymentSentError).txid).toBe(T1);
    expect((error as Error).message).toBe(earlierWentOut(T1));
    // The screen shows the sentence whole.
    expect(friendly(error)).toBe(earlierWentOut(T1));
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2]]);
    expect(svc.buildPayment).not.toHaveBeenCalled();

    // On record until the user has been told. Then all of it goes: the second
    // payment spent the same coin, so it cannot go out as well.
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });
    await act(() => api.current.forgetEarlierPayment("ee".repeat(32))); // not one on record
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });
    await act(() => api.current.forgetEarlierPayment(T1));
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("says the latest payment went out when it confirms and was not answered", async () => {
    disk.set("unsettledPayment", { [KEY]: { ...BOTH, at: NOW } });
    serverHas(P2);
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL]))
      .mockResolvedValue(scanOf([LARGE], [SMALL.txid, P2], [P2]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect((error as EarlierPaymentSentError).txid).toBe(P2);
    // Nobody has told the user yet that this one went out: the sentence for the latest payment.
    expect((error as Error).message).toBe(wentOut(P2));
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: { ...BOTH, at: NOW } });
  });

  it("forgets without a word when the answered payment confirms", async () => {
    disk.set("unsettledPayment", { [KEY]: ANSWERED });
    // The second payment, which the screen reported as sent, is in a block.
    serverHas(P2);
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL]))
      .mockResolvedValue(scanOf([LARGE], [SMALL.txid, P2], [P2]));
    const api = await unlocked();
    const plan = await planFor(api, RXD / 2n);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2]]);
    expect(disk.has("unsettledPayment")).toBe(false);
    // The review goes on freely, from the coins the refresh found.
    expect(spentBy(plan.hex)).toEqual([coin(LARGE)]);
    expect(svc.buildPayment.mock.lastCall?.[3]).toBeUndefined();
    // The form's coins catch up with what the review was built from.
    await waitFor(() => expect(api.current.scan?.utxos).toEqual([LARGE]));
  });

  it("knows a payment is confirmed when the scan describes no row for it", async () => {
    disk.set("unsettledPayment", { [KEY]: ANSWERED });
    // The first payment is in a block and the server has it. The scan has no row for it: the
    // wallet has had two hundred newer transactions since, or its body could not be read just then.
    serverHas(T1);
    const inABlock = scanOf([LARGE], [SMALL.txid, T1], [T1]);
    expect(inABlock.history).toEqual([]);
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockResolvedValue(inABlock);
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).toBeInstanceOf(EarlierPaymentSentError);
    expect((error as EarlierPaymentSentError).txid).toBe(T1);
    expect((error as Error).message).toBe(earlierWentOut(T1));
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2]]);

    // The same when the server did not have it at first, and has it when asked for it again.
    svc.paymentKnown.mockReset();
    svc.paymentKnown.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    const again = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(again).toBeInstanceOf(EarlierPaymentSentError);
    expect((again as EarlierPaymentSentError).txid).toBe(T1);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1]]);

    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });
  });

  it("does not take the server's word alone that a payment is in a block", async () => {
    disk.set("unsettledPayment", { [KEY]: ANSWERED });
    // The server lists the first payment in a block, and does not have it, asked twice.
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL]))
      .mockResolvedValue(scanOf([LARGE], [SMALL.txid, T1], [T1]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect(error).not.toBeInstanceOf(EarlierPaymentSentError);
    expect((error as Error).message).toBe(DO_NOT_AGREE);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1]]);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });

    // While the coin is still unspent the next payment is built on it, as for any payment the server does not have.
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL], [SMALL.txid, T1], [T1]));
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(SMALL)]);
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });
  });

  it("says the server's answers do not agree when it lists a payment it does not have, among several", async () => {
    disk.set("unsettledPayment", { [KEY]: ANSWERED });
    // The coin is gone. The history names the first payment, in no block yet. The server does not have it, asked twice.
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockResolvedValue(scanOf([LARGE], [SMALL.txid, T1]));
    const api = await unlocked();
    const error = await review(api, OTHER_ADDRESS, RXD / 2n);
    expect((error as Error).message).toBe(DO_NOT_AGREE);
    // And the review shows it word for word.
    expect(friendly(error)).toBe(DO_NOT_AGREE);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1]]);

    // The same when it has the other one: what it lists and what it has still do not agree.
    serverHas(P2);
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(DO_NOT_AGREE);

    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: ANSWERED });
  });

  it("forgets every payment on a coin that something else spent, once the server has been asked about each again", async () => {
    disk.set("unsettledPayment", { [KEY]: { ...BOTH, at: NOW } });
    // The server knows the coin; the coin is gone; neither payment is in the history.
    svc.scan
      .mockResolvedValueOnce(scanOf([SMALL], [SMALL.txid]))
      .mockResolvedValue(scanOf([LARGE], [SMALL.txid, OTHER_TX]));
    const api = await unlocked();
    const plan = await planFor(api, RXD / 2n);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1], [P2]]);
    expect(disk.has("unsettledPayment")).toBe(false);
    expect(spentBy(plan.hex)).toEqual([coin(LARGE)]);
    await waitFor(() => expect(api.current.scan?.utxos).toEqual([LARGE]));
  });

  it("waits for a server that does not know the coin of several payments, and lets them go after a day", async () => {
    const fresh = { ...BOTH, at: NOW - 60_000 };
    disk.set("unsettledPayment", { [KEY]: fresh });
    svc.scan
      .mockResolvedValueOnce(scanOf([LARGE, SMALL], [LARGE.txid, SMALL.txid]))
      .mockResolvedValue(scanOf([LARGE], [LARGE.txid]));
    const api = await unlocked();
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(COIN_NOT_KNOWN);
    expect(svc.paymentKnown.mock.calls).toEqual([[T1], [P2], [T1], [P2]]);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: fresh });

    disk.set("unsettledPayment", { [KEY]: { ...BOTH, at: NOW - DAY } });
    expect(spentBy((await planFor(api, RXD / 2n)).hex)).toEqual([coin(LARGE)]);
    expect(disk.has("unsettledPayment")).toBe(false);
  });

  it("decides nothing while the server cannot say of one of them, the first time or the second", async () => {
    disk.set("unsettledPayment", { [KEY]: BOTH });
    svc.scan.mockResolvedValueOnce(scanOf([LARGE, SMALL])).mockResolvedValue(scanOf([LARGE], [SMALL.txid]));
    const api = await unlocked();
    // It cannot say of the first payment, though it has never seen the later one.
    svc.paymentKnown.mockImplementation(async (txid: string) => {
      if (txid === T1) throw new Error("Request timed out");
      return false;
    });
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toMatch(/timed out/);
    expect(svc.scan).toHaveBeenCalledTimes(1); // when the wallet was unlocked: no refresh
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: BOTH });

    // Never seen, both; the coin is gone and neither is listed; asked again, it cannot say of the later one.
    let asked = 0;
    svc.paymentKnown.mockImplementation(async () => {
      if (++asked === 4) throw new Error("Request timed out");
      return false;
    });
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toMatch(/timed out/);
    expect(asked).toBe(4);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: BOTH });
  });

  it("decides nothing for several payments on record that name no coin", async () => {
    // Not a record this wallet writes: several payments are only ever on record for a coin.
    const noCoin = { txid: P2, earlier: [T1] };
    disk.set("unsettledPayment", { [KEY]: noCoin });
    svc.scan.mockResolvedValue(scanOf([LARGE, SMALL]));
    const api = await unlocked();
    expect(((await review(api, OTHER_ADDRESS, RXD / 2n)) as Error).message).toBe(WAIT_FOR_A_BLOCK);
    expect(svc.buildPayment).not.toHaveBeenCalled();
    expect(disk.get("unsettledPayment")).toEqual({ [KEY]: noCoin });
  });
});
