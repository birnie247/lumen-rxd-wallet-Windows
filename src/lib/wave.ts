/**
 * WAVE name lookup. The address comes from one HTTPS API (radiantcore.org), so
 * the review sheet always shows the address the name resolved to.
 */
import { waveResolve } from "@radiant-core/sdk";

const TIMEOUT_MS = 10_000;

/**
 * The address a registered name points to, or null when it is not registered.
 * A malformed answer is an error, never an address, and a slow answer times out.
 */
export async function lookupWave(name: string): Promise<string | null> {
  const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
  const record = await waveResolve(name, { signal });
  if (!record.registered) return null;
  if (typeof record.address !== "string" || !record.address.trim()) {
    throw new Error(`The WAVE service did not return a valid address for “${name}”.`);
  }
  return record.address.trim();
}
