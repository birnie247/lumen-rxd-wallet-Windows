/**
 * Local persistence: <app-data>/wallet.json, read and written by the app's own
 * Rust code (src-tauri/src/storage.rs), by key only. The webview never names a
 * file. (It used tauri-plugin-store, which took any path from the page.)
 *
 * Keys:
 *   vault            -> VaultBlob (encrypted mnemonic; the only secret)
 *   settings         -> Settings (network, endpoint, address index, auto-lock, name lookups,
 *                       "Show my names", arrival notifications)
 *   passwordWait     -> the wait after wrong passwords
 *   unsettledPayment -> payments sent with no clear answer yet, per wallet and chain;
 *                       it holds the wallet's first receive address
 *
 * A read of a file that exists but is damaged rejects: it never reads as "no
 * wallet".
 */
import { invoke } from "@tauri-apps/api/core";
import type { VaultBlob } from "./crypto";
import { sanitizeSettings, type Settings } from "./settings";

export type StoreKey = "vault" | "settings" | "passwordWait" | "unsettledPayment";

export async function loadKey<T>(key: StoreKey): Promise<T | undefined> {
  return (await invoke<T | null>("storage_get", { key })) ?? undefined;
}

export async function saveKey(key: StoreKey, value: unknown): Promise<void> {
  await invoke("storage_set", { key, value });
}

export async function removeKey(key: StoreKey): Promise<void> {
  await invoke("storage_delete", { key });
}

export { DEFAULT_SETTINGS, type Settings } from "./settings";

export const VAULT_KEY = "vault";
export const SETTINGS_KEY = "settings";

export async function loadVault(): Promise<VaultBlob | null> {
  return (await loadKey<VaultBlob>(VAULT_KEY)) ?? null;
}

/** Saved settings, every value checked again: the file can be damaged or edited. */
export async function loadSettingsChecked(): Promise<{ settings: Settings; problems: string[] }> {
  return sanitizeSettings(await loadKey<unknown>(SETTINGS_KEY));
}

export async function loadSettings(): Promise<Settings> {
  return (await loadSettingsChecked()).settings;
}
