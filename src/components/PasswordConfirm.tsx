/**
 * The end of a payment's review: the wallet password, then Back and the button
 * that sends. RXD and token payments both end here, so finding the wallet
 * unlocked is not enough to pay from it.
 */
import { useState, type FormEvent } from "react";
import { friendly } from "../state/AppContext";
import { Button, ErrorNote, Field, inputCls, SendIcon } from "./ui";

export function PasswordConfirm({
  action,
  busy,
  onBack,
  onConfirm,
}: {
  action: string;
  busy: boolean;
  onBack: () => void;
  /** Rejects when nothing was sent: the reason is shown here, ready for another try. */
  onConfirm: (password: string) => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await onConfirm(password);
    } catch (err) {
      setError(friendly(err));
    }
  };

  return (
    <form onSubmit={submit} className="mt-5 space-y-4">
      <Field label="Password">
        <input
          type="password"
          className={inputCls}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
          autoComplete="off"
        />
      </Field>
      {error && <ErrorNote text={error} />}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onBack} disabled={busy}>
          Back
        </Button>
        <Button type="submit" busy={busy} disabled={!password}>
          <SendIcon size={15} />
          {action}
        </Button>
      </div>
    </form>
  );
}
