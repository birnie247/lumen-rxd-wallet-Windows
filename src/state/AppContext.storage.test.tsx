// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

const DAMAGED =
  "The wallet file C:\\Users\\x\\AppData\\Roaming\\lumen\\wallet.json is damaged, so the app left it untouched.";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "storage_get") throw DAMAGED; // Tauri rejects with the command's error string
    return undefined;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../lib/walletService", () => ({
  WalletService: class {
    checkChain = () => new Promise(() => {});
    async proveRows() {
      return new Map();
    }
    async watchBlocks() {}
  },
}));

import { AppProvider, useApp } from "./AppContext";

afterEach(cleanup);

describe("a wallet file that cannot be read", () => {
  it("stops on an error instead of offering to create a new wallet over it", async () => {
    const api: { current: ReturnType<typeof useApp> | null } = { current: null };
    function Probe() {
      api.current = useApp();
      return null;
    }
    render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(api.current?.phase).toBe("error"));
    expect(api.current?.error).toMatch(/damaged/);
  });
});
