/**
 * Glyph tokens (FT / NFT) discovered from this wallet's token indexes, with a
 * transfer flow that shows the signed transaction for review before it is
 * broadcast. Token-bearing UTXOs are never used as RXD funding (ref-safe
 * selection) so viewing/transferring here can't burn anything.
 */
import { useRef, useState } from "react";
import { useApp, friendly } from "../state/AppContext";
import { lookupWave } from "../lib/wave";
import type { TokenHolding, TokenTransferPlan } from "../lib/walletService";
import { checkAddress } from "../lib/address";
import { fmtRxd, fmtUnits, shortHash } from "../lib/format";
import {
  Button,
  CheckIcon,
  CopyButton,
  EmptyState,
  ErrorNote,
  ExternalIcon,
  Field,
  inputCls,
  Modal,
  SendIcon,
  Spinner,
} from "../components/ui";
import { openExternal, explorerTxUrl } from "../lib/explorer";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{26,60}$/;

export function TokensView() {
  const { scan } = useApp();
  const [transferring, setTransferring] = useState<TokenHolding | null>(null);

  if (!scan) return null;

  return (
    <>
      {scan.tokens.length === 0 ? (
        <EmptyState
          title="No Glyph tokens found"
          body="FT and NFT token outputs owned by this wallet are discovered automatically from its addresses."
        />
      ) : (
        <div className="space-y-3">
          <p className="text-[12.5px] text-muted">
            Token-bearing UTXOs are protected: they can never be spent as plain RXD
            funding, and transfers move the token without consuming its value.
          </p>
          <ul className="space-y-3">
            {scan.tokens.map((t) => (
              <TokenCard key={`${t.txid}:${t.vout}`} token={t} onTransfer={() => setTransferring(t)} />
            ))}
          </ul>
        </div>
      )}
      {/* Rendered apart from the list: sending the last token empties the list,
          and the confirmation must stay up. */}
      {transferring && (
        <TransferModal token={transferring} onClose={() => setTransferring(null)} />
      )}
    </>
  );
}

function tokenLabel(token: TokenHolding): string {
  return token.kind === "ft" ? `${fmtUnits(token.value)} units` : "Unique item";
}

function TokenCard({ token, onTransfer }: { token: TokenHolding; onTransfer: () => void }) {
  const { settings } = useApp();
  const isFt = token.kind === "ft";
  return (
    <li className="flex items-center gap-4 rounded-xl border border-line bg-card p-4">
      <span
        className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[11px] font-bold ${
          isFt ? "bg-accent/15 text-accent" : "bg-[#a78bfa]/15 text-[#a78bfa]"
        }`}
      >
        {isFt ? "FT" : "NFT"}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[14px] font-semibold">{tokenLabel(token)}</span>
          {!token.mintedConfirmed && (
            <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10.5px] font-semibold text-accent">
              unconfirmed
            </span>
          )}
        </div>
        <div className="mt-1 flex items-center gap-2 text-[12px] text-faint">
          <span className="font-mono">
            ref {shortHash(token.refDisplay.replace(/:.*$/, ""), 10, 6)}:{token.refDisplay.split(":")[1] ?? ""}
          </span>
          <CopyButton text={token.refDisplay} />
          <button
            className="flex items-center gap-1 text-muted hover:text-text"
            title="View the transaction that holds this token"
            onClick={() => void openExternal(explorerTxUrl(settings.network, token.txid))}
          >
            <ExternalIcon />
            token tx
          </button>
        </div>
      </div>
      <Button variant="ghost" className="shrink-0 px-3 py-1.5 text-[13px]" onClick={onTransfer}>
        <SendIcon size={14} />
        Transfer
      </Button>
    </li>
  );
}

function TransferModal({ token, onClose }: { token: TokenHolding; onClose: () => void }) {
  const { scan, settings, prepareTransfer, broadcastPayment } = useApp();
  const [recipient, setRecipient] = useState("");
  const [resolved, setResolved] = useState<{ name: string; address: string } | null>(null);
  const [plan, setPlan] = useState<TokenTransferPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // What the recipient field holds now: a WAVE answer for an older entry is dropped.
  const recipientNow = useRef(recipient);
  recipientNow.current = recipient;

  const trimmed = recipient.trim();
  const looksLikeAddress = BASE58.test(trimmed);
  const candidate = trimmed ? (looksLikeAddress ? trimmed : resolved?.address ?? null) : null;
  // A WAVE name can point at any address, so its target is checked too.
  const addressCheck = candidate ? checkAddress(candidate, settings.network) : null;
  const destination = addressCheck?.ok ? candidate : null;
  const addressError =
    addressCheck && !addressCheck.ok
      ? looksLikeAddress
        ? addressCheck.error
        : `That WAVE name points to an address this wallet cannot pay. ${addressCheck.error}`
      : null;

  const resolve = async () => {
    const name = trimmed;
    setBusy(true);
    setError(null);
    try {
      const address = await lookupWave(name);
      if (recipientNow.current.trim() !== name) return; // the field changed meanwhile
      if (address) setResolved({ name, address });
      else {
        setResolved(null);
        setError(`“${name}” is not a registered WAVE name`);
      }
    } catch (e) {
      if (recipientNow.current.trim() === name) setError(friendly(e));
    } finally {
      setBusy(false);
    }
  };

  const review = async () => {
    if (!destination) return;
    setBusy(true);
    setError(null);
    try {
      setPlan(await prepareTransfer(token, destination));
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      setDone((await broadcastPayment(plan)).txid);
    } catch (e) {
      setError(
        `Broadcast failed: ${friendly(e)}. The transfer may still have reached the network, so the wallet checks for it before you can send again.`,
      );
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };

  const fundingTotal = (scan?.utxos ?? [])
    .filter((u) => !u.refs?.length)
    .reduce((a, u) => a + u.value, 0n);

  if (done) {
    return (
      <Modal title="Token transfer broadcast" onClose={onClose}>
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-good/15 text-good">
            <CheckIcon size={20} />
          </span>
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold">Transfer broadcast</div>
            <div className="break-all font-mono text-[11.5px] text-muted">{done}</div>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => void openExternal(explorerTxUrl(settings.network, done))}>
            <ExternalIcon />
            Explorer
          </Button>
          <Button onClick={onClose}>Done</Button>
        </div>
      </Modal>
    );
  }

  if (plan) {
    return (
      <Modal title={`Confirm ${token.kind.toUpperCase()} transfer`} onClose={() => setPlan(null)} busy={busy}>
        <dl className="space-y-2.5 text-[13.5px]">
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">Token</dt>
            <dd className="text-right font-semibold">{tokenLabel(token)}</dd>
          </div>
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">To</dt>
            <dd className="break-all text-right font-mono text-[12px]">{plan.to}</dd>
          </div>
          {resolved && (
            <div className="flex items-start justify-between gap-4">
              <dt className="shrink-0 text-muted">WAVE name</dt>
              <dd className="text-right">{resolved.name}</dd>
            </div>
          )}
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">Token ref</dt>
            <dd className="break-all text-right font-mono text-[12px]">{token.refDisplay}</dd>
          </div>
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">Network fee</dt>
            <dd className="text-right">{`${fmtRxd(plan.fee)} RXD`}</dd>
          </div>
        </dl>
        {error && (
          <div className="mt-3">
            <ErrorNote text={error} onDismiss={() => setError(null)} />
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setPlan(null)} disabled={busy}>
            Back
          </Button>
          <Button onClick={() => void confirm()} busy={busy}>
            <SendIcon size={15} />
            Confirm transfer
          </Button>
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-faint">
          Token transfers are irreversible. Double-check the recipient before confirming.
        </p>
      </Modal>
    );
  }

  return (
    <Modal title={`Transfer ${token.kind.toUpperCase()}`} onClose={onClose} busy={busy}>
      <Field label="Recipient" hint="RXD address or WAVE name">
        <div className="flex gap-2">
          <input
            className={inputCls}
            placeholder="1… or a WAVE name"
            value={recipient}
            onChange={(e) => {
              setRecipient(e.target.value);
              setResolved(null);
              setError(null);
            }}
          />
          {!looksLikeAddress && trimmed && (
            <Button variant="subtle" className="shrink-0 px-3" onClick={resolve} busy={busy} title="Resolve WAVE name">
              {busy ? <Spinner /> : "WAVE"}
            </Button>
          )}
        </div>
        {resolved && (
          <div className="mt-1.5 break-all font-mono text-[11.5px] text-good">→ {resolved.address}</div>
        )}
      </Field>
      {addressError && (
        <div className="mt-3">
          <ErrorNote text={addressError} />
        </div>
      )}
      {fundingTotal === 0n && (
        <div className="mt-3">
          <ErrorNote text="No spendable RXD available to pay the transfer fee." />
        </div>
      )}
      {error && (
        <div className="mt-3">
          <ErrorNote text={error} onDismiss={() => setError(null)} />
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button onClick={() => void review()} disabled={!destination || fundingTotal === 0n} busy={busy}>
          Review
        </Button>
      </div>
    </Modal>
  );
}
