/**
 * The whole agent loop and the fee explainer, run offline against FakeAtlantic (src/simulator.ts).
 * No network, no keys from .env: the keys below are throwaway test values.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { GaslessAgent, referenceRun } from "../src/agent.js";
import { ATLANTIC, type Policy } from "../src/config.js";
import { FakeAtlantic, GAS } from "../src/simulator.js";

const KEYS = { A: ("0x" + "a1".repeat(32)) as Hex, B: ("0x" + "b2".repeat(32)) as Hex, C: ("0x" + "c3".repeat(32)) as Hex };
const ADDR = {
  A: privateKeyToAccount(KEYS.A).address,
  B: privateKeyToAccount(KEYS.B).address,
  C: privateKeyToAccount(KEYS.C).address,
};
const PHRS = 10n ** 18n;
const GWEI = 10n ** 9n;
const BUDGET = PHRS / 100n; // 0.01 PHRS each for A and B

function policy(over: Partial<Policy> = {}): Policy {
  return {
    sessionCapWei: PHRS / 2000n, // 0.0005 PHRS, the default
    allowedTargets: [ATLANTIC.contracts.referenceApp],
    allowSelfPay: false,
    sponsor: ATLANTIC.contracts.challengeSponsor,
    ...over,
  };
}

const reasonOf = (r: { verdict: object }) => (r.verdict as { reason?: string }).reason;

let chain: FakeAtlantic;
const agent = (over: Partial<Policy> = {}) => new GaslessAgent({ client: chain.client(), keys: KEYS, evidenceDir: null, policy: policy(over) });

beforeEach(() => {
  chain = new FakeAtlantic();
  for (const a of [ADDR.A, ADDR.B, ADDR.C]) chain.fund(a, PHRS / 10n); // activate all three
  chain.grant(ADDR.A, BUDGET);
  chain.grant(ADDR.B, BUDGET); // C has no budget: the outsider
});

describe("agent loop (offline)", () => {
  it("sends run(1) gasless: the sponsor pays, the sender pays nothing, quota drops by gasLimit x base fee", async () => {
    const g = agent();
    const balanceBefore = chain.balance(ADDR.A);
    const r = await g.send("A", referenceRun(1));
    expect(r.sent).toBe(true);
    expect(r.verdict.go).toBe(true);
    const a = r.attribution!;
    expect(a.outcome).toBe("SPONSORED");
    expect(a.paidBy).toBe("sponsor");
    expect(a.senderBalanceDeltaWei).toBe(0n);
    expect(chain.balance(ADDR.A)).toBe(balanceBefore);
    expect(a.gasUsed).toBe(GAS.sponsoredOk);
    expect(a.quotaReservedWei).toBe(a.gasLimit * GWEI);
    expect(a.budgetBeforeWei).toBe(BUDGET);
    expect(a.budgetAfterWei).toBe(BUDGET - a.gasLimit * GWEI);
    expect(chain.budget(ADDR.B)).toBe(BUDGET); // B untouched
    expect(g.sessionReservedWei).toBe(a.quotaReservedWei);
    // It learned the real willPay overhead from the receipt (34,266 - 29,022 = 5,244, plus 500 slack).
    expect(g.authOverhead).toBe(6_000n); // 5,744 < the 6,000 default, so it keeps the safer default
  });

  it("sizes gas from the estimate, not the sponsor's 300k cap, so the budget lasts far longer", async () => {
    const p = await agent().plan("A");
    expect(BigInt(p.actionsLeftWithThriftySizing)).toBeGreaterThan(BigInt(p.actionsLeftWithEstimatePlus20AtGasPrice) * 5n);
  });

  it("refuses run(0) before signing: it would revert and still burn quota", async () => {
    const r = await agent().send("A", referenceRun(0));
    expect(r.sent).toBe(false);
    expect(reasonOf(r)).toBe("WOULD_REVERT");
    expect(chain.nonce(ADDR.A)).toBe(0);
    expect(chain.budget(ADDR.A)).toBe(BUDGET);
  });

  it("refuses a target outside the allow-list", async () => {
    const r = await agent().send("A", { to: ATLANTIC.contracts.faucetSponsor, data: "0x" });
    expect(reasonOf(r)).toBe("TARGET_NOT_ALLOWED");
    expect(chain.nonce(ADDR.A)).toBe(0);
  });

  it("stops at the session cap and says why", async () => {
    const g = agent({ sessionCapWei: 100_000n * GWEI }); // room for two ~36k-gas actions
    expect((await g.send("A", referenceRun(1))).sent).toBe(true);
    expect((await g.send("A", referenceRun(2))).sent).toBe(true);
    const third = await g.send("A", referenceRun(3));
    expect(third.sent).toBe(false);
    expect(reasonOf(third)).toBe("SESSION_CAP_REACHED");
    expect(chain.nonce(ADDR.A)).toBe(2);
  });

  it("an account without its own budget cannot spend anyone else's (C)", async () => {
    const r = await agent().send("C", referenceRun(1));
    expect(r.sent).toBe(false);
    expect(reasonOf(r)).toBe("QUOTA_TOO_LOW");
    expect(chain.nonce(ADDR.C)).toBe(0);
    expect(chain.budget(ADDR.A)).toBe(BUDGET);
    expect(chain.budget(ADDR.B)).toBe(BUDGET);
  });

  it("refuses an account that is not activated yet", async () => {
    const fresh = ("0x" + "d4".repeat(32)) as Hex;
    const g = new GaslessAgent({ client: chain.client(), keys: { D: fresh }, evidenceDir: null, policy: policy() });
    chain.grant(privateKeyToAccount(fresh).address, BUDGET);
    const r = await g.send("D", referenceRun(1));
    expect(reasonOf(r)).toBe("NOT_ACTIVATED");
  });

  it("dry run passes every check and sends nothing", async () => {
    const r = await agent().send("A", referenceRun(1), { dryRun: true });
    expect(r.sent).toBe(false);
    expect(r.verdict.go).toBe(true);
    expect(chain.nonce(ADDR.A)).toBe(0);
  });
});

describe("fee attribution (offline)", () => {
  it("C forced past the rules: the sponsor declines, the tx is still included and C pays; A and B untouched", async () => {
    const before = chain.balance(ADDR.C);
    const { attribution: a } = await agent().unsafeSendForBoundaryTest("C", referenceRun(1));
    expect(a.outcome).toBe("DECLINED_SENDER_PAID");
    expect(a.paidBy).toBe("sender");
    expect(a.quotaReservedWei).toBeNull();
    expect(a.senderBalanceDeltaWei).toBe(-(GAS.declined * GWEI));
    expect(chain.balance(ADDR.C)).toBe(before - GAS.declined * GWEI);
    expect(chain.budget(ADDR.A)).toBe(BUDGET);
    expect(chain.budget(ADDR.B)).toBe(BUDGET);
    expect(a.summary).toContain("declined");
  });

  it("A forced to send run(0): sponsored but the call reverts, and the quota is spent anyway", async () => {
    const { attribution: a, fields } = await agent().unsafeSendForBoundaryTest("A", referenceRun(0));
    expect(a.outcome).toBe("SPONSORED_TARGET_REVERTED");
    expect(a.status).toBe("reverted");
    expect(a.paidBy).toBe("sponsor");
    expect(a.quotaReservedWei).toBe(fields.gasLimit * GWEI);
    expect(chain.budget(ADDR.A)).toBe(BUDGET - fields.gasLimit * GWEI);
    expect(a.summary).toContain("quota is spent anyway");
  });

  it("over the sponsor's gas cap: declined and sender-paid, even with budget", async () => {
    const { attribution: a } = await agent().unsafeSendForBoundaryTest("A", { ...referenceRun(1), gasLimit: 300_001n });
    expect(a.outcome).toBe("DECLINED_SENDER_PAID");
    expect(chain.budget(ADDR.A)).toBe(BUDGET);
  });
});

describe("message signing (BYO registration)", () => {
  it("signs with the local key, returns no key, and the signature verifies", async () => {
    const { verifyMessage } = await import("viem");
    const r = await agent().signMessage("A", "Pharos Step 2: Test Team");
    expect(r.address).toBe(ADDR.A);
    expect(r.verified).toBe(true);
    expect(await verifyMessage({ address: ADDR.A, message: "Pharos Step 2: Test Team", signature: r.signature })).toBe(true);
    expect(JSON.stringify(r)).not.toContain(KEYS.A.slice(2));
  });
});
