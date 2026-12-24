/** What the chain check found, on screen: the line in the balance card, the notice, the details. */
import { useState } from "react";
import { useApp } from "../state/AppContext";
import { lineWords } from "../lib/lineState";
import { resolveEndpoint } from "../lib/servers";
import { CHECKPOINT, describeProofs, proofCandidates, type ChainResult } from "../lib/spv";
import type { HistoryItem } from "../lib/walletService";
import { AlertIcon, Button, Modal, ShieldIcon } from "../components/ui";

const NOT_CHECKED = "Not checked on testnet";
const linkCls = "text-accent hover:brightness-110";

/**
 * Whether a check passes this payment over because it could not be read in
 * full: confirmed at or above the pinned block, and not bound. A server can make
 * a payment so by withholding a transaction it came from, so such a row is
 * marked "not checked" and counted, apart from the rows that were checked.
 */
export function passedOver(row: HistoryItem): boolean {
  return row.height >= CHECKPOINT.height && !row.bound;
}

/**
 * The payments the wallet could read in full that have no result and that the
 * server lists above the tip of a chain that passed: the chain it handed over
 * does not reach their block, so no proof could be asked. A server could keep a
 * payment there for as long as it likes, so such a row is marked "not checked"
 * and counted as well. Every such row, not only the newest eight a proof is
 * asked for: a row whose block has no header yet has no date either, and is
 * sorted last, behind them.
 */
export function aboveTip(history: HistoryItem[], chain: ChainResult | null): HistoryItem[] {
  if (!chain?.ok) return [];
  return history.filter((row) => row.bound && row.verified === undefined && row.height > chain.tip);
}

/** What the chain check found, in one sentence; null before a check has finished. */
export function chainSentence({
  chain,
  proofs,
  history,
}: {
  chain: ChainResult | null;
  proofs: { checked: number; proven: number } | null;
  history: HistoryItem[];
}): string | null {
  if (!chain) return null;
  if (!chain.ok) {
    return `Could not verify the chain: ${chain.reason}. Nothing here is proven: your balance and history are what the server reports.`;
  }
  const confirmed = history.filter((h) => h.height > 0).length;
  const count = describeProofs(proofs, confirmed);
  const block = chain.tip.toLocaleString("en-US");
  const unread = history.filter(passedOver).length;
  const unchecked =
    unread === 0
      ? ""
      : unread === 1
        ? " 1 confirmed payment could not be read in full and was not checked."
        : ` ${unread} confirmed payments could not be read in full and were not checked.`;
  const above = aboveTip(history, chain).length;
  const unreached =
    above === 0
      ? ""
      : above === 1
        ? " 1 confirmed payment is listed in a block the checked chain does not reach yet and was not checked."
        : ` ${above} confirmed payments are listed in blocks the checked chain does not reach yet and were not checked.`;
  const balance = "Your balance is what the server reports; it is not proven.";
  // Under "Not verified": what failed comes first, not what passed.
  if (proofs && proofs.proven < proofs.checked) {
    return `${count}. The chain itself is verified to block ${block}.${unchecked}${unreached} ${balance}`;
  }
  // "Not proven yet" alone would sound as if a check were still to come. It is for
  // a payment that confirmed since the last one, but not for those too old to check.
  const none =
    proofs?.checked === 0 && confirmed > 0 && proofCandidates(history).length === 0
      ? " None of your confirmed payments could be checked on this computer."
      : "";
  return `Chain verified to block ${block} — ${count}.${none}${unchecked}${unreached} ${balance}`;
}

/** The line in the balance card. Its "Details" opens the dialog. */
export function ChainLine() {
  const { line } = useApp();
  const [open, setOpen] = useState(false);
  if (!line) return <div className="mt-2 text-[12.5px] text-faint">{NOT_CHECKED}</div>;

  const Icon = line.kind === "off" ? AlertIcon : ShieldIcon;
  const colour = { verified: "text-good", checking: "text-muted", off: "text-warn" }[line.kind];
  return (
    <>
      <div className="mt-2 flex items-center gap-1.5 text-[12.5px]">
        <Icon size={15} className={`shrink-0 ${colour}`} />
        <span className={colour}>{lineWords(line)}</span>
        <button type="button" className={`ml-1.5 ${linkCls}`} onClick={() => setOpen(true)}>
          Details
        </button>
      </div>
      {open && <ChainDetails onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * The notice for a check that failed: on the page, never behind a click.
 * Nothing otherwise. Its "See details" opens the dialog. It sits between the
 * header and the scrolling area of the main layout, and keeps its own distance
 * from both sides.
 */
export function ChainNotice({ onChangeServer }: { onChangeServer: () => void }) {
  const { chain, proofs, line, scan } = useApp();
  const [open, setOpen] = useState(false);
  if (!line) return null;

  return (
    <>
      {line.kind === "off" && line.cause === "unverified" && (
        <div
          role="alert"
          className="mx-6 mt-6 flex shrink-0 items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[13px]"
        >
          <AlertIcon className="mt-0.5 shrink-0 text-warn" />
          <div className="min-w-0 flex-1">
            <strong className="font-semibold text-warn">{lineWords(line)}</strong>
            <div className="mt-0.5 break-words">
              {chainSentence({ chain, proofs, history: scan?.history ?? [] })}
            </div>
            <div className="mt-1.5 flex gap-4">
              <button type="button" className={linkCls} onClick={() => setOpen(true)}>
                See details
              </button>
              <button type="button" className={linkCls} onClick={onChangeServer}>
                Change server
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Outside the notice: a Refresh in the dialog can end the notice, and must not close the dialog. */}
      {open && <ChainDetails onClose={() => setOpen(false)} />}
    </>
  );
}

/** The dialog behind "Details" and "See details". */
export function ChainDetails({ onClose }: { onClose: () => void }) {
  const { chain, proofs, line, scan, scanning, settings, refresh } = useApp();
  // A chain that passed before any scan has worked: the sentence would speak of a history nobody has seen.
  const sentence = !scan && chain?.ok ? null : chainSentence({ chain, proofs, history: scan?.history ?? [] });

  const rows = [
    ["Network", "Radiant mainnet"],
    ["Connected to", resolveEndpoint(settings).replace("wss://", "")],
    // Only a tip that was checked.
    ["Chain tip", !chain ? "Not checked yet" : chain.ok ? chain.tip.toLocaleString("en-US") : "Not verified"],
  ];
  if (scan) {
    const outputs = scan.utxos.filter((u) => !u.refs?.length).length;
    const used = Object.values(scan.perAddress).filter((a) => a.txCount > 0).length;
    rows.push([
      "UTXOs",
      `${outputs} spendable output${outputs === 1 ? "" : "s"}, ${used} address${used === 1 ? "" : "es"}`,
    ]);
  }

  return (
    <Modal title={line ? lineWords(line) : NOT_CHECKED} onClose={onClose}>
      <div className="space-y-3 text-[13px] text-muted">
        {sentence && <p className="break-words">{sentence}</p>}
        <p>Tokens are not proven: the Tokens tab shows what the server reports.</p>
        <p>
          A payment only a block or two deep is proven weakly: one forged block is far cheaper than many. For a large payment, wait for more blocks.
        </p>
      </div>
      <dl className="mt-4 divide-y divide-line rounded-lg border border-line text-[13px]">
        {rows.map(([name, value]) => (
          <div key={name} className="flex justify-between gap-4 px-3 py-2">
            <dt className="shrink-0 text-muted">{name}</dt>
            <dd className="min-w-0 break-all text-right">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" busy={scanning} onClick={() => void refresh()}>
          Refresh
        </Button>
        <Button onClick={onClose}>Close</Button>
      </div>
    </Modal>
  );
}
