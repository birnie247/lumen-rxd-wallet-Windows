// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { makeWallet, OTHER_ADDRESS } from "../test/fixtures";

/** Stands in for the lookup: no test makes a web request. */
const names = vi.hoisted(() => ({ resolve: null as unknown as Mock<(...args: any[]) => any> }));
vi.mock("../lib/waveNames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/waveNames")>()),
  resolveName: (...a: unknown[]) => names.resolve(...a),
}));
const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({
  useApp: () => app.current,
  friendly: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  NotSentError: class NotSentError extends Error {},
}));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { NotSentError } from "../state/AppContext";
import { SendPanel } from "./SendPanel";

function setApp(overrides: Record<string, unknown> = {}) {
  app.current = {
    scan: { utxos: [{ value: 100_000_000n }], walletAddresses: [] },
    settings: { network: "mainnet", nameLookups: true },
    maxSendable: 0n,
    prepareSend: vi.fn(),
    broadcastPayment: vi.fn(),
    ...overrides,
  };
}
beforeEach(() => {
  setApp();
  names.resolve = vi.fn(async () => ({ status: "unavailable" }));
});
afterEach(cleanup);

const NEW_ADDRESS = makeWallet().currentAddress.address;
const agreed = (address: string) => ({
  status: "agreed",
  address,
  inGrace: false,
  answered: ["rxdexplorer.com", "radiantcore.org"],
});
const recipient = () => screen.getByPlaceholderText("Address or name.rxd");

const PLAN = {
  hex: "00",
  txid: "ab".repeat(32),
  to: OTHER_ADDRESS,
  amount: 50_000_000n,
  fee: 2_260_000n,
  change: 47_740_000n,
  outputs: [],
  coin: `${"c0".repeat(32)}:0`,
};

describe("names in Send", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const reviewButton = () => screen.getByText("Review & send →") as HTMLButtonElement;
  const enterAmount = () =>
    fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "0.5" } });
  /** Type a name and let its lookup answer. */
  async function lookUp(name: string) {
    fireEvent.change(recipient(), { target: { value: name } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)));
  }
  const pressReview = () => act(async () => void fireEvent.click(reviewButton()));

  it("opens the review for a name both servers agree on, with a Name row", async () => {
    setApp({ prepareSend: vi.fn(async () => PLAN) });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    render(<SendPanel />);
    enterAmount();
    await lookUp("ryan.rxd");
    await pressReview();
    expect(screen.getByText("Confirm transaction")).toBeTruthy();
    expect(screen.getByText("Name").nextElementSibling!.textContent).toBe("ryan.rxd");
  });

  it("shows no Name row for a payment to an address", async () => {
    setApp({ prepareSend: vi.fn(async () => PLAN) });
    render(<SendPanel />);
    enterAmount();
    fireEvent.change(recipient(), { target: { value: OTHER_ADDRESS } });
    await pressReview();
    expect(screen.getByText("Confirm transaction")).toBeTruthy();
    expect(screen.queryByText("Name")).toBeNull();
  });

  it("keeps the reviewed name when the field is edited while the payment is built", async () => {
    let built!: (plan: typeof PLAN) => void;
    setApp({ prepareSend: vi.fn(() => new Promise((r) => (built = r))) });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    render(<SendPanel />);
    enterAmount();
    await lookUp("ryan.rxd");
    await pressReview();
    await lookUp("anna.rxd");
    await act(async () => built(PLAN));
    expect(screen.getByText("Name").nextElementSibling!.textContent).toBe("ryan.rxd");
  });

  it("keeps Review off while the servers disagree", async () => {
    names.resolve = vi.fn(async () => ({
      status: "conflict",
      answers: [
        { host: "rxdexplorer.com", address: OTHER_ADDRESS },
        { host: "radiantcore.org", address: "unregistered" },
      ],
    }));
    render(<SendPanel />);
    enterAmount();
    await lookUp("ryan.rxd");
    expect(screen.getByText(/The two lookups disagree about ryan\.rxd/)).toBeTruthy();
    expect(reviewButton().disabled).toBe(true);
  });

  it("does not open the review when the name was re-pointed since it was shown", async () => {
    const prepareSend = vi.fn(async () => PLAN);
    setApp({ prepareSend });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    render(<SendPanel />);
    enterAmount();
    await lookUp("ryan.rxd");
    names.resolve = vi.fn(async () => agreed(NEW_ADDRESS));
    await pressReview();
    expect(screen.getByText("The recipient changed. Check it, then review again.")).toBeTruthy();
    expect(screen.getByText(NEW_ADDRESS)).toBeTruthy();
    expect(screen.queryByText("Confirm transaction")).toBeNull();
    expect(prepareSend).not.toHaveBeenCalled();
  });

  it("fills the amount from a pasted radiant: link", () => {
    render(<SendPanel />);
    fireEvent.change(recipient(), { target: { value: `radiant:${OTHER_ADDRESS}?amount=10` } });
    expect((recipient() as HTMLInputElement).value).toBe(OTHER_ADDRESS);
    expect((screen.getByPlaceholderText("0.00") as HTMLInputElement).value).toBe("10");
  });

  it("builds the payment to the address, never to the name", async () => {
    const prepareSend = vi.fn(async () => PLAN);
    setApp({ prepareSend });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    render(<SendPanel />);
    enterAmount();
    await lookUp("ryan.rxd");
    await pressReview();
    expect(prepareSend.mock.calls).toEqual([[OTHER_ADDRESS, 50_000_000n]]);
  });
});

const sendButton = () => screen.getByRole("button", { name: "Broadcast" }) as HTMLButtonElement;

/** Fill in a payment and open its review; returns the password field. */
async function openReview(broadcastPayment: Mock<(...args: any[]) => any>) {
  setApp({ prepareSend: vi.fn(async () => PLAN), broadcastPayment });
  render(<SendPanel />);
  fireEvent.change(recipient(), { target: { value: OTHER_ADDRESS } });
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "0.5" } });
  fireEvent.click(screen.getByText("Review & send →"));
  return (await screen.findByLabelText("Password")) as HTMLInputElement;
}

describe("the password on the review", () => {
  it("is needed to send, and Enter in the field sends", async () => {
    const broadcastPayment = vi.fn(async () => ({ txid: PLAN.txid, fee: PLAN.fee }));
    const password = await openReview(broadcastPayment);
    expect(password.type).toBe("password");
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(password, { target: { value: "pw" } });
    expect(sendButton().disabled).toBe(false);
    await act(async () => {
      fireEvent.submit(password.closest("form")!);
    });
    expect(broadcastPayment).toHaveBeenCalledWith(PLAN, "pw");
    expect(screen.getByText("Transaction broadcast")).toBeTruthy();
  });

  it("keeps the review open when it is wrong, without claiming a payment may have gone out", async () => {
    const password = await openReview(
      vi.fn(async () => {
        throw new NotSentError("Incorrect password");
      }),
    );
    fireEvent.change(password, { target: { value: "wrong" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(screen.getByText("Confirm transaction")).toBeTruthy();
    expect(screen.getAllByText("Incorrect password")).toHaveLength(1);
    expect(screen.queryByText(/may still have reached the network/)).toBeNull();
    expect(sendButton().disabled).toBe(false); // ready for another try
  });

  it("is forgotten, with its error, when you go back", async () => {
    const password = await openReview(
      vi.fn(async () => {
        throw new NotSentError("Incorrect password");
      }),
    );
    fireEvent.change(password, { target: { value: "wrong" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    fireEvent.click(screen.getByText("Back"));
    expect(screen.queryByText("Incorrect password")).toBeNull();
    fireEvent.click(screen.getByText("Review & send →"));
    expect(((await screen.findByLabelText("Password")) as HTMLInputElement).value).toBe("");
    expect(screen.queryByText("Incorrect password")).toBeNull();
  });

  it("still closes the review and warns when the broadcast itself fails", async () => {
    const password = await openReview(
      vi.fn(async () => {
        throw new Error("Request timed out");
      }),
    );
    fireEvent.change(password, { target: { value: "pw" } });
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(screen.queryByText("Confirm transaction")).toBeNull();
    expect(screen.getByText(/Request timed out.*may still have reached the network/)).toBeTruthy();
  });
});
