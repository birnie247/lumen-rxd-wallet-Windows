import type { ScanResult } from "./walletService";

/** What was in the wallet since the unlock, so that it is never announced. */
export interface Seen {
  /** Transactions the server has listed, read or not. */
  ids: ReadonlySet<string>;
  /** Token outputs the server has listed, as "<txid>:<vout>", read or not. */
  tokens: ReadonlySet<string>;
  /** The newest block a load from before the unlock settled had a row in; 0 when it had none in a block. */
  floor: number;
}

/** The parts of a scan the rule reads. */
export type Load = Pick<ScanResult, "history" | "tokens" | "listed" | "listedTokens">;

/**
 * A load from before the unlock has settled: everything in it was there already.
 * `seen` is null for the first such load.
 */
export function alreadyThere(seen: Seen | null, load: Load): Seen {
  return {
    ids: new Set([...(seen?.ids ?? []), ...load.listed, ...load.history.map((row) => row.txid)]),
    tokens: new Set([
      ...(seen?.tokens ?? []),
      ...load.listedTokens,
      ...load.tokens.map((token) => `${token.txid}:${token.vout}`),
    ]),
    floor: Math.max(seen?.floor ?? 0, ...load.history.map((row) => row.height)),
  };
}

/**
 * A later load: whether something arrived, and what is seen by now. Pure.
 *
 * An old payment can enter the list late, so one in a block no newer than the
 * floor was there already. A row that is not bound waits for a later load:
 * until then the change of the wallet's own payment can look like money
 * received. A token waits with the row of its transaction, unless none of the
 * wallet's addresses is part of that transaction: then someone else sent it.
 */
export function arrivals(seen: Seen, load: Load): { seen: Seen; arrived: boolean } {
  const bound = load.history.filter((row) => row.bound);
  const fresh = bound.filter((row) => !seen.ids.has(row.txid));
  let arrived = fresh.some(
    (row) => row.direction === "received" && (row.height === 0 || row.height > seen.floor),
  );

  const listed = new Set(load.listed);
  const directions = new Map(bound.map((row) => [row.txid, row.direction]));
  const tokens = new Set(seen.tokens);
  for (const { txid, vout } of load.tokens) {
    const output = `${txid}:${vout}`;
    if (tokens.has(output)) continue;
    const direction = listed.has(txid) ? directions.get(txid) : "received";
    if (!direction) continue;
    tokens.add(output);
    if (direction === "received") arrived = true;
  }

  return {
    seen: { ids: new Set([...seen.ids, ...fresh.map((row) => row.txid)]), tokens, floor: seen.floor },
    arrived,
  };
}
