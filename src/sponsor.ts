import { parseAbi } from "viem";

const PAYMENT_CONTEXT =
  "(uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData)";

/** ISponsor (selector 0x1e0cf379) plus the read-only views ChallengeSponsor exposes. */
export const sponsorAbi = parseAbi([
  `function willPay(${PAYMENT_CONTEXT} ctx) returns (bool)`,
  `function checkPayment(${PAYMENT_CONTEXT} ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)`,
  "function remainingBudgetWei(address) view returns (uint256)",
  "function granted(address) view returns (bool)",
  "function paused() view returns (bool)",
  "function maxGasLimitPerTx() view returns (uint64)",
  "function allowedTarget() view returns (address)",
  "function vaultStatus() view returns (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei, uint256 exitReadyBlock)",
  "event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)",
]);

export const referenceAppAbi = parseAbi([
  "function run(uint256 input) pure returns (uint256)",
  "function ping() pure returns (bool)",
  "error ZeroInput()",
]);

/** ChallengeSponsor.Decision, index 0 is the only approval. */
export const DECISIONS = [
  "Approved",
  "Paused",
  "WrongChain",
  "SenderMismatch",
  "NotSingleCall",
  "WrongTarget",
  "NonZeroValue",
  "WrongSelector",
  "GasLimitTooHigh",
  "InsufficientBudget",
] as const;
export type SponsorDecision = (typeof DECISIONS)[number] | "Unknown";

export const decisionName = (i: number): SponsorDecision => DECISIONS[i] ?? "Unknown";

export const DECISION_TEXT: Record<SponsorDecision, string> = {
  Approved: "the sponsor would pay for this call",
  Paused: "the sponsor is paused",
  WrongChain: "the transaction is for a different chain",
  SenderMismatch: "the transaction claims to come from someone else",
  NotSingleCall: "the sponsor only pays for exactly one call",
  WrongTarget: "the sponsor does not pay for calls to this contract",
  NonZeroValue: "the sponsor does not pay for calls that send PHRS",
  WrongSelector: "the sponsor does not pay for this function",
  GasLimitTooHigh: "the gas limit is above the sponsor's cap",
  InsufficientBudget: "this account's sponsor budget is too small",
  Unknown: "the sponsor returned an unknown decision",
};
