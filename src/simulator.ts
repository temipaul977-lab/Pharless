/**
 * A small in-memory Atlantic for offline tests and `npm run demo`. It speaks JSON-RPC to viem and models exactly the
 * behaviour the challenge documents for ChallengeSponsor + ReferenceApp on Atlantic v0.19:
 *  - willPay approves one call to ReferenceApp.run, zero value, gasLimit <= cap, and reserves
 *    gasLimit x maxFeePerGas from the sender's budget (QuotaReserved log);
 *  - an approved call whose target reverts still spends that quota, and the sponsor pays;
 *  - a declined 0x53 is still included as a failed receipt and the sender pays the gas.
 * Gas figures are the ones measured on Atlantic (run(1): 29,022 plain, 34,266 sponsored).
 */
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { ATLANTIC, atlantic } from "./config.js";
import { referenceAppAbi, sponsorAbi, DECISIONS } from "./sponsor.js";
import { decodeSponsoredTx } from "./tx0x53.js";

const SPONSOR = ATLANTIC.contracts.challengeSponsor.toLowerCase();
const APP = ATLANTIC.contracts.referenceApp.toLowerCase();
const RUN = "0xa444f5e9";
const ZERO_INPUT = "0xaf458c07";
const BASE_FEE = 1_000_000_000n;
const GAS_CAP = 300_000n;
export const GAS = { plainRun: 29_022n, sponsoredOk: 34_266n, sponsoredRevert: 34_233n, declined: 28_100n };

type Snap = { balances: Map<string, bigint>; budgets: Map<string, bigint>; nonces: Map<string, number> };
type Tx = { hash: Hex; from: Address; to: Address | null; value: bigint; gas: bigint; nonce: number; block: number; payer: Address; payerData: Hex; type: Hex };
type Receipt = { status: Hex; gasUsed: bigint; block: number; logs: { address: Address; topics: Hex[]; data: Hex }[] };

class RpcError extends Error {
  constructor(public code: number, message: string, public data?: Hex) {
    super(message);
  }
}

export class FakeAtlantic {
  block = 1000;
  private history = new Map<number, Snap>();
  private cur: Snap = { balances: new Map(), budgets: new Map(), nonces: new Map() };
  txs = new Map<string, Tx>();
  receipts = new Map<string, Receipt>();
  private blockTxs = new Map<number, Tx[]>();

  constructor() {
    this.snapshot();
  }

  fund(a: Address, wei: bigint) {
    this.cur.balances.set(a.toLowerCase(), (this.cur.balances.get(a.toLowerCase()) ?? 0n) + wei);
    this.mine([]);
  }
  grant(a: Address, wei: bigint) {
    this.cur.budgets.set(a.toLowerCase(), wei);
    this.mine([]);
  }
  balance(a: Address) {
    return this.cur.balances.get(a.toLowerCase()) ?? 0n;
  }
  budget(a: Address) {
    return this.cur.budgets.get(a.toLowerCase()) ?? 0n;
  }
  nonce(a: Address) {
    return this.cur.nonces.get(a.toLowerCase()) ?? 0;
  }

  private snapshot() {
    this.history.set(this.block, {
      balances: new Map(this.cur.balances),
      budgets: new Map(this.cur.budgets),
      nonces: new Map(this.cur.nonces),
    });
  }
  private mine(txs: Tx[]) {
    this.block++;
    this.blockTxs.set(this.block, txs);
    this.snapshot();
  }
  private at(tag: unknown): Snap {
    if (tag === undefined || tag === "latest" || tag === "pending") return this.cur;
    const n = Number(BigInt(tag as string));
    return this.history.get(n) ?? this.cur;
  }

  /** ChallengeSponsor._evaluate */
  private evaluate(ctx: { chainId: bigint; sender: Address; gasLimit: bigint; maxFeePerGas: bigint; calls: readonly { to: Address; value: bigint; data: Hex }[] }, s: Snap) {
    const available = s.budgets.get(ctx.sender.toLowerCase()) ?? 0n;
    const d = (name: (typeof DECISIONS)[number], reserve = 0n) => [DECISIONS.indexOf(name), reserve, available] as const;
    if (ctx.chainId !== BigInt(ATLANTIC.chainId)) return d("WrongChain");
    if (ctx.calls.length !== 1) return d("NotSingleCall");
    const c = ctx.calls[0];
    if (c.to.toLowerCase() !== APP) return d("WrongTarget");
    if (c.value !== 0n) return d("NonZeroValue");
    if (!c.data.startsWith(RUN)) return d("WrongSelector");
    if (ctx.gasLimit > GAS_CAP) return d("GasLimitTooHigh");
    const reserve = ctx.gasLimit * ctx.maxFeePerGas;
    if (available === 0n || available < reserve) return d("InsufficientBudget", reserve);
    return d("Approved", reserve);
  }

  private call(p: { to: Address; data: Hex; from?: Address; value?: Hex }, tag: unknown): Hex {
    const s = this.at(tag);
    const to = p.to.toLowerCase();
    if (to === APP) {
      const { functionName, args } = decodeFunctionData({ abi: referenceAppAbi, data: p.data });
      if (functionName === "run" && (args as [bigint])[0] === 0n) throw new RpcError(3, "execution reverted", ZERO_INPUT);
      return encodeFunctionResult({ abi: referenceAppAbi, functionName: "run", result: (args as [bigint])[0] } as never);
    }
    if (to === SPONSOR) {
      const { functionName, args } = decodeFunctionData({ abi: sponsorAbi, data: p.data });
      const r = (result: unknown) => encodeFunctionResult({ abi: sponsorAbi, functionName, result } as never);
      switch (functionName) {
        case "remainingBudgetWei":
          return r(s.budgets.get((args![0] as string).toLowerCase()) ?? 0n);
        case "granted":
          return r(s.budgets.has((args![0] as string).toLowerCase()));
        case "paused":
          return r(false);
        case "maxGasLimitPerTx":
          return r(GAS_CAP);
        case "checkPayment":
          return r(this.evaluate(args![0] as never, s));
        case "willPay": {
          const ctx = args![0] as { sender: Address };
          const ok = ctx.sender.toLowerCase() === p.from?.toLowerCase() && this.evaluate(args![0] as never, s)[0] === 0;
          return r(ok);
        }
      }
    }
    return "0x";
  }

  private async sendRaw(raw: Hex): Promise<Hex> {
    const tx = await decodeSponsoredTx(raw);
    const from = tx.sender.toLowerCase();
    if (this.nonce(tx.sender) !== Number(tx.nonce)) throw new RpcError(-32000, "nonce too low");
    const [decision, reserve] = this.evaluate(
      { chainId: tx.chainId, sender: tx.sender, gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas, calls: [{ to: tx.to!, value: tx.value, data: tx.data }] },
      this.cur,
    );
    const logs: Receipt["logs"] = [];
    let status: Hex;
    let gasUsed: bigint;
    if (decision === 0) {
      const remaining = this.budget(tx.sender) - reserve;
      this.cur.budgets.set(from, remaining);
      logs.push({
        address: getAddress(SPONSOR),
        topics: encodeEventTopics({ abi: sponsorAbi, eventName: "QuotaReserved", args: { sender: tx.sender, nonce: tx.nonce } }) as Hex[],
        data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [reserve, remaining]),
      });
      const reverts = tx.data.toLowerCase() === (RUN + "0".repeat(64)).toLowerCase();
      status = reverts ? "0x0" : "0x1";
      gasUsed = reverts ? GAS.sponsoredRevert : GAS.sponsoredOk;
    } else {
      status = "0x0";
      gasUsed = GAS.declined;
      this.cur.balances.set(from, this.balance(tx.sender) - gasUsed * BASE_FEE);
    }
    this.cur.nonces.set(from, this.nonce(tx.sender) + 1);
    const rec: Tx = {
      hash: tx.hash, from: tx.sender, to: tx.to, value: tx.value, gas: tx.gasLimit, nonce: Number(tx.nonce),
      block: this.block + 1, payer: tx.payer, payerData: tx.payerData, type: "0x53",
    };
    this.txs.set(tx.hash, rec);
    this.receipts.set(tx.hash, { status, gasUsed, block: this.block + 1, logs });
    this.mine([rec]);
    return tx.hash;
  }

  async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
    const p = (params ?? []) as never[];
    switch (method) {
      case "eth_chainId":
        return toHex(ATLANTIC.chainId);
      case "eth_blockNumber":
        return toHex(this.block);
      case "eth_gasPrice":
        return toHex(10n * BASE_FEE);
      case "eth_getBalance":
        return toHex(this.at(p[1]).balances.get((p[0] as string).toLowerCase()) ?? 0n);
      case "eth_getTransactionCount":
        return toHex(this.at(p[1]).nonces.get((p[0] as string).toLowerCase()) ?? 0);
      case "eth_call":
        return this.call(p[0], p[1]);
      case "eth_estimateGas": {
        const q = p[0] as { to: Address; data: Hex; from?: Address };
        this.call(q, "latest");
        return toHex(q.to.toLowerCase() === APP ? GAS.plainRun : 60_000n);
      }
      case "eth_getBlockByNumber": {
        const n = p[0] === "latest" ? this.block : Number(BigInt(p[0] as string));
        const txs = this.blockTxs.get(n) ?? [];
        return {
          number: toHex(n), hash: keccak256(toHex(n)), parentHash: keccak256(toHex(n - 1)), timestamp: toHex(1_800_000_000 + n),
          baseFeePerGas: toHex(BASE_FEE), gasLimit: toHex(1_000_000_000), gasUsed: "0x0", miner: SPONSOR, extraData: "0x",
          logsBloom: "0x" + "00".repeat(256), nonce: "0x0000000000000000", difficulty: "0x0", totalDifficulty: "0x0",
          size: "0x0", stateRoot: keccak256("0x01"), transactionsRoot: keccak256("0x02"), receiptsRoot: keccak256("0x03"),
          sha3Uncles: keccak256("0x04"), mixHash: keccak256("0x05"), uncles: [],
          transactions: p[1] ? txs.map((t) => ({ from: t.from, hash: t.hash })) : txs.map((t) => t.hash),
        };
      }
      case "eth_sendRawTransaction":
        return this.sendRaw(p[0]);
      case "eth_getTransactionByHash": {
        const t = this.txs.get(p[0]);
        if (!t) return null;
        return {
          hash: t.hash, type: t.type, from: t.from, to: t.to, value: toHex(t.value), gas: toHex(t.gas), nonce: toHex(t.nonce),
          blockNumber: toHex(t.block), payer: t.payer, payerData: t.payerData,
        };
      }
      case "eth_getTransactionReceipt": {
        const r = this.receipts.get(p[0]);
        if (!r) return null;
        return { status: r.status, gasUsed: toHex(r.gasUsed), effectiveGasPrice: toHex(BASE_FEE), blockNumber: toHex(r.block), logs: r.logs };
      }
      default:
        throw new RpcError(-32601, `fake chain: ${method} not modelled`);
    }
  }

  client(): PublicClient {
    return createPublicClient({ chain: atlantic, transport: custom({ request: (a) => this.request(a as never) }, { retryCount: 0 }) });
  }
}
