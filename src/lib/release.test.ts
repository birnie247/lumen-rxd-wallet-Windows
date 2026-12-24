import { expect, it } from "vitest";
import packageJson from "../../package.json";
import readmeFile from "../../README.md?raw";
import workflowFile from "../../.github/workflows/build.yml?raw";
import { CHECKPOINT } from "./spv";
import spvSource from "./spv.ts?raw";
// @ts-expect-error a plain script has no types
import { MAX_AGE_DAYS, pinnedTime, refusal } from "../../scripts/checkpoint-age.mjs";
import ageScript from "../../scripts/checkpoint-age.mjs?raw";

// The files may be checked out with either kind of line ending.
const readme = readmeFile.replaceAll("\r\n", "\n");
const workflow = workflowFile.replaceAll("\r\n", "\n");

/** One job of the workflow: the lines under `  name:` up to the next job. */
const job = (name: string) => workflow.split(/^(?=  [\w-]+:$)/m).find((part) => part.startsWith(`  ${name}:\n`)) ?? "";

/** The time `days` days after the pinned block's, in milliseconds. */
const daysOn = (days: number) => (CHECKPOINT.time + days * 86_400) * 1000;

// A test imports that script, and Vitest cannot import a file that starts with
// "#!" from a checkout with Windows line endings, which is what the Windows
// build machine has.
it("keeps the age check free of a hashbang line, so a Windows checkout can test it", () => {
  expect(ageScript.startsWith("#!")).toBe(false);
});

it("reads the pinned block's time out of spv.ts", () => {
  expect(pinnedTime(spvSource)).toBe(CHECKPOINT.time);
});

it("lets a release through while the pinned block is 90 days old or less, and stops it a day later", () => {
  expect(MAX_AGE_DAYS).toBe(90);
  expect(refusal(spvSource, daysOn(0))).toBeNull();
  expect(refusal(spvSource, daysOn(90))).toBeNull();
  expect(refusal(spvSource, daysOn(90) + 1000)).not.toBeNull();
  expect(refusal(spvSource, daysOn(91))).toContain("91 days");
});

it("stops a release when the pinned block cannot be read", () => {
  expect(pinnedTime("export const X = 1;")).toBeNull();
  expect(refusal("export const X = 1;", Date.now())).not.toBeNull();
});

it("checks the pinned block's age before anything is built, on a release tag only", () => {
  expect(job("checkpoint")).toContain("runs-on: ubuntu-latest\n");
  expect(job("checkpoint")).toMatch(
    /if: startsWith\(github\.ref, 'refs\/tags\/v'\)\n +run: node scripts\/checkpoint-age\.mjs\n/,
  );
  expect(job("windows")).toContain("    needs: checkpoint\n");
  expect(job("macos")).toContain("    needs: checkpoint\n");
  expect(workflow.match(/needs: checkpoint/g)).toHaveLength(2);
  // Every job checks the code out the same way.
  const checkout = job("windows").match(/ +- uses: actions\/checkout@.*\n +with:\n +persist-credentials: false\n/)?.[0];
  expect(checkout).toBeDefined();
  expect(job("checkpoint")).toContain(checkout);
});

it("has the two commands, and a list for a release that starts with the checkpoint", () => {
  expect(packageJson.scripts.checkpoint).toBe("node scripts/checkpoint.mjs");
  expect(packageJson.scripts["check:chain"]).toBe("node scripts/check-chain.mjs");
  const list = readme.split("\n## Before a release\n")[1] ?? "";
  expect(list.trimStart().startsWith("- `npm run checkpoint`")).toBe(true);
});

it("tells users what is proven, what is compared and what is still the server's word", () => {
  for (const text of [
    "\n- Checks for itself that its server's chain is the real one: block headers with proof of work from a block pinned in the build, a proof for each of your newest payments, and a second operator's word on the chain tip.\n",
    "\n- Every transaction body read from a server must hash to its txid before its amounts, sender or tokens are used.\n",
    "\n- **Proven:** the chain of block headers from a block pinned in the build to the tip, with each header's proof of work, and the place in its block of each of the newest 8 confirmed payments that the wallet could read in full.\n",
    "\n- **Compared:** the chain's tip, with a second operator.\n",
    "\n- **Still the server's word:** the balance. A server can leave a payment out. Tokens are not proven.\n",
    "\n**A second operator is asked for the chain tip.** On mainnet, while the wallet is unlocked, it keeps a second connection to another operator and asks it for the chain tip: after unlocking, when you press Refresh, and at new blocks (at most about every five minutes while the check passes, at most once a minute while it does not). Rarely it also asks when one of your own payments confirms and its last answer is too old to use, which can show that operator that the wallet had a payment in that block. With the default server that operator is radiant4people.com, and radiantcore.org when that does not answer; with a server of one of those two it is the other one; rxdexplorer.com is never asked when you chose another server. This cannot be switched off, and a wallet on your own node does it too. That operator is sent nothing about the wallet. It sees the computer's IP address, when the wallet is open and when you press Refresh.\n",
    "\nKnown limits of the chain proof:\n",
    "\n- The difficulty rule is not checked. Each block of a forged stretch needs at least half the pinned block's work, so a long forged chain is out of reach; but one or two forged blocks at the tip are within reach of a large miner who also controls the wallet's server. A payment only a block or two deep is therefore proven weakly: for a large payment, wait for more blocks. The other side of that bound: if real hash rate collapsed, honest headers would fall outside it and the wallet would show \"Not verified\" until a new checkpoint ships.\n",
    "\n- Payments in blocks older than the pinned block cannot be proven and are not marked.\n",
    "\n- Only the newest 8 confirmed payments are proven on each check.\n",
    "\n- With no second operator reachable, nothing is shown as verified.\n",
    "\n- Tokens are not proven.\n",
    "\n- A payment whose earlier transactions the server does not hand over cannot be checked; it is marked \"not checked\".\n",
    "\n- A payment the server lists in a block above the chain it handed over cannot be checked until the chain reaches that block; it is marked \"not checked\".\n",
  ]) {
    expect(readme).toContain(text);
  }
  expect(readme).not.toContain("There is no SPV");
  // What an earlier version said, and one forged block shows to be untrue.
  expect(readme).not.toContain("nobody can do");
});
