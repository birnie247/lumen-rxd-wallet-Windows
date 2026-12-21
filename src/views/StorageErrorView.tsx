/**
 * Shown when the wallet file exists but cannot be read. The app stops here:
 * offering Create or Restore would invite a new wallet over the damaged file,
 * which may still hold the only copy of the vault.
 */
import { useApp } from "../state/AppContext";
import { Button, RadiantMark } from "../components/ui";

export function StorageErrorView() {
  const { error } = useApp();
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="w-full max-w-[520px] space-y-4 text-center">
        <div className="flex justify-center">
          <RadiantMark size={46} />
        </div>
        <h1 className="text-lg font-semibold">Lumen can't open its wallet file</h1>
        <p className="break-words text-[13px] text-bad">{error}</p>
        <p className="text-[12.5px] leading-relaxed text-muted">
          Nothing was changed. If the file can't be repaired, move it somewhere else and
          start the app again: your 12-word recovery phrase restores the wallet.
        </p>
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </div>
    </div>
  );
}
