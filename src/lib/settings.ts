/**
 * Settings, and the checks every saved or typed value goes through. The
 * settings file sits next to the vault; a damaged or tampered one must not be
 * able to point the wallet at an unencrypted server or make it derive millions
 * of addresses.
 */
import type { NetworkName } from "@radiant-core/sdk";

export interface Settings {
  network: Extract<NetworkName, "mainnet" | "testnet">;
  /** Custom ElectrumX wss endpoint; empty = network default. */
  customEndpoint: string;
  /** Highest derived receive index in use (address #0..receiveIndex are the wallet's). */
  receiveIndex: number;
  /** Auto-lock after N minutes of inactivity; 0 = disabled. */
  autoLockMinutes: number;
  /** Whether a .rxd name may be looked up. On unless the user switched it off. */
  nameLookups: boolean;
  /** "Show my names": true or false once the user chose, null until then. */
  showMyNames: boolean | null;
  /** Whether an arrival is also shown outside the window. Off unless the user turned it on. */
  notifyArrivals: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  network: "mainnet",
  customEndpoint: "",
  receiveIndex: 0,
  autoLockMinutes: 15,
  nameLookups: true,
  showMyNames: null,
  notifyArrivals: false,
};

/** The choices Settings offers. */
export const AUTO_LOCK_CHOICES = [0, 1, 15, 60];

/**
 * Every index up to this is derived and scanned, so it is bounded. New address
 * and the unlock probe stop here too, so a saved index is never reset on load.
 */
export const MAX_RECEIVE_INDEX = 10_000;

export function clampReceiveIndex(index: number): number {
  return Math.min(index, MAX_RECEIVE_INDEX);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type EndpointCheck = { ok: true; value: string } | { ok: false; error: string };

/**
 * A custom ElectrumX server must be wss://host[:port], with nothing else. An
 * unencrypted ws:// server lets anyone on the network path read which addresses
 * are the user's and feed the wallet false balances and history; it is allowed
 * only to this computer, for a local test node.
 */
export function checkEndpoint(input: string): EndpointCheck {
  const value = input.trim().replace(/\/$/, "");
  if (!value) return { ok: true, value: "" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "Not a valid server address. Use wss://host:port." };
  }
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback)) {
    return {
      ok: false,
      error: "The server address must start with wss:// (unencrypted ws:// is allowed only to this computer).",
    };
  }
  if (url.username || url.password) {
    return { ok: false, error: "The server address must not contain a user name or password." };
  }
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    return { ok: false, error: "The server address must be just wss://host:port, with no path or query." };
  }
  if (!loopback && (/^\d+(\.\d+){3}$/.test(url.hostname) || url.hostname.startsWith("["))) {
    return {
      ok: false,
      error: "Use the server's host name, not an IP address: its TLS certificate names the host.",
    };
  }
  return { ok: true, value };
}

/** Settings read back from disk, with every invalid value reset to its default. */
export function sanitizeSettings(raw: unknown): { settings: Settings; problems: string[] } {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const settings: Settings = { ...DEFAULT_SETTINGS };
  const bad: string[] = [];

  if (v.network !== undefined) {
    if (v.network === "mainnet" || v.network === "testnet") settings.network = v.network;
    else bad.push("network");
  }
  if (v.customEndpoint !== undefined) {
    const check = typeof v.customEndpoint === "string" ? checkEndpoint(v.customEndpoint) : null;
    if (check?.ok) settings.customEndpoint = check.value;
    else bad.push("server");
  }
  if (v.receiveIndex !== undefined) {
    const n = v.receiveIndex;
    if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_RECEIVE_INDEX) {
      settings.receiveIndex = n;
    } else bad.push("receive address index");
  }
  if (v.autoLockMinutes !== undefined) {
    const n = v.autoLockMinutes;
    if (typeof n === "number" && AUTO_LOCK_CHOICES.includes(n)) settings.autoLockMinutes = n;
    else bad.push("auto-lock");
  }
  if (v.nameLookups !== undefined) {
    if (typeof v.nameLookups === "boolean") settings.nameLookups = v.nameLookups;
    else bad.push("name lookups");
  }
  if (v.showMyNames !== undefined) {
    if (typeof v.showMyNames === "boolean" || v.showMyNames === null) settings.showMyNames = v.showMyNames;
    else bad.push("show my names");
  }
  if (v.notifyArrivals !== undefined) {
    if (typeof v.notifyArrivals === "boolean") settings.notifyArrivals = v.notifyArrivals;
    else bad.push("arrival notifications");
  }
  return {
    settings,
    problems: bad.length ? [`Some saved settings were not valid and were reset: ${bad.join(", ")}.`] : [],
  };
}
