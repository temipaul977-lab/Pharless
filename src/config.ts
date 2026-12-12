import { defineChain, getAddress, type Address, type Hex } from "viem";
import { config as loadEnv } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, so the MCP server finds .env and evidence/ whatever folder it starts in. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Settings come from, in order of priority: the real environment, GASLESS_ENV_FILE (set this when
// launching through npx), ./.env in the current folder, then .env in the repository root.
for (const path of [process.env.GASLESS_ENV_FILE, resolve(process.cwd(), ".env"), resolve(ROOT, ".env")]) {
  if (path) loadEnv({ path, quiet: true });
}

/** Pharos Atlantic testnet, as published in docs.pharos.xyz and the challenge guide. */
export const ATLANTIC = {
  chainId: 688689,
  name: "Pharos Atlantic Testnet",
  symbol: "PHRS",
  publicRpc: "https://atlantic.dplabs-internal.com",
  explorer: "https://atlantic.pharosscan.xyz",
  contracts: {
    challengeSponsor: "0xfa219F1493D5ee63cEbC266327E40F0A299D431B" as Address,
    faucetSponsor: "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356" as Address,
    targetedSponsor: "0x78e4F60a08118F57b63f063bAC296cC38a4adA66" as Address,
    sponsorRegistry: "0x6971878d08a820dcd2ac83a879752788ade4f6c5" as Address,
    referenceApp: "0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983" as Address,
  },
} as const;

export function rpcUrl(): string {
  return process.env.PHAROS_RPC_URL?.trim() || ATLANTIC.publicRpc;
}

export const atlantic = defineChain({
  id: ATLANTIC.chainId,
  name: ATLANTIC.name,
  nativeCurrency: { name: "Pharos", symbol: ATLANTIC.symbol, decimals: 18 },
  rpcUrls: { default: { http: [ATLANTIC.publicRpc] } },
  blockExplorers: { default: { name: "PharosScan", url: ATLANTIC.explorer } },
});

export const txUrl = (hash: Hex) => `${ATLANTIC.explorer}/tx/${hash}`;
export const addressUrl = (a: Address) => `${ATLANTIC.explorer}/address/${a}`;

export type AccountLabel = "A" | "B" | "C";

/** Reads a private key from the local .env. Keys are never returned to an agent or logged. */
export function privateKeyFor(label: string): Hex | undefined {
  const v = process.env[`PRIVATE_KEY_${label.toUpperCase()}`]?.trim();
  if (!v) return undefined;
  const k = (v.startsWith("0x") ? v : `0x${v}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error(`PRIVATE_KEY_${label} is not a 32-byte hex key`);
  return k;
}

function parsePhrs(v: string | undefined, fallback: string): bigint {
  const s = (v?.trim() || fallback).replace(/_/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a PHRS amount: ${s}`);
  const [i, f = ""] = s.split(".");
  return BigInt(i) * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0");
}

/** Guardrail settings. Only the user edits these (in .env); the agent cannot change them. */
export interface Policy {
  /** Most sponsor quota (wei) one session may reserve. */
  sessionCapWei: bigint;
  /** Contracts the agent may call. */
  allowedTargets: Address[];
  /** Whether the agent may fall back to paying gas itself. Off by default. */
  allowSelfPay: boolean;
  /** Sponsor contract used as payer. */
  sponsor: Address;
}

export function loadPolicy(env: NodeJS.ProcessEnv = process.env): Policy {
  const targets = (env.GASLESS_ALLOWED_TARGETS?.trim() || ATLANTIC.contracts.referenceApp)
    .split(",")
    .map((t) => getAddress(t.trim()));
  return {
    sessionCapWei: parsePhrs(env.GASLESS_SESSION_CAP_PHRS, "0.0005"),
    allowedTargets: targets,
    allowSelfPay: env.GASLESS_ALLOW_SELF_PAY?.trim().toLowerCase() === "true",
    sponsor: getAddress(env.GASLESS_SPONSOR?.trim() || ATLANTIC.contracts.challengeSponsor),
  };
}

export { parsePhrs };
