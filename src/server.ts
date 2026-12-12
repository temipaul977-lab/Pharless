#!/usr/bin/env -S npx tsx
/**
 * MCP server: gives any MCP client (Claude Desktop, Claude Code, Cursor, ...) gasless Pharos
 * actions through native sponsored transactions. Keys stay in the local .env; the agent only
 * ever sees addresses, decisions and receipts.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Address, Hex } from "viem";
import { GaslessAgent, referenceRun, type Call } from "./agent.js";
import { formatPhrs } from "./explain.js";

const agent = new GaslessAgent();

const server = new McpServer(
  { name: "pharless", version: "0.1.0" },
  {
    instructions:
      "Gasless actions on Pharos Atlantic testnet. A sponsor contract pays gas; the user's accounts are labelled A, B, C. " +
      "Call gasless_status before acting. gasless_send runs safety rules before anything is signed: if it refuses, " +
      "repeat the reason and the suggested next step to the user instead of retrying a variation. Never ask the user for private keys.",
  },
);

const text = (o: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }],
});

const fail = (e: unknown) => ({ ...text({ error: e instanceof Error ? e.message : String(e) }), isError: true });

const account = z.string().default("A").describe('Account label from the user\'s .env: "A", "B" or "C". Status and plan also accept a 0x address.');

server.registerTool(
  "gasless_accounts",
  { title: "List accounts", description: "Lists the account labels and public addresses configured on this machine. Never returns keys." },
  async () => text({ accounts: agent.accounts(), sponsor: agent.policy.sponsor, sessionCap: formatPhrs(agent.policy.sessionCapWei) }),
);

server.registerTool(
  "gasless_status",
  {
    title: "Check gasless status",
    description: "Is this account activated, how much sponsor budget is left, and how much of this session's limit is used.",
    inputSchema: { account },
    annotations: { readOnlyHint: true },
  },
  async ({ account }) => {
    try {
      return text(await agent.status(account));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "gasless_plan",
  {
    title: "Plan remaining actions",
    description: "How many more gasless actions the sponsor budget and the session limit allow, and how much each one reserves.",
    inputSchema: { account },
    annotations: { readOnlyHint: true },
  },
  async ({ account }) => {
    try {
      return text(await agent.plan(account));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "gasless_send",
  {
    title: "Send a gasless action",
    description:
      "Runs one action as a sponsored (gasless) transaction after the safety checks: allowed contract, no value, activated, " +
      "dry run succeeds, within the session limit, and the sponsor's own check approves. For the challenge's ReferenceApp pass runInput " +
      "(run(n); n = 0 always fails). For another allowed contract pass to and data. Returns a receipt in plain words, or why it was not sent.",
    inputSchema: {
      account,
      runInput: z.number().int().nonnegative().optional().describe("Calls ReferenceApp.run(runInput)."),
      to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional().describe("Contract to call, if not ReferenceApp."),
      data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/).optional().describe("ABI-encoded calldata for `to`."),
      selfPay: z.boolean().default(false).describe("Pay gas from the account's own balance. Refused unless the user enabled it."),
      dryRun: z.boolean().default(false).describe("Run every check but send nothing."),
    },
  },
  async ({ account, runInput, to, data, selfPay, dryRun }) => {
    try {
      let call: Call;
      if (runInput !== undefined) call = referenceRun(runInput);
      else if (to && data) call = { to: to as Address, data: data as Hex };
      else return fail(new Error("Pass runInput, or both to and data."));
      const r = await agent.send(account, call, { selfPay, dryRun });
      return text({
        sent: r.sent,
        message: r.message,
        reason: r.verdict.go ? null : r.verdict.reason,
        detail: r.verdict.go ? null : (r.verdict.detail ?? null),
        hash: r.hash ?? null,
        explorer: r.explorer ?? null,
        outcome: r.attribution?.outcome ?? null,
        quotaReserved: r.attribution?.quotaReservedWei != null ? formatPhrs(r.attribution.quotaReservedWei) : null,
        paidBy: r.attribution?.paidBy ?? null,
        sessionUsed: formatPhrs(r.sessionReservedWei),
        sessionCap: formatPhrs(r.sessionCapWei),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "gasless_explain",
  {
    title: "Explain who paid",
    description: "For any Atlantic transaction hash: was it sponsored, did the call succeed, who paid the fee, and how the sponsor budget changed.",
    inputSchema: { txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) },
    annotations: { readOnlyHint: true },
  },
  async ({ txHash }) => {
    try {
      return text(await agent.explain(txHash as Hex));
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
