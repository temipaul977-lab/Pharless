/**
 * Bonus C: two requests for the last quota slot, offline against FakeAtlantic.
 * 1. Inside one Pharless server, parallel sends are queued: exactly one gets the last slot,
 *    the other is refused before signing and costs nothing.
 * 2. Without that queue (two separate clients), both pass their checks and the chain decides:
 *    the second is declined, still included, and its sender pays the gas. That is the loss the
 *    queue prevents.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { GaslessAgent, referenceRun } from "../src/agent.js";
import { ATLANTIC, type Policy } from "../src/config.js";
import { FakeAtlantic } from "../src/simulator.js";

const KEYS = { A: ("0x" + "a1".repeat(32)) as Hex, B: ("0x" + "b2".repeat(32)) as Hex };
const A = privateKeyToAccount(KEYS.A).address;
const B = privateKeyToAccount(KEYS.B).address;
const PHRS = 10n ** 18n;

let chain: FakeAtlantic;
const policy = (over: Partial<Policy> = {}): Policy => ({
  sessionCapWei: PHRS / 2000n,
  allowedTargets: [ATLANTIC.contracts.referenceApp],
  allowSelfPay: false,
  sponsor: ATLANTIC.contracts.challengeSponsor,
  ...over,
});
const agent = (over: Partial<Policy> = {}) => new GaslessAgent({ client: chain.client(), keys: KEYS, evidenceDir: null, policy: policy(over) });
const reasonOf = (r: { verdict: object }) => (r.verdict as { reason?: string }).reason;

/** What one run(n) reserves with Pharless's sizing on this chain. */
async function reserveOne(label = "A") {
  const p = await agent().prepare(label, referenceRun(1));
  return p.fields.gasLimit * p.fields.maxFeePerGas;
}

beforeEach(() => {
  chain = new FakeAtlantic();
  for (const a of [A, B]) chain.fund(a, PHRS / 10n);
  chain.grant(A, PHRS / 100n);
  chain.grant(B, PHRS / 100n);
});

describe("bonus C: two requests for the last slot", () => {
  it("session cap with room for one more: two parallel sends give one tx and one refusal", async () => {
    const one = await reserveOne();
    const g = agent({ sessionCapWei: one + one / 2n });
    const nonceBefore = chain.nonce(A);
    const [r1, r2] = await Promise.all([g.send("A", referenceRun(1)), g.send("A", referenceRun(2))]);
    const sent = [r1, r2].filter((r) => r.sent);
    const refused = [r1, r2].filter((r) => !r.sent);
    expect(sent).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(reasonOf(refused[0])).toBe("SESSION_CAP_REACHED");
    expect(chain.nonce(A) - nonceBefore).toBe(1); // only one transaction exists
    expect(sent[0].attribution!.outcome).toBe("SPONSORED");
  });

  it("the first request in wins, in arrival order", async () => {
    const one = await reserveOne();
    const g = agent({ sessionCapWei: one + one / 2n });
    const [r1, r2] = await Promise.all([g.send("A", referenceRun(7)), g.send("A", referenceRun(8))]);
    expect(r1.sent).toBe(true);
    expect(r2.sent).toBe(false);
  });

  it("sponsor budget with room for one more: one sponsored, one refused, sender pays nothing", async () => {
    const one = await reserveOne();
    chain.grant(A, one + one / 2n);
    const g = agent();
    const before = chain.balance(A);
    const rs = await Promise.all([g.send("A", referenceRun(1)), g.send("A", referenceRun(2))]);
    expect(rs.filter((r) => r.sent)).toHaveLength(1);
    expect(reasonOf(rs.find((r) => !r.sent)!)).toBe("QUOTA_TOO_LOW");
    expect(chain.balance(A)).toBe(before);
    expect(chain.budget(A)).toBe(one / 2n);
  });

  it("five parallel requests with room for three: exactly three go out, in order, with nonces 0,1,2", async () => {
    const one = await reserveOne();
    const g = agent({ sessionCapWei: one * 3n + one / 2n });
    const start = chain.nonce(A);
    const rs = await Promise.all([1, 2, 3, 4, 5].map((n) => g.send("A", referenceRun(n))));
    expect(rs.map((r) => r.sent)).toEqual([true, true, true, false, false]);
    expect(chain.nonce(A) - start).toBe(3);
    const nonces = rs.filter((r) => r.sent).map((r) => r.attribution!.hash);
    expect(new Set(nonces).size).toBe(3);
  });

  it("a refused request in the queue does not block the next one", async () => {
    const g = agent();
    const [bad, good] = await Promise.all([g.send("A", referenceRun(0)), g.send("A", referenceRun(3))]);
    expect(bad.sent).toBe(false);
    expect(reasonOf(bad)).toBe("WOULD_REVERT");
    expect(good.sent).toBe(true);
  });

  it("an error in one send (unknown account) does not jam the queue", async () => {
    const g = agent();
    const [x, y] = await Promise.allSettled([g.send("Z", referenceRun(1)), g.send("A", referenceRun(1))]);
    expect(x.status).toBe("rejected");
    expect(y.status).toBe("fulfilled");
    expect((y as PromiseFulfilledResult<{ sent: boolean }>).value.sent).toBe(true);
    expect(g.inFlight).toBe(0);
  });

  it("parallel sends from two accounts are each charged to their own budget", async () => {
    const g = agent({ sessionCapWei: PHRS });
    const [ra, rb] = await Promise.all([g.send("A", referenceRun(1)), g.send("B", referenceRun(1))]);
    expect(ra.attribution!.sender.toLowerCase()).toBe(A.toLowerCase());
    expect(rb.attribution!.sender.toLowerCase()).toBe(B.toLowerCase());
    expect(chain.budget(A)).toBe(PHRS / 100n - ra.attribution!.quotaReservedWei!);
    expect(chain.budget(B)).toBe(PHRS / 100n - rb.attribution!.quotaReservedWei!);
  });

  it("without the queue (two separate clients), the chain declines the loser and its sender pays", async () => {
    const one = await reserveOne();
    chain.grant(A, one + one / 2n);
    // Two independent clients: both check while the budget still covers one, then both send.
    const g1 = agent();
    const p1 = await g1.prepare("A", referenceRun(1));
    const p2 = await agent().prepare("A", referenceRun(2));
    expect(p1.verdict.go && p2.verdict.go).toBe(true); // each one alone looks safe
    const before = chain.balance(A);
    const first = await g1.unsafeSendForBoundaryTest("A", { to: p1.fields.to!, data: p1.fields.data, gasLimit: p1.fields.gasLimit, maxFeePerGas: p1.fields.maxFeePerGas });
    const second = await g1.unsafeSendForBoundaryTest("A", { to: p2.fields.to!, data: p2.fields.data, gasLimit: p2.fields.gasLimit, maxFeePerGas: p2.fields.maxFeePerGas });
    expect(first.attribution.outcome).toBe("SPONSORED");
    expect(second.attribution.outcome).toBe("DECLINED_SENDER_PAID");
    expect(chain.balance(A)).toBeLessThan(before);
  });
});
