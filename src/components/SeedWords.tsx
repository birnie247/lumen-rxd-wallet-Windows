import { captureMayBeSeen, type CaptureBlock } from "../lib/screenCapture";

/**
 * The words of a recovery phrase, drawn only once screen capture is blocked
 * (see useScreenCaptureBlock). They cannot be selected or copied: a copy
 * reaches the clipboard history and, with clipboard sync, other devices.
 */
export function SeedWords({ words, capture }: { words: string[]; capture: CaptureBlock }) {
  if (capture === "pending") return <CapturePending />;
  return (
    <>
      <div
        data-testid="seed-grid"
        className="grid select-none grid-cols-3 gap-2"
        onCopy={(e) => e.preventDefault()}
        onCut={(e) => e.preventDefault()}
        onDragStart={(e) => e.preventDefault()}
      >
        {words.map((w, i) => (
          <div
            key={i}
            className="flex items-center gap-2 rounded-lg bg-panel px-2.5 py-1.5 font-mono text-[13px]"
          >
            <span className="w-5 shrink-0 text-right text-faint">{i + 1}.</span>
            <span data-testid="seed-word">{w}</span>
          </div>
        ))}
      </div>
      <CaptureWarning capture={capture} />
    </>
  );
}

export function CapturePending() {
  return <p className="py-6 text-center text-[12.5px] text-faint">Hiding this window from screen capture…</p>;
}

/** Shown when the block failed, and always on macOS, where it can be bypassed. */
export function CaptureWarning({ capture }: { capture: CaptureBlock }) {
  if (capture === "unavailable") {
    return (
      <p className="mt-3 text-[12px] text-warn">
        This window could not be hidden from screen capture. Do not share or record your
        screen while the phrase is shown.
      </p>
    );
  }
  if (captureMayBeSeen()) {
    return (
      <p className="mt-3 text-[12px] text-warn">
        Screen sharing and recording apps on recent macOS can still capture this window. Do
        not share or record your screen while the phrase is shown.
      </p>
    );
  }
  return null;
}
