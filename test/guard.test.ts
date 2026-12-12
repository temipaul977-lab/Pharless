import { describe, expect, it } from "vitest";
import { evaluate, fitGas, actionsAffordable, type GuardInput } from "../src/guard.js";
import { loadPolicy, ATLANTIC } from "../src/config.js";

const policy = loadPolicy({} as NodeJS.ProcessEnv);
const ok: GuardInput = {
  policy,
  target: ATLANTIC.contracts.referenceApp,
  value: 0n,
  activated: true,
  simulation: { ok: true },
  gasLimit: 40_000n,
  sponsorGasCap: 300_000n,
  preview: { decision: "Approved", reserveWei: 40_000n * 10n ** 9n, remainingWei: 10n ** 16n },
  sessionReservedWei: 0n,
};

describe("safety rules", () => {
  it("approves a clean sponsored call", () => {
    expect(evaluate(ok)).toEqual({ go: true, mode: "sponsored", reserveWei: 40_000n * 10n ** 9n });
  });

  it.each([
    ["TARGET_NOT_ALLOWED", { target: "0x000000000000000000000000000000000000dEaD" }],
    ["VALUE_NOT_ALLOWED", { value: 1n }],
    ["NOT_ACTIVATED", { activated: false }],
    ["WOULD_REVERT", { simulation: { ok: false, error: "ZeroInput()" } }],
    ["GAS_ABOVE_SPONSOR_CAP", { gasLimit: 300_001n }],
    ["SESSION_CAP_REACHED", { sessionReservedWei: policy.sessionCapWei }],
    ["QUOTA_TOO_LOW", { preview: { decision: "InsufficientBudget", reserveWei: 4n, remainingWei: 3n } }],
    ["SPONSOR_WOULD_DECLINE", { preview: { decision: "WrongSelector", reserveWei: 0n, remainingWei: 10n ** 16n } }],
    ["SELF_PAY_DISABLED", { wantsSelfPay: true }],
  ] as const)("stops with %s", (reason, patch) => {
    const v = evaluate({ ...ok, ...(patch as Partial<GuardInput>) });
    expect(v.go).toBe(false);
    if (!v.go) {
      expect(v.reason).toBe(reason);
      expect(v.message.length).toBeGreaterThan(10);
      expect(v.fallback.length).toBeGreaterThan(10);
    }
  });

  it("checks rules in a safe order: a doomed call is refused before the sponsor is consulted", () => {
    const v = evaluate({ ...ok, simulation: { ok: false }, preview: { ...ok.preview, decision: "WrongTarget" } });
    expect(!v.go && v.reason).toBe("WOULD_REVERT");
  });

  it("allows self-pay only when the user switched it on", () => {
    const p = loadPolicy({ GASLESS_ALLOW_SELF_PAY: "true" } as NodeJS.ProcessEnv);
    expect(evaluate({ ...ok, policy: p, wantsSelfPay: true })).toEqual({ go: true, mode: "self-pay" });
    const declined = evaluate({ ...ok, policy: p, preview: { ...ok.preview, decision: "Paused" } });
    expect(!declined.go && declined.fallback).toMatch(/selfPay=true/);
    const declinedOff = evaluate({ ...ok, preview: { ...ok.preview, decision: "Paused" } });
    expect(!declinedOff.go && declinedOff.fallback).toMatch(/nothing will be charged/);
  });

  it("stops exactly at the session cap, not one action later", () => {
    const reserve = ok.preview.reserveWei;
    const p = { ...policy, sessionCapWei: reserve * 3n };
    expect(evaluate({ ...ok, policy: p, sessionReservedWei: reserve * 2n }).go).toBe(true);
    expect(evaluate({ ...ok, policy: p, sessionReservedWei: reserve * 2n + 1n }).go).toBe(false);
  });
});

describe("thrifty sizing", () => {
  it("signs at the base fee with no tip", () => {
    const f = fitGas({ callEstimate: 29_022n, authOverhead: 5_244n, baseFee: 10n ** 9n });
    expect(f.maxFeePerGas).toBe(10n ** 9n);
    expect(f.maxPriorityFeePerGas).toBe(0n);
    expect(f.gasLimit).toBe(37_693n); // (29,022 + 5,244) x 1.10, rounded up
  });

  it("reserves far less quota than estimate x 1.2 at eth_gasPrice", () => {
    const ours = fitGas({ callEstimate: 29_022n, authOverhead: 5_244n, baseFee: 10n ** 9n });
    const oursReserve = ours.gasLimit * ours.maxFeePerGas;
    const naiveReserve = ((29_022n * 12n) / 10n) * 10n * 10n ** 9n; // 10 gwei eth_gasPrice on Atlantic
    const budget = 10n ** 16n;
    expect(actionsAffordable(budget, oursReserve)).toBeGreaterThan(actionsAffordable(budget, naiveReserve) * 5n);
  });
});
