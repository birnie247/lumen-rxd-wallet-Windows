import { describe, expect, it } from "vitest";
import { HDWallet } from "@radiant-core/sdk";
import { checkAddress } from "./address";
import { P2SH_ADDRESS, TEST_MNEMONIC } from "../test/fixtures";

const mainnet = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 512 })
  .deriveRange(0, 1, 0)[0].address;
const testnet = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "testnet", coinType: 512 })
  .deriveRange(0, 1, 0)[0].address;

describe("checkAddress", () => {
  it("accepts a mainnet P2PKH address, trimmed", () => {
    expect(checkAddress(`  ${mainnet} `, "mainnet")).toEqual({ ok: true });
  });

  it("refuses a 3… (P2SH) address", () => {
    const r = checkAddress(P2SH_ADDRESS, "mainnet");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/P2PKH/);
  });

  it("refuses a testnet address on mainnet, and a mainnet one on testnet", () => {
    expect(checkAddress(testnet, "mainnet").ok).toBe(false);
    expect(checkAddress(mainnet, "testnet").ok).toBe(false);
    expect(checkAddress(testnet, "testnet")).toEqual({ ok: true });
  });

  it("refuses a bad checksum and an empty string", () => {
    const flipped = mainnet.slice(0, -1) + (mainnet.endsWith("a") ? "b" : "a");
    expect(checkAddress(flipped, "mainnet").ok).toBe(false);
    expect(checkAddress("   ", "mainnet").ok).toBe(false);
  });
});
