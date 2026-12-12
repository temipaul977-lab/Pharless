/** The user's settings: parsing, defaults and the rules that keep keys out of reach. */
import { afterEach, describe, expect, it } from "vitest";
import { ATLANTIC, loadPolicy, parsePhrs, privateKeyFor, txUrl, addressUrl } from "../src/config.js";
import { formatPhrs } from "../src/explain.js";
import { actionsAffordable, fitGas } from "../src/guard.js";

const PHRS = 10n ** 18n;
const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("settings", () => {
  it("defaults: 0.0005 PHRS session cap, ReferenceApp only, self-pay off, ChallengeSponsor", () => {
    const p = loadPolicy({} as NodeJS.ProcessEnv);
    expect(p.sessionCapWei).toBe(PHRS / 2000n);
    expect(p.allowedTargets).toEqual([ATLANTIC.contracts.referenceApp]);
    expect(p.allowSelfPay).toBe(false);
    expect(p.sponsor).toBe(ATLANTIC.contracts.challengeSponsor);
  });

  it("reads a list of allowed contracts and checksums them", () => {
    const p = loadPolicy({ GASLESS_ALLOWED_TARGETS: `${ATLANTIC.contracts.referenceApp.toLowerCase()}, 0x000000000000000000000000000000000000dead` } as NodeJS.ProcessEnv);
    expect(p.allowedTargets).toEqual([ATLANTIC.contracts.referenceApp, "0x000000000000000000000000000000000000dEaD"]);
  });

  it("refuses a malformed contract address instead of guessing", () => {
    expect(() => loadPolicy({ GASLESS_ALLOWED_TARGETS: "0x1234" } as NodeJS.ProcessEnv)).toThrow();
  });

  it.each([
    ["true", true],
    ["TRUE", true],
    [" true ", true],
    ["yes", false],
    ["1", false],
    ["", false],
  ])("self-pay is on only for the word true (%j -> %s)", (v, want) => {
    expect(loadPolicy({ GASLESS_ALLOW_SELF_PAY: v } as NodeJS.ProcessEnv).allowSelfPay).toBe(want);
  });

  it.each([
    ["0.0005", PHRS / 2000n],
    ["1", PHRS],
    ["0.000000000000000001", 1n],
    ["1_000", 1000n * PHRS],
    ["0.1234567890123456789", 123456789012345678n], // past 18 decimals is cut, never rounded up
  ])("parses PHRS amounts exactly (%s)", (v, wei) => {
    expect(parsePhrs(v, "0")).toBe(wei);
  });

  it.each(["-1", "1e-3", "abc", "0x10", "1.2.3"])("rejects a bad amount (%s)", (v) => {
    expect(() => parsePhrs(v, "0")).toThrow(/not a PHRS amount/);
  });

  it("reads a key with or without 0x, and rejects anything that is not 32 bytes", () => {
    process.env.PRIVATE_KEY_A = "a1".repeat(32);
    expect(privateKeyFor("a")).toBe("0x" + "a1".repeat(32));
    process.env.PRIVATE_KEY_A = "0x1234";
    expect(() => privateKeyFor("A")).toThrow(/32-byte/);
    delete process.env.PRIVATE_KEY_A;
    expect(privateKeyFor("A")).toBeUndefined();
  });

  it("the key error names the variable but never prints the value", () => {
    process.env.PRIVATE_KEY_B = "deadbeef";
    try {
      privateKeyFor("B");
    } catch (e) {
      expect(String(e)).toContain("PRIVATE_KEY_B");
      expect(String(e)).not.toContain("deadbeef");
    }
  });

  it("links point at the Atlantic explorer", () => {
    expect(txUrl(("0x" + "1".repeat(64)) as `0x${string}`)).toBe(`${ATLANTIC.explorer}/tx/0x${"1".repeat(64)}`);
    expect(addressUrl(ATLANTIC.contracts.referenceApp)).toBe(`${ATLANTIC.explorer}/address/${ATLANTIC.contracts.referenceApp}`);
  });
});

describe("money maths", () => {
  it.each([
    [0n, "0 PHRS"],
    [1n, "0.000000000000000001 PHRS"],
    [PHRS, "1 PHRS"],
    [38_525n * 10n ** 9n, "0.000038525 PHRS"],
  ])("formats %s wei as %s", (wei, text) => {
    expect(formatPhrs(wei)).toBe(text);
  });

  it("actionsAffordable rounds down and treats a zero reserve as zero actions", () => {
    expect(actionsAffordable(100n, 30n)).toBe(3n);
    expect(actionsAffordable(29n, 30n)).toBe(0n);
    expect(actionsAffordable(100n, 0n)).toBe(0n);
  });

  it("fitGas rounds the 10% margin up, so the limit is never short", () => {
    const g = fitGas({ callEstimate: 29_001n, authOverhead: 6_000n, baseFee: 10n ** 9n });
    expect(g.gasLimit).toBe(38_502n); // (29_001 + 6_000) x 1.1 = 38_501.1, rounded up
    expect(g.gasLimit * 10_000n).toBeGreaterThanOrEqual(35_001n * 11_000n);
    expect(g.maxPriorityFeePerGas).toBe(0n);
  });
});
