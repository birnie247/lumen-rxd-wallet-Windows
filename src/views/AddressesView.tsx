/** The names this wallet holds, and all derived receive addresses with per-address activity. */
import { useEffect, useState } from "react";
import { useApp } from "../state/AppContext";
import { fmtRxd } from "../lib/format";
import { formatDate } from "../components/RecipientField";
import { CopyButton, ExternalIcon, PlusIcon } from "../components/ui";
import { explorerAddressUrl, openExternal } from "../lib/explorer";
import { hasEnded, type OwnName } from "../lib/ownNames";
import { QrModal } from "./QrModal";

interface AddressRow {
  address: string;
  path: string;
  index: number;
}

export function AddressesView() {
  const { scan, addresses, settings, newAddress, ownNames, checkOwnNames } = useApp();
  const [qr, setQr] = useState<AddressRow | null>(null);
  // Once, when the page opens: a check can send the wallet's addresses to a server.
  useEffect(() => checkOwnNames(), [checkOwnNames]);
  if (!addresses || !scan) return null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 rounded-xl border border-line bg-card px-4 py-3">
        <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-muted">
          Every receive address is derived from your 12-word seed, so funds
          sent to <em>any</em> of these addresses belong to this wallet. The
          current address is the one used for new payments.
        </p>
        <button
          onClick={() => void newAddress()}
          className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-[12.5px] font-medium text-muted hover:bg-card2 hover:text-text"
        >
          <PlusIcon size={14} />
          New address
        </button>
      </div>

      {ownNames.length > 0 && <YourNames names={ownNames} />}

      <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
        {addresses.map((a) => {
          const stats = scan.perAddress[a.address];
          const balance = (stats?.confirmed ?? 0n) + (stats?.unconfirmed ?? 0n);
          const isChange = a.change === 1;
          const isCurrent = a.index === settings.receiveIndex && !isChange;
          return (
            <li key={a.address} className="flex items-center gap-3 px-4 py-3">
              <span
                className={`w-9 shrink-0 rounded-md px-1.5 py-0.5 text-center text-[11px] font-semibold ${
                  isCurrent ? "bg-accent/15 text-accent" : "bg-card2 text-muted"
                }`}
              >
                #{a.index}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-[12.5px]">{a.address}</span>
                  {isCurrent && (
                    <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[10.5px] font-semibold text-accent">
                      current
                    </span>
                  )}
                  {isChange && (
                    <span className="shrink-0 rounded-full bg-card2 px-2 py-0.5 text-[10.5px] font-semibold text-muted">
                      change
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[12px] text-faint">
                  {fmtRxd(balance)} RXD · {stats?.txCount ?? 0} transactions · {a.path}
                </div>
              </div>
              <CopyButton text={a.address} />
              <button
                title="Show QR code"
                className="rounded-md p-1.5 text-muted hover:bg-card2 hover:text-text"
                onClick={() => setQr(a)}
              >
                <span className="block px-0.5 text-[11px] font-semibold">QR</span>
              </button>
              <button
                title="View in explorer"
                className="rounded-md p-1.5 text-muted hover:bg-card2 hover:text-text"
                onClick={() => void openExternal(explorerAddressUrl(settings.network, a.address))}
              >
                <ExternalIcon />
              </button>
            </li>
          );
        })}
      </ul>

      {qr && (
        <QrModal
          address={qr.address}
          network={settings.network}
          onClose={() => setQr(null)}
        />
      )}
    </div>
  );
}

/** What to say under a name that has expired, or will within 30 days. */
function expiryWarning(name: OwnName & { paysYou: true }): string | null {
  if (hasEnded(name)) return "This name's registration has ended.";
  if (name.inGrace) return "This name has expired and is in its 30 day grace period.";
  if (name.expires === undefined) return null;
  const days = Math.floor((name.expires - Date.now() / 1000) / 86_400);
  if (days >= 30) return null;
  const when = days <= 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`;
  return `Expires ${when}. Lumen cannot renew names yet.`;
}

function YourNames({ names }: { names: OwnName[] }) {
  const paying = names.filter((n) => n.paysYou);
  const elsewhere = names.filter((n) => !n.paysYou);
  return (
    <section className="rounded-xl border border-line bg-card px-4 py-3">
      <h2 className="mb-2 text-[14px] font-semibold">Your names</h2>
      <div className="divide-y divide-line">
        {paying.map((n) => {
          const warning = expiryWarning(n);
          const ended = hasEnded(n);
          return (
            <div key={n.name} className="flex items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1 text-[12px] text-muted">
                <div className="break-all text-[13.5px] font-semibold text-text">{n.name}</div>
                <div>
                  Pays <span className="break-all font-mono text-text">{n.address}</span>, an address in this wallet
                </div>
                {n.expires !== undefined && !ended && <div>{`Registered until ${formatDate(n.expires)}`}</div>}
                {warning && <div className="text-warn">{warning}</div>}
              </div>
              {!ended && <CopyButton text={n.name} />}
            </div>
          );
        })}
        {paying.length > 0 && (
          <div className="space-y-1 py-2.5 text-[12px] leading-relaxed text-muted">
            <p>A name always pays the same address, so people who pay it can see each other's payments.</p>
            <p>Anyone can send a name to your wallet. Hand out only a name you registered yourself.</p>
          </div>
        )}
        {elsewhere.map((n) => (
          <p key={n.name} className="break-words py-2.5 text-[12px] leading-relaxed text-faint">
            You hold {n.name}, but it pays <span className="break-all font-mono">{n.address}</span>, which is not in
            this wallet. Payments to it do not arrive here.
          </p>
        ))}
      </div>
    </section>
  );
}
