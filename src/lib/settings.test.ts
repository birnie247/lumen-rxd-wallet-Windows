import { describe, expect, it } from "vitest";
import { checkEndpoint, clampReceiveIndex, MAX_RECEIVE_INDEX, sanitizeSettings } from "./settings";

describe("checkEndpoint", () => {
  it("accepts a wss:// host, with or without a port, and normalises it", () => {
    expect(checkEndpoint("wss://electrumx.radiantcore.org:443")).toEqual({
      ok: true,
      value: "wss://electrumx.radiantcore.org:443",
    });
    expect(checkEndpoint(" wss://rxdexplorer.com/ ")).toEqual({ ok: true, value: "wss://rxdexplorer.com" });
    expect(checkEndpoint("")).toEqual({ ok: true, value: "" });
  });

  it("refuses unencrypted ws:// except to this computer", () => {
    expect(checkEndpoint("ws://electrumx.example.org:50001").ok).toBe(false);
    expect(checkEndpoint("ws://localhost:50011").ok).toBe(true);
    expect(checkEndpoint("ws://127.0.0.1:50011").ok).toBe(true);
  });

  it("refuses credentials, paths, queries, other schemes and bare IPs", () => {
    for (const bad of [
      "wss://user:pw@host.example",
      "wss://host.example/path",
      "wss://host.example/?q=1",
      "https://host.example",
      "wss://192.0.2.10:50022",
      "wss://[2001:db8::1]:50022",
      "not a url",
    ]) {
      expect(checkEndpoint(bad).ok, bad).toBe(false);
    }
  });
});

describe("receive index", () => {
  it("allows up to 10,000 addresses, and New address and the probe stop there", () => {
    expect(sanitizeSettings({ receiveIndex: MAX_RECEIVE_INDEX }).settings.receiveIndex).toBe(10_000);
    expect(sanitizeSettings({ receiveIndex: MAX_RECEIVE_INDEX + 1 }).problems.length).toBe(1);
    expect(clampReceiveIndex(25_000)).toBe(MAX_RECEIVE_INDEX);
    expect(clampReceiveIndex(7)).toBe(7);
  });
});

describe("sanitizeSettings", () => {
  it("keeps good values", () => {
    const good = {
      network: "testnet",
      customEndpoint: "wss://t.example",
      receiveIndex: 7,
      autoLockMinutes: 1,
      nameLookups: false,
      showMyNames: true,
      notifyArrivals: false,
    };
    expect(sanitizeSettings(good)).toEqual({ settings: good, problems: [] });
  });

  it("drops anything a damaged or tampered file could use against the app", () => {
    const { settings, problems } = sanitizeSettings({
      network: "regtest",
      customEndpoint: "ws://attacker.example:50001",
      receiveIndex: 1e9,
      autoLockMinutes: -5,
    });
    expect(settings).toEqual({
      network: "mainnet",
      customEndpoint: "",
      receiveIndex: 0,
      autoLockMinutes: 15,
      nameLookups: true,
      showMyNames: null,
      notifyArrivals: false,
    });
    expect(problems.length).toBeGreaterThan(0);
  });

  it("keeps arrival notifications off unless the saved value says on", () => {
    expect(sanitizeSettings({}).settings.notifyArrivals).toBe(false);
    expect(sanitizeSettings({ notifyArrivals: true }).settings.notifyArrivals).toBe(true);
  });

  it("resets an arrival-notification value that is not true or false", () => {
    const { settings, problems } = sanitizeSettings({ notifyArrivals: "yes" });
    expect(settings.notifyArrivals).toBe(false);
    expect(problems[0]).toContain("arrival notifications");
  });
});

it("turns name lookups on unless the saved value says off", () => {
  expect(sanitizeSettings({}).settings.nameLookups).toBe(true);
  expect(sanitizeSettings({ nameLookups: false }).settings.nameLookups).toBe(false);
});
it("resets a name-lookup value that is not true or false", () => {
  const { settings, problems } = sanitizeSettings({ nameLookups: "no" });
  expect(settings.nameLookups).toBe(true);
  expect(problems[0]).toContain("name lookups");
});

it("leaves 'Show my names' not chosen until the saved value says on or off", () => {
  expect(sanitizeSettings({}).settings.showMyNames).toBeNull();
  expect(sanitizeSettings({ showMyNames: true }).settings.showMyNames).toBe(true);
  expect(sanitizeSettings({ showMyNames: false }).settings.showMyNames).toBe(false);
});
it("resets a 'Show my names' value that is none of the three", () => {
  const { settings, problems } = sanitizeSettings({ showMyNames: "yes" });
  expect(settings.showMyNames).toBeNull();
  expect(problems[0]).toContain("show my names");
});
