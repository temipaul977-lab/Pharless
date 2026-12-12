/**
 * GaslessAgent: the loop behind every tool. Activate once, then for each action:
 * read state -> dry-run -> size -> ask the sponsor -> apply the safety rules -> sign -> send ->
 * attribute the fee -> record evidence. The MCP server and the CLI are thin wrappers over this.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  verifyMessage,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ATLANTIC, ROOT, atlantic, loadPolicy, privateKeyFor, rpcUrl, txUrl, type Policy } from "./config.js";
import {
  DEFAULT_AUTH_OVERHEAD,
  getAccountState,
  getBaseFee,
  getSponsorView,
  makeClient,
  previewSponsor,
  simulateCall,
  type AccountState,
  type SponsorPreview,
  type SponsorView,
} from "./chain.js";
import { actionsAffordable, evaluate, fitGas, type GuardVerdict } from "./guard.js";
import { explainTx, formatPhrs, type Attribution } from "./explain.js";
import { referenceAppAbi } from "./sponsor.js";
import { signSponsoredTx, type SponsoredTxFields } from "./tx0x53.js";

export interface Call {
  to: Address;
  data: Hex;
  value?: bigint;
}

/** ReferenceApp.run(n): succeeds for n > 0, reverts with ZeroInput() for n = 0. */
export function referenceRun(n: bigint | number): Call {
  return {
    to: ATLANTIC.contracts.referenceApp,
    data: encodeFunctionData({ abi: referenceAppAbi, functionName: "run", args: [BigInt(n)] }),
  };
}

export interface Prepared {
  account: Address;
  fields: SponsoredTxFields;
  callEstimate: bigint | null;
  state: AccountState;
  sponsor: SponsorView;
  preview: SponsorPreview | null;
  simulation: { ok: boolean; error?: string };
  verdict: GuardVerdict;
}

export interface SendResult {
  sent: boolean;
  verdict: GuardVerdict;
  hash?: Hex;
  explorer?: string;
  attribution?: Attribution;
  sessionReservedWei: bigint;
  sessionCapWei: bigint;
  /** Plain words the agent can repeat to the user. */
  message: string;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export class GaslessAgent {
  readonly client: PublicClient;
  readonly policy: Policy;
  private keys: Map<string, Hex>;
  sessionReservedWei = 0n;
  /** Learned from receipts: gas the payer's willPay adds on top of the call itself. */
  authOverhead = DEFAULT_AUTH_OVERHEAD;
  readonly evidenceFile: string | null;

  constructor(opts: { client?: PublicClient; policy?: Policy; keys?: Record<string, Hex>; evidenceDir?: string | null } = {}) {
    this.client = opts.client ?? makeClient();
    this.policy = opts.policy ?? loadPolicy();
    this.keys = new Map(Object.entries(opts.keys ?? {}));
    if (!opts.keys) {
      for (const l of ["A", "B", "C"]) {
        const k = privateKeyFor(l);
        if (k) this.keys.set(l, k);
      }
    }
    const dir = opts.evidenceDir === undefined ? join(ROOT, "evidence") : opts.evidenceDir;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      this.evidenceFile = join(dir, `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    } else this.evidenceFile = null;
  }

  /** Labelled accounts: from keys, or from ADDRESS_A/B/C in .env for watch-only use (no key yet). */
  accounts(): { label: string; address: Address; canSend: boolean }[] {
    const out = new Map<string, { label: string; address: Address; canSend: boolean }>();
    for (const l of ["A", "B", "C"]) {
      const a = process.env[`ADDRESS_${l}`]?.trim();
      if (a && /^0x[0-9a-fA-F]{40}$/.test(a)) out.set(l, { label: l, address: getAddress(a), canSend: false });
    }
    for (const [label, k] of this.keys) out.set(label, { label, address: privateKeyToAccount(k).address, canSend: true });
    return [...out.values()].sort((x, y) => x.label.localeCompare(y.label));
  }

  /** The label of a known address, if any. */
  labelOf(address: Address): string | null {
    return this.accounts().find((a) => a.address.toLowerCase() === address.toLowerCase())?.label ?? null;
  }

  private key(label: string): Hex {
    const k = this.keys.get(label.toUpperCase());
    if (!k) throw new Error(`No key for account ${label}. Add PRIVATE_KEY_${label.toUpperCase()} to the local .env file.`);
    return k;
  }

  /** A label (A, B, C) with a key in .env, or any 0x address for read-only checks. */
  address(labelOrAddress: string): Address {
    if (/^0x[0-9a-fA-F]{40}$/.test(labelOrAddress)) return getAddress(labelOrAddress);
    const known = this.accounts().find((a) => a.label === labelOrAddress.toUpperCase());
    if (known) return known.address;
    return privateKeyToAccount(this.key(labelOrAddress)).address;
  }

  private record(kind: string, data: unknown) {
    if (this.evidenceFile) appendFileSync(this.evidenceFile, json({ at: new Date().toISOString(), kind, ...((data as object) ?? {}) }) + "\n");
  }

  async status(label: string) {
    const address = this.address(label);
    const [state, sponsor, baseFee] = await Promise.all([
      getAccountState(this.client, address),
      getSponsorView(this.client, this.policy.sponsor, address),
      getBaseFee(this.client),
    ]);
    const ready = state.activated && sponsor.remainingWei > 0n && sponsor.paused !== true;
    const known = this.labelOf(address);
    const name = known ? `Account ${known} (${address})` : address;
    const why = !state.activated
      ? "not activated yet: send it a little PHRS once"
      : sponsor.remainingWei === 0n
        ? "no sponsor budget for this account"
        : sponsor.paused
          ? "the sponsor is paused"
          : "ready to run gasless";
    return {
      account: this.labelOf(address),
      address,
      canSend: this.keys.has(this.labelOf(address) ?? ""),
      activated: state.activated,
      balance: formatPhrs(state.balanceWei),
      sponsorBudgetLeft: formatPhrs(sponsor.remainingWei),
      sponsorPaused: sponsor.paused,
      sponsorGasCapPerTx: sponsor.maxGasLimitPerTx?.toString() ?? null,
      baseFeeGwei: Number(baseFee) / 1e9,
      sessionUsed: formatPhrs(this.sessionReservedWei),
      sessionCap: formatPhrs(this.policy.sessionCapWei),
      ready,
      summary: `${name} is ${why}.`,
    };
  }

  /** Builds the exact transaction we would sign and runs every safety rule against it. */
  async prepare(label: string, call: Call, opts: { wantsSelfPay?: boolean } = {}): Promise<Prepared> {
    const account = this.address(label);
    const value = call.value ?? 0n;
    const [state, sponsor, baseFee, simulation, nonce] = await Promise.all([
      getAccountState(this.client, account),
      getSponsorView(this.client, this.policy.sponsor, account),
      getBaseFee(this.client),
      simulateCall(this.client, account, call.to, call.data, value),
      this.client.getTransactionCount({ address: account, blockTag: "pending" }),
    ]);
    let callEstimate: bigint | null = null;
    if (simulation.ok) {
      callEstimate = await this.client.estimateGas({ account, to: call.to, data: call.data, value });
    }
    const sized = fitGas({ callEstimate: callEstimate ?? 0n, authOverhead: this.authOverhead, baseFee });
    const fields: SponsoredTxFields = {
      chainId: BigInt(ATLANTIC.chainId),
      nonce: BigInt(nonce),
      ...sized,
      to: call.to,
      value,
      data: call.data,
      accessList: [],
      payer: this.policy.sponsor,
      payerData: "0x",
    };
    const preview = simulation.ok ? await previewSponsor(this.client, fields, account) : null;
    const verdict = evaluate({
      policy: this.policy,
      target: call.to,
      value,
      activated: state.activated,
      simulation,
      gasLimit: fields.gasLimit,
      sponsorGasCap: sponsor.maxGasLimitPerTx,
      preview: preview ?? { decision: "Unknown", reserveWei: 0n, remainingWei: sponsor.remainingWei },
      sessionReservedWei: this.sessionReservedWei,
      wantsSelfPay: opts.wantsSelfPay,
    });
    return { account, fields, callEstimate, state, sponsor, preview, simulation, verdict };
  }

  /** How many more actions the remaining budget buys, with our sizing and with common defaults. */
  async plan(label: string, call: Call = referenceRun(1)) {
    const p = await this.prepare(label, call);
    const gasPrice = await this.client.getGasPrice();
    const est = p.callEstimate ?? 0n;
    const ours = p.fields.gasLimit * p.fields.maxFeePerGas;
    const naive = ((est * 12n) / 10n) * gasPrice; // estimate + 20% at eth_gasPrice
    const capLeft = this.policy.sessionCapWei - this.sessionReservedWei;
    return {
      account: /^0x/.test(label) ? label : label.toUpperCase(),
      budgetLeft: formatPhrs(p.sponsor.remainingWei),
      perActionReserve: formatPhrs(ours),
      actionsLeftWithThriftySizing: actionsAffordable(p.sponsor.remainingWei, ours).toString(),
      actionsLeftWithEstimatePlus20AtGasPrice: actionsAffordable(p.sponsor.remainingWei, naive).toString(),
      actionsLeftInThisSession: actionsAffordable(capLeft > 0n ? capLeft : 0n, ours).toString(),
      summary: `Each action reserves ${formatPhrs(ours)} of sponsor budget. ${actionsAffordable(p.sponsor.remainingWei, ours)} actions are left on the budget, ${actionsAffordable(capLeft > 0n ? capLeft : 0n, ours)} within this session's limit.`,
    };
  }

  /**
   * Sends run one at a time. Two requests that arrive together (an assistant firing tool calls
   * in parallel) would otherwise both read the same session total and the same nonce, both pass
   * the checks, and race for the last slot. Queued, the second one sees the first one's spend
   * and is refused before signing.
   */
  private queue: Promise<unknown> = Promise.resolve();
  /** How many sends are waiting or running right now (for tests and status). */
  inFlight = 0;

  send(label: string, call: Call, opts: { selfPay?: boolean; dryRun?: boolean } = {}): Promise<SendResult> {
    this.inFlight++;
    const run = this.queue.then(() => this.sendNow(label, call, opts));
    this.queue = run.catch(() => undefined);
    return run.finally(() => this.inFlight--);
  }

  private async sendNow(label: string, call: Call, opts: { selfPay?: boolean; dryRun?: boolean }): Promise<SendResult> {
    const p = await this.prepare(label, call, { wantsSelfPay: opts.selfPay });
    const base = { sessionReservedWei: this.sessionReservedWei, sessionCapWei: this.policy.sessionCapWei };
    if (!p.verdict.go) {
      this.record("refused", { account: p.account, call, verdict: p.verdict, preview: p.preview });
      return {
        sent: false,
        verdict: p.verdict,
        ...base,
        message: `Not sent (${p.verdict.reason}). ${p.verdict.message} ${p.verdict.fallback}`,
      };
    }
    if (opts.dryRun) {
      return { sent: false, verdict: p.verdict, ...base, message: "Dry run: every check passed. Nothing was sent." };
    }
    const hash =
      p.verdict.mode === "self-pay"
        ? await this.sendSelfPaid(label, call, p.callEstimate ?? 0n)
        : await this.broadcast((await signSponsoredTx(p.fields, this.key(label))).raw);
    await this.waitForReceipt(hash);
    const attribution = await explainTx(this.client, hash);
    if (p.verdict.mode === "sponsored") {
      this.sessionReservedWei += attribution.quotaReservedWei ?? p.verdict.reserveWei;
      if (attribution.status === "success" && p.callEstimate) {
        const learned = attribution.gasUsed - p.callEstimate;
        if (learned > 0n && learned + 500n > this.authOverhead) this.authOverhead = learned + 500n;
      }
    }
    this.record("sent", { account: p.account, call, fields: p.fields, verdict: p.verdict, preview: p.preview, attribution });
    return {
      sent: true,
      verdict: p.verdict,
      hash,
      explorer: txUrl(hash),
      attribution,
      sessionReservedWei: this.sessionReservedWei,
      sessionCapWei: this.policy.sessionCapWei,
      message: `Sent. ${attribution.summary} ${txUrl(hash)}`,
    };
  }

  /**
   * Signs a plain-text message (EIP-191 personal_sign) with a local key, e.g. the BYO wallet
   * registration message. Returns only the address and signature, and checks the signature.
   */
  async signMessage(label: string, message: string) {
    const account = privateKeyToAccount(this.key(label));
    const signature = await account.signMessage({ message });
    const verified = await verifyMessage({ address: account.address, message, signature });
    return { address: account.address, message, signature, verified };
  }

  explain(hash: Hex) {
    return explainTx(this.client, hash);
  }

  /**
   * Sends a signed 0x53 transaction with NO safety rules. Only the boundary tests use this, to
   * prove on-chain what the rules prevent. It is not exposed to the agent.
   */
  async unsafeSendForBoundaryTest(label: string, patch: Partial<SponsoredTxFields> & { to: Address; data: Hex }) {
    const account = this.address(label);
    const [baseFee, nonce] = await Promise.all([
      getBaseFee(this.client),
      this.client.getTransactionCount({ address: account, blockTag: "pending" }),
    ]);
    const fields: SponsoredTxFields = {
      chainId: BigInt(ATLANTIC.chainId),
      nonce: BigInt(nonce),
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: baseFee,
      gasLimit: 40_000n,
      value: 0n,
      accessList: [],
      payer: this.policy.sponsor,
      payerData: "0x",
      ...patch,
    };
    const preview = await previewSponsor(this.client, fields, account).catch(() => null);
    const hash = await this.broadcast((await signSponsoredTx(fields, this.key(label))).raw);
    await this.waitForReceipt(hash);
    const attribution = await explainTx(this.client, hash);
    this.record("boundary", { account, fields, preview, attribution });
    return { hash, fields, preview, attribution };
  }

  private async broadcast(raw: Hex): Promise<Hex> {
    return (await this.client.request({ method: "eth_sendRawTransaction", params: [raw] } as never)) as Hex;
  }

  private async sendSelfPaid(label: string, call: Call, estimate: bigint): Promise<Hex> {
    const wallet = createWalletClient({ account: privateKeyToAccount(this.key(label)), chain: atlantic, transport: http(rpcUrl()) });
    return wallet.sendTransaction({ to: call.to, data: call.data, value: call.value ?? 0n, gas: (estimate * 11n) / 10n });
  }

  async waitForReceipt(hash: Hex, timeoutMs = 90_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const r = await this.client.request({ method: "eth_getTransactionReceipt", params: [hash] } as never);
      if (r) return;
      await new Promise((res) => setTimeout(res, 1_000));
    }
    throw new Error(`No receipt for ${hash} after ${timeoutMs / 1000}s. Check ${txUrl(hash)} before retrying.`);
  }
}
