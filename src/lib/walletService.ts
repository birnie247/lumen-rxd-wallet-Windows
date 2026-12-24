/**
 * WalletService — HD wallet + ElectrumX integration.
 *
 * Responsibilities:
 *  - Derive the receive chain m/44'/<coinType>'/0'/0/0..N
 *  - Full scan: per-address balance + UTXOs + history, merged into a
 *    ScanResult (funding pool, history items, discovered token holdings)
 *  - Live updates via ElectrumX scripthash subscriptions (debounced rescan)
 *  - Send RXD (ref-safe funding across all wallet addresses, change back to
 *    the current receive address, per-input WIF signing via buildTx)
 *  - Glyph token transfer (FT/NFT), each input signed with its own key
 *
 * This service is stateless between scans: the caller passes the current
 * ScanResult's UTXO pool back into send/transfer.
 */
import {
  HDWallet,
  selectRxdFunding,
  buildTx,
  p2pkhScript,
  ftScript,
  nftScript,
  parseFtScript,
  parseNftScript,
  scriptHash,
  zeroRefs,
  unpackRef,
  radiantjs,
  estimateFee,
  filterFundingCandidates,
  InsufficientFundsError,
  DUST_LIMIT,
  MIN_RELAY_FEE_RATE,
  type DerivedKey,
  type ElectrumClientOptions,
  type NetworkName,
  type Utxo,
} from "@radiant-core/sdk";
import { checkAddress } from "./address";
import { LockableElectrumClient, WalletLockedError } from "./client";
import { checkServerChain, type ChainName } from "./network";
import { crossCheckCandidates, NO_SERVER_MESSAGE } from "./servers";
import {
  anchorChain,
  proofCandidates,
  syncChain,
  verifyTransaction,
  type ChainResult,
  type TxProof,
} from "./spv";
import { bodyMatchesTxid } from "./txid";

/** A UTXO tagged with the wallet address it was found under. */
export interface TaggedUtxo extends Utxo {
  address: string;
}

export interface HistoryItem {
  txid: string;
  /** Block height; 0 = unconfirmed (mempool). */
  height: number;
  /** Unix seconds, or 0 when unknown (mempool). */
  time: number;
  /** Which way the funds moved, from the signed net effect. */
  direction: "received" | "sent" | "self";
  /** Signed net effect on the wallet in photons (negative = sent). Includes fee. */
  net: bigint;
  /** Network fee in photons, when all inputs are ours and known. */
  fee?: bigint;
  /** First external address involved, if any. */
  counterparty: string | null;
  /**
   * True when every previous transaction this row reads was fetched and hashed
   * to its ID. A row that is not bound can show the change of the wallet's own
   * payment as money received, so it is never counted as an arrival.
   */
  bound: boolean;
  /** True when a Merkle proof tied this row to a header checked in this session; false when its proof failed. */
  verified?: boolean;
  /** Why the proof failed: one of the verifier's own fixed sentences. */
  verifyNote?: string;
}

export interface TokenHolding {
  /** Outpoint of the token output. */
  txid: string;
  vout: number;
  /** Output value in photons (for FTs this is the token amount). */
  value: bigint;
  /** Full token output script, hex. */
  script: string;
  kind: "ft" | "nft";
  /** Commit outpoint in "txid:vout" display form. */
  refDisplay: string;
  /** Wallet address that owns this token output. */
  ownerAddress: string;
  /** The transaction that holds this token output is confirmed. */
  mintedConfirmed: boolean;
}

/** A signed payment, described from its own bytes for the review sheet. */
export interface PaymentPlan {
  hex: string;
  txid: string;
  /** The address the signed transaction pays, read back from it. */
  to: string;
  amount: bigint;
  /** Inputs minus outputs of the signed transaction. */
  fee: bigint;
  /** What the transaction pays back to this wallet (0 for Max). */
  change: bigint;
  outputs: { address: string | null; value: bigint; own: boolean }[];
  /** One plain RXD coin this transaction spends, as "<txid>:<vout>" in lowercase: its first RXD input. */
  coin: string;
}

/** A signed token transfer, for the review sheet. */
export interface TokenTransferPlan {
  hex: string;
  txid: string;
  /** The address the signed transaction pays, read back from it. */
  to: string;
  /** Inputs minus outputs of the signed transaction. */
  fee: bigint;
  token: TokenHolding;
  /** One plain RXD coin this transaction spends, as "<txid>:<vout>" in lowercase: its first RXD input. */
  coin: string;
}

export interface PerAddress {
  confirmed: bigint;
  unconfirmed: bigint;
  txCount: number;
}

/** An address this wallet holds keys for and would find a payment on. Never carries a key. */
export interface WalletAddress {
  address: string;
  /** 0 on the receive chain, 1 on the change chain. */
  change: number;
  index: number;
  /** Whether it has history: on its RXD script or, where the gap walk looked, on a token script. */
  used: boolean;
}

export interface ScanResult {
  confirmed: bigint;
  unconfirmed: bigint;
  utxos: TaggedUtxo[];
  history: HistoryItem[];
  tokens: TokenHolding[];
  perAddress: Record<string, PerAddress>;
  /** IDs of every transaction the server listed for the wallet's addresses, read or not, shown or not. */
  listed: string[];
  /** Those of listed that the server lists in a block. */
  listedConfirmed: string[];
  /** Every token output the token indexes listed, as "<txid>:<vout>", read or not. */
  listedTokens: string[];
  /**
   * Every address up to the receive index, every used address the gap walk found, and the
   * unused addresses the gap walk looked at. The last group is listed only so that a
   * payment to one of them is known to be the wallet's: they are not fetched or subscribed to.
   */
  walletAddresses: WalletAddress[];
}

const FETCH_CONCURRENCY = 8;
const RESCAN_DEBOUNCE_MS = 2000;
/** How long another operator's server gets to connect, and then to answer. */
const SECOND_OPINION_TIMEOUT_MS = 5_000;
/**
 * How long another operator's tip stands in for asking again, in a check that a
 * row started. A minute longer than the five minutes in which the app lets a new
 * block start no check: a payment whose block came in the last seconds of that
 * quiet time would otherwise find the answer just too old, and ask.
 */
const SECOND_OPINION_KEPT_MS = 6 * 60_000;
/** BIP44 gap limit — stop discovering after this many consecutive unused addresses. */
const GAP_LIMIT = 20;
/** Hard cap so a pathological chain can never scan forever. */
const HARD_ADDRESS_CAP = 400;
/** Cap how many transactions we describe in detail (mempool spam can be huge). */
const HISTORY_LIMIT = 200;

/** 36 zero bytes: the wildcard ref ElectrumX indexes token scripts under. */
const ZERO_REF = "00".repeat(36);

/**
 * The scripthashes under which ElectrumX indexes an address's Glyph token
 * outputs: the NFT and FT scripts with their ref zeroed. They do not depend on
 * the token, so they find any token sent to the address, including to a fresh
 * address with no RXD history.
 */
export function tokenScriptHashesFor(address: string): { kind: "nft" | "ft"; hash: string }[] {
  return (["nft", "ft"] as const).map((kind) => ({
    kind,
    hash: scriptHash(
      zeroRefs(kind === "nft" ? nftScript(address, ZERO_REF) : ftScript(address, ZERO_REF)),
    ),
  }));
}

/** The public part of a derived key: field by field, so its private key stays behind. */
function walletAddress(key: DerivedKey, used: boolean): WalletAddress {
  return { address: key.address, change: key.change, index: key.index, used };
}

/** The builder gave another ID than the signed transaction has. */
function wrongTxid(): Error {
  return new Error("Internal error: the signed payment's ID does not match its bytes");
}

/** The signed transaction does not send what was asked, where it was asked. */
function wrongDestination(): Error {
  return new Error("Internal error: the signed transaction does not pay the address entered");
}

/**
 * A coin as "<txid>:<vout>". Its ID comes from the server, spelled as the
 * server chose: in lowercase here, the one form a payment's record keeps.
 */
export function coinOf(utxo: { txid: string; vout: number }): string {
  return `${utxo.txid.toLowerCase()}:${utxo.vout}`;
}

/** Run `fn` over `items`, at most `limit` at a time, stopping at the first failure. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** Read the block timestamp (unix seconds) out of an 80-byte header hex string. */
function headerTime(headerHex: string): number | undefined {
  if (!headerHex || headerHex.length < 144) return undefined;
  const offset = 68 * 2; // the time field starts at byte 68
  const slice = headerHex.slice(offset, offset + 8);
  if (!/^[0-9a-fA-F]{8}$/.test(slice)) return undefined;
  const le = slice.match(/../g)!.reverse().join("");
  const seconds = parseInt(le, 16);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

export class WalletService {
  readonly client: LockableElectrumClient;
  readonly hd: HDWallet;
  readonly network: NetworkName;
  private _external: DerivedKey[];
  /** Combined external (change 0) + internal/change (change 1) keys, 0..receiveIndex. */
  private _addresses: DerivedKey[];
  private connectionListener: ((connected: boolean) => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private rescanTimer: ReturnType<typeof setTimeout> | null = null;
  /** txid -> parsed radiantjs.Transaction, only once its bytes hashed to the txid. */
  private parsedCache = new Map<string, any>();
  private headerTimeCache = new Map<number, number | undefined>();
  /** Addresses found by the gap-limit walk (both chains); used to classify txs. */
  private _discovered: DerivedKey[] = [];
  /** The chain the server has shown it serves, on the current socket. */
  private chain: ChainName | null = null;
  /** Scripthashes subscribed for live updates, and what to call on a change. */
  private watched = new Set<string>();
  private onChange: (() => void) | null = null;
  /** What to call when the wallet's own server announces a new block. */
  private onBlock: (() => void) | null = null;
  /** Connections to other operators, asked for the chain tip and nothing else. */
  private secondClients: LockableElectrumClient[] = [];
  /** The last usable tip another operator gave, and when it came. */
  private secondTip: { tip: number; at: number } | null = null;

  /**
   * `endpoint` is the server to use, from resolveEndpoint(); "" means the
   * network has none, and the wallet then never connects. `webSocketCtor` is
   * for tests.
   */
  constructor(
    hd: HDWallet,
    receiveIndex: number,
    network: NetworkName,
    private readonly endpoint: string,
    private readonly webSocketCtor?: ElectrumClientOptions["webSocketCtor"],
  ) {
    this.hd = hd;
    this.network = network;
    this.client = new LockableElectrumClient({ ...(endpoint ? { endpoint } : { network }), webSocketCtor });
    if (!endpoint) this.client.noServer = NO_SERVER_MESSAGE;
    this.client.onReconnect = () => {
      this.chain = null;
      if (this.onBlock) void this.askForBlocks();
      this.resubscribe();
    };
    // Derive BOTH the external (receive, change=0) and internal (change, change=1)
    // chains: a standard HD wallet puts change outputs on the internal chain, so
    // those funds must be scanned, subscribed to, and spendable too.
    const count = receiveIndex + 1;
    this._external = hd.deriveRange(0, count, 0);
    this._addresses = [...this._external, ...hd.deriveRange(0, count, 1)];
  }

  /** Derived receive chain, index 0..receiveIndex. */
  get addresses(): DerivedKey[] {
    return this._addresses;
  }

  /** The address currently shown for receiving (highest external index). */
  get currentAddress(): DerivedKey {
    return this._external[this._external.length - 1];
  }

  /**
   * The first receive address: public, and different for every recovery phrase
   * and coin type. Stands for the wallet.
   */
  get firstAddress(): string {
    return this._external[0].address;
  }

  /** Network fee floor (photons/byte). */
  get feeRate(): bigint {
    return MIN_RELAY_FEE_RATE[this.network];
  }

  /**
   * The chain this connection has shown it serves. Asks the server when this
   * connection has not been asked yet, and throws when it is not the wallet's.
   */
  async provenChain(): Promise<ChainName> {
    // Connect first: a dropped socket forgets its chain only once a new one opens.
    await this.client.connect();
    this.chain ??= await checkServerChain(this.client, this.network);
    return this.chain;
  }

  /**
   * Full wallet scan across the whole receive chain.
   * Any failed request fails the scan: a missing answer is not an empty
   * address, and the caller keeps showing the previous scan.
   */
  async scan(): Promise<ScanResult> {
    await this.provenChain();

    // 1) Gap-limit discovery across BOTH chains, driven by history (so spent
    //    but previously used addresses are recognised). This is what lets us
    //    tell "a send from our own inputs" apart from "a receive" — mirroring
    //    the iOS app's scanChain/loadHistory.
    const { keys, walked } = await this.discoverAddresses();
    this._discovered = keys;
    const ourScripts = new Set(this._discovered.map((k) => p2pkhScript(k.address)));

    // 2) Tokens, from each known address's token indexes. They are read before
    //    the histories below: a transaction the server indexes in between is
    //    then in its history too. The other way round, the wallet's own token
    //    transfer could show a token output whose transaction is not listed,
    //    and arrivals.ts would take it for one that someone else sent.
    const { tokens, listedTokens } = await this.scanTokens(this._discovered);

    // 3) Balances + UTXOs + per-address activity over every address the walk
    //    found, not only the window up to the receive index: after a restore
    //    the index is back at 0, and change on a higher address must still
    //    count and be spendable.
    const per = await Promise.all(
      this._discovered.map(async (a) => {
        const [bal, utxos, history] = await Promise.all([
          this.client.getBalance(a.address),
          this.client.listUnspent(a.address),
          this.client.getHistory(a.address),
        ]);
        return { a, bal, utxos, history };
      }),
    );

    let confirmed = 0n;
    let unconfirmed = 0n;
    const utxos: TaggedUtxo[] = [];
    const perAddress: Record<string, PerAddress> = {};
    const heights = new Map<string, number>(); // txid -> best (highest) height

    for (const { a, bal, utxos: us, history } of per) {
      confirmed += bal.confirmed;
      unconfirmed += bal.unconfirmed;
      for (const u of us) utxos.push({ ...u, address: a.address });
      const hs = history as { height: number; tx_hash: string }[];
      perAddress[a.address] = {
        confirmed: bal.confirmed,
        unconfirmed: bal.unconfirmed,
        txCount: hs.length,
      };
      for (const h of hs) {
        // ElectrumX reports an unconfirmed transaction at height 0, or -1 when
        // one of its parents is unconfirmed too. Both are mempool.
        const height = h.height > 0 ? h.height : 0;
        const prev = heights.get(h.tx_hash);
        if (prev === undefined || height > prev) heights.set(h.tx_hash, height);
      }
    }

    // 4) History from raw hex + prevout resolution (correct signed net, fee
    //    included).
    const historyItems = await this.buildHistory(heights, ourScripts);

    // 5) The wallet's addresses: what the walk looked at, then the rest of the
    //    window up to the receive index, judged by the history fetched above.
    const walkedAddresses = new Set(walked.map((w) => w.address));
    const walletAddresses = [
      ...walked,
      ...keys
        .filter((k) => !walkedAddresses.has(k.address))
        .map((k) => walletAddress(k, perAddress[k.address].txCount > 0)),
    ];

    // Unconfirmed first (they have no block time yet), then newest first.
    historyItems.sort((x, y) => {
      const xPending = x.height === 0;
      const yPending = y.height === 0;
      if (xPending !== yPending) return xPending ? -1 : 1;
      return y.time - x.time || y.height - x.height;
    });
    return {
      confirmed,
      unconfirmed,
      utxos,
      history: historyItems,
      tokens,
      perAddress,
      listed: [...heights.keys()],
      listedConfirmed: [...heights].filter(([, height]) => height > 0).map(([txid]) => txid),
      listedTokens,
      walletAddresses,
    };
  }

  /** An address is used when its RXD script or either token script has history. */
  private async isUsed(address: string): Promise<boolean> {
    const keys = [address, ...tokenScriptHashesFor(address).map((t) => t.hash)];
    const lists = await Promise.all(keys.map((k) => this.client.getHistory(k)));
    return lists.some((l) => (l as unknown[]).length > 0);
  }

  /**
   * Walk one BIP44 chain in batches of GAP_LIMIT, using address *history* (not
   * balance) to decide "used", until GAP_LIMIT consecutive unused addresses are
   * seen. Includes spent-but-used addresses so their inputs are recognised.
   * A failed request fails the walk: "no answer" is not "unused".
   *
   * `keys` are the used addresses plus the window up to the receive index: the
   * ones to fetch. `walked` is every address the walk looked at, used or not.
   */
  private async discoverAddresses(): Promise<{ keys: DerivedKey[]; walked: WalletAddress[] }> {
    const out: DerivedKey[] = [];
    const walked: WalletAddress[] = [];
    for (const change of [0, 1]) {
      let start = 0;
      let lastUsed = -1;
      while (start < HARD_ADDRESS_CAP) {
        const batch = this.hd.deriveRange(start, GAP_LIMIT, change);
        const used = await Promise.all(batch.map((k) => this.isUsed(k.address)));
        batch.forEach((key, i) => {
          walked.push(walletAddress(key, used[i]));
          if (used[i]) {
            out.push(key);
            if (key.index > lastUsed) lastUsed = key.index;
          }
        });
        start += GAP_LIMIT;
        if (lastUsed < 0) break;
        if (start - lastUsed > GAP_LIMIT) break;
      }
    }
    const seen = new Set(out.map((k) => k.address));
    for (const k of this._addresses) {
      if (!seen.has(k.address)) {
        out.push(k);
        seen.add(k.address);
      }
    }
    return { keys: out, walked };
  }

  /**
   * Fetch + parse a raw transaction. Only bytes that hash to the txid are that
   * transaction: without this check a server could change the amounts,
   * senders and tokens of a real transaction in the history. (It does not show
   * that the transaction is on the chain: `proveRows` proves a payment's place
   * in its block.) Only verified bodies are cached; a failed fetch is tried
   * again on the next scan.
   */
  private async parseTx(txid: string): Promise<any | null> {
    const cached = this.parsedCache.get(txid);
    if (cached) return cached;
    let raw: unknown;
    try {
      raw = await this.client.getTransaction(txid);
    } catch (e) {
      if (e instanceof WalletLockedError) throw e;
      return null;
    }
    if (!bodyMatchesTxid(raw, txid)) return null;
    const parsed = new radiantjs.Transaction(raw);
    this.parsedCache.set(txid, parsed);
    return parsed;
  }

  /** Block timestamp for a height (0 = mempool → unknown). */
  private async resolveTime(height: number): Promise<number | undefined> {
    if (height <= 0) return undefined;
    if (this.headerTimeCache.has(height)) return this.headerTimeCache.get(height);
    let t: number | undefined;
    try {
      const headerHex = await this.client.request<string>("blockchain.block.header", height);
      t = headerTime(headerHex);
    } catch {
      return undefined; // not cached: the next scan tries again
    }
    this.headerTimeCache.set(height, t);
    return t;
  }

  /** Decode a P2PKH output script to an address, or null for non-standard scripts. */
  private scriptToAddress(hex: string): string | null {
    try {
      return radiantjs.Address.fromScript(new radiantjs.Script(hex), this.network).toString();
    } catch {
      return null;
    }
  }

  /**
   * Build history via raw tx hex + prevout resolution (as the iOS app does):
   * received = value of our outputs, spent = value of our inputs (each input's
   * prevout value is read from the previous transaction). net = received − spent,
   * direction is its sign, and the amount includes the fee because net does.
   */
  private async buildHistory(
    heights: Map<string, number>,
    ourScripts: Set<string>,
  ): Promise<HistoryItem[]> {
    const items: HistoryItem[] = [];
    const queue = [...heights.entries()]
      .sort((a, b) => (a[1] === 0 ? -1 : b[1] === 0 ? 1 : b[1] - a[1])) // mempool first, then newest
      .slice(0, HISTORY_LIMIT);
    const workers = Array.from(
      { length: Math.min(FETCH_CONCURRENCY, queue.length) },
      async () => {
        while (queue.length > 0) {
          const [txid, height] = queue.shift()!;
          try {
            const tx = await this.parseTx(txid);
            if (!tx) continue;

            let received = 0n;
            let counterparty: string | null = null;
            for (const o of tx.outputs) {
              const hex = o.script?.toHex?.() ?? "";
              if (hex && ourScripts.has(hex)) received += BigInt(o.satoshis ?? 0);
              else if (hex && !counterparty) counterparty = this.scriptToAddress(hex);
            }

            let spent = 0n;
            let totalIn = 0n;
            let allInputsOurs = true;
            let bound = true;
            const anyInput = tx.inputs.length > 0;
            for (const input of tx.inputs) {
              if (input.isNull?.()) {
                allInputsOurs = false;
                continue;
              }
              const prevTxid =
                typeof input.prevTxId === "string"
                  ? input.prevTxId
                  : Array.from(input.prevTxId as Uint8Array)
                      .map((b) => b.toString(16).padStart(2, "0"))
                      .join("");
              const prev = await this.parseTx(prevTxid);
              const po = prev?.outputs?.[input.outputIndex];
              if (!po) {
                allInputsOurs = false;
                bound = false;
                continue;
              }
              const hex = po.script?.toHex?.() ?? "";
              const v = BigInt(po.satoshis ?? 0);
              totalIn += v;
              if (hex && ourScripts.has(hex)) {
                spent += v;
              } else {
                allInputsOurs = false;
                // For a receive the sender is an input's prevout — use it as the
                // counterparty when no external output already set one.
                if (!counterparty && hex) counterparty = this.scriptToAddress(hex);
              }
            }

            if (received === 0n && spent === 0n) continue;
            const net = received - spent;
            const direction: HistoryItem["direction"] =
              net > 0n ? "received" : net < 0n ? "sent" : "self";

            let fee: bigint | undefined;
            if (anyInput && allInputsOurs && direction === "sent") {
              const totalOut = tx.outputs.reduce(
                (s: bigint, o: any) => s + BigInt(o.satoshis ?? 0),
                0n,
              );
              const computed = totalIn - totalOut;
              if (computed > 0n) fee = computed;
            }

            const time = (await this.resolveTime(height)) ?? 0;
            items.push({ txid, height, time, direction, net, fee, counterparty, bound });
          } catch (e) {
            if (e instanceof WalletLockedError) throw e;
            // Never fail the whole scan for one tx.
          }
        }
      },
    );
    await Promise.all(workers);
    return items;
  }

  /**
   * Token outputs owned by `keys`, from each address's two token indexes.
   * Each listed output is read from its own transaction, whose bytes must hash
   * to its txid, and its script must hash back to the index it was listed
   * under: the script, ref and value are the transaction's, not the server's
   * word, so a server cannot alter a real token output or slip in someone
   * else's. (A token's place in a block is not proven, so a server can still
   * list a transaction that does not exist.)
   * `listedTokens` names every output the indexes returned, read or not.
   */
  private async scanTokens(
    keys: DerivedKey[],
  ): Promise<{ tokens: TokenHolding[]; listedTokens: string[] }> {
    const unique = [...new Map(keys.map((k) => [k.address, k])).values()];
    const queries = unique.flatMap((key) =>
      tokenScriptHashesFor(key.address).map((t) => ({ key, ...t })),
    );
    const listed = (
      await mapLimit(queries, FETCH_CONCURRENCY, async (q) =>
        (await this.client.listUnspent(q.hash)).map((row) => ({ q, row })),
      )
    ).flat();
    const read = await mapLimit(listed, FETCH_CONCURRENCY, async ({ q, row }) => {
      const tx = await this.parseTx(row.txid);
      const out = tx?.outputs?.[row.vout];
      if (!out) return null;
      const script: string = out.script?.toHex?.() ?? "";
      if (!script || scriptHash(zeroRefs(script)) !== q.hash) return null;
      const { ref } = q.kind === "nft" ? parseNftScript(script) : parseFtScript(script);
      if (!ref) return null;
      const { txid: refTxid, vout: refVout } = unpackRef(ref);
      const holding: TokenHolding = {
        txid: row.txid,
        vout: row.vout,
        value: BigInt(out.satoshis ?? 0),
        script,
        kind: q.kind,
        refDisplay: `${refTxid}:${refVout}`,
        ownerAddress: q.key.address,
        mintedConfirmed: (row.height ?? 0) > 0,
      };
      return holding;
    });
    return {
      tokens: read.filter((t): t is TokenHolding => t !== null),
      listedTokens: listed.map(({ row }) => `${row.txid}:${row.vout}`),
    };
  }

  get connected(): boolean {
    return this.client.connected;
  }

  onConnection(cb: (connected: boolean) => void): void {
    this.connectionListener = cb;
  }

  async connect(): Promise<void> {
    await this.client.connect();
    if (!this.pollTimer) {
      const tick = () => this.connectionListener?.(this.client.connected);
      tick();
      this.pollTimer = setInterval(tick, 3000);
    }
  }

  /**
   * Derive one more receive address and return the new current address.
   * Callers persist the new receiveIndex and rescan.
   */
  advanceAddress(): DerivedKey {
    const count = this._external.length + 1;
    this._external = this.hd.deriveRange(0, count, 0);
    this._addresses = [...this._external, ...this.hd.deriveRange(0, count, 1)];
    return this.currentAddress;
  }

  /** Re-derive both chains out to `newIndex` (inclusive). */
  expandTo(newIndex: number): void {
    const count = newIndex + 1;
    this._external = this.hd.deriveRange(0, count, 0);
    this._addresses = [...this._external, ...this.hd.deriveRange(0, count, 1)];
  }

  /**
   * Scan the receive chain beyond the current end for existing activity,
   * bridging gaps up to `gapLimit` consecutive unused addresses (the standard
   * BIP-44 gap-limit rule). Returns the highest active index found, or null.
   * Bounded by `maxAddresses` total so the one-shot unlock scan stays snappy.
   *
   * A restored/reinstalled wallet resets its receiveIndex, so funds sent to
   * higher receive addresses in a previous install would otherwise be
   * invisible; this re-discovers them (and, unlike a fixed N-index probe,
   * finds addresses sitting in unused gaps). A failed request rejects rather
   * than reading as "inactive".
   */
  async probeForUsedAddresses(
    gapLimit = 20,
    maxAddresses = 200,
  ): Promise<number | null> {
    await this.provenChain();
    const initialStart = this._external.length; // = receiveIndex + 1
    let start = initialStart;
    let highest: number | null = null;
    while (start - initialStart < maxAddresses) {
      const count = Math.min(gapLimit, maxAddresses - (start - initialStart));
      // Probe BOTH the external and internal/change chains for this window.
      const candidates = [
        ...this.hd.deriveRange(start, count, 0),
        ...this.hd.deriveRange(start, count, 1),
      ];
      const found = await Promise.all(
        candidates.map(async (a) => {
          const [bal, used] = await Promise.all([
            this.client.getBalance(a.address),
            this.isUsed(a.address),
          ]);
          const active = bal.confirmed > 0n || bal.unconfirmed > 0n || used;
          return active ? a.index : null;
        }),
      );
      let activeInWindow: number | null = null;
      for (const index of found) {
        if (index !== null && (activeInWindow === null || index > activeInWindow)) {
          activeInWindow = index;
        }
      }
      if (activeInWindow === null) break; // full empty window = gap limit reached
      if (highest === null || activeInWindow > highest) highest = activeInWindow;
      start = activeInWindow + 1; // continue just past the newest active address
    }
    return highest;
  }

  /** Raw approximate fee for a 1-input/2-output P2PKH tx at the network floor. */
  estimateStandardFee(inputs = 1): bigint {
    return estimateFee(inputs, 2, this.feeRate);
  }

  /**
   * Watch every address's RXD and token scripthashes, and call `onChange`
   * (debounced) whenever one changes. Subscriptions are renewed each time the
   * client reconnects, since a new socket starts with none.
   */
  async subscribe(onChange: () => void): Promise<void> {
    this.onChange = onChange;
    this.watched = new Set(
      [...this._addresses, ...this._discovered].flatMap((a) => [
        scriptHash(p2pkhScript(a.address)),
        ...tokenScriptHashesFor(a.address).map((t) => t.hash),
      ]),
    );
    this.client.routeScripthashUpdates(this.watched, () => this.scheduleRescan());
    await this.subscribeAll();
  }

  private async subscribeAll(): Promise<void> {
    await Promise.all(
      [...this.watched].map((hash) =>
        this.client.request("blockchain.scripthash.subscribe", hash).catch(() => {
          /* a refused subscription is not fatal; Refresh still works */
        }),
      ),
    );
  }

  /** After a reconnect: subscribe again, and catch up on anything missed. */
  private resubscribe(): void {
    if (!this.onChange || this.watched.size === 0) return;
    void this.subscribeAll();
    this.scheduleRescan();
  }

  private scheduleRescan(): void {
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      this.onChange?.();
    }, RESCAN_DEBOUNCE_MS);
  }

  /**
   * The header chain from the pinned block to the tip, tied to another
   * operator's tip. Never rejects. `fresh`: ask that operator now, beside the
   * walk. Without it, the operator is asked only when it must be: not when the
   * walk itself failed, and not when its last answer is at most six minutes old
   * and the chain passes with it. A check that one of the wallet's own payments
   * started would otherwise show the operator, by when it asks, which block
   * that payment is in.
   */
  async checkChain(fresh: boolean): Promise<ChainResult> {
    // The error can carry the server's own words, so it is not passed on.
    const walk = syncChain(this.client).catch(
      (): ChainResult => ({
        ok: false,
        tip: 0,
        tipHash: "",
        checked: 0,
        reason: "the server did not answer the check",
        merkleRoots: new Map(),
      }),
    );
    if (!fresh) {
      const chain = await walk;
      // No answer makes a failed walk pass.
      if (!chain.ok) return chain;
      const kept = this.secondTip;
      if (kept) {
        const age = Date.now() - kept.at;
        // A negative age: the clock was set back.
        if (age >= 0 && age <= SECOND_OPINION_KEPT_MS) {
          const anchored = anchorChain(chain, kept.tip);
          if (anchored.ok) return anchored;
        }
      }
    }
    const [chain, tip] = await Promise.all([walk, this.independentTip()]);
    return anchorChain(chain, tip);
  }

  /** The chain tip as the first other operator to answer gives it, or null. */
  private async independentTip(): Promise<number | null> {
    for (const { url } of crossCheckCandidates(this.network, this.endpoint)) {
      if (this.client.isLocked) return null;
      let client = this.secondClients.find((c) => c.endpoint === url);
      if (client && !client.connected) {
        // Never connected again: a client that lost its socket is replaced.
        this.dropSecondClient(client);
        client = undefined;
      }
      if (!client) {
        client = new LockableElectrumClient({
          endpoint: url,
          reconnect: false,
          requestTimeoutMs: SECOND_OPINION_TIMEOUT_MS,
          webSocketCtor: this.webSocketCtor,
        });
        // Listed before it connects, so that dispose() can close it at any time.
        this.secondClients.push(client);
      }
      const tip = await this.askTip(client);
      if (tip !== null) {
        this.secondTip = { tip, at: Date.now() };
        return tip;
      }
      this.dropSecondClient(client);
    }
    return null;
  }

  /** Close a connection to another operator for good. */
  private dropSecondClient(client: LockableElectrumClient): void {
    client.lock();
    this.secondClients = this.secondClients.filter((c) => c !== client);
  }

  /** The tip one other operator reports, or null. This one request is all it is ever sent. */
  private async askTip(client: LockableElectrumClient): Promise<number | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Connection timed out")), SECOND_OPINION_TIMEOUT_MS);
        }),
      ]);
      const answer = await client.request<{ height?: unknown } | null>("blockchain.headers.subscribe");
      const height = answer?.height;
      return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A Merkle proof for each row of `proofCandidates(history)` at or below the
   * chain's tip, by txid, against a chain that passed. A row above the tip has
   * no result: its block was not checked, which is not a failed proof. Never rejects.
   */
  async proveRows(history: HistoryItem[], chain: ChainResult): Promise<Map<string, TxProof>> {
    if (!chain.ok) return new Map();
    return new Map(
      await Promise.all(
        proofCandidates(history)
          .filter((row) => row.height <= chain.tip)
          .map(
            async (row): Promise<[string, TxProof]> => [
              row.txid,
              await verifyTransaction(this.client, row.txid, row.height, chain.merkleRoots),
            ],
          ),
      ),
    );
  }

  /** Calls `onBlock` each time the wallet's own server announces a new block. Never rejects. */
  async watchBlocks(onBlock: () => void): Promise<void> {
    this.onBlock = onBlock;
    this.client.routeNewBlocks(() => this.onBlock?.());
    await this.askForBlocks();
  }

  /** Ask the wallet's own server to announce new blocks; a new socket starts without. */
  private async askForBlocks(): Promise<void> {
    await this.client.request("blockchain.headers.subscribe").catch(() => {
      /* a refused subscription is not fatal */
    });
  }

  /** Every address this wallet holds keys for: the window plus the gap walk. */
  private ownAddresses(): Set<string> {
    return new Set([...this._addresses, ...this._discovered].map((k) => k.address));
  }

  /** Signing key (WIF) for each address this wallet holds keys for. */
  private signingKeys(): Map<string, string> {
    return new Map([...this._addresses, ...this._discovered].map((k) => [k.address, k.wif]));
  }

  /**
   * The plain RXD coins among `utxos`. With `mustSpend`, a coin as
   * "<txid>:<vout>", that coin comes first, and it must be one of them: a coin
   * that is gone, or that carries a token, cannot be spent as RXD.
   */
  private spendable(utxos: TaggedUtxo[], mustSpend?: string): TaggedUtxo[] {
    const plain = filterFundingCandidates(utxos) as TaggedUtxo[];
    if (mustSpend === undefined) return plain;
    const required = plain.find((u) => coinOf(u) === mustSpend);
    if (!required) throw new Error("Internal error: the coin an earlier payment used is not spendable");
    return [required, ...plain.filter((u) => coinOf(u) !== mustSpend)];
  }

  /**
   * The coins that pay `target` and the fee, as the SDK selects them: the
   * largest first, until they cover both with room for change.
   * `extraInputBytes` is the size of an input the caller adds itself.
   *
   * With `mustSpend`, that coin is the first of them: alone when it covers
   * both by the same rule, and otherwise with the SDK's choice among the other
   * coins for what is still missing.
   */
  private selectFunding(
    utxos: TaggedUtxo[],
    target: bigint,
    extraInputBytes: bigint,
    mustSpend?: string,
  ): TaggedUtxo[] {
    const select = (from: TaggedUtxo[], amount: bigint, extra: bigint) =>
      selectRxdFunding(from, amount, this.feeRate, {
        baseOutputCount: 1,
        extraInputBytes: extra,
        withChange: true,
      }).inputs as TaggedUtxo[];
    if (mustSpend === undefined) return select(utxos, target, extraInputBytes);
    const [required, ...others] = this.spendable(utxos, mustSpend);
    try {
      return select([required], target, extraInputBytes);
    } catch (e) {
      if (!(e instanceof InsufficientFundsError)) throw e;
    }
    // 148 bytes more: the required coin's own input, as the SDK counts one.
    return [required, ...select(others, target - required.value, extraInputBytes + 148n)];
  }

  /**
   * The most one payment can send: every spendable output in, one output, no
   * change. The fee is the SDK's size estimate plus the 20 bytes of margin
   * buildTx adds to its own, so the real rate never falls below the floor.
   * buildPayment sends exactly this amount without change.
   */
  maxSendable(utxos: TaggedUtxo[]): bigint {
    const spendable = filterFundingCandidates(utxos);
    if (spendable.length === 0) return 0n;
    const total = spendable.reduce((sum, u) => sum + u.value, 0n);
    const max = total - estimateFee(spendable.length, 1, this.feeRate, 20n);
    return max >= DUST_LIMIT ? max : 0n;
  }

  /**
   * Build and sign an RXD payment, without touching the network. The review
   * sheet shows this plan, read from the signed bytes, and broadcastPayment
   * sends exactly these bytes.
   *
   * Funding is gathered ref-safely across all wallet addresses (token-bearing
   * UTXOs are excluded and can never be signed away), each input is signed with
   * its own key, and change returns to the current receive address.
   *
   * `mustSpend` is a coin as "<txid>:<vout>". The transaction spends it, and
   * plan.coin is that same coin: no other payment that spends it can confirm
   * beside this one.
   */
  buildPayment(utxos: TaggedUtxo[], to: string, amount: bigint, mustSpend?: string): PaymentPlan {
    if (amount <= 0n) throw new Error("Amount must be greater than zero");
    const check = checkAddress(to, this.network);
    if (!check.ok) throw new Error(check.error);
    const destination = to.trim();
    const feeRate = this.feeRate;

    // Max spends every spendable output with no change. Coin selection always
    // keeps room for a change output, so it could never reach that amount.
    const sweep = amount === this.maxSendable(utxos);
    const inputs = sweep
      ? this.spendable(utxos, mustSpend)
      : this.selectFunding(utxos, amount, 0n, mustSpend);

    const keys = this.signingKeys();
    const wifs = inputs.map((u) => {
      const wif = keys.get(u.address);
      if (!wif) throw new Error("Missing signing key for a selected input");
      return wif;
    });

    const built = buildTx({
      address: this.currentAddress.address, // change destination
      wif: wifs,
      inputs: inputs.map((u) => ({
        txid: u.txid,
        vout: u.vout,
        value: u.value,
        script: u.script || undefined,
      })),
      outputs: [{ script: p2pkhScript(destination), value: amount }],
      addChange: !sweep,
      feeRate,
      network: this.network,
    });

    const [paidOutput] = new radiantjs.Transaction(built.hex).outputs;
    const paidTo = this.scriptToAddress(paidOutput.script.toHex());
    // The address alone does not prove the script: an input's script, a
    // signature and a public key, reads as an address too.
    if (paidTo !== destination || paidOutput.script.toHex() !== p2pkhScript(destination)) {
      throw wrongDestination();
    }
    if (BigInt(paidOutput.satoshisBN.toString()) !== amount) {
      throw new Error("Internal error: the signed payment does not pay the amount entered");
    }
    if (!bodyMatchesTxid(built.hex, built.txid)) throw wrongTxid();

    const inputValue = inputs.reduce((sum, u) => sum + u.value, 0n);
    const own = this.ownAddresses();
    const outputs = built.outputs.map((o) => {
      const address = this.scriptToAddress(o.script);
      return { address, value: o.value, own: address !== null && own.has(address) };
    });
    const paid = outputs.reduce((sum, o) => sum + o.value, 0n);
    const fee = inputValue - paid;
    if (fee < 0n) throw new Error("Internal error: negative fee");
    return {
      hex: built.hex,
      txid: built.txid,
      to: paidTo,
      amount,
      fee,
      // What the transaction pays back, not coin selection's estimate of it.
      change: paid - amount,
      outputs,
      coin: coinOf(inputs[0]),
    };
  }

  /**
   * Build and sign the transfer of a held FT/NFT output, without touching the
   * network. The token goes to `to` whole, with its ref and value unchanged.
   * The fee comes from token-free RXD on any address, and every input is
   * signed with its own owner's key. The SDK's transferToken signed every
   * input with one key, which gave an invalid transaction as soon as the
   * token, or the fee, sat on another address.
   *
   * `mustSpend` is a coin as "<txid>:<vout>". The transaction spends it, as
   * the first input that pays its fee, and plan.coin is that same coin.
   */
  buildTokenTransfer(
    utxos: TaggedUtxo[],
    token: TokenHolding,
    to: string,
    mustSpend?: string,
  ): TokenTransferPlan {
    const check = checkAddress(to, this.network);
    if (!check.ok) throw new Error(check.error);
    const destination = to.trim();
    const { ref } = token.kind === "nft" ? parseNftScript(token.script) : parseFtScript(token.script);
    if (!ref) throw new Error("Internal error: not a token output script");

    // Spending an output that carries a ref would burn that token.
    const funding = this.spendable(utxos, mustSpend);
    if (funding.length === 0) {
      throw new Error("No RXD in this wallet to pay the network fee. Receive some RXD first.");
    }
    // The same allowance as the SDK's own transfer: 148 bytes for the token input.
    const feeInputs = this.selectFunding(funding, 0n, 148n, mustSpend);

    const keys = this.signingKeys();
    const owners = [token.ownerAddress, ...feeInputs.map((u) => u.address)];
    const wifs = owners.map((address) => {
      const wif = keys.get(address);
      if (!wif) throw new Error("Missing signing key for a selected input");
      return wif;
    });

    const tokenScript =
      token.kind === "nft" ? nftScript(destination, ref) : ftScript(destination, ref);
    const built = buildTx({
      address: this.currentAddress.address, // RXD change destination
      wif: wifs,
      inputs: [
        { txid: token.txid, vout: token.vout, value: token.value, script: token.script },
        ...feeInputs.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: u.value,
          script: u.script || undefined,
        })),
      ],
      outputs: [{ script: tokenScript, value: token.value }],
      addChange: true,
      feeRate: this.feeRate,
      network: this.network,
    });

    const [tokenOutput] = new radiantjs.Transaction(built.hex).outputs;
    const signedScript: string = tokenOutput.script.toHex();
    const { addressHash } =
      token.kind === "nft" ? parseNftScript(signedScript) : parseFtScript(signedScript);
    const paidTo = this.scriptToAddress(`76a914${addressHash}88ac`);
    if (
      paidTo !== destination ||
      signedScript !== tokenScript ||
      BigInt(tokenOutput.satoshisBN.toString()) !== token.value
    ) {
      throw wrongDestination();
    }
    if (!bodyMatchesTxid(built.hex, built.txid)) throw wrongTxid();

    const inputValue = token.value + feeInputs.reduce((sum, u) => sum + u.value, 0n);
    const paid = built.outputs.reduce((sum, o) => sum + o.value, 0n);
    return {
      hex: built.hex,
      txid: built.txid,
      to: paidTo,
      fee: inputValue - paid,
      token,
      coin: coinOf(feeInputs[0]),
    };
  }

  /**
   * Broadcast a signed payment and return its txid. The server must answer with
   * the txid the wallet computed. The node's "transaction already in block
   * chain" means it is out (the SDK looks for that text without its spaces, so
   * never matched it). Any other failure is thrown: the payment may still have
   * reached the network, so the caller keeps its txid and asks paymentKnown
   * before another payment is built, or the next refresh's change could pay
   * twice. Nothing is sent before the server has shown it serves this wallet's
   * chain.
   */
  async broadcastPayment(plan: { hex: string; txid: string }): Promise<string> {
    await this.provenChain();
    let reply: unknown;
    try {
      reply = await this.client.broadcastTx(plan.hex);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/transaction already in block ?chain/i.test(message)) return plan.txid;
      throw e;
    }
    // "" is the SDK's own already-in-chain answer.
    if (reply !== "" && String(reply).toLowerCase() !== plan.txid) {
      throw new Error(
        `The server answered with transaction ${String(reply)}, not ${plan.txid}`,
      );
    }
    return plan.txid;
  }

  /**
   * Whether a payment whose broadcast failed reached the network: true when
   * the server has it, false when it has never seen it. Throws when that
   * cannot be told, and the payment then stays unsettled. A server on another
   * chain has never seen it either, so the chain is checked first.
   */
  async paymentKnown(txid: string): Promise<boolean> {
    await this.provenChain();
    let raw: unknown;
    try {
      raw = await this.client.request("blockchain.transaction.get", txid);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/no such mempool or blockchain transaction/i.test(message)) return false;
      throw e;
    }
    // Only a server that received it can produce bytes that hash to its txid.
    if (!bodyMatchesTxid(raw, txid)) {
      throw new Error("Your last payment's status is unclear: the server's copy of it does not match");
    }
    return true;
  }

  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = null;
    this.onChange = null;
    this.onBlock = null;
    this.watched.clear();
    this.parsedCache.clear();
    this.headerTimeCache.clear();
    // For good: a scan or probe still running cannot reconnect it.
    this.client.lock();
    for (const client of this.secondClients) client.lock();
    this.secondClients = [];
    this.secondTip = null;
  }
}
