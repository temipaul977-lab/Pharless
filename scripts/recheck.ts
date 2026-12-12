/**
 * npm run recheck
 *
 * A wider keyless re-check than `npm run reproduce`. It needs no keys and no .env.
 * 1. Collects EVERY transaction hash recorded anywhere in evidence/ (verify runs, live
 *    sessions, the reference set), removes duplicates, and re-derives each one from the chain.
 * 2. Checks the accounting rules that must hold for each outcome, straight from chain data:
 *      sponsored            -> sender balance unchanged, budget dropped by exactly the reserve
 *      declined, sender paid -> sender paid exactly the fee, budget unchanged
 *      every 0x53           -> the payer is ChallengeSponsor
 * 3. Reads the accounts' state now: activated, budget left, and C still has no budget.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { getAccountState, getSponsorView, makeClient } from "../src/chain.js";
import { ATLANTIC } from "../src/config.js";
import { explainTx, formatPhrs } from "../src/explain.js";

const files = readdirSync("evidence")
  .filter((f) => f.endsWith(".json"))
  .map((f) => `evidence/${f}`);

const hashes = new Map<string, string>(); // hash -> first file it appears in
let accounts: Record<string, Address> = {};
for (const f of files) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(/"(?:hash|txHash)"\s*:\s*"(0x[0-9a-fA-F]{64})"/g)) {
    const h = m[1].toLowerCase();
    if (!hashes.has(h)) hashes.set(h, f);
  }
  const j = JSON.parse(text) as { accounts?: Record<string, Address> };
  if (j.accounts && /verify-|session-report-/.test(f)) accounts = { ...accounts, ...j.accounts };
}

async function main() {
  const c = makeClient();
  const sponsor = ATLANTIC.contracts.challengeSponsor.toLowerCase();
  console.log(`Keyless re-check: ${hashes.size} unique transactions from ${files.length} evidence files\n`);
  let ok = 0;
  const counts: Record<string, number> = {};
  for (const [hash, file] of hashes) {
    const a = await explainTx(c, hash as Hex);
    counts[a.outcome] = (counts[a.outcome] ?? 0) + 1;
    const fails: string[] = [];
    if (a.type === "0x53" && a.payer?.toLowerCase() !== sponsor) fails.push(`payer is ${a.payer}, not ChallengeSponsor`);
    const budgetDrop = a.budgetBeforeWei !== null && a.budgetAfterWei !== null ? a.budgetBeforeWei - a.budgetAfterWei : null;
    const clean = a.sameBlockSiblings === 0;
    if (a.outcome === "SPONSORED" || a.outcome === "SPONSORED_TARGET_REVERTED") {
      if (clean && a.senderBalanceDeltaWei !== 0n) fails.push(`sender balance moved by ${a.senderBalanceDeltaWei}`);
      if (budgetDrop !== null && a.quotaReservedWei !== null && budgetDrop !== a.quotaReservedWei)
        fails.push(`budget dropped ${budgetDrop}, reserve log says ${a.quotaReservedWei}`);
    }
    if (a.outcome === "DECLINED_SENDER_PAID") {
      if (clean && a.senderBalanceDeltaWei !== -a.feeWei) fails.push(`sender paid ${-a.senderBalanceDeltaWei}, fee is ${a.feeWei}`);
      if (budgetDrop !== null && budgetDrop !== 0n) fails.push(`budget moved by ${budgetDrop} on a decline`);
    }
    if (!fails.length) ok++;
    console.log(`${fails.length ? "x" : "✓"} ${hash.slice(0, 12)}…  ${a.outcome.padEnd(26)} ${a.paidBy.padEnd(7)} fee ${formatPhrs(a.feeWei).padEnd(24)} (${file.replace("evidence/", "")})`);
    for (const f of fails) console.log(`    ${f}`);
  }

  console.log("\nAccounts now:");
  let accountsOk = true;
  for (const [label, addr] of Object.entries(accounts)) {
    const [s, v] = await Promise.all([getAccountState(c, addr), getSponsorView(c, ATLANTIC.contracts.challengeSponsor, addr)]);
    const bad = !s.activated || (label === "C" && v.remainingWei !== 0n);
    if (bad) accountsOk = false;
    console.log(`${bad ? "x" : "✓"} ${label} ${addr}  activated=${s.activated}  sponsor budget left ${formatPhrs(v.remainingWei)}`);
  }

  console.log(`\nOutcomes: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  console.log(`${ok} of ${hashes.size} transactions pass every accounting rule. Accounts ${accountsOk ? "as expected" : "NOT as expected"}.`);
  if (ok !== hashes.size || !accountsOk) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
