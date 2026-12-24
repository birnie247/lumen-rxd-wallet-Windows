/**
 * Which chain a server serves. Testnet and mainnet addresses for the same key
 * have the same scripthash, so a testnet wallet on a mainnet server showed and
 * spent real RXD under a TESTNET badge (the SDK's default testnet server is
 * the mainnet one), and a mainnet wallet on a testnet server showed worthless
 * coins as RXD. Every server is asked for its genesis block hash first.
 */
import type { ElectrumClient, NetworkName } from "@radiant-core/sdk";

/** Genesis block hashes, from Radiant-Core src/chainparams.cpp. */
export const GENESIS = {
  mainnet: "0000000065d8ed5d8be28d6876b3ffb660ac2a6c0ca59e437e1f7a6f4e003fb4",
  testnet: "000000000d8ada264d16f87a590b2af320cd3c7e3f9be5482163e830fd00aca2",
  regtest: "7c1797514a165b0d99953a993a2a42081d6c0706026c36c06fc6fe728f93a5dd",
} as const;

/** A chain a server can show it serves, by its genesis block. */
export type ChainName = "mainnet" | "testnet" | "regtest";

function chainName(genesis: string): ChainName | undefined {
  return (Object.keys(GENESIS) as ChainName[]).find((name) => GENESIS[name] === genesis);
}

/** Throws unless the server says it serves `network`'s chain; returns the chain it serves. */
export async function checkServerChain(
  client: Pick<ElectrumClient, "request">,
  network: NetworkName,
): Promise<ChainName> {
  const features = await client.request<{ genesis_hash?: unknown } | null>("server.features");
  const genesis =
    typeof features?.genesis_hash === "string" ? features.genesis_hash.toLowerCase() : null;
  if (!genesis) {
    throw new Error("This server did not say which chain it serves, so the wallet will not use it.");
  }
  // Testnet mode also accepts a local regtest node: both are test chains.
  const accepted: ChainName[] = network === "mainnet" ? ["mainnet"] : ["testnet", "regtest"];
  const chain = chainName(genesis);
  if (!chain || !accepted.includes(chain)) {
    throw new Error(
      `This server is on ${chain ?? "an unknown chain"}, not this wallet's ${network}. Choose a ${network} server in Settings.`,
    );
  }
  return chain;
}
