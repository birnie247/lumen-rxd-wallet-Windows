import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./store", () => ({
  loadKey: async (k: string) => stored.get(k),
  saveKey: async (k: string, v: unknown) => void stored.set(k, v),
  removeKey: async (k: string) => void stored.delete(k),
}));

import {
  describeWait,
  passwordWaitMs,
  recordRightPassword,
  recordWrongPassword,
  waitAfter,
} from "./passwordWait";

beforeEach(() => stored.clear());

describe("wrong-password wait", () => {
  it("gives three free tries, then waits 30 s, doubling to at most 15 minutes", () => {
    expect([1, 2, 3].map(waitAfter)).toEqual([0, 0, 0]);
    expect(waitAfter(4)).toBe(30_000);
    expect(waitAfter(5)).toBe(60_000);
    expect(waitAfter(6)).toBe(120_000);
    expect(waitAfter(20)).toBe(15 * 60_000);
  });

  it("is stored, so closing the app does not reset it, and the right password does", async () => {
    const now = 1_000_000;
    for (let i = 0; i < 4; i++) await recordWrongPassword(now);
    expect(await passwordWaitMs(now)).toBe(30_000);
    expect(await passwordWaitMs(now + 10_000)).toBe(20_000);
    expect(stored.size).toBe(1); // it lives in the store, not in memory

    await recordRightPassword();
    expect(await passwordWaitMs(now)).toBe(0);
  });

  it("never waits longer than the 15-minute maximum, whatever is stored", async () => {
    // A wrong password typed while the clock ran a year fast.
    stored.set("passwordWait", { failures: 4, until: 5 + 365 * 24 * 3600_000 });
    expect(await passwordWaitMs(5)).toBe(15 * 60_000);
  });

  it("reads a damaged stored value as no wait rather than failing", async () => {
    stored.set("passwordWait", { failures: "x", until: null });
    expect(await passwordWaitMs(5)).toBe(0);
  });

  it("describes a wait in words", () => {
    expect(describeWait(30_000)).toBe("30 seconds");
    expect(describeWait(61_000)).toBe("2 minutes");
  });
});
