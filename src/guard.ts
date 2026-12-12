/**
 * The safety rules. They live here, in code the agent cannot change, so a confused or
 * manipulated agent still cannot waste sponsor quota or make the user pay unexpectedly.
 *
 * Everything in this file is pure: it takes facts already read from the chain and returns
 * a verdict, so every rule is covered by offline tests.
 */
import type { Address } from "viem";
import type { Policy } from "./config.js";
import { DECISION_TEXT, type SponsorDecision } from "./sponsor.js";

export type StopReason =
  | "TARGET_NOT_ALLOWED"
  | "VALUE_NOT_ALLOWED"
  | "NOT_ACTIVATED"
  | "WOULD_REVERT"
  | "GAS_ABOVE_SPONSOR_CAP"
  | "SESSION_CAP_REACHED"
  | "QUOTA_TOO_LOW"
  | "SPONSOR_WOULD_DECLINE"
  | "SELF_PAY_DISABLED";

export const STOP_TEXT: Record<StopReason, string> = {
  TARGET_NOT_ALLOWED: "This contract is not on the allowed list in the user's settings.",
  VALUE_NOT_ALLOWED: "Gasless actions may not send PHRS.",
  NOT_ACTIVATED: "This address has not been activated on Pharos yet. It needs to receive a little PHRS once.",
  WOULD_REVERT: "A dry run shows this call would fail. A failed call still uses sponsor quota, so it was not sent.",
  GAS_ABOVE_SPONSOR_CAP: "This call needs more gas than the sponsor allows per transaction.",
  SESSION_CAP_REACHED: "This action would go over the spending limit the user set for this session.",
  QUOTA_TOO_LOW: "The sponsor budget left for this account is too small for this action.",
  SPONSOR_WOULD_DECLINE: "The sponsor's own check says it would refuse this transaction.",
  SELF_PAY_DISABLED: "Paying gas from the user's own balance is switched off in the user's settings.",
};

export interface GuardInput {
  policy: Policy;
  target: Address;
  value: bigint;
  activated: boolean;
  simulation: { ok: boolean; error?: string };
  /** Gas limit we intend to sign, and the sponsor's per-transaction cap if it publishes one. */
  gasLimit: bigint;
  sponsorGasCap: bigint | null;
  /** The sponsor's read-only verdict for the exact fields we would sign. */
  preview: { decision: SponsorDecision; reserveWei: bigint; remainingWei: bigint };
  /** Quota already reserved by this session. */
  sessionReservedWei: bigint;
  /** The agent asked to pay gas itself instead of using the sponsor. */
  wantsSelfPay?: boolean;
}

export type GuardVerdict =
  | { go: true; mode: "sponsored"; reserveWei: bigint }
  | { go: true; mode: "self-pay" }
  | {
      go: false;
      reason: StopReason;
      message: string;
      detail?: string;
      /** What the agent may do next, in words it can repeat to the user. */
      fallback: string;
    };

function stop(reason: StopReason, fallback: string, detail?: string): GuardVerdict {
  return { go: false, reason, message: STOP_TEXT[reason], detail, fallback };
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function evaluate(i: GuardInput): GuardVerdict {
  // Rule 6: allowed targets only, never value.
  if (!i.policy.allowedTargets.some((t) => sameAddress(t, i.target))) {
    return stop("TARGET_NOT_ALLOWED", "Ask the user to add this contract to GASLESS_ALLOWED_TARGETS if it is intended.");
  }
  if (i.value !== 0n) return stop("VALUE_NOT_ALLOWED", "Send the action without any PHRS value.");

  if (!i.activated) {
    return stop("NOT_ACTIVATED", "Ask the user to activate it. After that every action can be gasless.");
  }

  // Rule 1: no doomed calls.
  if (!i.simulation.ok) {
    return stop("WOULD_REVERT", "Fix the call's inputs. Nothing was sent and no quota was used.", i.simulation.error);
  }

  // Rule 5: no surprise fees.
  if (i.wantsSelfPay) {
    return i.policy.allowSelfPay
      ? { go: true, mode: "self-pay" }
      : stop("SELF_PAY_DISABLED", "Only the user can allow self-paying, by setting GASLESS_ALLOW_SELF_PAY=true.");
  }

  if (i.sponsorGasCap != null && i.gasLimit > i.sponsorGasCap) {
    return stop("GAS_ABOVE_SPONSOR_CAP", "Choose a smaller action.", `needs ${i.gasLimit}, cap ${i.sponsorGasCap}`);
  }

  const fallback = i.policy.allowSelfPay
    ? "The user allows self-paying: you may retry with selfPay=true, which charges gas to the user's own balance."
    : "Stop here and tell the user. Self-paying is switched off, so nothing will be charged.";

  // Rule 3: session spending cap, checked against what the sponsor would reserve.
  const reserve = i.preview.reserveWei;
  if (i.sessionReservedWei + reserve > i.policy.sessionCapWei) {
    return stop(
      "SESSION_CAP_REACHED",
      "Stop and tell the user how much of the session limit is used. They can raise GASLESS_SESSION_CAP_PHRS.",
      `used ${i.sessionReservedWei} + this ${reserve} > cap ${i.policy.sessionCapWei} wei`,
    );
  }

  // Rule 2: no declines. A declined 0x53 is still included on Atlantic and the sender pays.
  if (i.preview.decision === "InsufficientBudget") {
    return stop("QUOTA_TOO_LOW", fallback, `needs ${reserve}, left ${i.preview.remainingWei} wei`);
  }
  if (i.preview.decision !== "Approved") {
    return stop("SPONSOR_WOULD_DECLINE", fallback, `${i.preview.decision}: ${DECISION_TEXT[i.preview.decision]}`);
  }
  return { go: true, mode: "sponsored", reserveWei: reserve };
}

/**
 * Rule 4: thrifty sizing. The sponsor reserves gasLimit x maxFeePerGas up front and does not
 * refund the difference, so we sign at the base fee (no tip) and at the estimated gas plus the
 * payer's willPay overhead and a small margin, instead of eth_gasPrice and a 20% buffer.
 */
export function fitGas(args: {
  callEstimate: bigint;
  authOverhead: bigint;
  baseFee: bigint;
  marginBps?: bigint;
}): { gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } {
  const margin = args.marginBps ?? 1_000n; // 10%
  const raw = args.callEstimate + args.authOverhead;
  const gasLimit = (raw * (10_000n + margin) + 9_999n) / 10_000n;
  return { gasLimit, maxFeePerGas: args.baseFee, maxPriorityFeePerGas: 0n };
}

/** How many actions a budget buys at a given per-action reservation. */
export function actionsAffordable(remainingWei: bigint, reservePerActionWei: bigint): bigint {
  return reservePerActionWei === 0n ? 0n : remainingWei / reservePerActionWei;
}
