// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OTHER_ADDRESS } from "../test/fixtures";

const wave = vi.hoisted(() => ({ resolve: null as unknown as Mock<(...args: any[]) => any> }));
vi.mock("@radiant-core/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@radiant-core/sdk")>()),
  waveResolve: (...a: unknown[]) => wave.resolve(...a),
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
    scan: { utxos: [{ value: 100_000_000n }] },
    settings: { network: "mainnet" },
    maxSendable: 0n,
    prepareSend: vi.fn(),
    broadcastPayment: vi.fn(),
    ...overrides,
  };
}
beforeEach(() => setApp());
afterEach(cleanup);

const recipient = () => screen.getByPlaceholderText("1… or a WAVE name");

describe("WAVE names in Send", () => {
  it("refuses a malformed answer instead of crashing the app", async () => {
    wave.resolve = vi.fn(async () => ({ registered: true, address: 12345 }));
    render(<SendPanel />);
    fireEvent.change(recipient(), { target: { value: "alice" } });
    await act(async () => {
      fireEvent.click(screen.getByText("WAVE"));
    });
    expect(screen.getByText(/did not return a valid address/)).toBeTruthy();
    expect(screen.getByText("Send RXD")).toBeTruthy();
  });

  it("ignores an answer that arrives after the name was changed", async () => {
    let answer!: (v: unknown) => void;
    wave.resolve = vi.fn(() => new Promise((r) => (answer = r)));
    render(<SendPanel />);
    fireEvent.change(recipient(), { target: { value: "alice" } });
    fireEvent.click(screen.getByText("WAVE"));
    fireEvent.change(recipient(), { target: { value: "bob" } });
    await act(async () => answer({ registered: true, address: OTHER_ADDRESS }));
    expect(screen.queryByText(`→ ${OTHER_ADDRESS}`)).toBeNull();
  });
});

const PLAN = {
  hex: "00",
  txid: "ab".repeat(32),
  to: OTHER_ADDRESS,
  amount: 50_000_000n,
  fee: 2_260_000n,
  change: 47_740_000n,
  outputs: [],
};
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
