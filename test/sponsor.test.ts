/**
 * The sponsor's own rules, as the simulator models them, checked through the raw (unguarded)
 * send path. These are the cases Pharless's guard exists to stop before signing: here they are
 * sent anyway to show what the chain would do, and that the preview predicted it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { GaslessAgent, referenceRun } from "../src/agent.js";
import { ATLANTIC, type Policy } from "../src/config.js";
import { FakeAtlantic } from "../src/simulator.js";

const KEYS = { A: ("0x" + "a1".repeat(32)) as Hex, C: ("0x" + "c3".repeat(32)) as Hex };
const A = privateKeyToAccount(KEYS.A).address;
const C = privateKeyToAccount(KEYS.C).address;
const PHRS = 10n ** 18n;
const BUDGET = PHRS / 100n;
const OTHER = "0x000000000000000000000000000000000000dEaD" as const;

let chain: FakeAtlantic;
const policy = (over: Partial<Policy> = {}): Policy => ({
  sessionCapWei: PHRS,
  allowedTargets: [ATLANTIC.contracts.referenceApp],
  allowSelfPay: false,
  sponsor: ATLANTIC.contracts.challengeSponsor,
  ...over,
});
const agent = (over: Partial<Policy> = {}) => new GaslessAgent({ client: chain.client(), keys: KEYS, evidenceDir: null, policy: policy(over) });
const run1 = referenceRun(1);

beforeEach(() => {
  chain = new FakeAtlantic();
  chain.fund(A, PHRS / 10n);
  chain.fund(C, PHRS / 10n);
  chain.grant(A, BUDGET);
});

describe("sponsor rules on the raw path (what the guard prevents)", () => {
  it.each([
    ["WrongTarget", { to: OTHER, data: run1.data }],
    ["NonZeroValue", { to: run1.to, data: run1.data, value: 1n }],
    ["WrongSelector", { to: run1.to, data: "0xdeadbeef" as Hex }],
    ["GasLimitTooHigh", { to: run1.to, data: run1.data, gasLimit: 300_001n }],
  ] as const)("%s: previewed as declined, then included with the sender paying", async (decision, patch) => {
    const g = agent();
    const before = chain.balance(A);
    const r = await g.unsafeSendForBoundaryTest("A", patch as never);
    expect(r.preview?.decision).toBe(decision);
    expect(r.attribution.outcome).toBe("DECLINED_SENDER_PAID");
    expect(r.attribution.paidBy).toBe("sender");
    expect(before - chain.balance(A)).toBeGreaterThanOrEqual(r.attribution.feeWei);
    expect(chain.budget(A)).toBe(BUDGET); // a decline reserves nothing
  });

  it("an account with no grant (C) is declined for budget and pays its own gas", async () => {
    const r = await agent().unsafeSendForBoundaryTest("C", { to: run1.to, data: run1.data });
    expect(r.preview?.decision).toBe("InsufficientBudget");
    expect(r.attribution.outcome).toBe("DECLINED_SENDER_PAID");
    expect(r.attribution.senderBalanceDeltaWei).toBeLessThan(0n);
  });

  it("run(0) approved by the sponsor still burns quota when the target reverts", async () => {
    const r = await agent().unsafeSendForBoundaryTest("A", referenceRun(0));
    expect(r.preview?.decision).toBe("Approved");
    expect(r.attribution.outcome).toBe("SPONSORED_TARGET_REVERTED");
    expect(r.attribution.status).toBe("reverted");
    expect(chain.budget(A)).toBe(BUDGET - r.attribution.quotaReservedWei!);
    expect(r.attribution.quotaReservedWei).toBeGreaterThan(0n);
  });

  it("the reserve is gasLimit x maxFeePerGas, whatever gas was actually used", async () => {
    const r = await agent().unsafeSendForBoundaryTest("A", { to: run1.to, data: run1.data, gasLimit: 100_000n });
    expect(r.attribution.outcome).toBe("SPONSORED");
    expect(r.attribution.quotaReservedWei).toBe(100_000n * r.fields.maxFeePerGas);
    expect(r.attribution.gasUsed).toBeLessThan(100_000n);
  });
});

describe("the guard catches each of those before signing", () => {
  it.each([
    ["TARGET_NOT_ALLOWED", "A", { to: OTHER, data: run1.data }],
    ["VALUE_NOT_ALLOWED", "A", { ...run1, value: 1n }],
    ["WOULD_REVERT", "A", referenceRun(0)],
    ["QUOTA_TOO_LOW", "C", run1],
  ] as const)("%s, and no transaction exists afterwards", async (reason, label, call) => {
    const who = label === "A" ? A : C;
    const nonce = chain.nonce(who);
    const r = await agent({ allowedTargets: [ATLANTIC.contracts.referenceApp] }).send(label, call as never);
    expect(r.sent).toBe(false);
    expect((r.verdict as { reason: string }).reason).toBe(reason);
    expect(chain.nonce(who)).toBe(nonce);
  });

  it("plan() reports thrifty sizing buys more actions than estimate + 20% at eth_gasPrice", async () => {
    const p = await agent().plan("A");
    expect(BigInt(p.actionsLeftWithThriftySizing)).toBeGreaterThan(BigInt(p.actionsLeftWithEstimatePlus20AtGasPrice) * 5n);
  });
});
