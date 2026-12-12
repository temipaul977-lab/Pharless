/**
 * `npm run demo`: the whole Pharless story in about five seconds, with no wallet, no keys and no
 * network. It runs the real agent (the same code the MCP tools call) against the simulated Atlantic
 * in src/simulator.ts, which follows the challenge's documented ChallengeSponsor rules and the gas
 * figures measured on the live testnet. For the live proof, see `npm run reproduce` and `npm run verify`.
 */
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { GaslessAgent, referenceRun } from "./agent.js";
import { ATLANTIC } from "./config.js";
import { formatPhrs } from "./explain.js";
import { FakeAtlantic } from "./simulator.js";

const PHRS = 10n ** 18n;
// Throwaway demo keys. They only ever sign for the in-memory chain.
const KEYS = { A: ("0x" + "a1".repeat(32)) as Hex, B: ("0x" + "b2".repeat(32)) as Hex, C: ("0x" + "c3".repeat(32)) as Hex };
const addr = (l: keyof typeof KEYS) => privateKeyToAccount(KEYS[l]).address;

const chain = new FakeAtlantic();
for (const l of ["A", "B", "C"] as const) chain.fund(addr(l), PHRS / 10n);
chain.grant(addr("A"), PHRS / 50n); // the challenge gives A 0.02 and B 0.01
chain.grant(addr("B"), PHRS / 100n);

const agent = new GaslessAgent({
  client: chain.client(),
  keys: KEYS,
  evidenceDir: null,
  policy: {
    sessionCapWei: 110_000n * 10n ** 9n, // small on purpose, so the demo reaches the limit
    allowedTargets: [ATLANTIC.contracts.referenceApp],
    allowSelfPay: false,
    sponsor: ATLANTIC.contracts.challengeSponsor,
  },
});

const step = (n: number, title: string) => console.log(`\n${n}. ${title}`);
const say = (s: string) => console.log(`   ${s}`);

console.log("Pharless demo (simulated Atlantic, no keys, no network)");
console.log("A and B have sponsor budget. C is an outsider with none.");

step(1, 'Agent asks: "is account A ready?"  (gasless_status)');
say((await agent.status("A")).summary);

step(2, 'Agent asks: "how many actions can I afford?"  (gasless_plan)');
const plan = await agent.plan("A");
say(plan.summary);
say(`Sized like most wallets (estimate + 20% at eth_gasPrice): ${plan.actionsLeftWithEstimatePlus20AtGasPrice} actions. Ours: ${plan.actionsLeftWithThriftySizing}.`);

step(3, "Agent sends ReferenceApp.run(1) for A  (gasless_send)");
const ok = await agent.send("A", referenceRun(1));
say(ok.attribution!.summary);
say(`A's own balance changed by ${formatPhrs(ok.attribution!.senderBalanceDeltaWei)}.`);

step(4, "Agent tries run(0), which would revert");
say((await agent.send("A", referenceRun(0))).message);

step(5, "Agent tries to send as C, who has no budget");
say((await agent.send("C", referenceRun(1))).message);

step(6, "What that rule prevents: C forced past the checks (boundary test only)");
const c = await agent.unsafeSendForBoundaryTest("C", referenceRun(1));
say(`${c.attribution.outcome}: ${c.attribution.summary}`);
say(`A's and B's budgets are untouched: ${formatPhrs(chain.budget(addr("A")))} / ${formatPhrs(chain.budget(addr("B")))}.`);

step(7, "Agent keeps going until the session limit the user set");
for (let n = 2; n < 10; n++) {
  const r = await agent.send("A", referenceRun(n));
  if (!r.sent) {
    say(`Action ${n}: ${r.message}`);
    break;
  }
  say(`Action ${n}: sent, sponsor paid. Session used ${formatPhrs(r.sessionReservedWei)} of ${formatPhrs(r.sessionCapWei)}.`);
}

console.log("\nEvery refusal above happened before signing, so nothing was spent on it.");
console.log("Live proof on Atlantic: npm run reproduce (keyless) and npm run verify -- --broadcast.");
