/**
 * Global app state: phases (loading / setup / unlock / ready), settings,
 * the unlocked wallet runtime, and all user actions.
 *
 * The mnemonic lives only in an in-memory ref while the app is unlocked and
 * is never stored in React state.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { HDWallet } from "@radiant-core/sdk";
import { decryptPayload, encryptPayload, type VaultBlob } from "../lib/crypto";
import { assessPassword } from "../lib/password";
import { alreadyThere, arrivals, type Seen } from "../lib/arrivals";
import { announceArrival, windowFocused } from "../lib/attention";
import {
  loadKey,
  loadVault,
  loadSettings,
  loadSettingsChecked,
  saveKey,
  removeKey,
  VAULT_KEY,
  SETTINGS_KEY,
  type Settings,
} from "../lib/store";
import { isDefaultOperator, resolveEndpoint } from "../lib/servers";
import { clampReceiveIndex, MAX_RECEIVE_INDEX } from "../lib/settings";
import { applySpv, MAX_TIP_DRIFT, proofCandidates, type ChainResult, type SpvSnapshot } from "../lib/spv";
import { lineState, type LineState } from "../lib/lineState";
import {
  addressesToAsk,
  checkIsDue,
  findOwnNames,
  nextChange,
  ownNamesEnabled,
  shownNames,
  type OwnName,
} from "../lib/ownNames";

/**
 * The txid of a payment whose broadcast failed. It may still have gone out,
 * so it is stored with the wallet and asked about before any new payment is
 * built, whatever happened in between (lock, server switch, restart).
 */
const UNSETTLED_KEY = "unsettledPayment";
import {
  describeWait,
  passwordWaitMs,
  recordRightPassword,
  recordWrongPassword,
} from "../lib/passwordWait";
import {
  WalletService,
  type HistoryItem,
  type PaymentPlan,
  type ScanResult,
  type TokenHolding,
  type TokenTransferPlan,
} from "../lib/walletService";

/** At most one notification in this time, however many payments arrive. */
const ANNOUNCE_EVERY_MS = 60_000;

/**
 * The quiet time: a new block starts no check of its own within this time of a
 * check that asked the second operator afresh and ended verified.
 */
const CHECK_EVERY_MS = 5 * 60_000;

/** A check that Refresh did not ask for starts no sooner than this after the last one started. */
const CHECK_SPACING_MS = 60_000;

type UnlockStage = "searching" | "widened" | "settled";

/** Who asks for a chain check: a session's first scan, Refresh, a new block, or a row without a result. */
type CheckAsker = "first" | "refresh" | "block" | "row";

/** A check that waits for CHECK_SPACING_MS to be up, and who asked for it: a block, if any did. */
type HeldCheck = { by: "block" | "row"; timer: ReturnType<typeof setTimeout> };

/** "error": the wallet file exists but cannot be read; nothing may be created over it. */
export type Phase = "loading" | "setup" | "unlock" | "ready" | "error";
export type Tab = "overview" | "history" | "tokens" | "addresses" | "settings";

interface AppApi {
  phase: Phase;
  settings: Settings;
  scan: ScanResult | null;
  scanning: boolean;
  online: boolean;
  error: string | null;
  clearError: () => void;
  /** The receive address currently on display (null while locked). */
  currentAddress: { address: string; path: string; index: number } | null;
  /** All derived receive addresses, index 0..receiveIndex. */
  addresses: { address: string; path: string; index: number; change: number }[] | null;
  /** The names this wallet holds, as last confirmed and still shown; empty when there are none or the feature is off. */
  ownNames: OwnName[];
  /** Overview and Addresses call this when they open: a check of the names starts if one is due. */
  checkOwnNames: () => void;

  createWallet: (mnemonic: string, password: string, coinType: number) => Promise<void>;
  unlock: (password: string) => Promise<void>;
  lock: () => void;
  erase: () => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  changePassword: (oldPassword: string, newPassword: string) => Promise<void>;

  /** For the Refresh button only: called from a timer or on focus, it would send the wallet's address list by time alone. */
  refresh: () => Promise<void>;
  newAddress: () => Promise<void>;
  /** The most one payment can send right now (0 when nothing can). */
  maxSendable: bigint;
  /** Build and sign a payment for review; nothing is broadcast. */
  prepareSend: (to: string, amount: bigint) => Promise<PaymentPlan>;
  /** Build and sign a token transfer for review; nothing is broadcast. */
  prepareTransfer: (token: TokenHolding, to: string) => Promise<TokenTransferPlan>;
  /**
   * Check the password, then broadcast a payment or token transfer that was
   * reviewed. Throws NotSentError when it stopped before the broadcast.
   */
  broadcastPayment: (
    plan: PaymentPlan | TokenTransferPlan,
    password: string,
  ) => Promise<{ txid: string; fee: bigint }>;
  /** Verify the vault password and return the recovery phrase (Settings → backup). */
  revealMnemonic: (password: string) => Promise<string>;
  /** How long until a password may be tried again, after too many wrong ones (0 = now). */
  passwordWaitMs: () => Promise<number>;
  /** Something arrived that the balance card has not shown yet. */
  arrivalPending: boolean;
  /** The balance card has shown it. */
  arrivalShown: () => void;
  /** The last chain check that finished in this session; null until one has. Never saved. */
  chain: ChainResult | null;
  /** How many payments that check tried to prove, and how many it proved; null unless its chain passed. */
  proofs: { checked: number; proven: number } | null;
  /** What the line in the balance card says; null on testnet, where nothing is checked. */
  line: LineState | null;
}

/** A payment stopped before it was broadcast: nothing was sent. */
export class NotSentError extends Error {}

/** One list for "no names", so that it is not a new value on every render. */
const NO_NAMES: OwnName[] = [];

const Ctx = createContext<AppApi | null>(null);

export function useApp(): AppApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp outside provider");
  return v;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [settings, setSettings] = useState<Settings>({
    network: "mainnet",
    customEndpoint: "",
    receiveIndex: 0,
    autoLockMinutes: 15,
    nameLookups: true,
    showMyNames: null,
    notifyArrivals: false,
  });
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [arrivalPending, setArrivalPending] = useState(false);
  const [chain, setChain] = useState<ChainResult | null>(null);
  const [proofs, setProofs] = useState<AppApi["proofs"]>(null);
  /** Whether the last scan to settle failed. */
  const [scanFailed, setScanFailed] = useState(false);

  const serviceRef = useRef<WalletService | null>(null);
  const mnemonicRef = useRef<string | null>(null);
  const coinTypeRef = useRef<number>(512);
  const probeDoneRef = useRef<boolean>(false);
  const settingsRef = useRef<Settings>(settings);
  settingsRef.current = settings;
  /**
   * Bumped by every lock, unlock and server or network switch. Work started in
   * an older session (a scan, the unlock sequence, the address probe) checks it
   * after each await and stops, so it cannot put a locked wallet's data back on
   * screen or overwrite the scan of the server the user switched to.
   */
  const sessionRef = useRef(0);
  /** Numbers each scan: only the latest one started may update the screen. */
  const scanSeqRef = useRef(0);
  const lastActivityRef = useRef<number>(Date.now());
  /** What was in the wallet since the unlock; null until a scan has worked. */
  const seenRef = useRef<Seen | null>(null);
  /**
   * How far the unlock is. "searching": the first scan and the search for used
   * addresses. "widened": that search added addresses, and no scan that covers
   * them has been applied yet. "settled": what is new from here on arrived.
   */
  const unlockStageRef = useRef<UnlockStage>("searching");
  /** When the last notification was raised. A lock does not reset it. */
  const announcedAtRef = useRef(-Infinity);
  /** Whether this session's service is on mainnet: nothing is checked anywhere else. */
  const checksChainRef = useRef(false);
  /** The rows on screen, for a check that cannot wait for a render. */
  const rowsRef = useRef<HistoryItem[]>([]);
  /** What the last check proved; null until one has ended, and when its chain failed. */
  const snapshotRef = useRef<SpvSnapshot | null>(null);
  /** The number of the newest check asked for in this session; 0 before the first. */
  const checkSeqRef = useRef(0);
  const checkRunningRef = useRef(false);
  /**
   * When the quiet time began: the end of the last check that was told to ask
   * the second operator afresh (`checkChain(true)`) and ended verified. Null
   * before one, and from a check that did not end verified. A row's check
   * (`checkChain(false)`) that ends verified leaves it as it is, also when the
   * service did ask for it, because the kept answer was too old or the chain
   * did not pass with it: that renews the answer, not the quiet time.
   */
  const quietSinceRef = useRef<number | null>(null);
  /** When the newest check of this session started. */
  const checkStartedAtRef = useRef(-Infinity);
  /** The check that is waiting for its minute to be up, if one is. */
  const heldCheckRef = useRef<HeldCheck | null>(null);
  /**
   * Whether the last check left a row above its tip that was above the checked
   * tip already when it started, with no block announced while it ran: rows
   * above the tip then wait for the next block.
   */
  const leftAboveRef = useRef(false);
  /** How many blocks the server has announced in this session. */
  const blocksRef = useRef(0);
  /** The scan on screen, for the names check, which runs outside a render. */
  const scanRef = useRef<ScanResult | null>(null);
  /** The names last confirmed, and when. In memory only: never saved. */
  const [foundNames, setFoundNames] = useState<{ names: OwnName[]; at: number } | null>(null);
  /** The names check: the one running, how the last one ended, and every address list sent since the wallet was opened. */
  const namesCheckRef = useRef<{
    running?: AbortController;
    last?: { asked: string; at: number; ok: boolean };
    sent: Set<string>;
  }>({ sent: new Set() });

  const clearError = useCallback(() => setError(null), []);
  const arrivalShown = useCallback(() => setArrivalPending(false), []);

  // ---- boot: figure out whether a wallet exists -------------------------
  useEffect(() => {
    (async () => {
      try {
        const { settings: s, problems } = await loadSettingsChecked();
        setSettings(s);
        if (problems.length > 0) {
          setError(problems.join(" "));
          await saveKey(SETTINGS_KEY, s);
        }
        const vault = await loadVault();
        setPhase(vault ? "unlock" : "setup");
      } catch (e) {
        // The file exists but can't be read. Setup would invite a new wallet
        // over it, and it may hold the only copy of the vault.
        setError(friendly(e));
        setPhase("error");
      }
    })();
  }, []);

  // ---- service lifecycle --------------------------------------------------
  const buildService = useCallback(
    (mnemonic: string, coinType: number, s: Settings): WalletService => {
      const hd = HDWallet.fromMnemonic(mnemonic, {
        network: s.network,
        coinType,
      });
      return new WalletService(hd, s.receiveIndex, s.network, resolveEndpoint(s));
    },
    [],
  );

  /** Tell the system something arrived, if the user wants that and is not looking at the window. */
  const announce = useCallback(async () => {
    const recently = () => {
      const since = Date.now() - announcedAtRef.current;
      return since >= 0 && since < ANNOUNCE_EVERY_MS; // negative: the clock was set back
    };
    if (!settingsRef.current.notifyArrivals || recently()) return;
    const session = sessionRef.current;
    const focused = await windowFocused();
    // Asked again: another arrival may have been announced in the meantime.
    if (focused || session !== sessionRef.current || recently()) return;
    announcedAtRef.current = Date.now();
    await announceArrival();
  }, []);

  /** Look for arrivals in a scan that is being shown. `startedAt`: how far the unlock was when it started. */
  const noteArrivals = useCallback(
    (result: ScanResult, startedAt: UnlockStage) => {
      if (startedAt !== "settled" || !seenRef.current) {
        seenRef.current = alreadyThere(seenRef.current, result);
        if (startedAt === "widened") unlockStageRef.current = "settled";
        return;
      }
      const { seen, arrived } = arrivals(seenRef.current, result);
      seenRef.current = seen;
      if (!arrived) return;
      setArrivalPending(true);
      void announce();
    },
    [announce],
  );

  /** The rows on screen that a check would prove and that have no result at their height. */
  const rowsWithoutResult = useCallback(
    () =>
      proofCandidates(rowsRef.current).filter(
        (row) => snapshotRef.current?.proofs.get(row.txid)?.height !== row.height,
      ),
    [],
  );

  /** Those of them above the tip of the last chain that passed: no proof was asked for them. */
  const rowsAboveTip = useCallback(() => {
    const tip = snapshotRef.current?.tip;
    return tip === undefined ? [] : rowsWithoutResult().filter((row) => row.height > tip);
  }, [rowsWithoutResult]);

  /**
   * Whether a row asks for a check: the last chain passed and a row has no
   * result. A row above the checked tip has not failed, it has not been checked:
   * it asks for one further check, and if that one leaves it there too, it waits
   * for the next block. Else a server that lists a row at a height its headers
   * never reach would be checked for ever.
   */
  const rowAsks = useCallback(() => {
    const snapshot = snapshotRef.current;
    return (
      !!snapshot &&
      rowsWithoutResult().some((row) => row.height <= snapshot.tip || !leftAboveRef.current)
    );
  }, [rowsWithoutResult]);

  /**
   * Check the chain and prove the newest rows, beside everything else: nothing
   * waits for it. The service must never run two checks at once, so asking for
   * one while another runs only makes that one out of date: nothing of it is
   * used, and the new one starts when it ends.
   *
   * Only a session's first check and Refresh's start whenever they are asked
   * for. One that a block or a row asks for starts no sooner than a minute after
   * the last one started, so that the wallet's own server cannot make checks run
   * back to back. Asked for earlier, it is held, by one timer, and starts when
   * the minute is up if it is still wanted.
   *
   * A check that only a row asked for leaves the second operator alone where
   * the service can (see `checkChain`): a question a few seconds after a block
   * would tell that operator which block holds one of the wallet's payments.
   */
  const startCheck = useCallback(async (by: CheckAsker) => {
    const svc = serviceRef.current;
    if (!svc || !checksChainRef.current) return;
    if (by === "block" || by === "row") {
      if (checkRunningRef.current) return;
      const since = Date.now() - checkStartedAtRef.current;
      // A negative time: the clock was set back.
      if (since >= 0 && since < CHECK_SPACING_MS) {
        if (heldCheckRef.current) {
          if (by === "block") heldCheckRef.current.by = by;
          return;
        }
        const held: HeldCheck = {
          by,
          timer: setTimeout(() => {
            heldCheckRef.current = null;
            // A block's is wanted whatever the rows say; a row's only while one still asks.
            if (held.by === "block" || rowAsks()) void startCheck(held.by);
          }, CHECK_SPACING_MS - since),
        };
        heldCheckRef.current = held;
        return;
      }
    }
    checkSeqRef.current += 1;
    if (checkRunningRef.current) return;
    checkRunningRef.current = true;
    // Whoever asked for a held check, this one is it.
    clearTimeout(heldCheckRef.current?.timer);
    heldCheckRef.current = null;
    const session = sessionRef.current;
    // Only Refresh asks for a check while one runs, so the one that takes its place is Refresh's.
    for (let replaced = false; ; replaced = true) {
      const seq = checkSeqRef.current;
      checkStartedAtRef.current = Date.now();
      // For the rows above the last checked tip, this is the one further check.
      const above = new Set(rowsAboveTip().map((row) => row.txid));
      const blocks = blocksRef.current;
      const fresh = by !== "row" || replaced;
      const result = await svc.checkChain(fresh);
      // The session is over: what is in the refs belongs to the next one.
      if (session !== sessionRef.current) return;
      if (seq !== checkSeqRef.current) continue;
      let snapshot: SpvSnapshot | null = null;
      if (result.ok) {
        const found = await svc.proveRows(rowsRef.current, result);
        if (session !== sessionRef.current) return;
        if (seq !== checkSeqRef.current) continue;
        snapshot = { tip: result.tip, proofs: found };
      }
      const checked = snapshot?.proofs.size ?? 0;
      const proven = [...(snapshot?.proofs.values() ?? [])].filter((p) => p.verified).length;
      const rows = applySpv(rowsRef.current, snapshot);
      snapshotRef.current = snapshot;
      rowsRef.current = rows;
      if (!snapshot || proven < checked) quietSinceRef.current = null;
      else if (fresh) quietSinceRef.current = Date.now();
      // Not when a block was announced meanwhile: one of those rows may be in it, so it asks again.
      leftAboveRef.current =
        blocks === blocksRef.current && rowsAboveTip().some((row) => above.has(row.txid));
      setChain(result);
      setProofs(snapshot && { checked, proven });
      setScan((shown) => shown && { ...shown, history: rows });
      break;
    }
    checkRunningRef.current = false;
    // A row that came or moved while the proofs were fetched has none yet, nor has one above the tip.
    if (rowAsks()) void startCheck("row");
  }, [rowAsks, rowsAboveTip]);

  /**
   * The server announced a block: check again, unless this is the quiet time
   * (see `quietSinceRef`). In the quiet time only a row without a result is a
   * reason to check, and the check is then the row's, not the block's: the
   * block alone never makes the wallet ask the second operator afresh, at a
   * moment when a wallet with no payment waiting would stay silent.
   */
  const onNewBlock = useCallback(() => {
    // A row that was left above the checked tip may be in this block.
    leftAboveRef.current = false;
    blocksRef.current += 1;
    if (checkSeqRef.current === 0 || checkRunningRef.current) return;
    if (quietSinceRef.current !== null) {
      const since = Date.now() - quietSinceRef.current;
      // A negative time: the clock was set back.
      if (since >= 0 && since <= CHECK_EVERY_MS) {
        // One that is held already for a row stays as it is.
        if (rowsWithoutResult().length > 0 && !heldCheckRef.current) void startCheck("row");
        return;
      }
    }
    void startCheck("block");
  }, [rowsWithoutResult, startCheck]);

  // ---- the names this wallet holds ------------------------------------------
  const stopNamesCheck = useCallback(() => {
    namesCheckRef.current.running?.abort();
    namesCheckRef.current.running = undefined;
  }, []);

  /**
   * Ask which names the wallet holds, if a check is due. This sends the
   * wallet's used addresses to a server, so time alone makes a check due only
   * when the user did something: opened a page, pressed Refresh or switched
   * the feature on. Without the user (a scan was applied, which the server can
   * cause, or a check ended) the only reason is a list of addresses that was
   * not sent before, at any time since the wallet was opened.
   * Never call it from a timer.
   */
  const startNamesCheck = useCallback((byUser: boolean) => {
    const svc = serviceRef.current;
    const known = scanRef.current;
    const check = namesCheckRef.current;
    if (!svc || !known || check.running || !ownNamesEnabled(settingsRef.current)) return;
    // The settings say mainnet a moment before a testnet wallet is closed.
    if (svc.network !== "mainnet") return;
    // They can also name the default server while the wallet is still on another
    // operator's: until the change is saved, and for good if that save fails.
    if (settingsRef.current.showMyNames === null && !isDefaultOperator(svc.network, svc.client.endpoint)) return;
    const addresses = addressesToAsk(known.walletAddresses, svc.currentAddress.address);
    const asked = addresses.join(",");
    if (!byUser && check.sent.has(asked)) return;
    if (!checkIsDue(check.last, asked, Date.now())) return;
    const running = new AbortController();
    check.running = running;
    check.sent.add(asked);
    // The scan may not list a receive address made since; it is the wallet's too.
    const own = new Set([svc.currentAddress.address, ...known.walletAddresses.map((a) => a.address)]);
    findOwnNames(addresses, own, { signal: running.signal }).then(
      (result) => {
        // Stopped by a lock, another wallet or server, or a switch turned off.
        if (running.signal.aborted) return;
        const at = Date.now();
        check.running = undefined;
        check.last = { asked, at, ok: result.status === "ok" };
        if (result.status === "ok") setFoundNames({ names: result.names, at });
        // The addresses may have changed while it ran.
        startNamesCheck(false);
      },
      () => {
        /* it rejects only when it was stopped */
      },
    );
  }, []);

  // What is shown changes with time alone when a name expires or the names get
  // too old. This timer only draws again; it must never start a check.
  const [namesTick, setNamesTick] = useState(0);
  const namesNow = useMemo(() => {
    const now = Date.now();
    return foundNames && { shown: shownNames(foundNames, now), next: nextChange(foundNames, now) };
  }, [foundNames, namesTick]);
  useEffect(() => {
    if (!namesNow || namesNow.next === null) return;
    const timer = setTimeout(() => setNamesTick((tick) => tick + 1), namesNow.next - Date.now());
    return () => clearTimeout(timer);
  }, [namesNow]);
  const checkOwnNames = useCallback(() => {
    // The timer can be late (the clock moved, the computer slept): draw what is true now.
    setNamesTick((tick) => tick + 1);
    startNamesCheck(true);
  }, [startNamesCheck]);
  const ownNames = namesNow && ownNamesEnabled(settings) ? namesNow.shown : NO_NAMES;

  /** Scan, and show the result. `wantsCheck`: check the chain after it, whatever it brings (Refresh). */
  const doRescan = useCallback(async (wantsCheck = false) => {
    const svc = serviceRef.current;
    if (!svc) return;
    const session = sessionRef.current;
    const seq = ++scanSeqRef.current;
    // Read now, not when the scan ends: a Refresh during the unlock can replace
    // its second scan and end later, and what it finds was there already.
    const startedAt = unlockStageRef.current;
    // An older scan that finishes last must not replace a newer one's result.
    const current = () => session === sessionRef.current && seq === scanSeqRef.current;
    let asker: CheckAsker | null = wantsCheck ? "refresh" : null;
    setScanning(true);
    try {
      const result = await svc.scan();
      if (current()) {
        const rows = applySpv(result.history, snapshotRef.current);
        rowsRef.current = rows;
        scanRef.current = result;
        setScan({ ...result, history: rows });
        setScanFailed(false);
        noteArrivals(result, startedAt);
        startNamesCheck(false);
        // The session's first check, or a row that the last one did not prove.
        if (checkSeqRef.current === 0) asker ??= "first";
        else if (!checkRunningRef.current && rowAsks()) asker ??= "row";
      }
    } catch (e) {
      // The previous scan stays on screen: a failed refresh is not an empty wallet.
      if (current()) {
        setError(`Couldn't refresh: ${friendly(e)}`);
        setScanFailed(true);
      }
    } finally {
      if (current()) setScanning(false);
    }
    if (asker && session === sessionRef.current) void startCheck(asker);
  }, [noteArrivals, rowAsks, startCheck, startNamesCheck]);

  const teardown = useCallback(() => {
    sessionRef.current += 1;
    serviceRef.current?.dispose();
    serviceRef.current = null;
    mnemonicRef.current = null;
    probeDoneRef.current = false;
    seenRef.current = null;
    unlockStageRef.current = "searching";
    setArrivalPending(false);
    checksChainRef.current = false;
    rowsRef.current = [];
    snapshotRef.current = null;
    checkSeqRef.current = 0;
    checkRunningRef.current = false;
    quietSinceRef.current = null;
    checkStartedAtRef.current = -Infinity;
    clearTimeout(heldCheckRef.current?.timer);
    heldCheckRef.current = null;
    leftAboveRef.current = false;
    blocksRef.current = 0;
    setChain(null);
    setProofs(null);
    setScanFailed(false);
    stopNamesCheck();
    namesCheckRef.current = { sent: new Set() };
    setFoundNames(null); // clears its timer too
    scanRef.current = null;
    setScan(null);
    setOnline(false);
    setScanning(false);
  }, [stopNamesCheck]);

  const startRuntime = useCallback(
    async (mnemonic: string, coinType: number, s: Settings) => {
      teardown();
      const session = sessionRef.current;
      const stale = () => session !== sessionRef.current;
      mnemonicRef.current = mnemonic;
      coinTypeRef.current = coinType;
      const svc = buildService(mnemonic, coinType, s);
      serviceRef.current = svc;
      checksChainRef.current = s.network === "mainnet";
      svc.onConnection(setOnline);
      setPhase("ready");
      try {
        await svc.connect();
      } catch (e) {
        // Connection issues are retried by the client; surface once.
        if (!stale()) setError(friendly(e));
      }
      if (stale()) return;
      await doRescan();
      if (stale()) return;

      // One-shot per unlock: re-discover funds on receive addresses beyond the
      // persisted receiveIndex (restored / reinstalled wallet) via a gap-limit
      // scan, so funds on higher addresses are found even across unused gaps.
      if (!probeDoneRef.current) {
        probeDoneRef.current = true;
        try {
          const active = await svc.probeForUsedAddresses(20, 200);
          if (stale()) return;
          // From the settings as they are now (they may have changed during
          // the probe), never shrinking the window, and within the limit.
          const now = settingsRef.current;
          const target = active === null ? null : clampReceiveIndex(active);
          if (target !== null && target > now.receiveIndex) {
            const next = { ...now, receiveIndex: target };
            setSettings(next);
            await saveKey(SETTINGS_KEY, next);
            if (stale()) return;
            svc.expandTo(target);
            unlockStageRef.current = "widened";
            await doRescan();
          }
        } catch {
          // Best-effort — the wallet keeps working with the known chain.
        }
      }
      if (stale()) return;
      // A widened wallet settles with the first applied scan that covers it.
      if (unlockStageRef.current === "searching") unlockStageRef.current = "settled";

      void svc
        .subscribe(() => {
          void doRescan();
        })
        .catch(() => {
          /* live updates are best-effort; Refresh still works */
        });
      if (checksChainRef.current) {
        void svc.watchBlocks(() => {
          if (!stale()) onNewBlock();
        });
      }
    },
    [buildService, doRescan, onNewBlock, teardown],
  );
  // ---- actions ------------------------------------------------------------
  const createWallet = useCallback(
    async (mnemonic: string, password: string, coinType: number) => {
      // NIST SP 800-63B policy: length + blocklist, no composition rules.
      const assessment = assessPassword(password);
      if (!assessment.ok) throw new Error(assessment.message ?? "Password rejected");
      // Fail fast on an invalid phrase before touching storage.
      HDWallet.fromMnemonic(mnemonic, { coinType });
      // Never replace a saved wallet: setup can be reached with one on disk
      // (a failed read at start), and its phrase may be the only backup.
      if (await loadVault()) {
        throw new Error(
          "A wallet is already saved on this computer. Unlock it, or erase it first if you mean to replace it.",
        );
      }
      const blob: VaultBlob = await encryptPayload({ mnemonic, coinType }, password);
      const s = await loadSettings();
      await saveKey(VAULT_KEY, blob);
      await saveKey(SETTINGS_KEY, s);
      await startRuntime(mnemonic, coinType, s);
    },
    [startRuntime],
  );

  /**
   * Decrypt the vault, under the wrong-password wait: while a wait runs the
   * password is not even checked, a wrong one is counted (the count is stored,
   * so restarting the app does not reset it) and the right one clears it.
   * Every password check goes through here: unlock, send, reveal and change.
   */
  const openVault = useCallback(async (password: string) => {
    const wait = await passwordWaitMs();
    if (wait > 0) throw new Error(`Too many wrong passwords. Try again in ${describeWait(wait)}.`);
    const blob = await loadVault();
    if (!blob) throw new Error("No wallet found");
    try {
      const payload = await decryptPayload(blob, password);
      await recordRightPassword();
      return payload;
    } catch (e) {
      if (e instanceof Error && e.message.includes("Incorrect password")) {
        const next = await recordWrongPassword();
        throw new Error(
          next > 0
            ? `Incorrect password. Too many wrong passwords: try again in ${describeWait(next)}.`
            : "Incorrect password",
        );
      }
      throw e;
    }
  }, []);

  const unlock = useCallback(
    async (password: string) => {
      const payload = await openVault(password);
      const s = await loadSettings();
      await startRuntime(payload.mnemonic, payload.coinType, s);
    },
    [openVault, startRuntime],
  );

  const lock = useCallback(() => {
    teardown();
    setPhase("unlock");
  }, [teardown]);

  const erase = useCallback(
    async () => {
      const blob = await loadVault();
      if (!blob) throw new Error("No wallet found");
      // No password check: we're deleting the encrypted vault, not reading it.
      // The caller must confirm the user holds the 12-word recovery phrase.
      teardown();
      await removeKey(VAULT_KEY);
      await recordRightPassword(); // the wait belonged to the erased wallet
      await removeKey(UNSETTLED_KEY);
      const s: Settings = {
        network: "mainnet",
        customEndpoint: "",
        receiveIndex: 0,
        autoLockMinutes: settingsRef.current.autoLockMinutes,
        nameLookups: settingsRef.current.nameLookups,
        // Off stays off. On is forgotten: another wallet has other addresses, so sending them is asked about afresh.
        showMyNames: settingsRef.current.showMyNames === false ? false : null,
        notifyArrivals: settingsRef.current.notifyArrivals,
      };
      await saveKey(SETTINGS_KEY, s);
      setSettings(s);
      setPhase("setup");
    },
    [teardown],
  );

  const updateSettings = useCallback(
    async (patch: Partial<Settings>) => {
      const next = { ...settingsRef.current, ...patch };
      const namesWereOn = ownNamesEnabled(settingsRef.current);
      const namesOn = ownNamesEnabled(next);
      // Now, not at the next render: a switch turned off holds from this moment.
      settingsRef.current = next;
      setSettings(next);
      if (!namesOn) stopNamesCheck();
      await saveKey(SETTINGS_KEY, next);
      // Network / endpoint / receiveIndex changes require a re-sync.
      if (
        mnemonicRef.current &&
        (patch.network !== undefined ||
          patch.customEndpoint !== undefined ||
          patch.receiveIndex !== undefined)
      ) {
        await startRuntime(mnemonicRef.current, coinTypeRef.current, next);
      } else if (namesOn && !namesWereOn) {
        startNamesCheck(true);
      }
    },
    [startRuntime, stopNamesCheck, startNamesCheck],
  );

  const changePassword = useCallback(
    async (oldPassword: string, newPassword: string) => {
      const assessment = assessPassword(newPassword);
      if (!assessment.ok) {
        throw new Error(assessment.message ?? "Password rejected");
      }
      const payload = await openVault(oldPassword);
      const fresh = await encryptPayload(payload, newPassword);
      await saveKey(VAULT_KEY, fresh);
    },
    [openVault],
  );

  const refresh = useCallback(async () => {
    await doRescan(true);
    startNamesCheck(true);
  }, [doRescan, startNamesCheck]);

  const newAddress = useCallback(async () => {
    const svc = serviceRef.current;
    if (!svc) return;
    if (settingsRef.current.receiveIndex >= MAX_RECEIVE_INDEX) {
      setError(`This wallet already uses the most receive addresses it can watch (${MAX_RECEIVE_INDEX}).`);
      return;
    }
    const next = svc.advanceAddress();
    await saveKey(SETTINGS_KEY, { ...settingsRef.current, receiveIndex: next.index });
    setSettings((s) => ({ ...s, receiveIndex: next.index }));
    // Watch the new address too, or a payment to it shows only after a Refresh.
    void svc
      .subscribe(() => {
        void doRescan();
      })
      .catch(() => {
        /* best-effort */
      });
    await doRescan();
  }, [doRescan]);

  /**
   * A payment whose broadcast failed may still have gone out. Nothing new is
   * built until the server says what happened to it. The txid is stored, so a
   * lock, a server switch or a restart does not forget it; while the server
   * cannot say, it stays stored and new payments wait.
   */
  const settleEarlierPayment = useCallback(
    async (svc: WalletService) => {
      const txid = await loadKey<string>(UNSETTLED_KEY);
      if (!txid) return;
      const sent = await svc.paymentKnown(txid);
      await removeKey(UNSETTLED_KEY);
      if (sent) {
        void doRescan();
        throw new Error(
          `Your previous payment went out after all (transaction ${txid}). Check your balance before sending again.`,
        );
      }
    },
    [doRescan],
  );

  const prepareSend = useCallback(
    async (to: string, amount: bigint) => {
      const svc = serviceRef.current;
      if (!svc || !scan) throw new Error("Wallet is locked");
      await settleEarlierPayment(svc);
      return svc.buildPayment(scan.utxos, to, amount);
    },
    [scan, settleEarlierPayment],
  );

  const prepareTransfer = useCallback(
    async (token: TokenHolding, to: string) => {
      const svc = serviceRef.current;
      if (!svc || !scan) throw new Error("Wallet is locked");
      await settleEarlierPayment(svc);
      return svc.buildTokenTransfer(scan.utxos, token, to);
    },
    [scan, settleEarlierPayment],
  );

  const broadcastPayment = useCallback(
    async (plan: PaymentPlan | TokenTransferPlan, password: string) => {
      try {
        await openVault(password);
      } catch (e) {
        throw new NotSentError(e instanceof Error ? e.message : String(e));
      }
      // Read after the check: the wallet may have locked while it ran.
      const svc = serviceRef.current;
      if (!svc) throw new NotSentError("Wallet is locked");
      // The wallet's own payment is never an arrival, whatever order the
      // server lists it in.
      const seen = seenRef.current;
      if (seen) seenRef.current = { ...seen, ids: new Set([...seen.ids, plan.txid]) };
      let txid: string;
      try {
        txid = await svc.broadcastPayment(plan);
      } catch (e) {
        await saveKey(UNSETTLED_KEY, plan.txid);
        throw e;
      }
      void doRescan();
      return { txid, fee: plan.fee };
    },
    [openVault, doRescan],
  );

  const revealMnemonic = useCallback(
    async (password: string) => (await openVault(password)).mnemonic,
    [openVault],
  );
  // ---- auto-lock ------------------------------------------------------------
  useEffect(() => {
    if (phase !== "ready" || settings.autoLockMinutes <= 0) return;
    const mark = () => {
      lastActivityRef.current = Date.now();
    };
    // Unlocking is activity: without this, a wallet that sat locked longer
    // than the timeout locked again on the first check unless the mouse moved.
    mark();
    const events: (keyof WindowEventMap)[] = ["mousemove", "mousedown", "keydown", "touchstart"];
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    const iv = setInterval(() => {
      const idleMs = Date.now() - lastActivityRef.current;
      if (idleMs > settings.autoLockMinutes * 60_000) lock();
    }, 30_000);
    return () => {
      events.forEach((e) => window.removeEventListener(e, mark));
      clearInterval(iv);
    };
  }, [phase, settings.autoLockMinutes, lock]);

  // ---- lock with the computer -----------------------------------------------
  // Rust sends this when the computer goes to sleep, its screen is locked or
  // another user is switched to (lock_signal.rs). It applies whatever the
  // auto-lock setting: "Never" is about inactivity.
  useEffect(() => {
    const listening = listen("lock-wallet", () => {
      // Only an open wallet: on Setup, lock() would ask for the password of a
      // wallet that does not exist.
      if (mnemonicRef.current) lock();
    });
    return () => void listening.then((stop) => stop());
  }, [lock]);

  const line = useMemo(
    () =>
      settings.network === "mainnet"
        ? lineState({
            spv: chain,
            spvProofs: proofs,
            tipDrift: null,
            maxTipDrift: MAX_TIP_DRIFT,
            refreshError: scanFailed ? "the last refresh failed" : "",
            reloadMissed: false,
            historyMissing: false,
          })
        : null,
    [settings.network, chain, proofs, scanFailed],
  );

  const api = useMemo<AppApi>(
    () => ({
      phase,
      settings,
      scan,
      scanning,
      online,
      error,
      clearError,
      // Address, path and index only: the SDK's key object also carries the WIF.
      currentAddress: serviceRef.current
        ? (({ address, path, index }) => ({ address, path, index }))(serviceRef.current.currentAddress)
        : null,
      addresses:
        serviceRef.current?.addresses.map(({ index, path, address, change }) => ({
          index,
          path,
          address,
          change,
        })) ?? null,
      ownNames,
      checkOwnNames,
      createWallet,
      unlock,
      lock,
      erase,
      updateSettings,
      changePassword,
      refresh,
      newAddress,
      maxSendable: scan && serviceRef.current ? serviceRef.current.maxSendable(scan.utxos) : 0n,
      prepareSend,
      prepareTransfer,
      broadcastPayment,
      revealMnemonic,
      passwordWaitMs,
      arrivalPending,
      arrivalShown,
      chain,
      proofs,
      line,
    }),
    [
      phase,
      settings,
      scan,
      scanning,
      online,
      error,
      clearError,
      ownNames,
      checkOwnNames,
      createWallet,
      unlock,
      lock,
      erase,
      updateSettings,
      changePassword,
      refresh,
      newAddress,
      prepareSend,
      prepareTransfer,
      broadcastPayment,
      revealMnemonic,
      arrivalPending,
      arrivalShown,
      chain,
      proofs,
      line,
    ],
  );

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

/** Map SDK / transport errors to short, human-readable messages. */
export function friendly(e: unknown): string {
  if (e instanceof Error) {
    const m = e.message;
    if (m.includes("min relay fee")) return "Transaction rejected: fee below the network minimum.";
    if (m.includes("Not enough money") || m.toLowerCase().includes("insufficient"))
      return "Not enough confirmed RXD to cover amount + fee.";
    // Keep any wait that follows ("…: try again in 30 seconds").
    if (m.startsWith("Incorrect password")) return m;
    if (m.includes("WebSocket") || m.includes("fetch failed") || m.includes("connect"))
      return `Network error: ${m}`;
    if (m.length <= 160) return m;
    return m.slice(0, 160) + "…";
  }
  return String(e);
}
