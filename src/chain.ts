import {
  createPublicClient,
  encodeFunctionData,
  http,
  type Address,
  type Hex,
  type PublicClient,
  BaseError,
  RawContractError,
} from "viem";
import { ATLANTIC, atlantic, rpcUrl } from "./config.js";
import { decisionName, sponsorAbi, type SponsorDecision } from "./sponsor.js";
import type { SponsoredTxFields } from "./tx0x53.js";

export function makeClient(url = rpcUrl()): PublicClient {
  return createPublicClient({ chain: atlantic, transport: http(url, { retryCount: 3, timeout: 30_000 }) });
}

export interface AccountState {
  address: Address;
  balanceWei: bigint;
  nonce: number;
  /** On Atlantic a sender must exist on-chain: it has received funds or sent a transaction. */
  activated: boolean;
}

export async function getAccountState(c: PublicClient, address: Address, blockNumber?: bigint): Promise<AccountState> {
  const [balanceWei, nonce] = await Promise.all([
    c.getBalance({ address, blockNumber }),
    c.getTransactionCount({ address, blockNumber }),
  ]);
  return { address, balanceWei, nonce, activated: nonce > 0 || balanceWei > 0n };
}

export async function getBaseFee(c: PublicClient): Promise<bigint> {
  const b = await c.getBlock({ blockTag: "latest" });
  if (b.baseFeePerGas == null) throw new Error("latest block has no base fee");
  return b.baseFeePerGas;
}

export interface SponsorView {
  sponsor: Address;
  remainingWei: bigint;
  granted: boolean | null;
  paused: boolean | null;
  maxGasLimitPerTx: bigint | null;
}

async function optional<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

export async function getSponsorView(
  c: PublicClient,
  sponsor: Address,
  account: Address,
  blockNumber?: bigint,
): Promise<SponsorView> {
  const read = <T>(functionName: string, args: unknown[] = []) =>
    c.readContract({ address: sponsor, abi: sponsorAbi, functionName: functionName as never, args: args as never, blockNumber }) as Promise<T>;
  const [remainingWei, granted, paused, maxGasLimitPerTx] = await Promise.all([
    read<bigint>("remainingBudgetWei", [account]),
    optional(read<boolean>("granted", [account])),
    optional(read<boolean>("paused")),
    optional(read<bigint>("maxGasLimitPerTx")),
  ]);
  return { sponsor, remainingWei, granted, paused, maxGasLimitPerTx };
}

/** The PaymentContext the node builds for willPay, derived from the transaction fields. */
export function paymentContext(f: SponsoredTxFields, sender: Address) {
  return {
    chainId: f.chainId,
    sender,
    nonce: f.nonce,
    gasLimit: f.gasLimit,
    maxFeePerGas: f.maxFeePerGas,
    maxPriorityFeePerGas: f.maxPriorityFeePerGas,
    calls: [{ to: f.to ?? "0x0000000000000000000000000000000000000000", value: f.value, data: f.data }],
    payerData: f.payerData,
  } as const;
}

export interface SponsorPreview {
  decision: SponsorDecision;
  reserveWei: bigint;
  remainingWei: bigint;
}

/** ChallengeSponsor.checkPayment: the sponsor's own read-only verdict for these exact fields. */
export async function previewSponsor(
  c: PublicClient,
  f: SponsoredTxFields,
  sender: Address,
): Promise<SponsorPreview> {
  const [d, reserveWei, remainingWei] = (await c.readContract({
    address: f.payer,
    abi: sponsorAbi,
    functionName: "checkPayment",
    args: [paymentContext(f, sender)],
  })) as readonly [number, bigint, bigint];
  return { decision: decisionName(Number(d)), reserveWei, remainingWei };
}

export interface Simulation {
  ok: boolean;
  revertData?: Hex;
  error?: string;
}

/** Dry-runs the target call as the sender. A revert here would still burn sponsor quota. */
export async function simulateCall(c: PublicClient, from: Address, to: Address, data: Hex, value = 0n): Promise<Simulation> {
  try {
    await c.call({ account: from, to, data, value });
    return { ok: true };
  } catch (e) {
    const raw = e instanceof BaseError ? (e.walk((x) => x instanceof RawContractError) as RawContractError | null) : null;
    const revertData = (raw?.data as Hex | undefined) ?? undefined;
    return { ok: false, revertData, error: e instanceof BaseError ? e.shortMessage : String(e) };
  }
}

/** Gas the payer's willPay frame adds to the transaction (it runs inside the same gas limit). */
export async function estimateAuthOverhead(c: PublicClient, f: SponsoredTxFields, sender: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: sponsorAbi, functionName: "willPay", args: [paymentContext(f, sender)] });
  try {
    const total = await c.estimateGas({ account: sender, to: f.payer, data });
    const extra = total - 21_000n - calldataGas(data);
    return extra > 0n ? extra : 0n;
  } catch {
    return FALLBACK_AUTH_OVERHEAD;
  }
}

/** Observed on Atlantic: run(1) estimates 29,022 gas alone and uses 34,266 when sponsored. */
export const FALLBACK_AUTH_OVERHEAD = 8_000n;

export function calldataGas(data: Hex): bigint {
  let g = 0n;
  for (let i = 2; i < data.length; i += 2) g += data.slice(i, i + 2) === "00" ? 4n : 16n;
  return g;
}

export { ATLANTIC };
