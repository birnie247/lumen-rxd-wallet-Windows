/**
 * Destination address checks.
 *
 * The SDK's `p2pkhScript` ignores the address type, so a `3…` (P2SH) address
 * comes back as a P2PKH script on the script hash. No key can spend that, so
 * the money is burned, yet the network accepts and confirms it. Radiant uses
 * Bitcoin's base58 prefixes, so a Bitcoin `3…` address pasted by mistake
 * decodes fine. Every destination, RXD or token, is checked here first.
 */
import { radiantjs, type NetworkName } from "@radiant-core/sdk";

export type AddressCheck = { ok: true } | { ok: false; error: string };

/** radiantjs decodes testnet and regtest prefixes as "testnet" (they are shared). */
function networkMatches(decoded: string, network: NetworkName): boolean {
  if (network === "mainnet") return decoded === "livenet";
  return decoded === "testnet" || decoded === "regtest";
}

export function checkAddress(address: string, network: NetworkName): AddressCheck {
  const value = address.trim();
  if (!value) return { ok: false, error: "Enter a destination address" };

  let decoded: { network: { name: string }; type: string };
  try {
    decoded = new radiantjs.Address(value);
  } catch {
    return { ok: false, error: "Not a valid Radiant address (bad checksum or length)" };
  }
  if (!networkMatches(decoded.network.name, network)) {
    return {
      ok: false,
      error:
        network === "mainnet"
          ? "That is a testnet address, and this wallet is on mainnet"
          : "That is a mainnet address, and this wallet is on testnet",
    };
  }
  if (decoded.type !== "pubkeyhash") {
    return {
      ok: false,
      error:
        "Unsupported address type: this wallet pays P2PKH addresses only. A 3… address would burn the funds.",
    };
  }
  return { ok: true };
}
