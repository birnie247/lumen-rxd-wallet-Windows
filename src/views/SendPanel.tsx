/**
 * Send RXD: recipient (address or .rxd name), amount, then a review of the
 * signed transaction (its exact fee and change) and the wallet password before
 * it is broadcast.
 */
import { useEffect, useMemo, useState } from "react";
import { rxdToPhotons, photonsToRxd } from "@radiant-core/sdk";
import { useApp, friendly, EarlierPaymentSentError, NotSentError } from "../state/AppContext";
import type { PaymentPlan } from "../lib/walletService";
import { fmtRxd } from "../lib/format";
import {
  Button,
  ErrorNote,
  ExternalIcon,
  Field,
  inputCls,
  Modal,
  SendIcon,
  CheckIcon,
} from "../components/ui";
import { PasswordConfirm } from "../components/PasswordConfirm";
import { RECIPIENT_CHANGED, RecipientField, useRecipient } from "../components/RecipientField";
import { openExternal, explorerTxUrl } from "../lib/explorer";

/** An amount as plain RXD text for the Amount field: "1.5", "10". */
const amountText = (photons: bigint) => photonsToRxd(photons).replace(/\.?0+$/, "");

export function SendPanel() {
  const { scan, settings, maxSendable, prepareSend, broadcastPayment, forgetEarlierPayment } = useApp();
  const [amount, setAmount] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [sending, setSending] = useState(false);
  // The review must open for what the form shows, so the form holds still until it does.
  const locked = preparing || sending;
  const recipient = useRecipient({
    network: settings.network,
    lookupsEnabled: settings.nameLookups,
    disabled: locked,
    onLinkAmount: (photons) => setAmount(amountText(photons)),
  });
  const [plan, setPlan] = useState<PaymentPlan | null>(null);
  // The name `plan` pays, if any, kept with the plan. The open review keeps the field
  // behind it out of reach, and the name it shows does not rely on that.
  const [planName, setPlanName] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  // The earlier payment that `sendError` has just said went out.
  const [toldSent, setToldSent] = useState<string | null>(null);
  const [result, setResult] = useState<{ txid: string; fee: bigint } | null>(null);

  // Runs once that message is on screen: only then may the wallet forget the
  // payment. If it cannot, it stays on record and the next review says so again.
  useEffect(() => {
    if (!toldSent) return;
    setToldSent(null);
    void forgetEarlierPayment(toldSent).catch(() => undefined);
  }, [toldSent, forgetEarlierPayment]);

  const fundingTotal = useMemo(() => {
    let t = 0n;
    for (const u of scan?.utxos ?? []) if (!u.refs?.length) t += u.value;
    return t;
  }, [scan]);

  const parsedAmount = useMemo(() => {
    try {
      if (!amount.trim()) return null;
      const p = rxdToPhotons(amount.trim());
      return p > 0n ? p : null;
    } catch {
      return null;
    }
  }, [amount]);

  if (result) {
    return (
      <div className="rounded-2xl border border-good/30 bg-good/5 p-6">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-good/15 text-good">
            <CheckIcon size={20} />
          </span>
          <div>
            <div className="font-semibold">Transaction broadcast</div>
            <div className="text-[12.5px] text-muted">
              Fee paid: {fmtRxd(result.fee)} RXD · awaiting first confirmation
            </div>
          </div>
        </div>
        <div className="mt-4 flex items-center gap-2">
          <span className="break-all font-mono text-[12px] text-muted">{result.txid}</span>
          <Button
            variant="ghost"
            className="px-3 py-1.5 text-[12.5px]"
            onClick={() => void openExternal(explorerTxUrl(settings.network, result.txid))}
          >
            <ExternalIcon />
            View in explorer
          </Button>
          <Button
            variant="subtle"
            className="ml-auto px-3 py-1.5 text-[12.5px]"
            onClick={() => {
              setResult(null);
              recipient.setText("");
              setAmount("");
            }}
          >
            Send another
          </Button>
        </div>
      </div>
    );
  }

  const editRecipient = (text: string) => {
    setSendError((shown) => (shown === RECIPIENT_CHANGED ? null : shown));
    recipient.setText(text);
  };

  const review = async () => {
    if (!recipient.address || !parsedAmount) return;
    setPreparing(true);
    setSendError(null);
    try {
      if (!(await recipient.confirmUnchanged())) {
        setSendError(RECIPIENT_CHANGED);
        return;
      }
      setPlan(await prepareSend(recipient.address, parsedAmount));
      setPlanName(recipient.payingName);
    } catch (e) {
      setSendError(friendly(e));
      if (e instanceof EarlierPaymentSentError) setToldSent(e.txid);
    } finally {
      setPreparing(false);
    }
  };

  const doSend = async (password: string) => {
    if (!plan) return;
    setSending(true);
    setSendError(null);
    try {
      setResult(await broadcastPayment(plan, password));
    } catch (e) {
      if (e instanceof NotSentError) throw e; // shown on the review, which stays open
      setSendError(
        `Broadcast failed: ${friendly(e)}. The payment may still have reached the network, so the wallet checks for it before you can send again.`,
      );
    } finally {
      setSending(false);
    }
    setPlan(null);
  };

  return (
    <div className="rounded-2xl border border-line bg-card p-5">
      <div className="mb-4 flex items-center gap-2">
        <SendIcon size={16} className="text-accent" />
        <span className="text-[14px] font-semibold">Send RXD</span>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <RecipientField control={{ ...recipient, setText: editRecipient }} disabled={locked} />
        <Field
          label="Amount"
          hint={`${fundingTotal > 0n ? fmtRxd(fundingTotal) : "0"} RXD available`}
        >
          <div className="flex gap-2">
            <input
              className={inputCls}
              placeholder="0.00"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              disabled={locked}
            />
            <Button
              variant="subtle"
              className="shrink-0 px-3"
              onClick={() =>
                maxSendable > 0n &&
                setAmount(amountText(maxSendable))
              }
              disabled={maxSendable === 0n || locked}
              title="Send everything, minus the network fee"
            >
              Max
            </Button>
          </div>
        </Field>
      </div>

      <div className="mt-3 flex items-center justify-between text-[12px] text-faint">
        <span>The exact network fee is shown before you confirm.</span>
        {/* Off while a review is open, which it stays until its payment has been sent.
            The open review keeps this button out of reach, and this does not rely on that. */}
        <button
          className="text-accent hover:brightness-110 disabled:opacity-40"
          onClick={() => void review()}
          disabled={
            !recipient.address || !parsedAmount || parsedAmount > fundingTotal || preparing || plan !== null
          }
        >
          {preparing ? "Preparing…" : "Review & send →"}
        </button>
      </div>

      {sendError && (
        <div className="mt-3">
          <ErrorNote text={sendError} onDismiss={() => setSendError(null)} />
        </div>
      )}
      {parsedAmount !== null && parsedAmount > fundingTotal && (
        <div className="mt-3">
          <ErrorNote text="Not enough confirmed RXD to cover this amount plus the fee." />
        </div>
      )}

      {plan && (
        <ConfirmSend
          plan={plan}
          name={planName}
          busy={sending}
          onBack={() => setPlan(null)}
          onConfirm={doSend}
        />
      )}
    </div>
  );
}

function ConfirmSend({
  plan,
  name,
  busy,
  onBack,
  onConfirm,
}: {
  plan: PaymentPlan;
  name: string | null;
  busy: boolean;
  onBack: () => void;
  onConfirm: (password: string) => Promise<void>;
}) {
  const toOwnAddress = plan.outputs[0]?.own ?? false;
  return (
    <Modal title="Confirm transaction" onClose={onBack} busy={busy}>
      <dl className="space-y-2.5 text-[13.5px]">
        <Row k="To" v={<span className="break-all font-mono text-[12px]">{plan.to}</span>} />
        {name && <Row k="Name" v={name} />}
        <Row k="Amount" v={<span className="font-semibold">{fmtRxd(plan.amount)} RXD</span>} />
        <Row k="Network fee" v={`${fmtRxd(plan.fee)} RXD`} />
        {plan.change > 0n && (
          <Row k="Change" v={`${fmtRxd(plan.change)} RXD back to your receive address`} />
        )}
        <Row
          k="Total"
          v={<span className="font-semibold">{fmtRxd(plan.amount + plan.fee)} RXD</span>}
        />
      </dl>
      {toOwnAddress && (
        <p className="mt-4 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[12.5px] text-warn">
          This is one of your own addresses. The RXD stays in this wallet, minus the network fee.
        </p>
      )}
      <PasswordConfirm action="Broadcast" busy={busy} onBack={onBack} onConfirm={onConfirm} />
      <p className="mt-3 text-[11px] leading-relaxed text-faint">
        Blockchain transactions are irreversible. Double-check the recipient before broadcasting.
      </p>
    </Modal>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="shrink-0 text-muted">{k}</dt>
      <dd className="text-right">{v}</dd>
    </div>
  );
}
