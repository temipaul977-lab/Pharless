/**
 * npm run edges [-- 0xAddress]
 *
 * Exact policy edges, asked of the sponsor's own read-only checkPayment at one pinned block.
 * Free: no keys, nothing is sent. Defaults to ADDRESS_A from .env, or a public granted sender.
 *
 *   gas limit at the cap            -> Approved        gas limit cap + 1          -> GasLimitTooHigh
 *   reserve exactly = budget        -> Approved        reserve = budget + 1 wei   -> InsufficientBudget
 *   wrong target / selector / value -> declined        an address with no budget  -> InsufficientBudget
 * Then the same request through GaslessMCP's safety rules, to show they refuse before signing.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { getAddress, type Address, type Hex } from "viem";
import { makeClient, paymentContext } from "../src/chain.js";
import { ATLANTIC, loadPolicy } from "../src/config.js";
import { evaluate } from "../src/guard.js";
import { decisionName, sponsorAbi } from "../src/sponsor.js";
import { referenceRun } from "../src/agent.js";
import type { SponsoredTxFields } from "../src/tx0x53.js";

const PUBLIC_GRANTED = "0x28a1deb4596ad7c1de1f8b8a7cc5b8c175cf4bf8";
const NO_BUDGET = "0x000000000000000000000000000000000000dEaD";

async function main() {
  const c = makeClient();
  const policy = loadPolicy();
  const arg = process.argv.slice(2).find((a) => /^0x[0-9a-fA-F]{40}$/.test(a));
  const sender = getAddress(arg ?? process.env.ADDRESS_A?.trim() ?? PUBLIC_GRANTED);
  const blockNumber = await c.getBlockNumber();
  const read = <T>(fn: string, args: unknown[] = []) =>
    c.readContract({ address: policy.sponsor, abi: sponsorAbi, functionName: fn as never, args: args as never, blockNumber }) as Promise<T>;
  const [budget, cap] = await Promise.all([read<bigint>("remainingBudgetWei", [sender]), read<bigint>("maxGasLimitPerTx")]);
  if (budget === 0n) {
    console.log(`${sender} has no sponsor budget at block ${blockNumber}. Pass an address that has one.`);
    process.exitCode = 1;
    return;
  }
  const run1 = referenceRun(1).data;
  const base: SponsoredTxFields = {
    chainId: BigInt(ATLANTIC.chainId), nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 1_000_000_000n,
    gasLimit: 40_000n, to: ATLANTIC.contracts.referenceApp, value: 0n, data: run1, accessList: [],
    payer: policy.sponsor, payerData: "0x",
  };
  const ask = async (f: SponsoredTxFields, who: Address = sender) => {
    const [d, reserve] = (await read<readonly [number, bigint, bigint]>("checkPayment", [paymentContext(f, who)]));
    return { decision: decisionName(Number(d)), reserveWei: reserve };
  };

  const cases: { id: string; what: string; fields: SponsoredTxFields; who?: Address; expect: string }[] = [
    { id: "E1", what: `gas limit at the cap (${cap})`, fields: { ...base, gasLimit: cap, maxFeePerGas: 1n }, expect: "Approved" },
    { id: "E2", what: `gas limit one over the cap (${cap + 1n})`, fields: { ...base, gasLimit: cap + 1n, maxFeePerGas: 1n }, expect: "GasLimitTooHigh" },
    { id: "E3", what: `reserve exactly equal to the budget (${budget} wei)`, fields: { ...base, gasLimit: 1n, maxFeePerGas: budget }, expect: "Approved" },
    { id: "E4", what: "reserve one wei above the budget", fields: { ...base, gasLimit: 1n, maxFeePerGas: budget + 1n }, expect: "InsufficientBudget" },
    { id: "E5", what: "a different target contract", fields: { ...base, to: ATLANTIC.contracts.faucetSponsor }, expect: "WrongTarget" },
    { id: "E6", what: "a different function (ping instead of run)", fields: { ...base, data: "0x5c36b186" as Hex }, expect: "WrongSelector" },
    { id: "E7", what: "sending 1 wei of value", fields: { ...base, value: 1n }, expect: "NonZeroValue" },
    { id: "E8", what: "the wrong chain ID", fields: { ...base, chainId: 1n }, expect: "WrongChain" },
    { id: "E9", what: "an address with no budget", fields: base, who: NO_BUDGET, expect: "InsufficientBudget" },
  ];

  console.log(`Sponsor ${policy.sponsor}, sender ${sender}, block ${blockNumber}, budget ${budget} wei, gas cap ${cap}\n`);
  const results = [];
  for (const k of cases) {
    const got = await ask(k.fields, k.who);
    const pass = got.decision === k.expect;
    results.push({ ...k, got: got.decision, reserveWei: got.reserveWei, pass });
    console.log(`${pass ? "✓" : "x"} ${k.id} ${k.what.padEnd(48)} ${got.decision}`);
  }

  // The same edges through GaslessMCP's safety rules: the guard refuses before anything is signed.
  const guard = (gasLimit: bigint, reserveWei: bigint, decision: string) =>
    evaluate({
      policy: { ...policy, sessionCapWei: budget * 2n }, target: ATLANTIC.contracts.referenceApp, value: 0n, activated: true, simulation: { ok: true },
      gasLimit, sponsorGasCap: cap, preview: { decision: decision as never, reserveWei, remainingWei: budget },
      sessionReservedWei: 0n,
    });
  const g2 = guard(cap + 1n, 0n, "GasLimitTooHigh");
  const g4 = guard(1n, budget + 1n, "InsufficientBudget");
  console.log(`\nGaslessMCP's safety rules, with the session limit set above the budget: E2 -> ${g2.go ? "would send" : g2.reason}, E4 -> ${g4.go ? "would send" : g4.reason}. Neither is signed.`);

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed} of ${results.length} edges behave exactly as the policy states.`);
  mkdirSync("evidence", { recursive: true });
  writeFileSync(
    "evidence/edges.json",
    JSON.stringify({ sponsor: policy.sponsor, sender, block: blockNumber, budgetWei: budget, gasCap: cap, results }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2),
  );
  if (passed !== results.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
