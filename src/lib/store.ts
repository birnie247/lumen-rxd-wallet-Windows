/**
 * Local persistence via tauri-plugin-store.
 *
 * Files: <app-data>/wallet.json
 * Keys:
 *   vault    -> VaultBlob (encrypted mnemonic; the only sensitive data)
 *   settings -> Settings (network, endpoint, address index, auto-lock)
 */
import { Store } from "@tauri-apps/plugin-store";
import type { VaultBlob } from "./crypto";
import { sanitizeSettings, type Settings } from "./settings";

let storePromise: Promise<Store> | null = null;

export function store(): Promise<Store> {
  if (!storePromise) {
    storePromise = Store.load("wallet.json", { autoSave: true });
  }
  return storePromise;
}

export async function loadKey<T>(key: string): Promise<T | undefined> {
  const s = await store();
  return s.get<T>(key);
}

export async function saveKey(key: string, value: unknown): Promise<void> {
  const s = await store();
  await s.set(key, value);
  await s.save();
}

export async function removeKey(key: string): Promise<void> {
  const s = await store();
  await s.delete(key);
  await s.save();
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
