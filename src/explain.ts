/**
 * Who paid for a transaction, and why, from chain data alone.
 *
 * Evidence used (never the shared sponsor vault balance, which many senders move at once):
 *  1. the transaction body: type, and for 0x53 the `payer` field;
 *  2. the receipt: status, gasUsed, effectiveGasPrice;
 *  3. the sponsor's QuotaReserved log in the receipt: present only when willPay approved;
 *  4. the sender's balance at block N-1 and N: a sponsored sender pays nothing for gas;
 *  5. the sender's remaining sponsor budget at block N-1 and N, when the payer exposes it.
 */
import { decodeEventLog, getAddress, hexToBigInt, type Address, type Hex, type PublicClient } from "viem";
import { sponsorAbi } from "./sponsor.js";
import { txUrl } from "./config.js";

export type Outcome =
  | "SPONSORED"
  | "SPONSORED_TARGET_REVERTED"
  | "DECLINED_SENDER_PAID"
  | "SELF_PAID"
  | "SELF_PAID_REVERTED";

export interface Attribution {
  hash: Hex;
  explorer: string;
  block: number;
  type: string;
  sender: Address;
  payer: Address | null;
  status: "success" | "reverted";
  gasUsed: bigint;
  gasLimit: bigint;
  effectiveGasPrice: bigint;
  feeWei: bigint;
  /** Who the fee was charged to, from the sender's balance change. */
  paidBy: "sponsor" | "sender";
  senderBalanceDeltaWei: bigint;
  sponsorApproved: boolean;
  quotaReservedWei: bigint | null;
  budgetBeforeWei: bigint | null;
  budgetAfterWei: bigint | null;
  outcome: Outcome;
  /** Other transactions from the same sender in this block make the balance delta ambiguous. */
  sameBlockSiblings: number;
  summary: string;
}

type RpcTx = {
  type: Hex; from: Address; to: Address | null; value: Hex; gas: Hex; nonce: Hex;
  blockNumber: Hex; payer?: Address; payerData?: Hex; hash: Hex;
};
type RpcReceipt = { status: Hex; gasUsed: Hex; effectiveGasPrice: Hex; blockNumber: Hex; logs: { address: Address; topics: Hex[]; data: Hex }[] };
type RpcBlock = { transactions: { from: Address; hash: Hex }[] };

const fmt = (wei: bigint) => {
  const s = wei.toString().padStart(19, "0");
  const whole = s.slice(0, -18);
  const frac = s.slice(-18).replace(/0+$/, "");
  return `${whole}${frac ? "." + frac : ""} PHRS`;
};
export { fmt as formatPhrs };

export async function explainTx(c: PublicClient, hash: Hex): Promise<Attribution> {
  const tx = (await c.request({ method: "eth_getTransactionByHash", params: [hash] } as never)) as RpcTx | null;
  if (!tx) throw new Error(`transaction ${hash} not found`);
  const rc = (await c.request({ method: "eth_getTransactionReceipt", params: [hash] } as never)) as RpcReceipt | null;
  if (!rc) throw new Error(`transaction ${hash} is not mined yet`);

  const block = hexToBigInt(rc.blockNumber);
  const sender = getAddress(tx.from);
  const isSponsored = tx.type.toLowerCase() === "0x53";
  const payer = isSponsored && tx.payer ? getAddress(tx.payer) : null;
  const gasUsed = hexToBigInt(rc.gasUsed);
  const effectiveGasPrice = hexToBigInt(rc.effectiveGasPrice);
  const feeWei = gasUsed * effectiveGasPrice;
  const value = hexToBigInt(tx.value);
  const success = rc.status === "0x1";

  const [before, after, blk] = await Promise.all([
    c.getBalance({ address: sender, blockNumber: block - 1n }),
    c.getBalance({ address: sender, blockNumber: block }),
    c.request({ method: "eth_getBlockByNumber", params: [rc.blockNumber, true] } as never) as Promise<RpcBlock>,
  ]);
  const sameBlockSiblings = blk.transactions.filter((t) => t.from.toLowerCase() === sender.toLowerCase()).length - 1;
  // Value leaves the sender only if the body succeeded.
  const senderBalanceDeltaWei = after - before + (success ? value : 0n);
  const paidBy: "sponsor" | "sender" = senderBalanceDeltaWei === 0n ? "sponsor" : "sender";

  let quotaReservedWei: bigint | null = null;
  if (payer) {
    for (const log of rc.logs) {
      if (log.address.toLowerCase() !== payer.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: sponsorAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        if (ev.eventName === "QuotaReserved" && (ev.args as { sender: Address }).sender.toLowerCase() === sender.toLowerCase()) {
          quotaReservedWei = (ev.args as { reservedWei: bigint }).reservedWei;
        }
      } catch {
        /* not a sponsor event */
      }
    }
  }

  let budgetBeforeWei: bigint | null = null;
  let budgetAfterWei: bigint | null = null;
  if (payer) {
    try {
      const read = (blockNumber: bigint) =>
        c.readContract({ address: payer, abi: sponsorAbi, functionName: "remainingBudgetWei", args: [sender], blockNumber }) as Promise<bigint>;
      [budgetBeforeWei, budgetAfterWei] = await Promise.all([read(block - 1n), read(block)]);
    } catch {
      /* payer does not expose per-sender budgets */
    }
  }

  // A sponsor without QuotaReserved logs still approved if the sender paid nothing.
  const sponsorApproved = isSponsored && (quotaReservedWei !== null || paidBy === "sponsor");
  let outcome: Outcome;
  if (!isSponsored) outcome = success ? "SELF_PAID" : "SELF_PAID_REVERTED";
  else if (sponsorApproved) outcome = success ? "SPONSORED" : "SPONSORED_TARGET_REVERTED";
  else outcome = "DECLINED_SENDER_PAID";

  let quotaLine =
    budgetBeforeWei !== null && budgetAfterWei !== null
      ? ` Sponsor budget: ${fmt(budgetBeforeWei)} -> ${fmt(budgetAfterWei)}.`
      : "";
  // The budget drops by the reservation (gas limit x max fee), not by the fee: explain the gap.
  if (quotaReservedWei !== null && quotaReservedWei !== feeWei) {
    quotaLine += ` The budget drops by ${fmt(quotaReservedWei)}, not the fee: the sponsor reserves gas limit x max fee up front and does not refund the unused part.`;
  }
  const summaries: Record<Outcome, string> = {
    SPONSORED: `The sponsor paid the ${fmt(feeWei)} fee. The sender paid nothing for gas.${quotaLine}`,
    SPONSORED_TARGET_REVERTED: `The sponsor approved and paid ${fmt(feeWei)}, but the app call failed. That quota is spent anyway.${quotaLine}`,
    DECLINED_SENDER_PAID: `The sponsor declined. The transaction was still recorded and the sender paid ${fmt(-senderBalanceDeltaWei)}.${quotaLine}`,
    SELF_PAID: `An ordinary transaction: the sender paid the ${fmt(feeWei)} fee.`,
    SELF_PAID_REVERTED: `An ordinary transaction that failed: the sender paid the ${fmt(feeWei)} fee.`,
  };
  let summary = summaries[outcome];
  if (sameBlockSiblings > 0) summary += ` Note: the sender has ${sameBlockSiblings} other transaction(s) in this block, so the balance change covers them too.`;

  return {
    hash,
    explorer: txUrl(hash),
    block: Number(block),
    type: tx.type,
    sender,
    payer,
    status: success ? "success" : "reverted",
    gasUsed,
    gasLimit: hexToBigInt(tx.gas),
    effectiveGasPrice,
    feeWei,
    paidBy,
    senderBalanceDeltaWei,
    sponsorApproved,
    quotaReservedWei,
    budgetBeforeWei,
    budgetAfterWei,
    outcome,
    sameBlockSiblings,
    summary,
  };
}
