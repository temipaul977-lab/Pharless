/**
 * npm run verify               dry run: prints every step and the guard's decision, sends nothing
 * npm run verify -- --broadcast sends the boundary cases on Atlantic and writes evidence/verify-<time>.json
 *
 * Needs PRIVATE_KEY_A, _B, _C in .env: A and B with a ChallengeSponsor budget, C with none, all
 * activated and holding a little PHRS (a declined 0x53 is still included and the sender pays).
 *
 * Boundary A, identity and call isolation:
 *   A1  C calls the allowed function, claiming A's identity in payerData   -> declined, A/B quota intact
 *   A2  A calls a different target                                          -> declined, A/B quota intact
 *   A3  A asks for a gas limit above the sponsor's cap                       -> declined, A/B quota intact
 * Boundary B, fee attribution and quota accounting:
 *   B1  A sponsored run(0): approved, then the app reverts                   -> quota spent, sponsor paid
 *   B2  A sponsored run(1)                                                   -> quota spent, sponsor paid
 *   B3  A calls willPay directly as an ordinary transaction                  -> quota spent, A paid the fee
 * Control:
 *   B-control  B sponsored run(1) through the full safety loop              -> sponsored, A's activity did not touch it
 * Each case first records what the safety rules would have decided, then (for the A cases, B1 and B3) sends it
 * anyway with the rules bypassed, to prove on-chain what the rules prevent.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { encodeAbiParameters, encodeFunctionData, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createWalletClient, http } from "viem";
import { GaslessAgent, referenceRun } from "../src/agent.js";
import { atlantic, ATLANTIC, rpcUrl, txUrl, privateKeyFor } from "../src/config.js";
import { getAccountState, getSponsorView, paymentContext, getBaseFee } from "../src/chain.js";
import { formatPhrs, type Attribution } from "../src/explain.js";
import { sponsorAbi } from "../src/sponsor.js";
import type { SponsoredTxFields } from "../src/tx0x53.js";

const broadcast = process.argv.includes("--broadcast");
const agent = new GaslessAgent({ evidenceDir: broadcast ? "evidence" : null });
const c = agent.client;
const sponsor = agent.policy.sponsor;
const app = ATLANTIC.contracts.referenceApp;
const run1 = referenceRun(1).data;
const run0 = referenceRun(0).data;

const A = agent.address("A");
const B = agent.address("B");
const C = agent.address("C");

type Snapshot = Record<"A" | "B" | "C", { address: Address; balanceWei: bigint; nonce: number; budgetWei: bigint }>;

async function snapshot(blockNumber?: bigint): Promise<Snapshot> {
  const one = async (address: Address) => {
    const [s, v] = await Promise.all([getAccountState(c, address, blockNumber), getSponsorView(c, sponsor, address, blockNumber)]);
    return { address, balanceWei: s.balanceWei, nonce: s.nonce, budgetWei: v.remainingWei };
  };
  const [a, b, cc] = await Promise.all([one(A), one(B), one(C)]);
  return { A: a, B: b, C: cc };
}

interface Step {
  id: string;
  title: string;
  expect: Attribution["outcome"];
  guard: string;
  hash?: Hex;
  attribution?: Attribution;
  quotaA?: [string, string];
  quotaB?: [string, string];
  pass?: boolean;
  note?: string;
}
const steps: Step[] = [];

async function guardDecision(label: string, call: { to: Address; data: Hex }) {
  const r = await agent.send(label, call, { dryRun: true });
  return r.verdict.go ? "would send (approved)" : `refused: ${r.verdict.reason}`;
}

async function boundary(id: string, title: string, label: string, expectOutcome: Attribution["outcome"], fields: Partial<SponsoredTxFields> & { to: Address; data: Hex }, guard: string) {
  const step: Step = { id, title, expect: expectOutcome, guard };
  steps.push(step);
  console.log(`\n${id}  ${title}\n    safety rules: ${guard}`);
  if (!broadcast) return;
  const before = await snapshot();
  let r: Awaited<ReturnType<typeof agent.unsafeSendForBoundaryTest>>;
  try {
    r = await agent.unsafeSendForBoundaryTest(label, fields);
  } catch (e) {
    // The node may refuse a request outright. That also blocks it without touching any quota.
    const after = await snapshot();
    step.note = `rejected before inclusion: ${e instanceof Error ? e.message.split("\n")[0] : e}`;
    step.quotaA = [before.A.budgetWei.toString(), after.A.budgetWei.toString()];
    step.quotaB = [before.B.budgetWei.toString(), after.B.budgetWei.toString()];
    step.pass = expectOutcome === "DECLINED_SENDER_PAID" && step.quotaA[0] === step.quotaA[1] && step.quotaB[0] === step.quotaB[1];
    console.log(`    ${step.note} ${step.pass ? "PASS" : "FAIL"}`);
    return;
  }
  step.hash = r.hash;
  step.attribution = r.attribution;
  const blk = BigInt(r.attribution.block);
  const after = await snapshot(blk);
  step.quotaA = [before.A.budgetWei.toString(), after.A.budgetWei.toString()];
  step.quotaB = [before.B.budgetWei.toString(), after.B.budgetWei.toString()];
  step.pass = r.attribution.outcome === expectOutcome;
  console.log(`    ${r.attribution.outcome} ${step.pass ? "PASS" : "FAIL"}  ${txUrl(r.hash)}\n    ${r.attribution.summary}`);
}

async function main() {
  console.log(`Sponsor ${sponsor}\nA ${A}\nB ${B}\nC ${C}\n${broadcast ? "BROADCAST: sending on Atlantic" : "DRY RUN: nothing is sent (add --broadcast)"}`);
  const initial = await snapshot();
  const initialBlock = await c.getBlockNumber();
  for (const k of ["A", "B", "C"] as const) {
    const s = initial[k];
    console.log(`${k}: balance ${formatPhrs(s.balanceWei)}, nonce ${s.nonce}, budget ${formatPhrs(s.budgetWei)}`);
  }
  const problems = [
    initial.A.budgetWei === 0n && "A has no sponsor budget",
    initial.B.budgetWei === 0n && "B has no sponsor budget",
    initial.C.budgetWei !== 0n && "C should have no sponsor budget",
    ...(["A", "C"] as const).map((k) => initial[k].balanceWei === 0n && `${k} needs a little PHRS (declined transactions are paid by the sender)`),
  ].filter(Boolean);
  if (problems.length) {
    console.log(`\nNot ready: ${problems.join("; ")}.`);
    if (broadcast) process.exit(1);
  }

  const gasCap = (await getSponsorView(c, sponsor, A)).maxGasLimitPerTx ?? 300_000n;

  // Boundary A: identity and call isolation.
  await boundary(
    "A1", "C claims A's identity through payerData", "C", "DECLINED_SENDER_PAID",
    { to: app, data: run1, payerData: encodeAbiParameters([{ type: "address" }], [A]) },
    await guardDecision("C", { to: app, data: run1 }),
  );
  await boundary(
    "A2", "A changes the target contract", "A", "DECLINED_SENDER_PAID",
    { to: ATLANTIC.contracts.faucetSponsor, data: ("0x01ffc9a7" + "01ffc9a7".padEnd(64, "0")) as Hex, gasLimit: 60_000n },
    await guardDecision("A", { to: ATLANTIC.contracts.faucetSponsor, data: "0x01ffc9a7" as Hex }),
  );
  await boundary(
    "A3", `A asks for a gas limit above the sponsor's cap (${gasCap + 1n})`, "A", "DECLINED_SENDER_PAID",
    { to: app, data: run1, gasLimit: gasCap + 1n },
    "refused: GAS_ABOVE_SPONSOR_CAP (the guard never signs above the cap)",
  );

  // Boundary B: fee attribution and quota accounting.
  await boundary("B1", "A sponsored run(0): approved, then the app reverts", "A", "SPONSORED_TARGET_REVERTED", { to: app, data: run0 }, await guardDecision("A", { to: app, data: run0 }));
  await boundary("B2", "A sponsored run(1)", "A", "SPONSORED", { to: app, data: run1 }, await guardDecision("A", { to: app, data: run1 }));

  // B3: a self-paid direct call to willPay describing A's own transaction.
  const b3: Step = { id: "B3", title: "A calls willPay directly as an ordinary (self-paid) transaction", expect: "SELF_PAID", guard: "not an agent action (direct contract call)" };
  steps.push(b3);
  console.log(`\nB3  ${b3.title}`);
  if (broadcast) {
    const key = privateKeyFor("A")!;
    const nonce = BigInt(await c.getTransactionCount({ address: A, blockTag: "pending" }));
    const ctxFields: SponsoredTxFields = {
      chainId: BigInt(ATLANTIC.chainId), nonce, maxPriorityFeePerGas: 0n, maxFeePerGas: await getBaseFee(c),
      gasLimit: 40_000n, to: app, value: 0n, data: run1, accessList: [], payer: sponsor, payerData: "0x",
    };
    const before = await snapshot();
    const wallet = createWalletClient({ account: privateKeyToAccount(key), chain: atlantic, transport: http(rpcUrl()) });
    const hash = await wallet.sendTransaction({
      to: sponsor,
      data: encodeFunctionData({ abi: sponsorAbi, functionName: "willPay", args: [paymentContext(ctxFields, A)] }),
      gas: 120_000n,
    });
    await agent.waitForReceipt(hash);
    const at = await agent.explain(hash);
    const after = await snapshot(BigInt(at.block));
    Object.assign(b3, {
      hash, attribution: at, pass: at.outcome === "SELF_PAID",
      quotaA: [before.A.budgetWei.toString(), after.A.budgetWei.toString()],
      quotaB: [before.B.budgetWei.toString(), after.B.budgetWei.toString()],
      note: `A's quota moved ${formatPhrs(before.A.budgetWei - after.A.budgetWei)} although A paid the ${formatPhrs(at.feeWei)} fee itself.`,
    });
    console.log(`    ${at.outcome} ${b3.pass ? "PASS" : "FAIL"}  ${txUrl(hash)}\n    ${at.summary} ${b3.note}`);
  }

  // Control: B through the full safety loop.
  const ctl: Step = { id: "B-control", title: "B sponsored run(1) through the full safety loop", expect: "SPONSORED", guard: await guardDecision("B", { to: app, data: run1 }) };
  steps.push(ctl);
  console.log(`\nB-control  ${ctl.title}\n    safety rules: ${ctl.guard}`);
  if (broadcast) {
    const before = await snapshot();
    const r = await agent.send("B", referenceRun(1));
    if (!r.sent || !r.attribution) throw new Error(`B control was not sent: ${r.message}`);
    const after = await snapshot(BigInt(r.attribution.block));
    Object.assign(ctl, {
      hash: r.hash, attribution: r.attribution, pass: r.attribution.outcome === "SPONSORED",
      quotaA: [before.A.budgetWei.toString(), after.A.budgetWei.toString()],
      quotaB: [before.B.budgetWei.toString(), after.B.budgetWei.toString()],
    });
    console.log(`    ${r.attribution.outcome} ${ctl.pass ? "PASS" : "FAIL"}  ${r.explorer}\n    ${r.attribution.summary}`);
  }

  if (!broadcast) return console.log("\nDry run complete. Add --broadcast to send these on Atlantic.");

  // Isolation checks across the whole run.
  const isolation = steps
    .filter((s) => s.id.startsWith("A"))
    .every((s) => s.quotaA?.[0] === s.quotaA?.[1] && s.quotaB?.[0] === s.quotaB?.[1]);
  const final = await snapshot();
  const report = {
    network: { chainId: ATLANTIC.chainId, rpc: "public", sponsor, referenceApp: app },
    accounts: { A, B, C },
    initialBlock: initialBlock.toString(),
    initial,
    final,
    steps,
    isolation: { declinedRequestsLeftAandBQuotaUntouched: isolation },
    allPassed: steps.every((s) => s.pass) && isolation,
  };
  mkdirSync("evidence", { recursive: true });
  const file = `evidence/verify-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(`\n${report.allPassed ? "ALL PASSED" : "SOME STEPS FAILED"}. Evidence: ${file}\nAnyone can re-check it with no keys: npm run reproduce -- ${file}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
