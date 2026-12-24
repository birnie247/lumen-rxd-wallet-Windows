/**
 * Glyph tokens (FT / NFT) discovered from this wallet's token indexes, with a
 * transfer flow that shows the signed transaction for review, and asks for the
 * wallet password, before it is broadcast. Token-bearing UTXOs are never used
 * as RXD funding (ref-safe selection) so viewing/transferring here can't burn
 * anything.
 */
import { useEffect, useState } from "react";
import { useApp, friendly, EarlierPaymentSentError, NotSentError } from "../state/AppContext";
import type { TokenHolding, TokenTransferPlan } from "../lib/walletService";
import { fmtRxd, fmtUnits, shortHash } from "../lib/format";
import {
  Button,
  CheckIcon,
  CopyButton,
  EmptyState,
  ErrorNote,
  ExternalIcon,
  Modal,
  SendIcon,
} from "../components/ui";
import { PasswordConfirm } from "../components/PasswordConfirm";
import { RECIPIENT_CHANGED, RecipientField, useRecipient } from "../components/RecipientField";
import { openExternal, explorerTxUrl } from "../lib/explorer";

export function TokensView() {
  const { scan } = useApp();
  const [transferring, setTransferring] = useState<TokenHolding | null>(null);
  // A card opens the dialog; under an open dialog it does nothing. The dialog keeps
  // the cards out of reach, and this does not rely on that: a review that took
  // another card's token would show that token beside a transfer signed for the first.
  const startTransfer = (token: TokenHolding) => setTransferring((open) => open ?? token);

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
              <TokenCard key={`${t.txid}:${t.vout}`} token={t} onTransfer={() => startTransfer(t)} />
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
  const { scan, settings, prepareTransfer, broadcastPayment, forgetEarlierPayment } = useApp();
  const [linkAmountDropped, setLinkAmountDropped] = useState(false);
  const [busy, setBusy] = useState(false);
  const recipient = useRecipient({
    network: settings.network,
    lookupsEnabled: settings.nameLookups,
    disabled: busy,
    onLinkAmount: () => setLinkAmountDropped(true),
  });
  const [plan, setPlan] = useState<TokenTransferPlan | null>(null);
  // The name `plan` pays, if any.
  const [planName, setPlanName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The earlier payment that `error` has just said went out.
  const [toldSent, setToldSent] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  // Runs once that message is on screen: only then may the wallet forget the
  // payment. If it cannot, it stays on record and the next review says so again.
  useEffect(() => {
    if (!toldSent) return;
    setToldSent(null);
    void forgetEarlierPayment(toldSent).catch(() => undefined);
  }, [toldSent, forgetEarlierPayment]);

  const editRecipient = (text: string) => {
    setError(null);
    setLinkAmountDropped(false);
    recipient.setText(text);
  };

  const review = async () => {
    if (!recipient.address) return;
    setBusy(true);
    setError(null);
    try {
      if (!(await recipient.confirmUnchanged())) {
        setError(RECIPIENT_CHANGED);
        return;
      }
      setPlan(await prepareTransfer(token, recipient.address));
      setPlanName(recipient.payingName);
    } catch (e) {
      setError(friendly(e));
      if (e instanceof EarlierPaymentSentError) setToldSent(e.txid);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (password: string) => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      setDone((await broadcastPayment(plan, password)).txid);
    } catch (e) {
      if (e instanceof NotSentError) throw e; // shown on the review, which stays open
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
      <Modal title={`Confirm ${plan.token.kind.toUpperCase()} transfer`} onClose={() => setPlan(null)} busy={busy}>
        <dl className="space-y-2.5 text-[13.5px]">
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">Token</dt>
            <dd className="text-right font-semibold">{tokenLabel(plan.token)}</dd>
          </div>
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">To</dt>
            <dd className="break-all text-right font-mono text-[12px]">{plan.to}</dd>
          </div>
          {planName && (
            <div className="flex items-start justify-between gap-4">
              <dt className="shrink-0 text-muted">Name</dt>
              <dd className="text-right">{planName}</dd>
            </div>
          )}
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">Token ref</dt>
            <dd className="break-all text-right font-mono text-[12px]">{plan.token.refDisplay}</dd>
          </div>
          <div className="flex items-start justify-between gap-4">
            <dt className="shrink-0 text-muted">Network fee</dt>
            <dd className="text-right">{`${fmtRxd(plan.fee)} RXD`}</dd>
          </div>
        </dl>
        <PasswordConfirm
          action="Confirm transfer"
          busy={busy}
          onBack={() => setPlan(null)}
          onConfirm={confirm}
        />
        <p className="mt-3 text-[11px] leading-relaxed text-faint">
          Token transfers are irreversible. Double-check the recipient before confirming.
        </p>
      </Modal>
    );
  }

  return (
    <Modal title={`Transfer ${token.kind.toUpperCase()}`} onClose={onClose} busy={busy}>
      <RecipientField control={{ ...recipient, setText: editRecipient }} disabled={busy} />
      {linkAmountDropped && (
        <p className="mt-2 text-[12px] text-muted">The amount in that link is in RXD and was not used.</p>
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
        <Button onClick={() => void review()} disabled={!recipient.address || fundingTotal === 0n} busy={busy}>
          Review
        </Button>
      </div>
    </Modal>
  );
}
