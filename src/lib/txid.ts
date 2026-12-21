/**
 * Transaction ids from raw bytes.
 *
 * A server can hand back any bytes for a txid. Only bytes that hash to the txid
 * are that transaction, so every body the wallet reads is checked here first.
 * Radiant v3 transactions hash a different preimage and never match, so they
 * are refused too (as in the Android wallet).
 */
import { radiantjs } from "@radiant-core/sdk";

// radiantjs accepts only its own Buffer class, so use that one.
const RjsBuffer = radiantjs.deps.Buffer;

/** The txid of a raw transaction: SHA256d of its bytes, byte-reversed. */
export function txidOfRaw(hex: string): string | null {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  const digest = radiantjs.crypto.Hash.sha256sha256(RjsBuffer.from(hex, "hex"));
  return RjsBuffer.from(digest).reverse().toString("hex");
}

/** True when `raw` is a hex body whose hash is `txid`. */
export function bodyMatchesTxid(raw: unknown, txid: string): raw is string {
  return typeof raw === "string" && txidOfRaw(raw) === txid.trim().toLowerCase();
}
