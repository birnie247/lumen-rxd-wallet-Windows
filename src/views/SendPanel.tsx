/**
 * Send RXD: recipient (address or WAVE name), amount, then a review of the
 * signed transaction (its exact fee and change) and the wallet password before
 * it is broadcast.
 */
import { useMemo, useRef, useState } from "react";
import { rxdToPhotons, photonsToRxd } from "@radiant-core/sdk";
import { useApp, friendly, NotSentError } from "../state/AppContext";
import type { PaymentPlan } from "../lib/walletService";
import { checkAddress } from "../lib/address";
import { lookupWave } from "../lib/wave";
import { fmtRxd, truncateMiddle } from "../lib/format";
import {
  Button,
  ErrorNote,
  ExternalIcon,
  Field,
  inputCls,
  Modal,
  SendIcon,
  Spinner,
  CheckIcon,
} from "../components/ui";
import { PasswordConfirm } from "../components/PasswordConfirm";
import { openExternal, explorerTxUrl } from "../lib/explorer";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{26,60}$/;

export function SendPanel() {
  const { scan, settings, maxSendable, prepareSend, broadcastPayment } = useApp();
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const [waveBusy, setWaveBusy] = useState(false);
  const [waveError, setWaveError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<{ name: string; address: string } | null>(null);
  const [plan, setPlan] = useState<PaymentPlan | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [result, setResult] = useState<{ txid: string; fee: bigint } | null>(null);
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
              setRecipient("");
              setAmount("");
              setResolved(null);
            }}
          >
            Send another
          </Button>
        </div>
      </div>
    );
  }

  const doResolve = async () => {
    const name = trimmed;
    setWaveBusy(true);
    setWaveError(null);
    try {
      const address = await lookupWave(name);
      if (recipientNow.current.trim() !== name) return; // the field changed meanwhile
      if (address) {
        setResolved({ name, address });
      } else {
        setResolved(null);
        setWaveError(`“${truncateMiddle(name, 24, 12)}” is not a registered WAVE name`);
      }
    } catch (e) {
      if (recipientNow.current.trim() === name) setWaveError(friendly(e));
    } finally {
      setWaveBusy(false);
    }
  };

  const review = async () => {
    if (!destination || !parsedAmount) return;
    setPreparing(true);
    setSendError(null);
    try {
      setPlan(await prepareSend(destination, parsedAmount));
    } catch (e) {
      setSendError(friendly(e));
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
        <Field label="Recipient" hint="RXD address or WAVE name">
          <div className="flex gap-2">
            <input
              className={inputCls}
              placeholder="1… or a WAVE name"
              value={recipient}
              onChange={(e) => {
                setRecipient(e.target.value);
                setResolved(null);
                setWaveError(null);
              }}
            />
            {!looksLikeAddress && trimmed && (
              <Button
                variant="subtle"
                className="shrink-0 px-3"
                onClick={doResolve}
                busy={waveBusy}
                title="Resolve WAVE name"
              >
                {waveBusy ? <Spinner /> : "WAVE"}
              </Button>
            )}
          </div>
          {resolved && (
            <div className="mt-1.5 break-all font-mono text-[11.5px] text-good">
              → {resolved.address}
            </div>
          )}
        </Field>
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
            />
            <Button
              variant="subtle"
              className="shrink-0 px-3"
              onClick={() =>
                maxSendable > 0n &&
                setAmount(photonsToRxd(maxSendable).replace(/\.?0+$/, ""))
              }
              disabled={maxSendable === 0n}
              title="Send everything, minus the network fee"
            >
              Max
            </Button>
          </div>
        </Field>
      </div>

      <div className="mt-3 flex items-center justify-between text-[12px] text-faint">
        <span>The exact network fee is shown before you confirm.</span>
        <button
          className="text-accent hover:brightness-110 disabled:opacity-40"
          onClick={() => void review()}
          disabled={!destination || !parsedAmount || parsedAmount > fundingTotal || preparing}
        >
          {preparing ? "Preparing…" : "Review & send →"}
        </button>
      </div>

      {addressError && (
        <div className="mt-3">
          <ErrorNote text={addressError} />
        </div>
      )}
      {waveError && (
        <div className="mt-3">
          <ErrorNote text={waveError} onDismiss={() => setWaveError(null)} />
        </div>
      )}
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
          viaWave={resolved?.name ?? null}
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
  viaWave,
  busy,
  onBack,
  onConfirm,
}: {
  plan: PaymentPlan;
  viaWave: string | null;
  busy: boolean;
  onBack: () => void;
  onConfirm: (password: string) => Promise<void>;
}) {
  const toOwnAddress = plan.outputs[0]?.own ?? false;
  return (
    <Modal title="Confirm transaction" onClose={onBack} busy={busy}>
      <dl className="space-y-2.5 text-[13.5px]">
        <Row k="To" v={<span className="break-all font-mono text-[12px]">{plan.to}</span>} />
        {viaWave && <Row k="WAVE name" v={viaWave} />}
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
