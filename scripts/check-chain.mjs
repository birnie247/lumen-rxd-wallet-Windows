#!/usr/bin/env node
/**
 * Runs the wallet's chain check against the real servers: `npm run check:chain`.
 *
 * Read-only, and it knows nothing about any wallet. It checks the header chain
 * from the pinned block to the tip, compares the tip with another operator's,
 * and proves one real transaction: the first one of the tip block. The same ID
 * with one digit changed must not be proven. Exits 1 unless all of that holds.
 *
 * It runs src/lib/spv.ts and src/lib/servers.ts as they are, so it needs Node
 * 22.18 or newer.
 */
import { ElectrumClient } from "@radiant-core/sdk";

if (!process.features.typescript) {
  console.error(`✗ This needs Node 22.18 or newer, which runs TypeScript files; this is Node ${process.versions.node}.`);
  process.exit(1);
}
// Imported here, not above: an older Node would stop on them before the message.
const { CHECKPOINT, anchorChain, syncChain, verifyTransaction } = await import("../src/lib/spv.ts");
const { crossCheckCandidates } = await import("../src/lib/servers.ts");

const SERVER = "wss://rxdexplorer.com";
const CONNECT_TIMEOUT_MS = 10_000;

const pass = (text) => console.log(`✓ ${text}`);
const stop = (text) => {
  console.error(`✗ ${text}`);
  process.exit(1);
};

async function open(endpoint) {
  const client = new ElectrumClient({ network: "mainnet", endpoint, reconnect: false });
  let timer;
  try {
    await Promise.race([
      client.connect(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("connection timed out")), CONNECT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  return client;
}

/** The tip of the first other operator that answers, and which server gave it. */
async function independentTip() {
  for (const { url } of crossCheckCandidates("mainnet", SERVER)) {
    try {
      const client = await open(url);
      const height = (await client.request("blockchain.headers.subscribe"))?.height;
      if (Number.isFinite(height) && height > 0) return { url, height };
      console.log(`- ${url} gave no chain tip`);
    } catch (error) {
      console.log(`- ${url} did not answer: ${error.message}`);
    }
  }
  return { url: "no other operator", height: null };
}

try {
  const client = await open(SERVER);
  const chain = await syncChain(client);
  if (!chain.ok) stop(`${SERVER}: ${chain.reason}`);
  pass(`${chain.checked} headers checked, from pinned block ${CHECKPOINT.height} to tip ${chain.tip} (${SERVER})`);

  const other = await independentTip();
  const anchored = anchorChain(chain, other.height);
  if (!anchored.ok) stop(anchored.reason);
  pass(`tip ${other.height} from another operator (${other.url})`);

  const txid = await client.request("blockchain.transaction.id_from_pos", chain.tip, 0, false);
  const real = await verifyTransaction(client, txid, chain.tip, chain.merkleRoots);
  if (!real.verified) stop(`${txid} is not proven in block ${chain.tip}: ${real.reason}`);
  pass(`${txid} is proven in block ${chain.tip}`);

  const changed = (txid[0] === "0" ? "1" : "0") + txid.slice(1);
  const fake = await verifyTransaction(client, changed, chain.tip, chain.merkleRoots);
  if (fake.verified) stop(`${changed} is proven too, and it must not be`);
  pass(`${changed} is not proven: ${fake.reason}`);
} catch (error) {
  stop(`${SERVER}: ${error.message}`);
}
// Closes what is still open.
process.exit(0);
