// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const window_ = vi.hoisted(() => ({ calls: [] as boolean[], pending: [] as (() => void)[] }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setContentProtected: (on: boolean) => {
      window_.calls.push(on);
      // Protection takes effect asynchronously; the test decides when.
      return new Promise<void>((resolve) => {
        window_.pending.push(resolve);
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
});
afterEach(async () => {
  cleanup();
  await protectionTakesEffect(); // finish the releases, so the next test starts idle
});

/** Let every queued setContentProtected call complete, in order. */
async function protectionTakesEffect() {
  for (let i = 0; i < 5 && window_.pending.length > 0; i++) {
    const calls = window_.pending.splice(0);
    await act(async () => {
      calls.forEach((resolve) => resolve());
    });
  }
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
  it("shows the phrase box only once screen capture is blocked", async () => {
    render(<SetupView />);
    fireEvent.click(screen.getByText("Restore a wallet"));
    expect(window_.calls).toEqual([true]);
    expect(screen.queryByPlaceholderText(/Enter your 12 words/)).toBeNull();
    await protectionTakesEffect();
    expect(screen.getByPlaceholderText(/Enter your 12 words/)).toBeTruthy();
  });
});
