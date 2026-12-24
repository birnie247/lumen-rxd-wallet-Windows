// @vitest-environment jsdom
/**
 * Every dialog of the wallet, opened from the page that opens it: each holds
 * the keyboard while it is open, and closes as it always did.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TokenHolding } from "../lib/walletService";
import { OTHER_ADDRESS } from "../test/fixtures";

const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
/** The app state is a stand-in. Its errors, and the way they are worded for the screen, are the real ones. */
vi.mock("../state/AppContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/AppContext")>()),
  useApp: () => app.current,
}));
vi.mock("../lib/explorer", () => ({
  openExternal: vi.fn(),
  explorerTxUrl: () => "",
  explorerAddressUrl: () => "",
}));

import { OverviewView } from "./OverviewView";
import { SettingsView } from "./SettingsView";
import { TokensView } from "./TokensView";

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
const TOKEN_PLAN = { hex: "00", txid: "ef".repeat(32), to: OTHER_ADDRESS, fee: 2_460_000n, token: ft, coin: PLAN.coin };

function setApp(overrides: Record<string, unknown> = {}) {
  app.current = {
    scan: {
      confirmed: 100_000_000n,
      unconfirmed: 0n,
      utxos: [{ value: 100_000_000n }],
      tokens: [ft],
      history: [],
      perAddress: {},
      walletAddresses: [],
    },
    settings: {
      network: "mainnet",
      customEndpoint: "",
      receiveIndex: 0,
      autoLockMinutes: 15,
      nameLookups: true,
      showMyNames: null,
      notifyArrivals: false,
    },
    currentAddress: { address: OTHER_ADDRESS, index: 0, path: "m/44'/512'/0'/0/0" },
    newAddress: vi.fn(),
    ownNames: [],
    checkOwnNames: vi.fn(),
    arrivalPending: false,
    arrivalShown: vi.fn(),
    chain: { ok: true, tip: 512_340, tipHash: "ab".repeat(32), checked: 40, reason: "", merkleRoots: new Map() },
    proofs: { checked: 0, proven: 0 },
    line: { kind: "verified", tip: 512_340 },
    scanning: false,
    refresh: vi.fn(),
    maxSendable: 0n,
    prepareSend: vi.fn(async () => PLAN),
    prepareTransfer: vi.fn(async () => TOKEN_PLAN),
    broadcastPayment: vi.fn(async () => ({ txid: TOKEN_PLAN.txid, fee: TOKEN_PLAN.fee })),
    forgetEarlierPayment: vi.fn(async () => {}),
    updateSettings: vi.fn(),
    revealMnemonic: vi.fn(),
    changePassword: vi.fn(),
    erase: vi.fn(),
    ...overrides,
  };
}
beforeEach(() => setApp());
afterEach(cleanup);

/** Whether the keyboard, the mouse and a screen reader are kept from this element. */
const inert = (el: Element) => el.closest("[inert]") !== null;
const dialogNamed = (name: string) => screen.getByRole("dialog", { name });
const escape = () => fireEvent.keyDown(window, { key: "Escape" });

/** Presses a button as the keyboard does: it has the focus when it is pressed. */
function press(button: HTMLElement): HTMLElement {
  button.focus();
  fireEvent.click(button);
  return button;
}

const overview = () => render(<OverviewView onOpenAddresses={vi.fn()} />);

/** Fills in a payment on the Overview and presses Review; gives that button. */
function pressReview(): HTMLElement {
  fireEvent.change(screen.getByPlaceholderText("Address or name.rxd"), { target: { value: OTHER_ADDRESS } });
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "0.5" } });
  const review = press(screen.getByText("Review & send →"));
  // The button is off while the wallet asks the server, and a browser takes the focus from a button that is off.
  review.blur();
  return review;
}

/** Opens the token transfer form from the token's card; gives the card's button. */
function openTransfer(): HTMLElement {
  render(<TokensView />);
  return press(screen.getByText("Transfer"));
}

/** From the open form: enters a recipient and presses Review, for the review of the signed transfer. */
async function reviewTransfer() {
  fireEvent.change(screen.getByPlaceholderText("Address or name.rxd"), { target: { value: OTHER_ADDRESS } });
  fireEvent.click(screen.getByText("Review"));
  await screen.findByRole("dialog", { name: "Confirm FT transfer" });
}

const itself = (dialog: HTMLElement) => dialog;
const passwordField = () => screen.getByLabelText("Password");

/**
 * Each dialog: how it is opened (giving the button that opened it), what has
 * the focus once it is open, and what Escape leaves on screen.
 */
const DIALOGS: {
  name: string;
  title: string;
  open: () => HTMLElement | Promise<HTMLElement>;
  focus: (dialog: HTMLElement) => HTMLElement;
  /** The dialog Escape goes back to, for the one that does not close. */
  escapeGoesBackTo?: string;
}[] = [
  {
    name: "the QR code",
    title: "Receive RXD",
    open: () => (overview(), press(screen.getByText("Show QR code"))),
    focus: itself,
  },
  {
    name: "the chain details",
    title: "Chain verified to block 512,340",
    open: () => (overview(), press(screen.getByRole("button", { name: "Details" }))),
    focus: itself,
  },
  {
    name: "the payment review",
    title: "Confirm transaction",
    open: async () => {
      overview();
      const review = pressReview();
      await screen.findByRole("dialog", { name: "Confirm transaction" });
      return review;
    },
    focus: passwordField,
  },
  {
    name: "reveal recovery phrase",
    title: "Recovery phrase",
    open: () => (render(<SettingsView />), press(screen.getByText("Reveal"))),
    focus: passwordField,
  },
  {
    name: "change password",
    title: "Change password",
    open: () => (render(<SettingsView />), press(screen.getByText("Change"))),
    focus: () => screen.getByLabelText("Current password"),
  },
  {
    name: "erase wallet",
    title: "Erase wallet",
    open: () => (render(<SettingsView />), press(screen.getByText("Erase"))),
    focus: () => screen.getByLabelText("Type ERASE to confirm"),
  },
  {
    name: "the token transfer form",
    title: "Transfer FT",
    open: openTransfer,
    focus: () => screen.getByLabelText("Recipient"),
  },
  {
    name: "the token transfer review",
    title: "Confirm FT transfer",
    open: async () => {
      const transfer = openTransfer();
      await reviewTransfer();
      return transfer;
    },
    focus: passwordField,
    escapeGoesBackTo: "Transfer FT",
  },
  {
    name: "the token transfer confirmation",
    title: "Token transfer broadcast",
    open: async () => {
      const transfer = openTransfer();
      await reviewTransfer();
      fireEvent.change(passwordField(), { target: { value: "pw" } });
      fireEvent.click(screen.getByRole("button", { name: "Confirm transfer" }));
      await screen.findByRole("dialog", { name: "Token transfer broadcast" });
      return transfer;
    },
    focus: itself,
  },
];

describe.each(DIALOGS)("$name", ({ title, open, focus, escapeGoesBackTo }) => {
  it("has the focus once it is open", async () => {
    await open();
    expect(document.activeElement).toBe(focus(dialogNamed(title)));
  });

  it("keeps the page behind it out of reach", async () => {
    const opener = await open();
    expect(inert(opener)).toBe(true);
    expect(inert(dialogNamed(title))).toBe(false);
  });

  if (escapeGoesBackTo) {
    it("goes back to the form on Escape, and the form's field has the focus", async () => {
      await open();
      escape();
      expect(screen.queryByRole("dialog", { name: title })).toBeNull();
      expect(dialogNamed(escapeGoesBackTo)).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Recipient"));
    });
  } else {
    it("closes on Escape, and the button that opened it has the focus again", async () => {
      const opener = await open();
      escape();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(inert(opener)).toBe(false);
      expect(document.activeElement).toBe(opener);
    });
  }
});

describe("a payment that is being sent", () => {
  it("keeps its review open on Escape, as before", async () => {
    setApp({ broadcastPayment: vi.fn(() => new Promise(() => {})) });
    overview();
    pressReview();
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "pw" } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Broadcast" })));
    escape();
    expect(dialogNamed("Confirm transaction")).toBeTruthy();
  });
});

describe("the payment review that opens over the QR code", () => {
  // Review is pressed, and while the wallet asks the server the QR code is opened.
  async function reviewOverQr() {
    let built!: (plan: typeof PLAN) => void;
    setApp({ prepareSend: vi.fn(() => new Promise((resolve) => (built = resolve))) });
    overview();
    await act(async () => void pressReview());
    press(screen.getByText("Show QR code"));
    const qr = dialogNamed("Receive RXD");
    await act(async () => built(PLAN));
    return { qr, review: dialogNamed("Confirm transaction") };
  }

  it("takes the keyboard from it", async () => {
    const { qr, review } = await reviewOverQr();
    expect(document.activeElement).toBe(passwordField());
    expect(inert(review)).toBe(false);
    expect(inert(qr)).toBe(true);
  });

  it("closes alone on Escape, and gives the keyboard back to it", async () => {
    const { qr } = await reviewOverQr();
    escape();
    expect(screen.queryByRole("dialog", { name: "Confirm transaction" })).toBeNull();
    expect(dialogNamed("Receive RXD")).toBe(qr);
    expect(inert(qr)).toBe(false);
    expect(qr.contains(document.activeElement)).toBe(true);
    expect(inert(screen.getByText("Show QR code"))).toBe(true);
  });
});
