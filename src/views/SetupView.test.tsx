// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const window_ = vi.hoisted(() => ({ calls: [] as boolean[], release: null as null | (() => void) }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setContentProtected: (on: boolean) => {
      window_.calls.push(on);
      // Protection takes effect asynchronously; the test decides when.
      return new Promise<void>((resolve) => {
        window_.release = resolve;
      });
    },
  }),
}));
vi.mock("../state/AppContext", () => ({
  useApp: () => ({ createWallet: vi.fn() }),
  friendly: (e: unknown) => String(e),
}));

import { SetupView } from "./SetupView";

beforeEach(() => {
  window_.calls = [];
  window_.release = null;
});
afterEach(cleanup);

/** Resolve the pending setContentProtected call. */
async function protectionTakesEffect() {
  await act(async () => {
    window_.release?.();
  });
}

function shownWords(): string[] {
  return screen.getAllByTestId("seed-word").map((el) => el.textContent ?? "");
}

describe("creating a wallet", () => {
  it("draws the phrase only once screen capture is blocked, and unblocks after hiding it", async () => {
    render(<SetupView />);
    fireEvent.click(screen.getByText("Create a new wallet"));
    expect(window_.calls).toEqual([true]);
    expect(screen.queryAllByTestId("seed-word")).toHaveLength(0);
    await protectionTakesEffect();
    expect(shownWords()).toHaveLength(12);

    fireEvent.click(screen.getByText("Back"));
    expect(screen.queryAllByTestId("seed-word")).toHaveLength(0);
    await act(async () => {});
    expect(window_.calls).toEqual([true, false]);
  });

  it("offers no copy button, and the words cannot be selected", async () => {
    render(<SetupView />);
    fireEvent.click(screen.getByText("Create a new wallet"));
    await protectionTakesEffect();
    expect(screen.queryByTitle("Copy")).toBeNull();
    expect(screen.getByTestId("seed-grid").className).toMatch(/select-none/);
  });

  it("keeps the same phrase when the user goes back and returns", async () => {
    render(<SetupView />);
    fireEvent.click(screen.getByText("Create a new wallet"));
    await protectionTakesEffect();
    const first = shownWords();
    fireEvent.click(screen.getByText("Back"));
    fireEvent.click(screen.getByText("Create a new wallet"));
    await protectionTakesEffect();
    expect(shownWords()).toEqual(first);
  });

  it("asks for three of the words before the password, and refuses wrong ones", async () => {
    render(<SetupView />);
    fireEvent.click(screen.getByText("Create a new wallet"));
    await protectionTakesEffect();
    const words = shownWords();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("Continue"));

    const inputs = screen.getAllByLabelText(/^Word #\d+$/) as HTMLInputElement[];
    expect(inputs).toHaveLength(3);
    const positions = inputs.map((i) => Number(i.getAttribute("aria-label")!.slice(6)) - 1);

    inputs.forEach((input) => fireEvent.change(input, { target: { value: "wrong" } }));
    fireEvent.click(screen.getByText("Check words"));
    expect(screen.getByText(/don't match/)).toBeTruthy();
    expect(screen.queryByText("Set a password")).toBeNull();

    inputs.forEach((input, i) => fireEvent.change(input, { target: { value: words[positions[i]] } }));
    fireEvent.click(screen.getByText("Check words"));
    expect(screen.getByText("Set a password")).toBeTruthy();
  });
});

describe("restoring a wallet", () => {
  it("blocks screen capture while the phrase is typed", async () => {
    render(<SetupView />);
    fireEvent.click(screen.getByText("Restore a wallet"));
    expect(window_.calls).toEqual([true]);
  });
});
