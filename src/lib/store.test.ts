import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as { cmd: string; args: unknown }[]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    return cmd === "storage_get" ? null : undefined;
  }),
}));

import { loadKey, removeKey, saveKey } from "./store";

beforeEach(() => {
  calls.length = 0;
});

describe("store", () => {
  it("reads, writes and deletes through the app's own storage commands, by key only", async () => {
    expect(await loadKey("vault")).toBeUndefined();
    await saveKey("settings", { network: "mainnet" });
    await removeKey("passwordWait");
    expect(calls).toEqual([
      { cmd: "storage_get", args: { key: "vault" } },
      { cmd: "storage_set", args: { key: "settings", value: { network: "mainnet" } } },
      { cmd: "storage_delete", args: { key: "passwordWait" } },
    ]);
  });
});
