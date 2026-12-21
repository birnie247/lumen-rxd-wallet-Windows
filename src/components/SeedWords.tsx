import type { CaptureBlock } from "../lib/screenCapture";

/**
 * The words of a recovery phrase, drawn only once screen capture is blocked
 * (see useScreenCaptureBlock). They cannot be selected or copied: a copy
 * reaches the clipboard history and, with clipboard sync, other devices.
 */
export function SeedWords({ words, capture }: { words: string[]; capture: CaptureBlock }) {
  if (capture === "pending") {
    return <p className="py-6 text-center text-[12.5px] text-faint">Hiding this window from screen capture…</p>;
  }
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
      {capture === "unavailable" && (
        <p className="mt-3 text-[12px] text-warn">
          This window could not be hidden from screen capture. Do not share or record your
          screen while the phrase is shown.
        </p>
      )}
    </>
  );
}
