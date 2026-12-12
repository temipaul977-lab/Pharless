#!/usr/bin/env -S npx tsx
/** Command-line twin of the MCP tools. Sends are dry runs unless --broadcast is passed. */
import type { Address, Hex } from "viem";
import { GaslessAgent, referenceRun, type Call } from "./agent.js";

const out = (o: unknown) => console.log(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

const HELP = `gaslessmcp: gasless Pharos actions with safety rules

  npm run cli -- accounts                      labels and addresses from .env (never keys)
  npm run cli -- status [A|B|C|0x...]          activation, sponsor budget, session limit
  npm run cli -- plan [A|B|C|0x...]            actions left with thrifty vs default sizing
  npm run cli -- send A --run 1 [--broadcast]  ReferenceApp.run(1), sponsored
  npm run cli -- send A --to 0x.. --data 0x.. [--broadcast] [--self-pay]
  npm run cli -- explain 0xTXHASH              who paid, and why
  npm run cli -- sign "Pharos Step 2: Team" A B   sign a message with local keys (for BYO registration)

Sends are dry runs until --broadcast is given.`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help") return console.log(HELP);
  const needsKeys = cmd === "send";
  const agent = new GaslessAgent({ evidenceDir: needsKeys && args.includes("--broadcast") ? "evidence" : null });
  switch (cmd) {
    case "accounts":
      return out(agent.accounts());
    case "status":
      return out(await agent.status(args[0] ?? "A"));
    case "plan":
      return out(await agent.plan(args[0] ?? "A"));
    case "sign": {
      const [message, ...labels] = args;
      if (!message || labels.length === 0) throw new Error('sign needs a message and labels, e.g. sign "Pharos Step 2: Team" A B');
      const out_: { account: string; address: string; message: string; signature: string; verified: boolean }[] = [];
      for (const l of labels) {
        const s = await agent.signMessage(l, message);
        out_.push({ account: l.toUpperCase(), ...s });
      }
      return out(out_);
    }
    case "explain":
      if (!args[0]) throw new Error("explain needs a transaction hash");
      return out(await agent.explain(args[0] as Hex));
    case "send": {
      const label = args[0] ?? "A";
      const run = flag(args, "run");
      const call: Call =
        run !== undefined
          ? referenceRun(BigInt(run))
          : { to: flag(args, "to") as Address, data: (flag(args, "data") ?? "0x") as Hex };
      if (!call.to) throw new Error("send needs --run N, or --to and --data");
      const r = await agent.send(label, call, { selfPay: args.includes("--self-pay"), dryRun: !args.includes("--broadcast") });
      return out({ sent: r.sent, message: r.message, verdict: r.verdict, attribution: r.attribution ?? null });
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
