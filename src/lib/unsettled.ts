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
  /**
   * The IDs of the payments before it that spent the same coin and got no
   * clear answer either, oldest first. Only one payment on a coin can go out,
   * and it may be any of them: asked about the latest alone, a server that has
   * an earlier one would say "never seen", and nothing could say it went out.
   */
  earlier?: string[];
}

/** The stored record: one entry per wallet and chain, under its unsettledKey. */
export type UnsettledMap = Record<string, UnsettledEntry>;

const TXID = /^[0-9a-f]{64}$/;
const COIN = /^[0-9a-f]{64}:\d+$/;
/** How many earlier payments an entry names at most: the newest. */
const EARLIER_MAX = 8;

/** An entry as it is stored: its list of earlier payments is not checked yet. */
type StoredEntry = Omit<UnsettledEntry, "earlier"> & { earlier?: unknown };

/** "<chain>.<first receive address>": one wallet on one chain. */
export function unsettledKey(chain: ChainName, firstAddress: string): string {
  return `${chain}.${firstAddress}`;
}

function wellFormed(entry: unknown): entry is StoredEntry {
  if (typeof entry !== "object" || entry === null) return false;
  const { txid, coin } = entry as { txid?: unknown; coin?: unknown };
  if (typeof txid !== "string" || !TXID.test(txid)) return false;
  return coin === undefined || (typeof coin === "string" && COIN.test(coin));
}

function wellFormedEarlier(earlier: unknown): earlier is string[] {
  return (
    Array.isArray(earlier) &&
    earlier.length <= EARLIER_MAX &&
    earlier.every((id) => typeof id === "string" && TXID.test(id))
  );
}

/** A stored entry as it is read: without a list of earlier payments that is not well formed. */
function readEntry({ earlier, ...entry }: StoredEntry): UnsettledEntry {
  return wellFormedEarlier(earlier) ? { ...entry, earlier } : entry;
}

/**
 * What is stored, in today's form. A bare transaction ID, as 0.1.5 and earlier wrote it,
 * becomes the entry of `key`. Anything else that is not a well-formed map is an empty map.
 * An entry whose list of earlier payments is not well formed is read without the list.
 */
export function readUnsettled(stored: unknown, key: string): UnsettledMap {
  if (typeof stored === "string") return TXID.test(stored) ? { [key]: { txid: stored } } : {};
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  return Object.fromEntries(
    Object.entries(stored)
      .filter((kv): kv is [string, StoredEntry] => wellFormed(kv[1]))
      .map(([entryKey, entry]) => [entryKey, readEntry(entry)]),
  );
}

/** Every payment an entry stands for: the earlier ones on its coin, oldest first, then its own. */
export function idsOf(entry: UnsettledEntry): string[] {
  return [...(entry.earlier ?? []), entry.txid];
}

/**
 * The entry for a payment that is about to be sent, given what is on record
 * for its wallet and chain. The payments on record for the same coin stay on
 * record with it, as its earlier ones: the newest eight.
 */
export function entryFor(payment: { txid: string; coin: string }, onRecord?: UnsettledEntry): UnsettledEntry {
  if (onRecord?.coin !== payment.coin) return payment;
  // The same signed payment may be confirmed twice: its own ID is no earlier one.
  const earlier = idsOf(onRecord)
    .filter((id) => id !== payment.txid)
    .slice(-EARLIER_MAX);
  return earlier.length > 0 ? { ...payment, earlier } : payment;
}

/**
 * Whether an entry would be read back as it is. One that would be dropped, or
 * read without its earlier payments, is no record of them.
 */
export function readsBack(entry: UnsettledEntry): boolean {
  const read = readUnsettled({ entry }, "entry").entry;
  return read !== undefined && idsOf(read).length === idsOf(entry).length;
}
