// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

// jsdom has no AnimationEvent, and without one React listens for a prefixed
// event name. It looks once, when it is loaded.
vi.hoisted(() => {
  window.AnimationEvent ??= class extends Event {} as unknown as typeof AnimationEvent;
});
const app = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../state/AppContext", () => ({ useApp: () => app.current }));
const attention = vi.hoisted(() => ({ windowFocused: vi.fn(), onWindowFocus: vi.fn() }));
vi.mock("../lib/attention", () => attention);
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));
vi.mock("./SendPanel", () => ({ SendPanel: () => null }));
vi.mock("./QrModal", () => ({ QrModal: () => null }));

import { OverviewView } from "./OverviewView";

const arrivalShown = vi.fn();
const checkOwnNames = vi.fn();
const stopListening = vi.fn();
let reducedMotion = false;

beforeEach(() => {
  vi.resetAllMocks();
  reducedMotion = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion,
  }));
  attention.windowFocused.mockResolvedValue(true);
  attention.onWindowFocus.mockResolvedValue(stopListening);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setApp(arrivalPending: boolean) {
  app.current = {
    scan: { confirmed: 0n, unconfirmed: 0n, utxos: [], tokens: [], history: [], perAddress: {} },
    settings: { network: "mainnet" },
    currentAddress: { address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT", index: 0, path: "m/44'/512'/0'/0/0" },
    newAddress: vi.fn(),
    ownNames: [],
    checkOwnNames,
    arrivalPending,
    arrivalShown,
    chain: null,
    proofs: null,
    line: { kind: "checking" },
  };
}

/** Renders the Overview and lets the question about the focus be answered. */
async function show(arrivalPending = true) {
  setApp(arrivalPending);
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<OverviewView onOpenAddresses={vi.fn()} />);
  });
  return view;
}

const card = () => screen.getByText("Total balance").parentElement!;
const pulsing = () => card().classList.contains("arrival-pulse");
/** The window gains or loses the focus. */
const focusChanges = (focused: boolean) =>
  act(async () => attention.onWindowFocus.mock.calls[0][0](focused));

it("says in the balance card how far the chain is checked", async () => {
  await show(false);
  expect(card().textContent).toContain("Checking the chain…");
});

describe("The pulse on the balance card", () => {
  it("pulses the balance card once and says it was shown", async () => {
    const view = await show();
    expect(pulsing()).toBe(true);
    expect(arrivalShown).toHaveBeenCalledTimes(1);

    setApp(false);
    await act(async () => view.rerender(<OverviewView onOpenAddresses={vi.fn()} />));
    expect(pulsing()).toBe(true);
    fireEvent.animationEnd(card());
    expect(pulsing()).toBe(false);
    expect(arrivalShown).toHaveBeenCalledTimes(1);

    // The next arrival pulses again.
    setApp(true);
    await act(async () => view.rerender(<OverviewView onOpenAddresses={vi.fn()} />));
    expect(pulsing()).toBe(true);
    expect(arrivalShown).toHaveBeenCalledTimes(2);
  });

  it("holds the pulse while the window is not in front, and plays it when it is", async () => {
    attention.windowFocused.mockResolvedValue(false);
    await show();
    expect(pulsing()).toBe(false);
    await focusChanges(false);
    expect(pulsing()).toBe(false);
    expect(arrivalShown).not.toHaveBeenCalled();

    await focusChanges(true);
    expect(pulsing()).toBe(true);
    await focusChanges(true);
    expect(arrivalShown).toHaveBeenCalledTimes(1);
  });

  it("notices a focus gained before it was listening for it", async () => {
    attention.windowFocused.mockResolvedValueOnce(false).mockResolvedValue(true);
    await show();
    expect(pulsing()).toBe(true);
    expect(arrivalShown).toHaveBeenCalledTimes(1);
  });

  it("pulses straight away when it cannot wait for the focus", async () => {
    attention.windowFocused.mockResolvedValue(false);
    attention.onWindowFocus.mockRejectedValue(new Error("not allowed"));
    await show();
    expect(pulsing()).toBe(true);
    expect(arrivalShown).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for the focus when the Overview goes away", async () => {
    attention.windowFocused.mockResolvedValue(false);
    const view = await show();
    expect(stopListening).not.toHaveBeenCalled();
    view.unmount();
    expect(stopListening).toHaveBeenCalledTimes(1);
    await focusChanges(true);
    expect(arrivalShown).not.toHaveBeenCalled();
  });

  it("stops listening even when the Overview went away before the listening began", async () => {
    attention.windowFocused.mockResolvedValue(false);
    let listening!: (stop: () => void) => void;
    attention.onWindowFocus.mockReturnValue(new Promise((resolve) => (listening = resolve)));
    const view = await show();
    view.unmount();
    await act(async () => listening(stopListening));
    expect(stopListening).toHaveBeenCalledTimes(1);
    expect(arrivalShown).not.toHaveBeenCalled();
  });

  it("draws no pulse with reduced motion, and still says it was shown", async () => {
    reducedMotion = true;
    await show();
    expect(pulsing()).toBe(false);
    expect(arrivalShown).toHaveBeenCalledTimes(1);
  });

  it("does nothing while nothing is pending", async () => {
    await show(false);
    expect(pulsing()).toBe(false);
    expect(attention.windowFocused).not.toHaveBeenCalled();
    expect(arrivalShown).not.toHaveBeenCalled();
  });
});
