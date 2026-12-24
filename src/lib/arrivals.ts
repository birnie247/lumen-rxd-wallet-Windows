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
  const outputs = [...load.listedTokens, ...load.tokens.map((token) => `${token.txid}:${token.vout}`)];
  return {
    ids: new Set([
      ...(seen?.ids ?? []),
      ...load.listed,
      ...load.history.map((row) => row.txid),
      // A transaction known only through its token output was there too.
      ...outputs.map((output) => output.split(":")[0]),
    ]),
    tokens: new Set([...(seen?.tokens ?? []), ...outputs]),
    floor: Math.max(seen?.floor ?? 0, ...load.history.map((row) => row.height)),
  };
}

/**
 * A later load: whether something arrived, and what is seen by now. Pure.
 *
 * An old payment can enter the list late, so one in a block no newer than the
 * floor was there already. A row that is not bound waits for a later load:
 * until then the change of the wallet's own payment can look like money
 * received.
 *
 * A transaction is announced once, whatever its token outputs do: its row
 * decides, and a token waits for that row. Only when the scan did not list the
 * transaction for any of the wallet's RXD addresses does the token itself
 * count: someone else sent it. That relies on the scan reading the token
 * indexes before the histories; the other way round, the wallet's own transfer
 * could show its token first. Such a token still counts as new when it is old
 * and on an address added after the unlock settled, because a token holding
 * carries no block height.
 */
export function arrivals(seen: Seen, load: Load): { seen: Seen; arrived: boolean } {
  const fresh = load.history.filter((row) => row.bound && !seen.ids.has(row.txid));
  let arrived = fresh.some(
    (row) => row.direction === "received" && (row.height === 0 || row.height > seen.floor),
  );

  const ids = new Set([...seen.ids, ...fresh.map((row) => row.txid)]);
  const tokens = new Set(seen.tokens);
  const listed = new Set(load.listed);
  for (const { txid, vout } of load.tokens) {
    const output = `${txid}:${vout}`;
    if (tokens.has(output)) continue;
    if (!ids.has(txid)) {
      if (listed.has(txid)) continue;
      ids.add(txid);
      arrived = true;
    }
    tokens.add(output);
  }

  return { seen: { ids, tokens, floor: seen.floor }, arrived };
}
