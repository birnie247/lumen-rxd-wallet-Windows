/**
 * The wallet reads the destination back out of the transaction it signed. Here
 * the SDK's builder is made to sign other outputs than it was asked for.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ftScript, nftScript, p2pkhScript, radiantjs, type BuildTxParams } from "@radiant-core/sdk";
import type { TokenHolding } from "./walletService";
import { makeWallet, OTHER_ADDRESS, RXD, utxoFor } from "../test/fixtures";

type Output = BuildTxParams["outputs"][number];
const builder = vi.hoisted(() => ({
  /** What the builder signs in place of the first output it was given. */
  swap: null as ((asked: any) => any) | null,
  /** The ID the builder gives, in place of the one its transaction has. */
  txid: null as string | null,
  /** Whom the SDK's token scripts pay, in place of the address they were asked for. */
  tokenOwner: null as string | null,
}));

vi.mock("@radiant-core/sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@radiant-core/sdk")>();
  return {
    ...sdk,
    buildTx: (params: BuildTxParams) => {
      const [first, ...rest] = params.outputs;
      const built = sdk.buildTx({
        ...params,
        outputs: [builder.swap ? builder.swap(first) : first, ...rest],
      });
      return builder.txid ? { ...built, txid: builder.txid } : built;
    },
    nftScript: (address: string, ref: string) => sdk.nftScript(builder.tokenOwner ?? address, ref),
    ftScript: (address: string, ref: string) => sdk.ftScript(builder.tokenOwner ?? address, ref),
  };
});

afterEach(() => {
  builder.swap = null;
  builder.txid = null;
  builder.tokenOwner = null;
});

const NOT_THE_DESTINATION =
  "Internal error: the signed transaction does not pay the address entered";
const NOT_THE_AMOUNT = "Internal error: the signed payment does not pay the amount entered";
const NOT_ITS_ID = "Internal error: the signed payment's ID does not match its bytes";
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

  it("stops when the output's script is not the standard one, though its address reads the same", () => {
    const svc = makeWallet();
    const utxos = [utxoFor(svc.addresses[0], 10n * RXD)];
    const { address } = svc.addresses[1];
    // A signature and the destination's public key: what an input that spends its coin carries.
    const spend = svc.buildPayment([utxoFor(svc.addresses[1], 10n * RXD)], OTHER_ADDRESS, RXD);
    const { script } = new radiantjs.Transaction(spend.hex).inputs[0];
    expect(radiantjs.Address.fromScript(script, "mainnet").toString()).toBe(address);

    builder.swap = (asked: Output) => ({ ...asked, script: script.toHex() });
    expect(() => svc.buildPayment(utxos, address, RXD)).toThrow(NOT_THE_DESTINATION);
  });

  it.each([
    ["less", RXD - 1n],
    ["more", RXD + 1n],
  ])("stops when the signed output pays %s than the amount", (_, value) => {
    const svc = makeWallet();
    builder.swap = (asked: Output) => ({ ...asked, value });
    expect(() =>
      svc.buildPayment([utxoFor(svc.addresses[0], 10n * RXD)], OTHER_ADDRESS, RXD),
    ).toThrow(NOT_THE_AMOUNT);
  });

  it("stops when the payment's ID is not the ID of the signed bytes", () => {
    const svc = makeWallet();
    builder.txid = "cd".repeat(32);
    expect(() =>
      svc.buildPayment([utxoFor(svc.addresses[0], 10n * RXD)], OTHER_ADDRESS, RXD),
    ).toThrow(NOT_ITS_ID);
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

  it("stops when the script asked for pays another address, and is signed as asked", () => {
    builder.tokenOwner = makeWallet().addresses[1].address;
    expect(transfer).toThrow(NOT_THE_DESTINATION);
  });

  it("stops when the transfer's ID is not the ID of the signed bytes", () => {
    builder.txid = "cd".repeat(32);
    expect(transfer).toThrow(NOT_ITS_ID);
  });
});
