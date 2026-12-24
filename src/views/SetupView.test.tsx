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
const app = vi.hoisted(() => ({ settings: { network: "mainnet", customEndpoint: "" } }));
vi.mock("../state/AppContext", () => ({
  useApp: () => ({ createWallet: vi.fn(), settings: app.settings }),
  friendly: (e: unknown) => String(e),
}));
const detectCoinType = vi.hoisted(() => vi.fn());
vi.mock("../lib/coinTypes", () => ({ detectCoinType }));

import { SetupView } from "./SetupView";
import { TEST_MNEMONIC } from "../test/fixtures";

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

  it.each([
    ["the default server", "", "wss://rxdexplorer.com"],
    ["the server typed in Settings", "wss://my.node:50022", "wss://my.node:50022"],
  ])("detects the coin type on %s", async (_label, customEndpoint, expected) => {
    app.settings = { network: "mainnet", customEndpoint };
    detectCoinType.mockReset().mockResolvedValue({ coinType: 512, found: true, scores: {} });
    render(<SetupView />);
    fireEvent.click(screen.getByText("Restore a wallet"));
    await protectionTakesEffect();
    fireEvent.change(screen.getByPlaceholderText(/Enter your 12 words/), { target: { value: TEST_MNEMONIC } });
    await act(async () => {
      fireEvent.click(screen.getByText("Continue"));
    });
    expect(detectCoinType).toHaveBeenCalledExactlyOnceWith(TEST_MNEMONIC, "mainnet", expected);
  });
});
