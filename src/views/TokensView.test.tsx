// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { TokenHolding } from "../lib/walletService";
import { OTHER_ADDRESS, P2SH_ADDRESS } from "../test/fixtures";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({
  useApp: () => app.current,
  friendly: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  NotSentError: class NotSentError extends Error {},
}));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { NotSentError } from "../state/AppContext";
import { TokensView } from "./TokensView";

afterEach(cleanup);

const ft: TokenHolding = {
  txid: "ab".repeat(32),
  vout: 0,
  value: 21_000_000n,
  script: "",
  kind: "ft",
  refDisplay: `${"cd".repeat(32)}:0`,
  ownerAddress: OTHER_ADDRESS,
  mintedConfirmed: true,
};

function setApp(overrides: Record<string, unknown> = {}) {
  app.current = {
    settings: { network: "mainnet" },
    scan: { tokens: [ft], utxos: [{ value: 100_000_000n }] },
    prepareTransfer: vi.fn(),
    broadcastPayment: vi.fn(),
    ...overrides,
  };
}

describe("TokensView", () => {
  it("shows an FT amount in whole units, not divided by 10^8", () => {
    setApp();
    render(<TokensView />);
    expect(screen.getByText("21,000,000 units")).toBeTruthy();
  });

  it("refuses a 3… destination before anything is built", () => {
    setApp();
    render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(screen.getByPlaceholderText("1… or a WAVE name"), {
      target: { value: P2SH_ADDRESS },
    });
    expect(screen.getByText(/P2PKH addresses only/)).toBeTruthy();
    expect((screen.getByText("Review") as HTMLButtonElement).closest("button")!.disabled).toBe(true);
  });

  it("shows the signed transfer for review, and broadcasts only on confirm", async () => {
    const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft };
    const prepareTransfer = vi.fn().mockResolvedValue(plan);
    const broadcastPayment = vi.fn().mockResolvedValue({ txid: plan.txid, fee: plan.fee });
    setApp({ prepareTransfer, broadcastPayment });
    const view = render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(screen.getByPlaceholderText("1… or a WAVE name"), {
      target: { value: OTHER_ADDRESS },
    });
    fireEvent.click(screen.getByText("Review"));
    await screen.findByText("0.0246 RXD");
    expect(screen.getByText(OTHER_ADDRESS)).toBeTruthy();
    expect(broadcastPayment).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByText("Confirm transfer"));
    await waitFor(() => expect(broadcastPayment).toHaveBeenCalledWith(plan, "pw"));

    // The token is gone from the next scan; the confirmation must stay up.
    setApp({ scan: { tokens: [], utxos: [] }, prepareTransfer, broadcastPayment });
    view.rerender(<TokensView />);
    expect(await screen.findByText(plan.txid)).toBeTruthy();
  });

  it("needs the password to transfer, and keeps the review open when it is wrong", async () => {
    const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft };
    const broadcastPayment = vi.fn().mockRejectedValue(new NotSentError("Incorrect password"));
    setApp({ prepareTransfer: vi.fn().mockResolvedValue(plan), broadcastPayment });
    render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(screen.getByPlaceholderText("1… or a WAVE name"), {
      target: { value: OTHER_ADDRESS },
    });
    fireEvent.click(screen.getByText("Review"));
    const password = await screen.findByLabelText("Password");
    const send = screen.getByRole("button", { name: "Confirm transfer" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    fireEvent.change(password, { target: { value: "wrong" } });
    fireEvent.click(send);
    expect(await screen.findByText("Incorrect password")).toBeTruthy();
    expect(screen.getByText("Confirm FT transfer")).toBeTruthy();
    expect(screen.queryByText(/may still have reached the network/)).toBeNull();
  });
});
