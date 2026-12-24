/**
 * The wallet reads the destination back out of the transaction it signed. Here
 * the SDK's builder is made to sign other outputs than it was asked for.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ftScript, nftScript, p2pkhScript, type BuildTxParams } from "@radiant-core/sdk";
import type { TokenHolding } from "./walletService";
import { makeWallet, OTHER_ADDRESS, RXD, utxoFor } from "../test/fixtures";

type Output = BuildTxParams["outputs"][number];
/** What the builder signs in place of the first output it was given. */
const builder = vi.hoisted(() => ({ swap: null as ((asked: any) => any) | null }));

vi.mock("@radiant-core/sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@radiant-core/sdk")>();
  return {
    ...sdk,
    buildTx: (params: BuildTxParams) => {
      const [first, ...rest] = params.outputs;
      return sdk.buildTx({ ...params, outputs: [builder.swap ? builder.swap(first) : first, ...rest] });
    },
  };
});

afterEach(() => {
  builder.swap = null;
});

const NOT_THE_DESTINATION =
  "Internal error: the signed transaction does not pay the address entered";
const REF = "11".repeat(32) + "00000000";
const OTHER_REF = "22".repeat(32) + "00000000";

describe("a signed payment that is not the one asked for", () => {
  it("stops when the signed transaction pays another address", () => {
    const svc = makeWallet();
    const utxos = [utxoFor(svc.addresses[0], 10n * RXD)];
    const thief = svc.addresses[1].address;
    expect(svc.buildPayment(utxos, OTHER_ADDRESS, RXD).to).toBe(OTHER_ADDRESS);
    builder.swap = (asked: Output) => ({ ...asked, script: p2pkhScript(thief) });
    expect(() => svc.buildPayment(utxos, OTHER_ADDRESS, RXD)).toThrow(NOT_THE_DESTINATION);
  });
});

describe.each(["nft", "ft"] as const)("a signed %s transfer that is not the one asked for", (kind) => {
  const tokenScript = kind === "nft" ? nftScript : ftScript;

  function transfer() {
    const svc = makeWallet();
    const owner = svc.addresses[0].address;
    const token: TokenHolding = {
      txid: "ab".repeat(32),
      vout: 0,
      value: 1000n,
      script: tokenScript(owner, REF),
      kind,
      refDisplay: "x:0",
      ownerAddress: owner,
      mintedConfirmed: true,
    };
    return svc.buildTokenTransfer([utxoFor(svc.addresses[0], RXD)], token, OTHER_ADDRESS);
  }

  it("stops when the signed transfer's token output is not the destination's", () => {
    expect(transfer().to).toBe(OTHER_ADDRESS);
    const thief = makeWallet().addresses[1].address;
    builder.swap = (asked: Output) => ({ ...asked, script: tokenScript(thief, REF) });
    expect(transfer).toThrow(NOT_THE_DESTINATION);
  });

  it("stops when the destination gets another token", () => {
    builder.swap = (asked: Output) => ({ ...asked, script: tokenScript(OTHER_ADDRESS, OTHER_REF) });
    expect(transfer).toThrow(NOT_THE_DESTINATION);
  });

  it("stops when the destination does not get the token's whole value", () => {
    builder.swap = (asked: Output) => ({ ...asked, value: 999n });
    expect(transfer).toThrow(NOT_THE_DESTINATION);
  });

  it("stops when the destination gets plain RXD in place of the token", () => {
    builder.swap = (asked: Output) => ({ ...asked, script: p2pkhScript(OTHER_ADDRESS) });
    expect(transfer).toThrow(NOT_THE_DESTINATION);
  });
});
