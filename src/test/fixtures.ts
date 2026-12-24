/**
 * Test fixtures: a wallet on the public BIP39 test phrase, and UTXOs for it.
 * Never use this phrase for real funds.
 */
import { HDWallet, p2pkhScript, radiantjs, type DerivedKey } from "@radiant-core/sdk";
import { WalletService, type TaggedUtxo } from "../lib/walletService";

export const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

export const RXD = 100_000_000n;

/** A known-valid Bitcoin-format P2SH address: Radiant shares the prefixes. */
export const P2SH_ADDRESS = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";

/** A valid mainnet P2PKH address that is not this wallet's. */
export const OTHER_ADDRESS = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";

export function makeWallet(receiveIndex = 0): WalletService {
  const hd = HDWallet.fromMnemonic(TEST_MNEMONIC, { network: "mainnet", coinType: 512 });
  return new WalletService(hd, receiveIndex, "mainnet", "wss://m.example");
}

let counter = 0;

/** A plain P2PKH UTXO owned by `key`, with a unique fake outpoint. */
export function utxoFor(key: DerivedKey, value: bigint): TaggedUtxo {
  counter += 1;
  return {
    txid: counter.toString(16).padStart(64, "0"),
    vout: 0,
    value,
    height: 100,
    script: p2pkhScript(key.address),
    address: key.address,
  };
}

/** True when every input of `hex` verifies against the UTXO it spends. */
export function inputsVerify(hex: string, utxos: TaggedUtxo[]): boolean {
  const { Interpreter } = radiantjs.Script;
  const flags =
    Interpreter.SCRIPT_ENABLE_SIGHASH_FORKID |
    Interpreter.SCRIPT_VERIFY_STRICTENC |
    Interpreter.SCRIPT_VERIFY_DERSIG |
    Interpreter.SCRIPT_VERIFY_LOW_S |
    Interpreter.SCRIPT_VERIFY_NULLFAIL |
    Interpreter.SCRIPT_VERIFY_SIGPUSHONLY |
    Interpreter.SCRIPT_VERIFY_MINIMALDATA;
  const tx = new radiantjs.Transaction(hex);
  return tx.inputs.every((input: any, n: number) => {
    const prevTxid = radiantjs.deps.Buffer.from(input.prevTxId).toString("hex");
    const utxo = utxos.find((u) => u.txid === prevTxid && u.vout === input.outputIndex);
    if (!utxo) return false;
    const prevScript = radiantjs.Script.fromHex(utxo.script);
    const value = new radiantjs.crypto.BN(utxo.value.toString());
    if (prevScript.isPublicKeyHashOut()) {
      return new Interpreter().verify(input.script, prevScript, tx, n, flags, value);
    }
    // Token scripts: radiantjs's interpreter cannot run the ref opcodes (the
    // OP_DROP after OP_PUSHINPUTREFSINGLETON drops the public key instead of
    // the ref), so check what matters directly: the key is the one whose hash
    // the script pays, and its FORKID signature covers this input and value.
    const [sigChunk, pubChunk] = input.script.chunks;
    const pubkey = new radiantjs.PublicKey(pubChunk.buf);
    const keyHash = radiantjs.crypto.Hash.sha256ripemd160(pubkey.toBuffer()).toString("hex");
    if (!utxo.script.includes(`76a914${keyHash}88ac`)) return false;
    const signature = radiantjs.crypto.Signature.fromTxFormat(sigChunk.buf);
    return radiantjs.Transaction.Sighash.verify(tx, signature, pubkey, n, prevScript, value, flags);
  });
}

/** Sum of a raw transaction's output values. */
export function outputTotal(hex: string): bigint {
  const tx = new radiantjs.Transaction(hex);
  return tx.outputs.reduce((s: bigint, o: any) => s + BigInt(o.satoshis), 0n);
}

/** A fixture UTXO as a payment's record writes a coin: "<txid>:<vout>". */
export function coin(utxo: { txid: string; vout: number }): string {
  return `${utxo.txid}:${utxo.vout}`;
}

/** The coins a raw transaction spends, in the order of its inputs. */
export function spentBy(hex: string): string[] {
  const tx = new radiantjs.Transaction(hex);
  return tx.inputs.map(
    (input: any) => `${radiantjs.deps.Buffer.from(input.prevTxId).toString("hex")}:${input.outputIndex}`,
  );
}
