/**
 * A wait after wrong passwords, as in the Android wallet: three free tries,
 * then 30 seconds, doubling up to 15 minutes. It is stored with the wallet, so
 * closing the app does not reset it; the right password does. It applies to every
 * place that checks the password (unlock, send, reveal phrase, change password).
 *
 * It slows guessing through the app only. Someone holding the wallet file can
 * guess offline, which PBKDF2 (600,000 iterations) and the 12-character minimum
 * are there for.
 */
import { loadKey, removeKey, saveKey } from "./store";

const KEY = "passwordWait";
const FREE_TRIES = 3;
const FIRST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 15 * 60_000;

/** Milliseconds to wait after the `failures`-th wrong password in a row. */
export function waitAfter(failures: number): number {
  if (failures <= FREE_TRIES) return 0;
  return Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (failures - FREE_TRIES - 1));
}

async function read(): Promise<{ failures: number; until: number }> {
  const v = await loadKey<{ failures?: unknown; until?: unknown }>(KEY);
  const failures = Number(v?.failures);
  const until = Number(v?.until);
  return Number.isInteger(failures) && failures >= 0 && Number.isFinite(until)
    ? { failures, until }
    : { failures: 0, until: 0 };
}

/**
 * How long until the password may be tried again (0 = now). Never more than
 * the maximum wait: a wrong password typed while the clock ran fast must not
 * lock the wallet for a year once the clock is fixed.
 */
export async function passwordWaitMs(now = Date.now()): Promise<number> {
  return Math.min(MAX_WAIT_MS, Math.max(0, (await read()).until - now));
}

/** Count a wrong password; returns the wait it starts. */
export async function recordWrongPassword(now = Date.now()): Promise<number> {
  const failures = (await read()).failures + 1;
  const wait = waitAfter(failures);
  await saveKey(KEY, { failures, until: now + wait });
  return wait;
}

export async function recordRightPassword(): Promise<void> {
  await removeKey(KEY);
}

export function describeWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}
