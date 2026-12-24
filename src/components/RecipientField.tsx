/**
 * The recipient field shared by Send and token transfers: an address, a .rxd
 * name or a radiant: link goes in, and only an address the field has settled
 * on comes out.
 */
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import type { NetworkName } from "@radiant-core/sdk";
import { readQrFromImage } from "../lib/qrPicture";
import { parseRecipient } from "../lib/recipient";
import { resolveName, sameResolution, type NameResolution } from "../lib/waveNames";
import { Button, CopyButton, ErrorNote, Field, inputCls } from "./ui";

/** What the text in the field stands for now. */
export type RecipientState =
  | { kind: "empty" }
  | { kind: "invalid"; reason: string }
  | { kind: "address"; address: string }
  | { kind: "name"; name: string; lookup: "off" | "resolving" | NameResolution; accepted: boolean };

/** The field's state and actions, for the screen that shows it. */
export interface RecipientControl {
  text: string;
  /** Typing and pasting both come through here. A radiant: link is replaced by its address or name. */
  setText: (text: string) => void;
  /**
   * Takes text that was read from a picture. A recipient this wallet can pay fills the
   * field, as typing it would, and null is returned. Anything else leaves the field as
   * it was and returns the reader's reason.
   */
  offer: (text: string) => string | null;
  /** How many times the field has changed: tells a slow read that newer input has taken over. */
  edits: () => number;
  state: RecipientState;
  /** The address a payment may be built to now, else null. */
  address: string | null;
  /** The name being paid, when the address came from one. */
  payingName: string | null;
  /** "Use this address" on a single answer. */
  accept: () => void;
  /**
   * Look the name up again. False, and the new state shown, if it is not the
   * same as what was shown. False too if the field was edited since the render
   * this came from.
   */
  confirmUnchanged: () => Promise<boolean>;
}

/** What a screen says when confirmUnchanged is false. */
export const RECIPIENT_CHANGED = "The recipient changed. Check it, then review again.";

const DEBOUNCE_MS = 400;

/**
 * The recipient field's logic. A name's address is only ever the answer to the
 * name now in the field: a lookup for older text is aborted, and an answer for
 * another name is never shown.
 */
export function useRecipient(options: {
  network: NetworkName;
  lookupsEnabled: boolean;
  /**
   * While true the field stays as it is: no typing, no accepting, no lookups
   * and no answers. Only a re-check already asked for may still change it.
   */
  disabled?: boolean;
  onLinkAmount?: (photons: bigint) => void;
  /** For tests: stands in for resolveName. */
  resolve?: typeof resolveName;
}): RecipientControl {
  const { network, lookupsEnabled, disabled = false, onLinkAmount, resolve = resolveName } = options;
  const [text, setTextState] = useState("");
  // Every change to the field, even back to the same text, counts one edit:
  // the state for this render, the ref for a re-check that outlives it.
  const [edits, setEdits] = useState(0);
  const editsRef = useRef(0);
  const [found, setFound] = useState<{ name: string; result: NameResolution } | null>(null);
  // The name whose answer `found` holds, until the field moves on from it: a
  // field that was disabled for a while keeps that answer.
  const answeredRef = useRef<string | null>(null);
  // The single answer the user accepted; a new answer is not accepted.
  const [accepted, setAccepted] = useState<NameResolution | null>(null);

  function setText(value: string) {
    if (disabled) return;
    let next = value;
    if (/^radiant:/i.test(value.trim())) {
      const link = parseRecipient(value, network);
      if (link.kind === "address" || link.kind === "name") {
        next = link.kind === "address" ? link.address : link.name;
        if (link.amount !== undefined) onLinkAmount?.(link.amount);
      }
    }
    editsRef.current += 1;
    setEdits(editsRef.current);
    setTextState(next);
    setAccepted(null);
  }

  const parsed = text.trim() ? parseRecipient(text, network) : null;
  const name = parsed?.kind === "name" ? parsed.name : null;

  useEffect(() => {
    if (disabled) return;
    if (name && lookupsEnabled && answeredRef.current === name) return;
    answeredRef.current = null;
    setFound(null);
    if (!name || !lookupsEnabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      resolve(name, { signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          answeredRef.current = name;
          setFound({ name, result });
        })
        .catch(() => {
          /* aborted: newer text has taken over, or the field was disabled */
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [name, lookupsEnabled, disabled]);

  let state: RecipientState;
  if (!parsed) state = { kind: "empty" };
  else if (parsed.kind === "invalid") state = { kind: "invalid", reason: parsed.reason };
  else if (parsed.kind === "address") state = { kind: "address", address: parsed.address };
  else {
    const result = found?.name === parsed.name ? found.result : null;
    state = {
      kind: "name",
      name: parsed.name,
      lookup: !lookupsEnabled ? "off" : (result ?? "resolving"),
      accepted: result !== null && result === accepted,
    };
  }

  let address: string | null = null;
  if (state.kind === "address") address = state.address;
  else if (state.kind === "name" && typeof state.lookup === "object") {
    const lookup = state.lookup;
    if (lookup.status === "agreed" || (lookup.status === "single" && state.accepted)) address = lookup.address;
  }

  async function confirmUnchanged(): Promise<boolean> {
    // The field changed after the render that pressed Review: that is not what was shown.
    if (editsRef.current !== edits) return false;
    if (state.kind === "address") return true;
    if (state.kind !== "name" || typeof state.lookup !== "object" || !lookupsEnabled) return false;
    const shown = state.lookup;
    const now = await resolve(state.name);
    // The field changed while we asked: that text has its own lookup.
    if (editsRef.current !== edits) return false;
    if (sameResolution(shown, now)) return true;
    setFound({ name: state.name, result: now });
    return false;
  }

  return {
    text,
    setText,
    offer(value) {
      const read = parseRecipient(value, network);
      if (read.kind === "invalid") return read.reason;
      // Through `this`: a screen may pass the control on with its own setText.
      this.setText(value);
      return null;
    },
    edits: () => editsRef.current,
    state,
    address,
    payingName: address && state.kind === "name" ? state.name : null,
    accept: () => {
      if (disabled) return;
      if (state.kind === "name" && typeof state.lookup === "object" && state.lookup.status === "single") {
        setAccepted(state.lookup);
      }
    },
    confirmUnchanged,
  };
}

/** "14 March 2028", whatever the computer's locale: the rest of the app is in English. */
export function formatDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

/** The picture on the clipboard, if it holds one. */
function pastedPicture(clipboard: DataTransfer): File | null {
  const files = [
    ...Array.from(clipboard.files),
    ...Array.from(clipboard.items, (item) => (item.kind === "file" ? item.getAsFile() : null)),
  ];
  return files.find((file) => file?.type.startsWith("image/")) ?? null;
}

/** The recipient input with its picture button, and under it what the text turned out to be. */
export function RecipientField({
  control,
  label = "Recipient",
  disabled = false,
}: {
  control: RecipientControl;
  label?: string;
  /**
   * While true nothing goes into the field: no typing, no picture from the
   * button, a file chooser or the clipboard, and no answer of a picture that
   * was still being read. Pass the same to useRecipient, which then starts no
   * lookup either.
   */
  disabled?: boolean;
}) {
  const { state } = control;
  const fileInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [pictureError, setPictureError] = useState<string | null>(null);
  // A read outlives the render it started in: its text goes to the control of the latest one.
  const latest = useRef(control);
  latest.current = control;
  // Whether the field is disabled when that read ends.
  const disabledNow = useRef(disabled);
  disabledNow.current = disabled;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Read a picture into the field. `otherText` is what the clipboard held beside it. */
  async function readPicture(picture: File, otherText = "") {
    if (reading || disabled) return;
    setReading(true);
    setPictureError(null);
    const edits = control.edits();
    const read = await readQrFromImage(picture);
    // The field has left the screen: what it held is being reviewed, or is gone.
    if (!mounted.current) return;
    setReading(false);
    // The field was edited while the picture was read: the newer input wins.
    if (latest.current.edits() !== edits) return;
    // The field is disabled by now: it holds still, and takes no answer.
    if (disabledNow.current) return;
    const reason = read.ok ? latest.current.offer(read.text) : read.reason;
    if (reason !== null) {
      if (otherText) latest.current.setText(otherText);
      else setPictureError(reason);
    }
  }

  function onPaste(e: ClipboardEvent<HTMLInputElement>) {
    // Left to the browser: it pastes the text, if there is any, and nothing into a disabled field.
    if (reading || disabled) return;
    const picture = pastedPicture(e.clipboardData);
    if (!picture) return;
    e.preventDefault();
    // One line, as the input itself makes of pasted text.
    const otherText = e.clipboardData.getData("text/plain").trim().replace(/\r\n|\r|\n/g, " ");
    void readPicture(picture, otherText);
  }

  return (
    <div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label={label}>
            <input
              className={inputCls}
              placeholder="Address or name.rxd"
              value={control.text}
              onChange={(e) => {
                setPictureError(null);
                control.setText(e.target.value);
              }}
              onPaste={onPaste}
              disabled={disabled}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </div>
        <Button
          variant="subtle"
          className="shrink-0 px-3"
          onClick={() => fileInput.current?.click()}
          busy={reading}
          disabled={disabled}
        >
          {reading ? "Reading…" : "QR picture"}
        </Button>
        <input
          ref={fileInput}
          type="file"
          hidden
          accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
          onChange={(e) => {
            const picture = e.target.files?.[0];
            e.target.value = ""; // or choosing the same file again would be no change
            if (picture) void readPicture(picture);
          }}
        />
      </div>
      {/* Outside the label, or a click on the address would focus the input. */}
      {state.kind === "invalid" && (
        <div className="mt-2">
          <ErrorNote text={state.reason} />
        </div>
      )}
      {pictureError && (
        <div className="mt-2">
          <ErrorNote text={pictureError} />
        </div>
      )}
      {state.kind === "name" && (
        <div className="mt-2 space-y-2">
          <NameStatus
            name={state.name}
            lookup={state.lookup}
            accepted={state.accepted}
            onAccept={control.accept}
            disabled={disabled}
          />
        </div>
      )}
    </div>
  );
}

function NameStatus({
  name,
  lookup,
  accepted,
  onAccept,
  disabled,
}: {
  name: string;
  lookup: "off" | "resolving" | NameResolution;
  accepted: boolean;
  onAccept: () => void;
  disabled: boolean;
}) {
  if (lookup === "off") {
    return <p className="text-[12px] text-muted">Name lookups are off. Turn them on in Settings.</p>;
  }
  if (lookup === "resolving") return <p className="break-words text-[12px] text-muted">{`Looking up ${name}…`}</p>;
  if (lookup.status === "notfound") return <ErrorNote text={`No one has registered ${name}`} />;
  if (lookup.status === "unavailable") {
    return <ErrorNote text={`Couldn't look up ${name}. Check your connection, or paste the address`} />;
  }
  if (lookup.status === "conflict") {
    return (
      <>
        <ErrorNote text={`The two lookups disagree about ${name}, so it can't be paid by name.`} />
        {lookup.answers.map((a) => (
          <p key={a.host} className="break-all text-[12px] text-bad">
            {`${a.host}: ${a.address === "unregistered" ? "not registered" : a.address}`}
          </p>
        ))}
      </>
    );
  }
  return (
    <>
      <div className="rounded-lg border border-line bg-panel px-3 py-2">
        <div className="break-words text-[12px] text-muted">{`${name} pays to`}</div>
        <div className="flex items-center gap-1">
          <span className="break-all font-mono text-[12px]">{lookup.address}</span>
          <CopyButton text={lookup.address} />
        </div>
        {lookup.status === "agreed" && <div className="text-[12px] text-good">Both lookups agree</div>}
        {lookup.expires !== undefined && (
          <div className="text-[12px] text-faint">{`Registered until ${formatDate(lookup.expires)}`}</div>
        )}
      </div>
      {lookup.inGrace && (
        <p className="text-[12px] text-warn">This name has expired and is in its 30 day grace period.</p>
      )}
      {lookup.status === "single" && (
        <>
          <p className="text-[12px] text-warn">
            {`Only ${lookup.answered[0]} answered. Check this address with the person you are paying.`}
          </p>
          {!accepted && (
            <Button variant="subtle" className="px-3 py-1.5 text-[12.5px]" onClick={onAccept} disabled={disabled}>
              Use this address
            </Button>
          )}
        </>
      )}
    </>
  );
}
