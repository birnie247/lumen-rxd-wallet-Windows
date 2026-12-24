/**
 * The record of payments that were sent without a clear answer yet: one entry
 * per wallet and chain, stored before the payment leaves this computer and kept
 * until the wallet knows what became of it. Such a payment may still have gone
 * out, and a second one built meanwhile would pay twice.
 *
 * Only the form of what is stored is here; reading and saving it is the app
 * state's work.
 */
import type { ChainName } from "./network";

/** A payment not yet answered: its ID, and one plain RXD coin it spends, as "<txid>:<vout>". */
export interface UnsettledEntry {
  txid: string;
  /** Missing in a record taken over from an older version. */
  coin?: string;
}

/** The stored record: one entry per wallet and chain, under its unsettledKey. */
export type UnsettledMap = Record<string, UnsettledEntry>;

const TXID = /^[0-9a-f]{64}$/;
const COIN = /^[0-9a-f]{64}:\d+$/;

/** "<chain>.<first receive address>": one wallet on one chain. */
export function unsettledKey(chain: ChainName, firstAddress: string): string {
  return `${chain}.${firstAddress}`;
}

function wellFormed(entry: unknown): entry is UnsettledEntry {
  if (typeof entry !== "object" || entry === null) return false;
  const { txid, coin } = entry as { txid?: unknown; coin?: unknown };
  if (typeof txid !== "string" || !TXID.test(txid)) return false;
  return coin === undefined || (typeof coin === "string" && COIN.test(coin));
}

/**
 * What is stored, in today's form. A bare transaction ID, as 0.1.5 and earlier wrote it,
 * becomes the entry of `key`. Anything else that is not a well-formed map is an empty map.
 */
export function readUnsettled(stored: unknown, key: string): UnsettledMap {
  if (typeof stored === "string") return TXID.test(stored) ? { [key]: { txid: stored } } : {};
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  return Object.fromEntries(
    Object.entries(stored).filter((kv): kv is [string, UnsettledEntry] => wellFormed(kv[1])),
  );
}
