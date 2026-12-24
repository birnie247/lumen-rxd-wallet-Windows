#!/usr/bin/env node
/**
 * Refuses a release whose pinned block (CHECKPOINT in src/lib/spv.ts) is too
 * old: `node scripts/checkpoint-age.mjs`. The Build workflow runs it on a
 * release tag before it builds anything. It opens no connection. To move the
 * pinned block: `npm run checkpoint`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MAX_AGE_DAYS = 90;

/** The pinned block's time (unix seconds), read from the text of src/lib/spv.ts; null when it is not found. */
export function pinnedTime(source) {
  const found = /^export const CHECKPOINT = \{[^}]*?^\s*time: ([\d_]+),/m.exec(source);
  return found ? Number(found[1].replaceAll("_", "")) : null;
}

/** Days from `time` (unix seconds) to `now` (milliseconds), rounded up to a tenth. */
const ageInDays = (time, now) => Math.ceil((now - time * 1000) / 8_640_000) / 10;

/** Why a release must stop, as a sentence; null when the pinned block is 90 days old or less. `now` in milliseconds. */
export function refusal(source, now) {
  const time = pinnedTime(source);
  if (time === null) return "The pinned block's time was not found in src/lib/spv.ts.";
  const days = ageInDays(time, now);
  if (days <= MAX_AGE_DAYS) return null;
  return `The pinned block is ${days} days old, and a release allows ${MAX_AGE_DAYS}. Run "npm run checkpoint" and paste what it prints.`;
}

// Only when run as a program: a test imports this file.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const source = readFileSync(new URL("../src/lib/spv.ts", import.meta.url), "utf8");
  const now = Date.now();
  const time = pinnedTime(source);
  if (time !== null) console.log(`The pinned block is ${ageInDays(time, now)} days old.`);
  const reason = refusal(source, now);
  if (reason) {
    console.error(`✗ ${reason}`);
    process.exit(1);
  }
}
