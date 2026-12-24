import { describe, expect, it, vi } from "vitest";
import { radiantjs } from "@radiant-core/sdk";
import { GENESIS } from "./network";
import type { WalletService } from "./walletService";
import {
  inputsVerify,
  makeWallet,
  OTHER_ADDRESS,
  outputTotal,
  P2SH_ADDRESS,
  RXD,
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
