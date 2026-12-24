/**
 * Settings: network & ElectrumX server, auto-lock, name lookups, notifications,
 * security (reveal phrase / change password / erase), and about/links.
 */
import { useState } from "react";
import { useApp, friendly } from "../state/AppContext";
import {
  Button,
  ErrorNote,
  Field,
  inputCls,
  KeyIcon,
  Modal,
  PasswordField,
  RadiantMark,
  ShieldIcon,
  ExternalIcon,
} from "../components/ui";
import { SeedWords } from "../components/SeedWords";
import { openExternal } from "../lib/explorer";
import { showMyNamesOn } from "../lib/ownNames";
import { assessPassword, MIN_PASSWORD_LENGTH } from "../lib/password";
import { useScreenCaptureBlock } from "../lib/screenCapture";
import { defaultEndpoint } from "../lib/servers";
import { checkEndpoint } from "../lib/settings";

export function SettingsView() {
  const { settings, updateSettings } = useApp();
  const [network, setNetwork] = useState(settings.network);
  const [endpoint, setEndpoint] = useState(settings.customEndpoint);
  const [applying, setApplying] = useState(false);
  const [netError, setNetError] = useState<string | null>(null);
  const defaultServer = defaultEndpoint(network);

  const apply = async () => {
    setApplying(true);
    setNetError(null);
    try {
      const check = checkEndpoint(endpoint);
      if (!check.ok) throw new Error(check.error);
      // The default server is on mainnet. (The wallet also checks every
      // server's chain before using it.)
      if (network === "testnet" && !check.value) {
        throw new Error("Testnet needs a testnet server: enter one above. The default server is on mainnet.");
      }
      await updateSettings({ network, customEndpoint: check.value });
    } catch (e) {
      setNetError(friendly(e));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="max-w-[720px] space-y-5">
      {/* Network */}
      <section className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-4 text-[14px] font-semibold">Network &amp; server</h2>
        <div className="mb-4 grid grid-cols-2 gap-3">
          {(["mainnet", "testnet"] as const).map((n) => (
            <button
              key={n}
              onClick={() => setNetwork(n)}
              className={`rounded-xl border p-3 text-left transition-colors ${
                network === n ? "border-accent/60 bg-accent/10" : "border-line bg-panel hover:bg-card2"
              }`}
            >
              <div className="text-[13.5px] font-semibold">{n === "mainnet" ? "Mainnet" : "Testnet"}</div>
              <div className="mt-0.5 text-[11.5px] text-faint">
                {n === "mainnet" ? "Radiant (RXD)" : "Test network"}
              </div>
            </button>
          ))}
        </div>
        <Field
          label="ElectrumX server"
          hint={endpoint.trim() || !defaultServer ? "" : `default: ${defaultServer}`}
        >
          <input
            className={inputCls}
            placeholder={defaultServer || "wss://host:port"}
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            spellCheck={false}
          />
        </Field>
        {network === "testnet" && !endpoint.trim() && (
          <p className="mt-2 text-[12px] text-accent">
            No public testnet ElectrumX is published — enter a testnet server
            (e.g. wss://your-testnet-electrumx:443) to sync testnet balances.
          </p>
        )}
        {netError && (
          <div className="mt-3">
            <ErrorNote text={netError} onDismiss={() => setNetError(null)} />
          </div>
        )}
        <div className="mt-4 flex justify-end">
          <Button
            onClick={apply}
            busy={applying}
            disabled={network === settings.network && endpoint.trim() === settings.customEndpoint}
          >
            Apply &amp; reconnect
          </Button>
        </div>
      </section>

      {/* Behavior */}
      <section className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-4 text-[14px] font-semibold">Behavior</h2>
        <Field label="Auto-lock after inactivity" hint="Always locks on sleep and screen lock">
          <select
            className={inputCls}
            value={String(settings.autoLockMinutes)}
            onChange={(e) => void updateSettings({ autoLockMinutes: Number(e.target.value) })}
          >
            <option value="0">Never</option>
            <option value="1">1 minute</option>
            <option value="15">15 minutes</option>
            <option value="60">1 hour</option>
          </select>
        </Field>
      </section>

      {/* Names */}
      <section className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-4 text-[14px] font-semibold">Names</h2>
        <label className="flex cursor-pointer items-center gap-2.5">
          <input
            type="checkbox"
            checked={settings.nameLookups}
            onChange={(e) => void updateSettings({ nameLookups: e.target.checked })}
            className="h-4 w-4 accent-accent"
          />
          <span className="text-[13px] font-medium text-muted">Look up .rxd names</span>
        </label>
        <p className="mt-2 text-[12px] text-faint">
          On: a name you enter is looked up at rxdexplorer.com and radiantcore.org. Each sees the
          name and this computer's IP address. Off: names are not looked up, and you paste an
          address instead.
        </p>
        <label
          className={`mt-4 flex items-center gap-2.5 ${settings.nameLookups ? "cursor-pointer" : "opacity-50"}`}
        >
          <input
            type="checkbox"
            checked={showMyNamesOn(settings)}
            disabled={!settings.nameLookups}
            onChange={(e) => void updateSettings({ showMyNames: e.target.checked })}
            className="h-4 w-4 accent-accent"
          />
          <span className="text-[13px] font-medium text-muted">Show my names</span>
        </label>
        {!settings.nameLookups && (
          <p className="mt-2 text-[12px] text-muted">
            Name lookups are off, so the wallet does not ask for your names.
          </p>
        )}
        <p className="mt-2 text-[12px] text-faint">
          On: After unlocking, and again from time to time while you use the wallet, the wallet asks
          rxdexplorer.com which names your used addresses and your current receive address hold, so
          that server sees those addresses together. Each name found is then checked with
          rxdexplorer.com and radiantcore.org, so both see which names your wallet holds.
        </p>
        <p className="mt-2 text-[12px] text-faint">
          Off: Nothing is asked and no name is shown. Turning this on sends your used addresses and
          your current receive address to rxdexplorer.com.
        </p>
      </section>

      {/* Notifications */}
      <section className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-4 text-[14px] font-semibold">Notifications</h2>
        <label className="flex cursor-pointer items-center gap-2.5 text-[13.5px]">
          <input
            type="checkbox"
            checked={settings.notifyArrivals}
            onChange={(e) => void updateSettings({ notifyArrivals: e.target.checked })}
            className="h-4 w-4 accent-accent"
          />
          Tell me when a payment arrives
        </label>
        <div className="mt-3 space-y-2 text-[12px] leading-relaxed text-muted">
          <p>
            On: when RXD or a token arrives while the wallet is open and unlocked, and its window
            is not in front, the taskbar button flashes (on a Mac the Dock icon bounces) and your
            computer shows "New activity in your wallet". No amount, address or name is shown.
            Nothing is sent anywhere for this.
          </p>
          <p>Off: only the pulse inside the window.</p>
          <p>
            If no notification appears, check that notifications are allowed for Lumen in your
            system's settings. On Windows they work best with the installed version on this PC: the
            portable file alone may not show them.
          </p>
          <p>A missing notification does not mean no payment: open the wallet to be sure.</p>
        </div>
      </section>

      <SecuritySection />

      {/* About */}
      <section className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-3 text-[14px] font-semibold">About</h2>
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-xl border border-line bg-card2">
            <RadiantMark size={30} />
          </span>
          <div>
            <div className="text-[13.5px] font-semibold">Lumen RXD Wallet 0.1.5</div>
            <div className="text-[12px] text-muted">
              Non-custodial wallet for the Radiant (RXD) blockchain · HD path m/44′/512′/0′/0/k
            </div>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <LinkChip href="https://radiantcore.org" label="radiantcore.org" />
          <LinkChip href="https://github.com/Radiant-Core" label="GitHub" />
          <LinkChip href="https://radiantcore.org/docs/sdk.html" label="SDK docs" />
          <LinkChip href="https://rxdexplorer.com" label="Explorer" />
        </div>
        <p className="mt-4 text-[11.5px] leading-relaxed text-faint">
          Your recovery phrase is encrypted with your password (PBKDF2 → AES-256-GCM) and
          stored only on this Mac. The wallet talks to ElectrumX servers, and to two name
          servers when it looks up a .rxd name; no keys ever leave the app.
        </p>
      </section>
    </div>
  );
}

function LinkChip({ href, label }: { href: string; label: string }) {
  return (
    <button
      onClick={() => void openExternal(href)}
      className="flex items-center gap-1.5 rounded-lg border border-line bg-panel px-3 py-1.5 text-[12.5px] text-muted hover:bg-card2 hover:text-text"
    >
      <ExternalIcon />
      {label}
    </button>
  );
}
// ---- Security ----------------------------------------------------------------

function SecuritySection() {
  const { revealMnemonic, changePassword, erase } = useApp();
  const [modal, setModal] = useState<null | "reveal" | "changepw" | "erase">(null);
  return (
    <section className="rounded-2xl border border-line bg-card p-5">
      <h2 className="mb-4 flex items-center gap-2 text-[14px] font-semibold">
        <ShieldIcon size={16} className="text-accent" />
        Security
      </h2>
      <div className="space-y-2">
        <SecurityRow
          title="Recovery phrase"
          body="Show your 12-word backup (password required)."
          action="Reveal"
          onClick={() => setModal("reveal")}
        />
        <SecurityRow
          title="Change password"
          body={`Re-encrypt the vault with a new password (min ${MIN_PASSWORD_LENGTH} characters).`}
          action="Change"
          onClick={() => setModal("changepw")}
        />
        <SecurityRow
          title="Erase wallet"
          body="Delete the encrypted vault from this Mac. Only do this if you have your recovery phrase."
          action="Erase"
          danger
          onClick={() => setModal("erase")}
        />
      </div>

      {modal === "reveal" && <RevealModal onClose={() => setModal(null)} onReveal={revealMnemonic} />}
      {modal === "changepw" && <ChangePwModal onClose={() => setModal(null)} onChange={changePassword} />}
      {modal === "erase" && <EraseModal onClose={() => setModal(null)} onErase={erase} />}
    </section>
  );
}

function SecurityRow({
  title,
  body,
  action,
  danger,
  onClick,
}: {
  title: string;
  body: string;
  action: string;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl bg-panel px-4 py-3">
      <div>
        <div className="text-[13.5px] font-medium">{title}</div>
        <div className="text-[12px] text-muted">{body}</div>
      </div>
      <Button
        variant={danger ? "danger" : "ghost"}
        className="shrink-0 px-3 py-1.5 text-[12.5px]"
        onClick={onClick}
      >
        {action}
      </Button>
    </div>
  );
}

function RevealModal({
  onClose,
  onReveal,
}: {
  onClose: () => void;
  onReveal: (password: string) => Promise<string>;
}) {
  const [pw, setPw] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const capture = useScreenCaptureBlock(words !== null);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      setWords((await onReveal(pw)).split(" "));
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Recovery phrase" onClose={onClose} width={520} busy={busy}>
      {!words ? (
        <div className="space-y-4">
          <p className="text-[13px] text-muted">
            Enter your wallet password to decrypt and display the recovery phrase.
          </p>
          <Field label="Password">
            <input
              type="password"
              className={inputCls}
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              autoFocus
              autoComplete="off"
            />
          </Field>
          {error && <ErrorNote text={error} />}
          <div className="flex justify-end">
            <Button onClick={go} busy={busy} disabled={!pw}>
              <KeyIcon size={15} />
              Reveal
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-[12.5px] text-muted">Write these down and store them offline:</p>
          <SeedWords words={words} capture={capture} />
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
function ChangePwModal({
  onClose,
  onChange,
}: {
  onClose: () => void;
  onChange: (oldPw: string, newPw: string) => Promise<void>;
}) {
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [newPw2, setNewPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const assessment = assessPassword(newPw);

  const go = async () => {
    setError(null);
    if (!oldPw) {
      setError("Enter your current password.");
      return;
    }
    if (!assessment.ok) {
      setError(assessment.message ?? "Password rejected");
      return;
    }
    if (newPw !== newPw2) {
      setError("New passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await onChange(oldPw, newPw);
      setOk(true);
    } catch (e) {
      setError(friendly(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Change password" onClose={onClose} busy={busy}>
      {ok ? (
        <div className="space-y-4">
          <p className="text-[13.5px] font-medium text-good">Password updated.</p>
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <PasswordField
            label="Current password"
            value={oldPw}
            onChange={setOldPw}
            autoFocus
          />
          <PasswordField
            label="New password"
            value={newPw}
            onChange={setNewPw}
            autoComplete="new-password"
            hint={
              assessment.ok
                ? "✓ meets requirements"
                : `${assessment.length}/${MIN_PASSWORD_LENGTH}`
            }
          />
          <PasswordField
            label="Confirm new password"
            value={newPw2}
            onChange={setNewPw2}
            autoComplete="new-password"
            hint={newPw2 && newPw !== newPw2 ? "does not match" : undefined}
          />
          <div className="rounded-lg border border-line bg-panel px-3 py-2 text-[12px] leading-relaxed">
            <p className="text-muted">
              At least {MIN_PASSWORD_LENGTH} characters — no capitals or
              symbols required{" "}
              <span className="text-faint">(NIST SP 800-63B)</span>
              {assessment.length >= MIN_PASSWORD_LENGTH ? (
                <span className="text-good"> ✓</span>
              ) : (
                ` (${assessment.length} so far)`
              )}
            </p>
            {assessment.problems
              .filter((p) => !p.startsWith("Password must be at least"))
              .map((p) => (
                <p key={p} className="text-bad">
                  • {p}
                </p>
              ))}
            {assessment.suggestions.length > 0 && (
              <p className="text-faint">– {assessment.suggestions[0]}</p>
            )}
          </div>
          {error && <ErrorNote text={error} />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button onClick={go} busy={busy}>
              Save
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function EraseModal({
  onClose,
  onErase,
}: {
  onClose: () => void;
  onErase: () => Promise<void>;
}) {
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await onErase();
      // phase switches to "setup" on success
    } catch (e) {
      setError(friendly(e));
      setBusy(false);
    }
  };

  return (
    <Modal title="Erase wallet" onClose={onClose} busy={busy}>
      <div className="space-y-4">
        <p className="text-[13px] leading-relaxed text-bad">
          Only do this if you have your 12-word recovery phrase saved. This
          permanently deletes the encrypted wallet from this Mac — you can
          restore it later only with that phrase.
        </p>
        <Field label="Type ERASE to confirm">
          <input className={inputCls} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="ERASE" autoFocus />
        </Field>
        {error && <ErrorNote text={error} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={go} busy={busy} disabled={confirmText !== "ERASE"}>
            Erase wallet
          </Button>
        </div>
      </div>
    </Modal>
  );
}
