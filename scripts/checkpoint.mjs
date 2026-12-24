#!/usr/bin/env node
/**
 * Propose a new SPV checkpoint for src/lib/spv.ts: `npm run checkpoint`.
 *
 * Reads the header DEPTH blocks below the tip from two servers run by different
 * operators, checks that both give the same 80 bytes and that the header meets
 * its own proof-of-work target, and prints what to paste into CHECKPOINT.
 * Read-only. Run it before each release, so the chain each check walks stays
 * short and its difficulty close to the checkpoint's.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sha512_256 } = require("js-sha512");

const DEPTH = 200;
const SERVERS = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["wss://rxdexplorer.com", "wss://electrumx.radiantcore.org"];

const bytes = (hex) => Uint8Array.from(hex.match(/../g).map((b) => parseInt(b, 16)));
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const target = (bits) => {
  const exponent = bits >>> 24;
  const mantissa = BigInt(bits & 0x007fffff);
  return exponent < 3 ? mantissa >> (8n * BigInt(3 - exponent)) : mantissa * 2n ** (8n * BigInt(exponent - 3));
};

function parse(headerHex) {
  const b = bytes(headerHex);
  const view = new DataView(b.buffer);
  const hash = hex(Uint8Array.from(sha512_256.array(Uint8Array.from(sha512_256.array(b)))).reverse());
  const bits = view.getUint32(72, true);
  return { hash, time: view.getUint32(68, true), bits, meetsTarget: BigInt(`0x${hash}`) <= target(bits) };
}

async function ask(url, height) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error(`${url}: could not connect`)));
    setTimeout(() => reject(new Error(`${url}: timed out`)), 10_000);
  });
  const call = (method, ...params) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, (m) => (m.error ? reject(new Error(`${url}: ${m.error.message}`)) : resolve(m.result)));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }));
    });
  try {
    await call("server.version", "lumen-checkpoint", "1.4");
    const tip = (await call("blockchain.headers.subscribe")).height;
    const at = height ?? tip - DEPTH;
    return { tip, height: at, header: await call("blockchain.block.header", at) };
  } finally {
    ws.close();
  }
}

const first = await ask(SERVERS[0]);
const second = await ask(SERVERS[1], first.height);
if (first.header !== second.header) {
  console.error(`✗ ${SERVERS[0]} and ${SERVERS[1]} disagree about block ${first.height}`);
  process.exit(1);
}
const header = parse(first.header);
if (!header.meetsTarget) {
  console.error(`✗ block ${first.height} does not meet its own proof-of-work target`);
  process.exit(1);
}
console.log(`tips: ${first.tip} (${SERVERS[0]}), ${second.tip} (${SERVERS[1]})`);
console.log(`block ${first.height}, ${new Date(header.time * 1000).toISOString()}, agreed by both\n`);
console.log("src/lib/spv.ts:");
console.log(`  height: ${first.height.toLocaleString("en-US").replaceAll(",", "_")},`);
console.log(`  hash: "${header.hash}",`);
console.log(`  time: ${header.time},`);
console.log("\nsrc/test/pinned.json:");
console.log(JSON.stringify({ height: first.height, header: first.header }, null, 2));
process.exit(0);
