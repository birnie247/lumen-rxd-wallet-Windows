// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OTHER_ADDRESS } from "../test/fixtures";

const wave = vi.hoisted(() => ({ resolve: null as unknown as Mock<(...args: any[]) => any> }));
vi.mock("@radiant-core/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@radiant-core/sdk")>()),
  waveResolve: (...a: unknown[]) => wave.resolve(...a),
}));
vi.mock("../state/AppContext", () => ({
  useApp: () => ({
    scan: { utxos: [{ value: 100_000_000n }] },
    settings: { network: "mainnet" },
    maxSendable: 0n,
    prepareSend: vi.fn(),
    broadcastPayment: vi.fn(),
  }),
  friendly: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("../lib/explorer", () => ({ openExternal: vi.fn(), explorerTxUrl: () => "" }));

import { SendPanel } from "./SendPanel";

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
