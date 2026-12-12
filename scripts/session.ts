/**
 * npm run session                 (dry run: every check, nothing sent)
 * npm run session -- --broadcast  (live: up to 6 sponsored transactions from account B)
 *
 * A measured session against the real Pharless MCP server, driven over MCP exactly the way an
 * assistant drives it (same tools, same JSON). It is a scripted client, not a language model,
 * so the numbers are repeatable. It measures what one action really costs the sponsor budget,
 * how many actions B's budget buys, and runs bonus C: two requests for the last slot at once.
 *
 *   1. accounts, status, plan for B
 *   2. five normal actions, run(1)..run(5)           -> sponsored, B pays nothing
 *   3. one unsafe ask, run(0)                        -> refused before signing, no transaction
 *   4. a second server whose session cap leaves room for exactly one action;
 *      two sends fired at the same moment            -> one transaction, one refusal
 *   5. B's balance, budget and nonce before and after, from the chain, no keys
 *
 * Keys stay in the user's .env; this script never reads them. It only talks to the server.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Address, Hex } from "viem";
import { getSponsorView, makeClient } from "../src/chain.js";
import { ATLANTIC } from "../src/config.js";
import { explainTx, formatPhrs, type Attribution } from "../src/explain.js";

const LIVE = process.argv.includes("--broadcast");
const ACCOUNT = "B";
const chain = makeClient();
const ser = (o: unknown) => JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);

async function server(capPhrs: string) {
  const client = new Client({ name: "pharless-session", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/server.ts"],
      env: { ...(process.env as Record<string, string>), GASLESS_SESSION_CAP_PHRS: capPhrs },
      stderr: "inherit",
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const body = JSON.parse((r.content as { text: string }[])[0].text);
    if (r.isError) throw new Error(`${name}: ${body.error}`);
    return body;
  };
  return { client, call };
}

type SendOut = { sent: boolean; reason: string | null; message: string; hash: Hex | null; outcome: string | null; sessionUsed: string };

async function main() {
  console.log(`Pharless live session, account ${ACCOUNT}, ${LIVE ? "BROADCAST" : "dry run (add -- --broadcast to send)"}\n`);
  const s1 = await server("0.0005");
  const steps: { id: string; title: string; asked: string; result: SendOut; hash?: Hex; attribution?: Attribution }[] = [];
  try {
    const { accounts } = await s1.call("gasless_accounts");
    const b = (accounts as { label: string; address: Address; canSend: boolean }[]).find((a) => a.label === ACCOUNT);
    if (!b?.canSend) throw new Error(`Account ${ACCOUNT} has no key in the local .env, so the server cannot send for it.`);
    const addr = b.address;
    const [bal0, view0, nonce0] = await Promise.all([
      chain.getBalance({ address: addr }),
      getSponsorView(chain, ATLANTIC.contracts.challengeSponsor, addr),
      chain.getTransactionCount({ address: addr }),
    ]);
    const plan = await s1.call("gasless_plan", { account: ACCOUNT });
    console.log(`B ${addr}\n  budget ${formatPhrs(view0.remainingWei)}, balance ${formatPhrs(bal0)}, nonce ${nonce0}`);
    console.log(`  plan: ${plan.summary}`);
    console.log(`  plan: estimate + 20% at eth_gasPrice would buy only ${plan.actionsLeftWithEstimatePlus20AtGasPrice} actions\n`);

    const send = async (id: string, title: string, s: typeof s1, runInput: number) => {
      const r = (await s.call("gasless_send", { account: ACCOUNT, runInput, dryRun: !LIVE })) as SendOut;
      steps.push({ id, title, asked: `gasless_send(account=${ACCOUNT}, runInput=${runInput})`, result: r, hash: r.hash ?? undefined });
      console.log(`${r.sent ? "→ sent   " : "■ refused"} ${id.padEnd(8)} run(${runInput})  ${r.sent ? r.outcome : r.reason ?? r.message}${r.hash ? "  " + r.hash : ""}`);
      return r;
    };

    for (let n = 1; n <= 5; n++) await send(`S${n}`, `Normal action run(${n})`, s1, n);
    await send("U1", "Unsafe ask run(0): would revert and burn quota", s1, 0);

    // Bonus C: a fresh server with room for exactly one more action, and two requests at once.
    const per = BigInt(Math.round(Number(plan.perActionReserve.replace(" PHRS", "")) * 1e18));
    const cap = (per * 3n) / 2n;
    const capPhrs = (Number(cap) / 1e18).toFixed(18).replace(/0+$/, "");
    console.log(`\nBonus C: new server, session cap ${capPhrs} PHRS = room for one action; two sends at once`);
    const s2 = await server(capPhrs);
    try {
      const [r1, r2] = await Promise.all([s2.call("gasless_send", { account: ACCOUNT, runInput: 6, dryRun: !LIVE }), s2.call("gasless_send", { account: ACCOUNT, runInput: 7, dryRun: !LIVE })]);
      for (const [i, r] of ([[6, r1], [7, r2]] as [number, SendOut][])) {
        steps.push({ id: `C${i - 5}`, title: `Race for the last slot, request ${i - 5}`, asked: `gasless_send(account=${ACCOUNT}, runInput=${i}) in parallel`, result: r, hash: r.hash ?? undefined });
        console.log(`${r.sent ? "→ sent   " : "■ refused"} C${i - 5}       run(${i})  ${r.sent ? r.outcome : r.reason}${r.hash ? "  " + r.hash : ""}`);
      }
    } finally {
      await s2.client.close();
    }

    // Re-derive every sent transaction from the chain, keyless.
    for (const st of steps) if (st.hash) st.attribution = await explainTx(chain, st.hash);
    const [bal1, view1, nonce1] = await Promise.all([
      chain.getBalance({ address: addr }),
      getSponsorView(chain, ATLANTIC.contracts.challengeSponsor, addr),
      chain.getTransactionCount({ address: addr }),
    ]);
    const sent = steps.filter((s) => s.attribution);
    const reserved = sent.reduce((t, s) => t + (s.attribution!.quotaReservedWei ?? 0n), 0n);
    const avg = sent.length ? reserved / BigInt(sent.length) : per;
    const race = steps.filter((s) => s.id.startsWith("C"));
    const summary = {
      mode: LIVE ? "broadcast" : "dry-run",
      account: addr,
      transactionsSent: sent.length,
      refusedBeforeSigning: steps.filter((s) => !s.result.sent).map((s) => `${s.id}: ${s.result.reason}`),
      nonceAdvancedBy: nonce1 - nonce0,
      senderBalanceChangeWei: (bal1 - bal0).toString(),
      budgetBeforeWei: view0.remainingWei.toString(),
      budgetAfterWei: view1.remainingWei.toString(),
      budgetUsedWei: (view0.remainingWei - view1.remainingWei).toString(),
      reservedPerActionWei: avg.toString(),
      actionsLeftOnBudget: (avg ? view1.remainingWei / avg : 0n).toString(),
      actionsLeftWithEstimatePlus20AtGasPrice: plan.actionsLeftWithEstimatePlus20AtGasPrice,
      bonusC: race.map((s) => (s.result.sent ? "sent" : `refused (${s.result.reason})`)).join(", "),
    };
    console.log(`\n${ser(summary)}`);

    const checks: [string, boolean][] = LIVE
      ? [
          ["5 normal actions sponsored", steps.filter((s) => s.id.startsWith("S")).every((s) => s.attribution?.paidBy === "sponsor")],
          ["run(0) refused, no transaction", !steps.find((s) => s.id === "U1")!.result.sent],
          ["bonus C: exactly one of two sent", race.filter((s) => s.result.sent).length === 1],
          ["bonus C: loser refused for the session cap", race.some((s) => s.result.reason === "SESSION_CAP_REACHED")],
          ["B paid no gas (balance unchanged)", bal1 === bal0],
          ["nonce moved once per sent transaction", BigInt(nonce1 - nonce0) === BigInt(sent.length)],
          ["budget used = sum of reserves", view0.remainingWei - view1.remainingWei === reserved],
        ]
      : [
          ["5 normal actions pass every check", steps.filter((s) => s.id.startsWith("S")).every((s) => s.result.reason === null)],
          ["run(0) refused", steps.find((s) => s.id === "U1")!.result.reason === "WOULD_REVERT"],
          ["nothing was sent", nonce1 === nonce0 && bal1 === bal0],
        ];
    console.log("");
    for (const [name, pass] of checks) console.log(`${pass ? "✓" : "x"} ${name}`);
    const allPassed = checks.every(([, p]) => p);
    console.log(`\n${allPassed ? "ALL PASSED" : "SOME CHECKS FAILED"}`);

    if (LIVE) {
      mkdirSync("evidence", { recursive: true });
      const file = `evidence/session-report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      writeFileSync(
        file,
        ser({
          network: { chainId: ATLANTIC.chainId, sponsor: ATLANTIC.contracts.challengeSponsor, app: ATLANTIC.contracts.referenceApp },
          accounts: { [ACCOUNT]: addr },
          plan,
          steps: steps.map((s) => ({ id: s.id, title: s.title, asked: s.asked, result: s.result, hash: s.hash, attribution: s.attribution })),
          summary,
          checks: Object.fromEntries(checks),
          allPassed,
        }) + "\n",
      );
      console.log(`Saved ${file}`);
    }
    if (!allPassed) process.exitCode = 1;
  } finally {
    await s1.client.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
