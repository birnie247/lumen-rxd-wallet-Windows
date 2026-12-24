import { describe, expect, it, vi } from "vitest";
import {
  buildTx,
  ftScript,
  nftScript,
  p2pkhScript,
  parseFtScript,
  parseNftScript,
  radiantjs,
  type DerivedKey,
} from "@radiant-core/sdk";
import { tokenScriptHashesFor, type TokenHolding, type WalletService } from "./walletService";
import { GENESIS } from "./network";
import {
  coin,
  inputsVerify,
  makeWallet,
  OTHER_ADDRESS,
  P2SH_ADDRESS,
  RXD,
  spentBy,
  utxoFor,
} from "../test/fixtures";

const REF = "11".repeat(32) + "00000000";

/** A signed transaction whose output 0 is a token for `owner`. */
function mintTo(owner: DerivedKey, kind: "nft" | "ft", value: bigint) {
  const funding = utxoFor(owner, RXD);
  return buildTx({
    address: owner.address,
    wif: owner.wif,
    inputs: [{ txid: funding.txid, vout: 0, value: funding.value, script: funding.script }],
    outputs: [
      { script: kind === "nft" ? nftScript(owner.address, REF) : ftScript(owner.address, REF), value },
    ],
    feeRate: 10_000n,
    addChange: true,
  });
}

/** A server with no RXD activity at all, listing `rows` under token scripthashes. */
function serve(
  svc: WalletService,
  tokenRows: Map<string, { txid: string; vout: number; value: bigint; height: number }[]>,
  history: Map<string, { tx_hash: string; height: number }[]>,
  txs: Map<string, string>,
) {
  vi.spyOn(svc.client, "connect").mockResolvedValue();
  vi.spyOn(svc.client, "getBalance").mockResolvedValue({ confirmed: 0n, unconfirmed: 0n });
  vi.spyOn(svc.client, "listUnspent").mockImplementation(async (key: string) =>
    (tokenRows.get(key) ?? []).map((r) => ({ ...r, script: "", refs: [] })),
  );
  vi.spyOn(svc.client, "getHistory").mockImplementation(async (key: string) => history.get(key) ?? []);
  vi.spyOn(svc.client, "getTransaction").mockImplementation(async (txid: string) => {
    const hex = txs.get(txid);
    if (!hex) throw new Error("No such mempool or blockchain transaction");
    return hex;
  });
  vi.spyOn(svc.client, "request").mockImplementation(async (method: string) => {
    if (method === "server.features") return { genesis_hash: GENESIS.mainnet };
    throw new Error("not served");
  });
}

describe("finding tokens", () => {
  it("finds an NFT sent to a fresh address that has no RXD history", async () => {
    const svc = makeWallet();
    const owner = svc.addresses[0];
    const mint = mintTo(owner, "nft", 1000n);
    const nftHash = tokenScriptHashesFor(owner.address)[0].hash;
    serve(
      svc,
      new Map([[nftHash, [{ txid: mint.txid, vout: 0, value: 1000n, height: 500 }]]]),
      new Map([[nftHash, [{ tx_hash: mint.txid, height: 500 }]]]),
      new Map([[mint.txid, mint.hex]]),
    );
    const scan = await svc.scan();
    expect(scan.tokens).toHaveLength(1);
    expect(scan.tokens[0]).toMatchObject({ kind: "nft", value: 1000n, ownerAddress: owner.address });
  });

  it("lists every token output the indexes named, also one it could not read", async () => {
    const svc = makeWallet();
    const owner = svc.addresses[0];
    const mint = mintTo(owner, "nft", 1000n);
    const unread = "cd".repeat(32);
    const nftHash = tokenScriptHashesFor(owner.address)[0].hash;
    serve(
      svc,
      new Map([
        [
          nftHash,
          [
            { txid: mint.txid, vout: 0, value: 1000n, height: 500 },
            { txid: unread, vout: 3, value: 1000n, height: 501 },
          ],
        ],
      ]),
      new Map(),
      new Map([[mint.txid, mint.hex]]),
    );
    const scan = await svc.scan();
    expect(scan.tokens.map((t) => t.txid)).toEqual([mint.txid]);
    expect(scan.listedTokens).toEqual([`${mint.txid}:0`, `${unread}:3`]);
  });

  it("refuses a token body that does not hash to its txid", async () => {
    const svc = makeWallet();
    const owner = svc.addresses[0];
    const mint = mintTo(owner, "nft", 1000n);
    const forged = new radiantjs.Transaction(mint.hex);
    forged.outputs[0].satoshis = 5000;
    const nftHash = tokenScriptHashesFor(owner.address)[0].hash;
    serve(
      svc,
      new Map([[nftHash, [{ txid: mint.txid, vout: 0, value: 5000n, height: 500 }]]]),
      new Map(),
      new Map([[mint.txid, forged.toString()]]),
    );
    expect((await svc.scan()).tokens).toHaveLength(0);
  });

  it("refuses a listed output whose script belongs to someone else", async () => {
    const svc = makeWallet();
    const owner = svc.addresses[0];
    const foreign = mintTo({ ...owner, address: OTHER_ADDRESS }, "nft", 1000n);
    const nftHash = tokenScriptHashesFor(owner.address)[0].hash;
    serve(
      svc,
      new Map([[nftHash, [{ txid: foreign.txid, vout: 0, value: 1000n, height: 500 }]]]),
      new Map(),
      new Map([[foreign.txid, foreign.hex]]),
    );
    expect((await svc.scan()).tokens).toHaveLength(0);
  });
});

describe("transferring a token", () => {
  function holding(owner: DerivedKey, kind: "nft" | "ft", value: bigint): TokenHolding {
    const mint = mintTo(owner, kind, value);
    return {
      txid: mint.txid,
      vout: 0,
      value,
      script: mint.outputs[0].script,
      kind,
      refDisplay: "x:0",
      ownerAddress: owner.address,
      mintedConfirmed: true,
    };
  }

  it("signs the token and the fee inputs with their own keys", () => {
    const svc = makeWallet(1);
    const token = holding(svc.addresses[0], "nft", 1000n);
    const funding = [utxoFor(svc.addresses[1], RXD)];
    const plan = svc.buildTokenTransfer(funding, token, OTHER_ADDRESS);
    const spent = [{ ...funding[0], txid: token.txid, vout: 0, value: 1000n, script: token.script }, ...funding];
    expect(inputsVerify(plan.hex, spent)).toBe(true);
    const tx = new radiantjs.Transaction(plan.hex);
    expect(tx.outputs[0].script.toHex()).toBe(nftScript(OTHER_ADDRESS, REF));
    expect(BigInt(tx.outputs[0].satoshis)).toBe(1000n);
  });

  it("keeps an FT's whole amount and ref", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "ft", 21_000_000n);
    const plan = svc.buildTokenTransfer([utxoFor(svc.addresses[0], RXD)], token, OTHER_ADDRESS);
    const tx = new radiantjs.Transaction(plan.hex);
    expect(tx.outputs[0].script.toHex()).toBe(ftScript(OTHER_ADDRESS, REF));
    expect(BigInt(tx.outputs[0].satoshis)).toBe(21_000_000n);
    expect(plan.fee).toBeGreaterThanOrEqual(BigInt(plan.hex.length / 2) * 10_000n);
  });

  it.each(["nft", "ft"] as const)(
    "shows the token's destination read back from the signed transaction (%s)",
    (kind) => {
      const svc = makeWallet();
      const token = holding(svc.addresses[0], kind, 1000n);
      const funding = [utxoFor(svc.addresses[0], RXD)];
      const plan = svc.buildTokenTransfer(funding, token, ` ${OTHER_ADDRESS} `);
      const script = new radiantjs.Transaction(plan.hex).outputs[0].script.toHex();
      const { addressHash } = kind === "nft" ? parseNftScript(script) : parseFtScript(script);
      expect(p2pkhScript(plan.to)).toBe(`76a914${addressHash}88ac`);
      expect(plan.to).toBe(OTHER_ADDRESS);
    },
  );

  it("names its first fee input, never the token, as its coin", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "nft", 1000n);
    const funding = [{ ...utxoFor(svc.addresses[0], RXD), vout: 5 }];
    const plan = svc.buildTokenTransfer(funding, token, OTHER_ADDRESS);
    const [tokenInput, feeInput] = new radiantjs.Transaction(plan.hex).inputs;
    expect(tokenInput.prevTxId.toString("hex")).toBe(token.txid);
    expect(plan.coin).toBe(`${feeInput.prevTxId.toString("hex")}:${feeInput.outputIndex}`);
  });

  it("spells its coin's ID in lowercase when the server spelled it in capitals", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "nft", 1000n);
    const funding = [{ ...utxoFor(svc.addresses[0], RXD), txid: "AB".repeat(32), vout: 5 }];
    const plan = svc.buildTokenTransfer(funding, token, OTHER_ADDRESS);
    expect(plan.coin).toBe(`${"ab".repeat(32)}:5`);
    // The same coin the signed transaction pays its fee with.
    const feeInput = new radiantjs.Transaction(plan.hex).inputs[1];
    expect(plan.coin).toBe(`${feeInput.prevTxId.toString("hex")}:${feeInput.outputIndex}`);
  });

  it("pays a transfer's fee with the required coin", () => {
    const svc = makeWallet(1);
    const token = holding(svc.addresses[0], "nft", 1000n);
    const large = utxoFor(svc.addresses[0], 10n * RXD);
    const small = { ...utxoFor(svc.addresses[1], RXD), vout: 5 };
    const utxos = [large, small];
    // Left to itself, the wallet pays the fee from the large coin.
    expect(spentBy(svc.buildTokenTransfer(utxos, token, OTHER_ADDRESS).hex)).toEqual([
      `${token.txid}:0`,
      coin(large),
    ]);

    const plan = svc.buildTokenTransfer(utxos, token, OTHER_ADDRESS, coin(small));
    expect(spentBy(plan.hex)).toEqual([`${token.txid}:0`, coin(small)]);
    expect(plan.coin).toBe(coin(small));
    expect(plan.fee).toBeGreaterThanOrEqual(BigInt(plan.hex.length / 2) * 10_000n);
    // The token goes as before: whole, with its ref.
    const [sent] = new radiantjs.Transaction(plan.hex).outputs;
    expect(sent.script.toHex()).toBe(nftScript(OTHER_ADDRESS, REF));
    expect(BigInt(sent.satoshis)).toBe(1000n);
    const spent = [{ ...large, txid: token.txid, vout: 0, value: 1000n, script: token.script }, ...utxos];
    expect(inputsVerify(plan.hex, spent)).toBe(true);
  });

  it("adds other coins to a transfer's fee when the required coin is too small", () => {
    const svc = makeWallet(1);
    const token = holding(svc.addresses[0], "ft", 21_000_000n);
    const large = utxoFor(svc.addresses[0], 10n * RXD);
    const tiny = utxoFor(svc.addresses[1], 1000n);
    const utxos = [large, tiny];
    const plan = svc.buildTokenTransfer(utxos, token, OTHER_ADDRESS, coin(tiny));
    expect(spentBy(plan.hex)).toEqual([`${token.txid}:0`, coin(tiny), coin(large)]);
    expect(plan.coin).toBe(coin(tiny));
    expect(plan.fee).toBeGreaterThanOrEqual(BigInt(plan.hex.length / 2) * 10_000n);
    const spent = [{ ...large, txid: token.txid, vout: 0, value: 21_000_000n, script: token.script }, ...utxos];
    expect(inputsVerify(plan.hex, spent)).toBe(true);
  });

  it("refuses a transfer whose required coin is not in the wallet, or carries a token", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "nft", 1000n);
    const large = utxoFor(svc.addresses[0], 10n * RXD);
    const small = utxoFor(svc.addresses[0], RXD);
    const marked = { ...small, refs: [{ ref: "y", type: "single" }] };
    // With no RXD at all, too: the coin is what stops it, not the empty wallet.
    for (const utxos of [[large], [large, marked], []]) {
      expect(() => svc.buildTokenTransfer(utxos, token, OTHER_ADDRESS, coin(small))).toThrow(
        /^Internal error: the coin an earlier payment used is not spendable$/,
      );
    }
  });

  it("refuses a 3… (P2SH) destination, which would burn the token", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "nft", 1000n);
    expect(() =>
      svc.buildTokenTransfer([utxoFor(svc.addresses[0], RXD)], token, P2SH_ADDRESS),
    ).toThrow(/P2PKH/);
  });

  it("says plainly when there is no RXD for the fee", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "nft", 1000n);
    expect(() => svc.buildTokenTransfer([], token, OTHER_ADDRESS)).toThrow(/network fee/);
  });

  it("never uses another token's output to pay the fee", () => {
    const svc = makeWallet();
    const token = holding(svc.addresses[0], "nft", 1000n);
    const other = { ...utxoFor(svc.addresses[0], RXD), script: p2pkhScript(svc.addresses[0].address), refs: [{ ref: "y", type: "single" }] };
    expect(() => svc.buildTokenTransfer([other as any], token, OTHER_ADDRESS)).toThrow(/network fee/);
  });
});
