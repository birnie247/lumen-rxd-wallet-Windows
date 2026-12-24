import { describe, expect, it, vi } from "vitest";
import { nftScript, radiantjs } from "@radiant-core/sdk";
import { GENESIS } from "./network";
import type { WalletService } from "./walletService";
import {
  coin,
  inputsVerify,
  makeWallet,
  OTHER_ADDRESS,
  outputTotal,
  P2SH_ADDRESS,
  RXD,
  spentBy,
  utxoFor,
} from "../test/fixtures";

/** A stand-in server on `genesis`'s chain; `answer` replies to every other request. */
function serverOn(
  svc: WalletService,
  genesis: string,
  answer: () => Promise<unknown> = async () => {
    throw new Error("not served");
  },
) {
  const server = { genesis };
  const connect = vi.spyOn(svc.client, "connect").mockResolvedValue();
  const request = vi.spyOn(svc.client, "request").mockImplementation(async (method: string) =>
    method === "server.features" ? { genesis_hash: server.genesis } : answer(),
  );
  return {
    asked: (method: string) => request.mock.calls.filter(([m]) => m === method).length,
    /** The socket dropped: the next connect opens a new one, to a server on `next`'s chain. */
    dropped(next: string) {
      connect.mockImplementationOnce(async () => {
        server.genesis = next;
        svc.client.onReconnect?.();
      });
    },
  };
}

describe("building a payment", () => {
  it("refuses a 3… (P2SH) destination", () => {
    const svc = makeWallet();
    const utxos = [utxoFor(svc.addresses[0], 10n * RXD)];
    expect(() => svc.buildPayment(utxos, P2SH_ADDRESS, RXD)).toThrow(/P2PKH/);
  });

  it("reports the fee and change the transaction really has", () => {
    const svc = makeWallet();
    const utxos = [utxoFor(svc.addresses[0], 10n * RXD)];
    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, RXD);
    const paid = outputTotal(plan.hex);
    expect(plan.fee).toBe(10n * RXD - paid);
    expect(plan.change).toBe(paid - RXD);
    expect(plan.txid).toBe(new radiantjs.Transaction(plan.hex).hash);
    expect(plan.outputs[0]).toMatchObject({ address: OTHER_ADDRESS, value: RXD, own: false });
  });

  it("signs inputs from several addresses, each with its own key", () => {
    const svc = makeWallet(2);
    const utxos = [0, 1, 2].map((i) => utxoFor(svc.addresses[i], RXD / 2n));
    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, RXD);
    expect(new radiantjs.Transaction(plan.hex).inputs.length).toBe(3);
    expect(inputsVerify(plan.hex, utxos)).toBe(true);
  });

  it("flags a payment to one of the wallet's own addresses", () => {
    const svc = makeWallet();
    const utxos = [utxoFor(svc.addresses[0], 10n * RXD)];
    const plan = svc.buildPayment(utxos, svc.currentAddress.address, RXD);
    expect(plan.outputs[0].own).toBe(true);
  });

  it("shows the destination read back from the signed transaction", () => {
    const svc = makeWallet();
    const plan = svc.buildPayment([utxoFor(svc.addresses[0], 10n * RXD)], ` ${OTHER_ADDRESS} `, RXD);
    const [first] = new radiantjs.Transaction(plan.hex).outputs;
    expect(plan.to).toBe(radiantjs.Address.fromScript(first.script, "mainnet").toString());
    expect(plan.to).toBe(OTHER_ADDRESS);
  });

  it("names its first RXD input as its coin", () => {
    const svc = makeWallet(1);
    const utxos = [0, 1].map((i) => ({ ...utxoFor(svc.addresses[i], RXD), vout: i + 3 }));
    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, RXD + RXD / 2n);
    const [first] = new radiantjs.Transaction(plan.hex).inputs;
    expect(plan.coin).toBe(`${first.prevTxId.toString("hex")}:${first.outputIndex}`);
  });

  it("spells its coin's ID in lowercase when the server spelled it in capitals", () => {
    const svc = makeWallet();
    const utxo = { ...utxoFor(svc.addresses[0], 10n * RXD), txid: "AB".repeat(32), vout: 2 };
    const plan = svc.buildPayment([utxo], OTHER_ADDRESS, RXD);
    expect(plan.coin).toBe(`${"ab".repeat(32)}:2`);
    // The same coin the signed transaction spends.
    const [first] = new radiantjs.Transaction(plan.hex).inputs;
    expect(plan.coin).toBe(`${first.prevTxId.toString("hex")}:${first.outputIndex}`);
  });
});

describe("Max", () => {
  it.each([1, 5, 12])("sends everything from %i outputs, with no change", (n) => {
    const svc = makeWallet();
    const utxos = Array.from({ length: n }, () => utxoFor(svc.addresses[0], 2n * RXD));
    const max = svc.maxSendable(utxos);
    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, max);
    const tx = new radiantjs.Transaction(plan.hex);
    expect(tx.outputs.length).toBe(1);
    expect(plan.amount + plan.fee).toBe(BigInt(n) * 2n * RXD);
    // Never below the network floor of 10,000 photons per byte.
    expect(plan.fee).toBeGreaterThanOrEqual(BigInt(plan.hex.length / 2) * 10_000n);
    expect(inputsVerify(plan.hex, utxos)).toBe(true);
  });

  it("is zero when nothing can cover the fee", () => {
    const svc = makeWallet();
    expect(svc.maxSendable([utxoFor(svc.addresses[0], 1000n)])).toBe(0n);
    expect(svc.maxSendable([])).toBe(0n);
  });
});

describe("a payment that must spend a given coin", () => {
  const REFUSED = /^Internal error: the coin an earlier payment used is not spendable$/;
  /** The network's floor: 10,000 photons for each byte of the transaction. */
  const feeFloor = (hex: string) => BigInt(hex.length / 2) * 10_000n;

  /** A wallet with a large coin and a small one, on two addresses. */
  function funded() {
    const svc = makeWallet(1);
    const large = utxoFor(svc.addresses[0], 10n * RXD);
    const small = utxoFor(svc.addresses[1], RXD);
    return { svc, large, small, utxos: [large, small] };
  }

  it("spends the required coin, first, and names it as the plan's coin", () => {
    const { svc, large, small, utxos } = funded();
    // Left to itself, the wallet pays this from the large coin alone.
    expect(spentBy(svc.buildPayment(utxos, OTHER_ADDRESS, 2n * RXD).hex)).toEqual([coin(large)]);

    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, 2n * RXD, coin(small));
    expect(spentBy(plan.hex)).toEqual([coin(small), coin(large)]);
    expect(plan.coin).toBe(coin(small));
    expect(plan.fee).toBe(11n * RXD - outputTotal(plan.hex));
    expect(plan.fee).toBeGreaterThanOrEqual(feeFloor(plan.hex));
    expect(inputsVerify(plan.hex, utxos)).toBe(true);
  });

  it("uses the required coin alone when it covers the payment", () => {
    const { svc, small, utxos } = funded();
    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, RXD / 2n, coin(small));
    expect(spentBy(plan.hex)).toEqual([coin(small)]);
    expect(plan.coin).toBe(coin(small));
    // What the coin has left comes back as change.
    expect(plan.change).toBeGreaterThan(0n);
    expect(plan.amount + plan.fee + plan.change).toBe(RXD);
    expect(plan.fee).toBeGreaterThanOrEqual(feeFloor(plan.hex));
    expect(inputsVerify(plan.hex, utxos)).toBe(true);
  });

  it("adds other coins when the required coin is too small", () => {
    const svc = makeWallet(2);
    const [large, middle, small] = [10n * RXD, 3n * RXD, RXD].map((value, i) =>
      utxoFor(svc.addresses[i], value),
    );
    const utxos = [middle, small, large];
    // What is still missing comes from the largest of the others...
    const two = svc.buildPayment(utxos, OTHER_ADDRESS, 5n * RXD, coin(small));
    expect(spentBy(two.hex)).toEqual([coin(small), coin(large)]);
    // ...and from the next one too, when that is not enough.
    const three = svc.buildPayment(utxos, OTHER_ADDRESS, 12n * RXD, coin(small));
    expect(spentBy(three.hex)).toEqual([coin(small), coin(large), coin(middle)]);
    // A coin that covers the amount, but not the fee with it, is too small as well.
    const forTheFee = svc.buildPayment(utxos, OTHER_ADDRESS, RXD - 1000n, coin(small));
    expect(spentBy(forTheFee.hex)).toEqual([coin(small), coin(large)]);
    for (const plan of [two, three, forTheFee]) {
      expect(plan.coin).toBe(coin(small));
      expect(plan.fee).toBeGreaterThanOrEqual(feeFloor(plan.hex));
      expect(inputsVerify(plan.hex, utxos)).toBe(true);
    }
  });

  it("says there is not enough when the required coin and all the others cannot cover the payment", () => {
    const { svc, small, utxos } = funded();
    expect(() => svc.buildPayment(utxos, OTHER_ADDRESS, 20n * RXD, coin(small))).toThrow(
      /Insufficient funds/,
    );
  });

  it("refuses a required coin that is not in the wallet, or that carries a token", () => {
    const { svc, large, small } = funded();
    // A token's coin, as the server marks one, and as its own script shows it.
    const marked = { ...small, refs: [{ ref: "y", type: "single" }] };
    const token = { ...small, script: nftScript(svc.addresses[1].address, "11".repeat(32) + "00000000") };
    for (const utxos of [[large], [large, marked], [large, token]]) {
      // Whatever the amount: one the other coin covers, and everything (Max).
      for (const amount of [RXD, svc.maxSendable(utxos)]) {
        expect(() => svc.buildPayment(utxos, OTHER_ADDRESS, amount, coin(small))).toThrow(REFUSED);
      }
    }
  });

  it("keeps the required coin in a Max payment", () => {
    const { svc, large, small, utxos } = funded();
    const plan = svc.buildPayment(utxos, OTHER_ADDRESS, svc.maxSendable(utxos), coin(small));
    expect(spentBy(plan.hex)).toEqual([coin(small), coin(large)]);
    expect(plan.coin).toBe(coin(small));
    // Still everything, in one output with no change.
    expect(new radiantjs.Transaction(plan.hex).outputs.length).toBe(1);
    expect(plan.amount + plan.fee).toBe(11n * RXD);
    expect(plan.fee).toBeGreaterThanOrEqual(feeFloor(plan.hex));
    expect(inputsVerify(plan.hex, utxos)).toBe(true);
  });

  it("finds the required coin when the server spelled its ID in capitals", () => {
    const { svc, large, small } = funded();
    const shouted = { ...small, txid: "AB".repeat(32), vout: 2 };
    const recorded = `${"ab".repeat(32)}:2`;
    const plan = svc.buildPayment([large, shouted], OTHER_ADDRESS, RXD / 2n, recorded);
    expect(spentBy(plan.hex)).toEqual([recorded]);
    expect(plan.coin).toBe(recorded);
  });

  it("pays the network's fee rate, however much the required coin has beyond the amount", () => {
    const svc = makeWallet();
    const large = utxoFor(svc.addresses[0], 10n * RXD);
    // From a coin that needs another beside it for the fee to one that pays the
    // fee alone; and, around the fee of a payment from one coin, in steps
    // smaller than the smallest change a transaction keeps.
    const wide = [0n, 1_000_000n, 2_000_000n, 2_460_000n, 3_000_000n, 3_859_999n, 3_860_000n, 5_000_000n];
    const close = Array.from({ length: 21 }, (_, step) => 2_259_000n + BigInt(step) * 100n);
    for (const beyond of [...wide, ...close]) {
      const small = utxoFor(svc.addresses[0], RXD + beyond);
      const plan = svc.buildPayment([large, small], OTHER_ADDRESS, RXD, coin(small));
      expect(spentBy(plan.hex)[0]).toBe(coin(small));
      expect(plan.fee, `with ${beyond} photons beyond the amount`).toBeGreaterThanOrEqual(
        feeFloor(plan.hex),
      );
    }
  });
});

describe("broadcasting", () => {
  function planned() {
    const svc = makeWallet();
    const plan = svc.buildPayment([utxoFor(svc.addresses[0], 10n * RXD)], OTHER_ADDRESS, RXD);
    serverOn(svc, GENESIS.mainnet);
    return { svc, plan };
  }

  it("returns the txid when the server answers with it", async () => {
    const { svc, plan } = planned();
    vi.spyOn(svc.client, "broadcastTx").mockResolvedValue(plan.txid);
    await expect(svc.broadcastPayment(plan)).resolves.toBe(plan.txid);
  });

  it("treats the node's 'transaction already in block chain' as sent", async () => {
    const { svc, plan } = planned();
    vi.spyOn(svc.client, "broadcastTx").mockRejectedValue(
      new Error("transaction already in block chain"),
    );
    await expect(svc.broadcastPayment(plan)).resolves.toBe(plan.txid);
  });

  it("refuses a reply that names another transaction", async () => {
    const { svc, plan } = planned();
    vi.spyOn(svc.client, "broadcastTx").mockResolvedValue("ab".repeat(32));
    await expect(svc.broadcastPayment(plan)).rejects.toThrow(/answered with transaction/);
  });

  it("lets a failed broadcast's error through", async () => {
    const { svc, plan } = planned();
    vi.spyOn(svc.client, "broadcastTx").mockRejectedValue(new Error("Request timed out"));
    await expect(svc.broadcastPayment(plan)).rejects.toThrow(/timed out/);
  });

  it("checks the server's chain before it broadcasts on a new connection", async () => {
    const { svc, plan } = planned();
    const server = serverOn(svc, GENESIS.testnet, async () => plan.txid);
    await expect(svc.broadcastPayment(plan)).rejects.toThrow(/on testnet, not this wallet's mainnet/);
    expect(server.asked("blockchain.transaction.broadcast")).toBe(0);
  });

  it("checks again before it broadcasts when the connection dropped and came back", async () => {
    const { svc, plan } = planned();
    const server = serverOn(svc, GENESIS.mainnet, async () => plan.txid);
    await svc.broadcastPayment(plan);
    expect(server.asked("blockchain.transaction.broadcast")).toBe(1);
    server.dropped(GENESIS.testnet);
    await expect(svc.broadcastPayment(plan)).rejects.toThrow(/on testnet, not this wallet's mainnet/);
    expect(server.asked("blockchain.transaction.broadcast")).toBe(1);
  });
});

describe("looking up a payment whose broadcast failed", () => {
  function planned() {
    const svc = makeWallet();
    const plan = svc.buildPayment([utxoFor(svc.addresses[0], 10n * RXD)], OTHER_ADDRESS, RXD);
    return { svc, plan };
  }

  it("knows it went out when the server has bytes that hash to its txid", async () => {
    const { svc, plan } = planned();
    serverOn(svc, GENESIS.mainnet, async () => plan.hex);
    await expect(svc.paymentKnown(plan.txid)).resolves.toBe(true);
  });

  it("knows it did not when the server has never seen it", async () => {
    const { svc, plan } = planned();
    serverOn(svc, GENESIS.mainnet, async () => {
      throw new Error("No such mempool or blockchain transaction. Use gettransaction for wallet transactions.");
    });
    await expect(svc.paymentKnown(plan.txid)).resolves.toBe(false);
  });

  it("cannot tell when the server's copy does not hash to the txid", async () => {
    const { svc, plan } = planned();
    const forged = plan.hex.slice(0, -2) + (plan.hex.endsWith("00") ? "01" : "00");
    serverOn(svc, GENESIS.mainnet, async () => forged);
    await expect(svc.paymentKnown(plan.txid)).rejects.toThrow(/does not match/);
  });

  it("cannot tell when the lookup itself fails", async () => {
    const { svc, plan } = planned();
    serverOn(svc, GENESIS.mainnet, async () => {
      throw new Error("Request timed out");
    });
    await expect(svc.paymentKnown(plan.txid)).rejects.toThrow(/timed out/);
  });

  it("checks the server's chain before it asks about an earlier payment", async () => {
    const { svc, plan } = planned();
    const server = serverOn(svc, GENESIS.testnet, async () => plan.hex);
    await expect(svc.paymentKnown(plan.txid)).rejects.toThrow(/on testnet, not this wallet's mainnet/);
    expect(server.asked("blockchain.transaction.get")).toBe(0);
  });

  it("checks again before it asks when the connection dropped and came back", async () => {
    const { svc, plan } = planned();
    const server = serverOn(svc, GENESIS.mainnet, async () => plan.hex);
    await svc.paymentKnown(plan.txid);
    expect(server.asked("blockchain.transaction.get")).toBe(1);
    server.dropped(GENESIS.testnet);
    await expect(svc.paymentKnown(plan.txid)).rejects.toThrow(/on testnet, not this wallet's mainnet/);
    expect(server.asked("blockchain.transaction.get")).toBe(1);
  });
});
