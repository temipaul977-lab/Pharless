/**
 * npm run reproduce [-- evidence/<file>.json]
 *
 * Re-derives every recorded outcome from the public Atlantic chain. No keys, no .env needed.
 * For each transaction it re-reads the body, receipt, sponsor logs, the sender's balance at
 * block N-1 and N, and the sender's sponsor budget at N-1 and N, then compares with the file.
 * Without an argument it checks the newest evidence/verify-*.json, or the public reference set.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { Hex } from "viem";
import { makeClient } from "../src/chain.js";
import { explainTx } from "../src/explain.js";

interface Expected {
  id: string;
  title?: string;
  hash?: Hex;
  expect?: string;
  attribution?: { outcome: string; paidBy: string; feeWei: string; budgetBeforeWei: string | null; budgetAfterWei: string | null };
}

function pickFile(): string {
  const arg = process.argv.slice(2).find((a) => a.endsWith(".json"));
  if (arg) return arg;
  const runs = readdirSync("evidence").filter((f) => /^verify-.*\.json$/.test(f)).sort();
  return `evidence/${runs.at(-1) ?? "reference-observations.json"}`;
}

async function main() {
  const file = pickFile();
  const data = JSON.parse(readFileSync(file, "utf8")) as { steps: Expected[] };
  const c = makeClient();
  console.log(`Re-deriving ${file} from the public chain (no keys)\n`);
  let ok = 0;
  let total = 0;
  for (const s of data.steps) {
    if (!s.hash || !s.attribution) {
      console.log(`- ${s.id.padEnd(10)} no transaction recorded (${s.title ?? ""})`);
      continue;
    }
    total++;
    const a = await explainTx(c, s.hash);
    const checks: [string, unknown, unknown][] = [
      ["outcome", a.outcome, s.attribution.outcome],
      ["paidBy", a.paidBy, s.attribution.paidBy],
      ["fee", a.feeWei.toString(), s.attribution.feeWei],
      ["budget before", a.budgetBeforeWei?.toString() ?? null, s.attribution.budgetBeforeWei],
      ["budget after", a.budgetAfterWei?.toString() ?? null, s.attribution.budgetAfterWei],
    ];
    if (s.expect) checks.push(["expected outcome", a.outcome, s.expect]);
    const bad = checks.filter(([, got, want]) => String(got) !== String(want));
    if (!bad.length) ok++;
    console.log(`${bad.length ? "x" : "✓"} ${s.id.padEnd(10)} ${a.outcome.padEnd(26)} paid by ${a.paidBy.padEnd(7)} ${a.explorer}`);
    for (const [k, got, want] of bad) console.log(`    ${k}: chain says ${got}, file says ${want}`);
  }
  console.log(`\n${ok} of ${total} transactions re-derived exactly from chain data.`);
  if (ok !== total) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
