/**
 * Wallet setup: create new (generate + confirm phrase) or restore from a
 * BIP-39 phrase, then set the vault password.
 */
import { useMemo, useState } from "react";
import { HDWallet, RADIANT_COIN_TYPE } from "@radiant-core/sdk";
import { detectCoinType } from "../lib/coinTypes";
import { pickCheckPositions, wordsMatch } from "../lib/backupCheck";
import { useScreenCaptureBlock } from "../lib/screenCapture";
import { resolveEndpoint } from "../lib/servers";
import { useApp, friendly } from "../state/AppContext";
import { CapturePending, CaptureWarning, SeedWords } from "../components/SeedWords";
import {
  Button,
  CheckIcon,
  ErrorNote,
  inputCls,
  PasswordField,
  RadiantMark,
  ShieldIcon,
} from "../components/ui";
import {
  assessPassword,
  MIN_PASSWORD_LENGTH,
  RECOMMENDED_PASSWORD_LENGTH,
} from "../lib/password";

type Mode = "choose" | "create" | "restore";
type Step = "phrase" | "verify" | "password";
type CoinMode = "auto" | 512 | 0;

export function SetupView() {
  const [mode, setMode] = useState<Mode>("choose");
  // Made once and kept for the whole setup: a new phrase on every visit to
  // Create meant words written down on a first pass stopped matching.
  const [newMnemonic, setNewMnemonic] = useState<string | null>(null);
  const pick = (m: Mode) => {
    if (m === "create" && !newMnemonic) setNewMnemonic(HDWallet.generateMnemonic());
    setMode(m);
  };
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="w-full max-w-[520px]">
        <div className="mb-8 flex flex-col items-center gap-3">
          <div className="flex h-14 w-14 items-center justify-center overflow-hidden rounded-2xl border border-line bg-card2 shadow-[0_4px_24px_-4px_rgba(56,189,248,0.45)]">
            <RadiantMark size={46} />
          </div>
          <h1 className="text-lg font-semibold">Lumen RXD Wallet</h1>
          <p className="text-[13px] text-muted">
            A non-custodial wallet for the Radiant (RXD) blockchain
          </p>
        </div>
        {mode === "choose" && <ChooseMode onPick={pick} />}
        {mode === "create" && newMnemonic && (
          <CreateFlow mnemonic={newMnemonic} onBack={() => setMode("choose")} />
        )}
        {mode === "restore" && <RestoreFlow onBack={() => setMode("choose")} />}
      </div>
    </div>
  );
}

function ChooseMode({ onPick }: { onPick: (m: Mode) => void }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <button
        className="group rounded-2xl border border-line bg-card p-6 text-left transition-colors hover:border-accent/50 hover:bg-card2"
        onClick={() => onPick("create")}
      >
        <div className="mb-3 text-accent">
          <ShieldIcon size={26} />
        </div>
        <div className="font-semibold">Create a new wallet</div>
        <div className="mt-1 text-[12.5px] text-muted">
          Generate a fresh 12-word recovery phrase and set a password.
        </div>
      </button>
      <button
        className="group rounded-2xl border border-line bg-card p-6 text-left transition-colors hover:border-accent/50 hover:bg-card2"
        onClick={() => onPick("restore")}
      >
        <div className="mb-3 text-accent">
          <CheckIcon size={26} />
        </div>
        <div className="font-semibold">Restore a wallet</div>
        <div className="mt-1 text-[12.5px] text-muted">
          Enter an existing 12-word recovery phrase to regain access.
        </div>
      </button>
    </div>
  );
}

/** Shared password step, invoked after the phrase is confirmed. */
function PasswordStep({
  mnemonic,
  coinType,
  onBack,
  onDone,
}: {
  mnemonic: string;
  coinType: number;
  onBack: () => void;
  onDone: () => void;
}) {
  const { createWallet } = useApp();
  const [pw1, setPw1] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const assessment = assessPassword(pw1);

  const submit = async () => {
    setError(null);
    // Hard rules come from the policy module (length, blocklist, sequences);
    // there are deliberately no composition rules.
    if (!assessment.ok) {
      setError(assessment.message ?? "Password rejected");
      return;
    }
    if (pw1 !== pw2) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await createWallet(mnemonic, pw1, coinType);
      onDone();
    } catch (e) {
      setError(friendly(e));
      setBusy(false);
    }
  };

  const hardProblems = assessment.problems.filter(
    (p) => !p.startsWith("Password must be at least"),
  );

  return (
    <div className="space-y-4">
      <p className="text-[13px] text-muted">
        Choose a password to protect your wallet on this Mac. It encrypts the
        recovery phrase locally — nothing is sent anywhere.
      </p>
      <PasswordField
        label="Password"
        value={pw1}
        onChange={setPw1}
        autoFocus
        autoComplete="new-password"
        hint={
          assessment.ok
            ? "✓ meets requirements"
            : `${assessment.length}/${MIN_PASSWORD_LENGTH}`
        }
      />
      <PasswordField
        label="Confirm password"
        value={pw2}
        onChange={setPw2}
        autoComplete="new-password"
        hint={pw2 && pw1 !== pw2 ? "does not match" : undefined}
      />
      <div className="rounded-lg border border-line bg-panel px-3 py-2">
        <p className="text-[12px] font-medium text-text">
          Password requirements{" "}
          <span className="font-normal text-faint">(NIST SP 800-63B)</span>
        </p>
        <ul className="mt-1 space-y-0.5 text-[12px] leading-relaxed text-muted">
          <li
            className={
              assessment.length >= MIN_PASSWORD_LENGTH ? "text-good" : undefined
            }
          >
            • At least {MIN_PASSWORD_LENGTH} characters
            {assessment.length >= MIN_PASSWORD_LENGTH
              ? " ✓"
              : ` (${assessment.length} so far)`}
          </li>
          {hardProblems.map((problem) => (
            <li key={problem} className="text-bad">
              • {problem}
            </li>
          ))}
          <li>• No capitals, digits or symbols are required — length matters most</li>
          <li>• Not a commonly used or previously breached password</li>
        </ul>
        {assessment.suggestions.length > 0 && (
          <ul className="mt-2 space-y-0.5 border-t border-line pt-2 text-[11.5px] leading-relaxed text-faint">
            {assessment.suggestions.slice(0, 3).map((s) => (
              <li key={s}>– {s}</li>
            ))}
            <li>
              – Aim for {RECOMMENDED_PASSWORD_LENGTH}+ characters; there is no
              reset, your 12-word phrase is the only backup
            </li>
          </ul>
        )}
      </div>
      {error && <ErrorNote text={error} />}
      <div className="flex justify-between pt-1">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button onClick={submit} busy={busy}>
          <ShieldIcon />
          Create wallet
        </Button>
      </div>
    </div>
  );
}
function CreateFlow({ mnemonic, onBack }: { mnemonic: string; onBack: () => void }) {
  const words = mnemonic.split(" ");
  const [confirmed, setConfirmed] = useState(false);
  const [step, setStep] = useState<Step>("phrase");
  const capture = useScreenCaptureBlock(step !== "password");

  if (step === "password") {
    return (
      <div className="rounded-2xl border border-line bg-card p-6">
        <h2 className="mb-4 text-[15px] font-semibold">Set a password</h2>
        <PasswordStep
          mnemonic={mnemonic}
          coinType={RADIANT_COIN_TYPE}
          onBack={() => setStep("phrase")}
          onDone={() => undefined}
        />
      </div>
    );
  }

  if (step === "verify") {
    return (
      <BackupCheck words={words} onBack={() => setStep("phrase")} onPassed={() => setStep("password")} />
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-line bg-card p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold">Your recovery phrase</h2>
        </div>
        <SeedWords words={words} capture={capture} />
        <p className="mt-3 text-[12px] leading-relaxed text-muted">
          Write these 12 words down in order and store them offline. Anyone
          with this phrase controls the funds — the wallet never uploads it.
        </p>
      </div>
      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-card p-4">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(e) => setConfirmed(e.target.checked)}
          className="mt-0.5 h-4 w-4 accent-accent"
        />
        <span className="text-[13px] text-muted">
          I have written down my recovery phrase and understand that losing it
          means losing access to my funds.
        </span>
      </label>
      <div className="flex justify-between">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button disabled={!confirmed} onClick={() => setStep("verify")}>
          Continue
        </Button>
      </div>
      <p className="text-center text-[11px] text-faint">
        Derivation path: m/44′/{RADIANT_COIN_TYPE}′/0′/0/k — the standard Radiant path (SLIP-0044 coin type 512)
      </p>
    </div>
  );
}

/**
 * Asks for three words of the new phrase, at random positions, before the
 * wallet is saved: a checkbox alone let a wrong or missing backup through.
 */
function BackupCheck({
  words,
  onBack,
  onPassed,
}: {
  words: string[];
  onBack: () => void;
  onPassed: () => void;
}) {
  const [positions] = useState(() => pickCheckPositions(words.length));
  const [answers, setAnswers] = useState<string[]>(() => positions.map(() => ""));
  const [error, setError] = useState<string | null>(null);

  const check = () => {
    if (wordsMatch(words, positions, answers)) onPassed();
    else {
      setError(
        "Those words don't match your recovery phrase. Check what you wrote down, or go back to see the phrase again.",
      );
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-1 text-[15px] font-semibold">Check your backup</h2>
        <p className="mb-4 text-[12.5px] text-muted">
          Type these words from the phrase you wrote down.
        </p>
        <div className="space-y-3">
          {positions.map((p, i) => (
            <label key={p} className="flex items-center gap-3">
              <span className="w-20 shrink-0 text-[13px] text-muted">Word #{p + 1}</span>
              <input
                aria-label={`Word #${p + 1}`}
                className={`${inputCls} font-mono`}
                value={answers[i]}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => {
                  const next = [...answers];
                  next[i] = e.target.value;
                  setAnswers(next);
                  setError(null);
                }}
              />
            </label>
          ))}
        </div>
      </div>
      {error && <ErrorNote text={error} />}
      <div className="flex justify-between">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button disabled={answers.some((a) => !a.trim())} onClick={check}>
          Check words
        </Button>
      </div>
    </div>
  );
}

function RestoreFlow({ onBack }: { onBack: () => void }) {
  const { settings } = useApp();
  const [phrase, setPhrase] = useState("");
  const [coinMode, setCoinMode] = useState<CoinMode>("auto");
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<number | null>(null);
  const [activityFound, setActivityFound] = useState<boolean | null>(null);
  const [step, setStep] = useState<Step>("phrase");
  const [error, setError] = useState<string | null>(null);
  // The phrase is typed in full here: keep it out of screen capture too, and
  // draw the box (which may hold a phrase on coming back) only once blocked.
  const capture = useScreenCaptureBlock(step === "phrase");

  const normalized = phrase.trim().toLowerCase().replace(/\s+/g, " ");
  const manualCoinType = coinMode === "auto" ? RADIANT_COIN_TYPE : coinMode;
  const effectiveCoinType =
    coinMode === "auto" ? (detected ?? RADIANT_COIN_TYPE) : coinMode;

  const valid = useMemo(() => {
    if (normalized.split(" ").length < 12) return false;
    try {
      HDWallet.fromMnemonic(normalized, { coinType: manualCoinType });
      return true;
    } catch {
      return false;
    }
  }, [normalized, manualCoinType]);

  const chooseMode = (m: CoinMode) => {
    setCoinMode(m);
    setDetected(null);
    setActivityFound(null);
    setError(null);
  };

  const onContinue = async () => {
    setError(null);
    if (coinMode !== "auto") {
      setStep("password");
      return;
    }
    setDetecting(true);
    try {
      // On the server the wallet will use.
      const res = await detectCoinType(
        normalized,
        settings.network,
        resolveEndpoint(settings),
      );
      setDetected(res.coinType);
      setActivityFound(res.found);
      setStep("password");
    } catch (e) {
      setError(friendly(e));
    } finally {
      setDetecting(false);
    }
  };

  if (step === "password") {
    return (
      <div className="rounded-2xl border border-line bg-card p-6">
        <h2 className="mb-4 text-[15px] font-semibold">Set a password</h2>
        {detected !== null && (
          <p className="mb-3 text-[12px] text-muted">
            {activityFound === false &&
              "No activity was found for coin type 512 or 0, so this restores with 512. If the wallet then looks empty, erase it and restore with the other coin type. "}
            Restoring with coin type {detected} —{" "}
            <span className="font-mono">m/44′/{detected}′/0′/…</span>
          </p>
        )}
        <PasswordStep
          mnemonic={normalized}
          coinType={effectiveCoinType}
          onBack={() => setStep("phrase")}
          onDone={() => undefined}
        />
      </div>
    );
  }

  const options: { value: CoinMode; title: string; sub: string }[] = [
    {
      value: "auto",
      title: "Auto-detect (recommended)",
      sub: "Checks coin types 512 and 0 and picks the one with activity",
    },
    { value: 512, title: "Radiant — coin type 512", sub: "m/44′/512′/0′/… (standard path)" },
    { value: 0, title: "Legacy — coin type 0", sub: "m/44′/0′/0′/… (BTC-style)" },
  ];

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-line bg-card p-5">
        <h2 className="mb-3 text-[15px] font-semibold">Recovery phrase</h2>
        {capture === "pending" ? (
          <CapturePending />
        ) : (
          <>
            <textarea
              className={`${inputCls} min-h-[92px] resize-y font-mono text-[13px] leading-relaxed`}
              placeholder="Enter your 12 words separated by spaces…"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              value={phrase}
              onChange={(e) => {
                setPhrase(e.target.value);
                setError(null);
              }}
              autoFocus
            />
            {normalized.length > 0 && !valid && (
              <p className="mt-2 text-[12.5px] text-bad">
                That doesn't look like a valid 12-word BIP-39 phrase.
              </p>
            )}
            <CaptureWarning capture={capture} />
          </>
        )}
      </div>

      <div className="rounded-2xl border border-line bg-card p-4">
        <div className="mb-2 text-[13px] font-medium">Derivation</div>
        <div className="space-y-1.5">
          {options.map((o) => (
            <label
              key={String(o.value)}
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 ${
                coinMode === o.value ? "border-accent/50 bg-card2" : "border-line"
              }`}
            >
              <input
                type="radio"
                name="coinmode"
                checked={coinMode === o.value}
                onChange={() => chooseMode(o.value)}
                className="mt-0.5 h-4 w-4 accent-accent"
              />
              <span className="min-w-0">
                <span className="block text-[12.5px] text-text">{o.title}</span>
                <span className="block text-[11.5px] text-faint">{o.sub}</span>
              </span>
            </label>
          ))}
        </div>
        {coinMode === "auto" && detected !== null && (
          <p className="mt-2 text-[12px] text-good">Detected coin type {detected}.</p>
        )}
      </div>

      {error && <ErrorNote text={error} />}
      <div className="flex justify-between">
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button disabled={!valid} busy={detecting} onClick={() => void onContinue()}>
          Continue
        </Button>
      </div>
    </div>
  );
}

