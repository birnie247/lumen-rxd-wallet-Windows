// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { TokenHolding } from "../lib/walletService";
import { makeWallet, OTHER_ADDRESS, P2SH_ADDRESS } from "../test/fixtures";

/** Stands in for the lookup: no test makes a web request. */
const names = vi.hoisted(() => ({ resolve: null as unknown as Mock<(...args: any[]) => any> }));
vi.mock("../lib/waveNames", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/waveNames")>()),
  resolveName: (...a: unknown[]) => names.resolve(...a),
}));
const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
/** The app state is a stand-in. Its errors, and the way they are worded for the screen, are the real ones. */
vi.mock("../state/AppContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/AppContext")>()),
  useApp: () => app.current,
}));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { EarlierPaymentSentError, NotSentError } from "../state/AppContext";
import { TokensView } from "./TokensView";

beforeEach(() => {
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
    settings: { network: "mainnet", nameLookups: true },
    scan: { tokens: [ft], utxos: [{ value: 100_000_000n }], walletAddresses: [] },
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
    fireEvent.change(recipient(), {
      target: { value: P2SH_ADDRESS },
    });
    expect(screen.getByText(/P2PKH addresses only/)).toBeTruthy();
    expect((screen.getByText("Review") as HTMLButtonElement).closest("button")!.disabled).toBe(true);
  });

  it("shows the signed transfer for review, and broadcasts only on confirm", async () => {
    const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft, coin: `${"c0".repeat(32)}:0` };
    const prepareTransfer = vi.fn().mockResolvedValue(plan);
    const broadcastPayment = vi.fn().mockResolvedValue({ txid: plan.txid, fee: plan.fee });
    setApp({ prepareTransfer, broadcastPayment });
    const view = render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(recipient(), {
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
    setApp({ scan: { tokens: [], utxos: [], walletAddresses: [] }, prepareTransfer, broadcastPayment });
    view.rerender(<TokensView />);
    expect(await screen.findByText(plan.txid)).toBeTruthy();
  });

  it("needs the password to transfer, and keeps the review open when it is wrong", async () => {
    const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft, coin: `${"c0".repeat(32)}:0` };
    const broadcastPayment = vi.fn().mockRejectedValue(new NotSentError("Incorrect password"));
    setApp({ prepareTransfer: vi.fn().mockResolvedValue(plan), broadcastPayment });
    render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(recipient(), {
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

  it("has no Review to press while the review is open, or while the transfer is being sent", async () => {
    const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft, coin: `${"c0".repeat(32)}:0` };
    let fail!: (e: Error) => void;
    const prepareTransfer = vi.fn().mockResolvedValue(plan);
    setApp({ prepareTransfer, broadcastPayment: vi.fn(() => new Promise((_, reject) => (fail = reject))) });
    render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(recipient(), { target: { value: OTHER_ADDRESS } });
    fireEvent.click(screen.getByText("Review"));
    const password = await screen.findByLabelText("Password");
    const pressable = () =>
      screen.queryAllByRole("button", { name: "Review" }).filter((b) => !(b as HTMLButtonElement).disabled);
    expect(pressable()).toHaveLength(0);

    fireEvent.change(password, { target: { value: "pw" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm transfer" }));
    });
    expect(pressable()).toHaveLength(0);

    // The send has ended, here with no answer: the form is back and Review works again.
    await act(async () => fail(new Error("Request timed out")));
    expect(pressable()).toHaveLength(1);
    expect(prepareTransfer).toHaveBeenCalledTimes(1);
  });
});

describe("another token's Transfer, reached with the keyboard under the open dialog", () => {
  const nft: TokenHolding = { ...ft, txid: "ee".repeat(32), kind: "nft", value: 1n, refDisplay: `${"ff".repeat(32)}:7` };
  const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft, coin: `${"c0".repeat(32)}:0` };
  const row = (name: string) => screen.getByText(name).nextElementSibling!.textContent;

  /** Both tokens listed, and the dialog opened for the FT; gives the NFT card's Transfer button. */
  function openForFt(overrides: Record<string, unknown>) {
    setApp({ scan: { tokens: [ft, nft], utxos: [{ value: 100_000_000n }] }, ...overrides });
    render(<TokensView />);
    // The dialog keeps the mouse off the cards under it, not the keyboard: Tab to a card's Transfer, Enter.
    const [transferFt, transferNft] = screen.getAllByRole("button", { name: "Transfer" });
    fireEvent.click(transferFt);
    return transferNft;
  }

  it("does not change the token under an open review", async () => {
    const prepareTransfer = vi.fn().mockResolvedValue(plan);
    const broadcastPayment = vi.fn().mockResolvedValue({ txid: plan.txid, fee: plan.fee });
    const transferNft = openForFt({ prepareTransfer, broadcastPayment });
    fireEvent.change(recipient(), { target: { value: OTHER_ADDRESS } });
    fireEvent.click(screen.getByText("Review"));
    await screen.findByLabelText("Password");

    fireEvent.click(transferNft);
    // The review still shows the token it was signed for: its title, its label and its ref.
    expect(screen.getByText("Confirm FT transfer")).toBeTruthy();
    expect(row("Token")).toBe("21,000,000 units");
    expect(row("Token ref")).toBe(ft.refDisplay);

    // And what is confirmed is the plan that was prepared, for that token.
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm transfer" }));
    await waitFor(() => expect(broadcastPayment.mock.calls).toEqual([[plan, "pw"]]));
    expect(prepareTransfer.mock.calls).toEqual([[ft, OTHER_ADDRESS]]);
  });

  it("does not change the token under the open form either", async () => {
    const prepareTransfer = vi.fn().mockResolvedValue(plan);
    const transferNft = openForFt({ prepareTransfer });
    fireEvent.change(recipient(), { target: { value: OTHER_ADDRESS } });

    fireEvent.click(transferNft);
    expect(screen.getByText("Transfer FT")).toBeTruthy();
    fireEvent.click(screen.getByText("Review"));
    await screen.findByText("Confirm FT transfer");
    expect(prepareTransfer.mock.calls).toEqual([[ft, OTHER_ADDRESS]]);
  });
});

describe("the recipient of a token transfer", () => {
  const plan = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft, coin: `${"c0".repeat(32)}:0` };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Open the transfer dialog, type a name and let its lookup answer. */
  async function lookUp(name: string) {
    render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(recipient(), { target: { value: name } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)));
  }
  const pressReview = () => act(async () => void fireEvent.click(screen.getByText("Review")));

  it("builds the transfer to a name's address, and shows the name on the review", async () => {
    const prepareTransfer = vi.fn(async () => plan);
    setApp({ prepareTransfer });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    await lookUp("ryan.rxd");
    await pressReview();
    expect(prepareTransfer.mock.calls).toEqual([[ft, OTHER_ADDRESS]]);
    expect(screen.getByText("Confirm FT transfer")).toBeTruthy();
    expect(screen.getByText("Name").nextElementSibling!.textContent).toBe("ryan.rxd");
  });

  it("the recipient and the amount cannot be changed while a review is being prepared", async () => {
    // A transfer has no amount to enter: the token goes whole.
    let checked!: (answer: unknown) => void;
    let built!: (p: typeof plan) => void;
    const prepareTransfer = vi.fn(() => new Promise((r) => (built = r)));
    setApp({ prepareTransfer });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    await lookUp("ryan.rxd");
    const field = () => recipient() as HTMLInputElement;
    const type = async (value: string) => {
      fireEvent.change(field(), { target: { value } });
      await act(async () => void (await vi.advanceTimersByTimeAsync(400)));
    };
    expect(field().disabled).toBe(false);

    // While the name is checked again...
    names.resolve = vi.fn(() => new Promise((r) => (checked = r)));
    await pressReview();
    expect(field().disabled).toBe(true);
    await type("anna.rxd");
    expect(field().value).toBe("ryan.rxd");

    // ...and while the transfer is built.
    await act(async () => checked(agreed(OTHER_ADDRESS)));
    expect(prepareTransfer).toHaveBeenCalledTimes(1);
    expect(field().disabled).toBe(true);
    await type("anna.rxd");
    expect(field().value).toBe("ryan.rxd");

    await act(async () => built(plan));
    expect(screen.getByText("Name").nextElementSibling!.textContent).toBe("ryan.rxd");
    expect(prepareTransfer.mock.calls).toEqual([[ft, OTHER_ADDRESS]]);
    expect(names.resolve).toHaveBeenCalledTimes(1);
  });

  it("shows the token of the signed transfer on the review", async () => {
    const signedFor: TokenHolding = { ...ft, kind: "nft", value: 1n, refDisplay: `${"ff".repeat(32)}:7` };
    setApp({ prepareTransfer: vi.fn(async () => ({ ...plan, token: signedFor })) });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    await lookUp("ryan.rxd");
    await pressReview();
    expect(screen.getByText("Confirm NFT transfer")).toBeTruthy();
    expect(screen.getByText("Token").nextElementSibling!.textContent).toBe("Unique item");
    expect(screen.getByText("Token ref").nextElementSibling!.textContent).toBe(signedFor.refDisplay);
  });

  it("drops a link's amount in a token transfer and says so", () => {
    setApp();
    render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(recipient(), { target: { value: `radiant:${OTHER_ADDRESS}?amount=1.5` } });
    expect((recipient() as HTMLInputElement).value).toBe(OTHER_ADDRESS);
    expect(screen.getByText("The amount in that link is in RXD and was not used.")).toBeTruthy();

    // The line is about that link only.
    fireEvent.change(recipient(), { target: { value: NEW_ADDRESS } });
    expect(screen.queryByText(/The amount in that link/)).toBeNull();
  });

  it("does not open the transfer review when the name was re-pointed", async () => {
    const prepareTransfer = vi.fn(async () => plan);
    setApp({ prepareTransfer });
    names.resolve = vi.fn(async () => agreed(OTHER_ADDRESS));
    await lookUp("ryan.rxd");
    names.resolve = vi.fn(async () => agreed(NEW_ADDRESS));
    await pressReview();
    expect(screen.getByText("The recipient changed. Check it, then review again.")).toBeTruthy();
    expect(screen.queryByText("Confirm FT transfer")).toBeNull();
    expect(prepareTransfer).not.toHaveBeenCalled();
  });
});

describe("an earlier payment that went out after all", () => {
  const EARLIER = "cd".repeat(32);
  const message = new EarlierPaymentSentError(EARLIER).message;

  /** Open the transfer dialog and fill in a recipient. */
  function openTransfer() {
    const view = render(<TokensView />);
    fireEvent.click(screen.getByText("Transfer"));
    fireEvent.change(recipient(), { target: { value: OTHER_ADDRESS } });
    return view;
  }
  const pressReview = () => act(async () => void fireEvent.click(screen.getByText("Review")));

  it("is said on screen, and only then forgotten", async () => {
    const onScreen: boolean[] = [];
    // The first time the wallet cannot forget it: it is said, and forgotten, again.
    const forgetEarlierPayment = vi.fn(async () => {
      onScreen.push(screen.queryByText(message) !== null);
      if (onScreen.length === 1) throw new Error("The wallet file could not be saved");
    });
    const prepareTransfer = vi.fn().mockRejectedValue(new EarlierPaymentSentError(EARLIER));
    setApp({ prepareTransfer, forgetEarlierPayment });
    openTransfer();
    await pressReview();
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText("Confirm FT transfer")).toBeNull();
    expect(forgetEarlierPayment.mock.calls).toEqual([[EARLIER]]);

    await pressReview();
    expect(screen.getByText(message)).toBeTruthy();
    expect(forgetEarlierPayment.mock.calls).toEqual([[EARLIER], [EARLIER]]);
    expect(onScreen).toEqual([true, true]);
  });

  it("is said in the whole sentence, not cut short", async () => {
    const prepareTransfer = vi.fn().mockRejectedValue(new EarlierPaymentSentError(EARLIER));
    setApp({ prepareTransfer, forgetEarlierPayment: vi.fn(async () => {}) });
    openTransfer();
    await pressReview();
    expect(screen.getByText(/went out after all/).textContent).toBe(
      `Your previous payment went out after all (transaction ${EARLIER}). Check your balance before sending again.`,
    );
  });

  it("stays on record when the message could not be shown", async () => {
    let fail!: (e: Error) => void;
    const prepareTransfer = vi.fn(() => new Promise((_, reject) => (fail = reject)));
    const forgetEarlierPayment = vi.fn(async () => {});
    setApp({ prepareTransfer, forgetEarlierPayment });
    const view = openTransfer();
    await pressReview();
    view.unmount(); // the wallet locked while it was asking the server
    await act(async () => fail(new EarlierPaymentSentError(EARLIER)));
    expect(forgetEarlierPayment).not.toHaveBeenCalled();
  });
});
