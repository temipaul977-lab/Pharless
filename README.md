<p align="center"><img src="site/logo.svg" width="120" alt="Pharless logo: a lighthouse inside a fuel drop"></p>

# Pharless

[![CI](https://github.com/temipaul977-lab/Pharless/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/temipaul977-lab/Pharless/actions/workflows/ci.yml)

**An MCP server that lets AI agents send gasless Pharos transactions, with seven safety rules in code instead of in the prompt.**

*Pharos was the lighthouse of Alexandria, the light that kept ships off the rocks. Pharless does that for AI agents on Pharos: it lets them move without paying gas, and steers them clear of costly mistakes like failed calls, wrong contracts and wasted sponsor budget.*

Pharless is an [MCP](https://modelcontextprotocol.io) server. Plug it into Claude Desktop, Claude Code, Cursor or any MCP client, and the assistant can run actions on Pharos Atlantic as native sponsored transactions (type `0x53`): a sponsor contract pays the gas, and the user's own address stays `msg.sender`.

Pharos's [sponsored-transaction proposal](https://github.com/PharosNetwork/pharos-proposal/blob/main/proposals/sponsored_transaction.md) names AI agents as the motivating case. An agent with sponsorship can also waste a sponsor's budget in seconds, so every send goes through seven rules that the agent cannot switch off:

| Rule | Stops with |
| --- | --- |
| Only contracts on the user's allow list, never sending value | `TARGET_NOT_ALLOWED`, `VALUE_NOT_ALLOWED` |
| The address must be activated first | `NOT_ACTIVATED` |
| A dry run must succeed: an approved call that reverts still burns quota | `WOULD_REVERT` |
| Never above the sponsor's per-transaction gas cap | `GAS_ABOVE_SPONSOR_CAP` |
| A per-session spending limit the user sets | `SESSION_CAP_REACHED` |
| The sponsor's own read-only check must approve: on Atlantic a declined `0x53` is still included and the sender pays | `QUOTA_TOO_LOW`, `SPONSOR_WOULD_DECLINE` |
| No self-paying unless the user switched it on | `SELF_PAY_DISABLED` |

Each refusal comes back with a plain-English reason and a next step the agent can repeat to the user. You can watch the same agent code hit these rules [in your browser](https://temipaul977-lab.github.io/Pharless/#try), with no wallet or keys.

Transactions are also sized to waste as little quota as possible (base fee, measured gas). On the challenge sponsor that buys about 9× more actions from the same budget than estimate + 20% at `eth_gasPrice` ([why](docs/FEE_ATTRIBUTION.md#thrifty-sizing), and see [Limits](#limits)).

Built for **Build Gasless on Pharos**, Track 3 (minimal gasless app or agent loop). Atlantic testnet, chain ID `688689`.

## Judge in 60 seconds

**Demo video (1:52):** [watch it on the website](https://temipaul977-lab.github.io/Pharless/#demo) or [open the MP4](site/demo.mp4). It shows the seven rules, Claude Desktop using Pharless live on Atlantic, the 7 of 7 boundary proof and the last-slot race.

[![Pharless demo video](site/demo-poster.jpg)](https://temipaul977-lab.github.io/Pharless/#demo)

**Website: https://temipaul977-lab.github.io/Pharless/** (try the agent in your browser, check who paid for any Atlantic transaction, see the live proof).

No wallet, no keys, no account needed. Node 20 or newer.

```bash
npx -y github:temipaul977-lab/Pharless demo   # the whole agent story, offline, in about 5 seconds
```

Or from a clone:

```bash
npm ci
npm run demo        # same story: sponsored send, refusals before signing, outsider declined, session limit
npm test            # 85 offline tests: 0x53 vs the official vector, every rule, the agent loop, the race, the MCP server
npm run reproduce   # re-derives who paid and how quota moved, from the public Atlantic chain
npm run recheck     # every transaction in evidence/ (15) against the accounting rules, plus the accounts' state now
npm run edges       # asks the live sponsor about exact edges: gas cap vs cap+1, budget exact vs +1 wei
npm run cli -- explain 0x3e3c74016c1b27f8f444fdf3b98b69f4ce605717f7c532dff300ae3a4d862a12
```

The demo runs the real agent code against `src/simulator.ts`, an in-memory Atlantic that follows the challenge's documented sponsor rules and the gas figures we measured on the testnet. Everything after `demo` and `test` reads the live chain.

### For reviewers

| What the challenge asks | Where to check it |
| --- | --- |
| Practical engineering value | An MCP server any agent can plug into ([tools](#the-tools-the-agent-gets)), seven rules enforced in code ([table](#pharless)), the same agent [running in your browser](https://temipaul977-lab.github.io/Pharless/#try), an [agent skill file](skills/pharless/SKILL.md), and ~9× more actions per budget from thrifty sizing ([why](docs/FEE_ATTRIBUTION.md#thrifty-sizing)) |
| Boundary-verification script | [`scripts/verify.ts`](scripts/verify.ts): cases A1–A3 (identity and call isolation), B1–B3 (fee attribution and quota), B control. [Table below](#boundary-verification) |
| Confirmed receipts for at least 2 boundary cases | **7 of 7 passed on Atlantic**: [SUBMISSION_PROOF.md](SUBMISSION_PROOF.md), from [`evidence/verify-2026-12-12T16-41-24-211Z.json`](evidence/verify-2026-12-12T16-41-24-211Z.json) |
| Live agent session, measured | [`scripts/session.ts`](scripts/session.ts) drives the real MCP server over MCP: 5 actions from B all sponsored, B paid 0, `run(0)` refused before signing. **0.000038525 PHRS per action, so B's budget buys 252 more actions, against 28 with estimate + 20% at `eth_gasPrice`** ([report](evidence/session-report-2026-12-12T17-52-12-362Z.json)) |
| Bonus C: two requests for the last slot | Live: with room for one action, two parallel sends gave **one sponsored tx ([`0xd347923e…72dcde`](https://atlantic.pharosscan.xyz/tx/0xd347923eab4a74f95c85487bc38428d05f3f25c3e9ae06441431643ea772dcde)) and one refusal before signing** (`SESSION_CAP_REACHED`). Offline, [`test/race.test.ts`](test/race.test.ts) shows the same for the sponsor budget, and that without the queue the loser is declined on-chain and its sender pays |
| Successful Account B control transaction | [`0x63e4bafc…3e77d2`](https://atlantic.pharosscan.xyz/tx/0x63e4bafc24aa71bcd6f1bb16a46e32d52f8995962a867f8e796f14f18e3e77d2): sponsored through the full safety loop, B paid 0 |
| Exact edges, not just happy paths | [`scripts/edges.ts`](scripts/edges.ts) and [`evidence/edges.json`](evidence/edges.json): nine sponsor checks at one pinned block |
| Fee attribution that holds up | [`src/explain.ts`](src/explain.ts) and [docs/FEE_ATTRIBUTION.md](docs/FEE_ATTRIBUTION.md): `payer` field, receipt, `QuotaReserved` log, balance and budget at N−1 and N, never the shared vault |
| Reproducibility | `npm run reproduce` and `npm run recheck` (keyless), pinned lockfile, CI on Node 20/22/24 ([workflow](.github/workflows/ci.yml)) |
| Not an unchanged starter | Own `0x53` encoder (matches the proposal's vector byte for byte), own guard, attribution, agent loop and simulator |
| Keys never leak | Keys stay in a local `.env`; `npm run scan` (also in CI) fails on any key or recovery phrase in the repo |

## The tools the agent gets

| Tool | What it does |
| --- | --- |
| `gasless_accounts` | Account labels (A, B, C) and public addresses. Never keys. |
| `gasless_status` | Activated? Sponsor budget left? Session limit used? |
| `gasless_plan` | How many actions the budget and session limit still allow, and what each reserves |
| `gasless_send` | One action, sponsored, after all safety rules. `dryRun` checks without sending |
| `gasless_explain` | For any transaction: sponsored or not, did the call succeed, who paid, how the budget moved |

The same operations are available from the command line: `npm run cli -- help`.

## Use it from Claude Desktop, Cursor or any MCP client

1. Make a folder for your settings, copy [`.env.example`](.env.example) into it as `.env`, and fill in testnet keys (see [docs/SETUP.md](docs/SETUP.md)).
2. Run `npx -y github:temipaul977-lab/Pharless config` and paste what it prints into your client's MCP config (Claude Desktop: Settings → Developer → Edit Config). Put the full path to your `.env` in `GASLESS_ENV_FILE`:

```json
{
  "mcpServers": {
    "pharless": {
      "command": "npx",
      "args": ["-y", "github:temipaul977-lab/Pharless", "mcp"],
      "env": { "GASLESS_ENV_FILE": "/full/path/to/.env" }
    }
  }
}
```

3. Restart the client and ask: *"Check my Pharos gasless status for account A, then do 3 actions."*

**Claude Code**: open a clone of this repo and approve the `pharless` server from `.mcp.json` when asked.

**Agent skill**: [`skills/pharless/SKILL.md`](skills/pharless/SKILL.md) tells an agent how to use the tools: check status, plan, dry-run, send, and what to do with each refusal. Drop it into any skills folder that reads `SKILL.md`.

## Boundary verification

`npm run verify` (dry run) and `npm run verify -- --broadcast` (on Atlantic) run the challenge's boundary cases with accounts A, B and C. Each case records what the safety rules would have decided, then sends it with the rules bypassed to prove on-chain what they prevent:

| Case | What is tried | Expected on-chain |
| --- | --- | --- |
| A1 | C calls the allowed function, claiming A's identity in `payerData` | Declined; A's and B's quota unchanged |
| A2 | A calls a different target | Declined; quotas unchanged |
| A3 | A asks for a gas limit above the sponsor's cap | Declined; quotas unchanged |
| B1 | A sponsored `run(0)` | Approved, app reverts: quota spent, sponsor paid |
| B2 | A sponsored `run(1)` | Sponsored |
| B3 | A calls `willPay` directly in an ordinary transaction | A pays the fee and A's quota still moves |
| B control | B `run(1)` through the full safety loop | Sponsored; B's quota untouched by everything above |

The run writes `evidence/verify-<time>.json`, which anyone can re-check with `npm run reproduce -- <file>`. Fee attribution never relies on the shared vault balance: it uses the transaction's `payer` field, the receipt, the sponsor's `QuotaReserved` log, and the sender's balance and budget at blocks N−1 and N ([details](docs/FEE_ATTRIBUTION.md)).

## Status

| Part | State |
| --- | --- |
| `0x53` encoder, sender and EOA-payer signatures | Done. Matches the proposal's test vector byte for byte |
| Safety rules, thrifty sizing | Done. Offline tests |
| Agent loop and fee attribution, offline | Done. Simulated Atlantic in tests and `npm run demo` |
| Exact-edge checks against the live sponsor | Done. 9 of 9 at a pinned block ([evidence/edges.json](evidence/edges.json)) |
| CI and secret scan | Done. Node 20, 22 and 24 |
| Website | Live at https://temipaul977-lab.github.io/Pharless/, deployed from `site/` on every push |
| One-line install and agent skill file | Done |
| Fee attribution (`explain`) | Done. Checked against live Atlantic transactions |
| MCP server and CLI | Done |
| Keyless reproduce | Done, on a public reference set ([evidence/reference-observations.json](evidence/reference-observations.json)) |
| Live boundary run with our A/B/C accounts | Done. 7 of 7 passed, re-derived with no keys ([SUBMISSION_PROOF.md](SUBMISSION_PROOF.md)) |
| Live MCP session and bonus C race on Atlantic | Done. 6 transactions, 7 of 7 checks ([report](evidence/session-report-2026-12-12T17-52-12-362Z.json)) |
| Demo video | Done: [1:52 on the website](https://temipaul977-lab.github.io/Pharless/#demo) ([MP4](site/demo.mp4)) |

## Limits

What Pharless does not do yet, so nobody is surprised:

- **Testnet only.** Built and tested on Pharos Atlantic (chain `688689`) against the challenge's `ChallengeSponsor` and `ReferenceApp`. Other sponsor contracts should work if they expose the same `willPay` check, but we have not tried one.
- **The session limit and send queue live in one server process.** Restarting the MCP server resets the session total, and two separate server processes for the same account do not see each other's spending. If both race for the sponsor's last slot, the loser can be declined on-chain and its sender pays the fee. Run one server per account.
- **The ~9× figure depends on Atlantic today.** It comes from a 1 gwei base fee, `eth_gasPrice` returning 10 gwei, and blocks that accept a zero tip. If the network gets busy, transactions signed at the base fee with no tip may wait longer, and the saving shrinks.
- **Keys sit in a plain `.env` file.** There is no hardware wallet, keystore or remote signer support. Use fresh test accounts only.
- **The allow list is by contract address only.** It does not limit which functions or arguments the agent may call on an allowed contract; the dry run and the sponsor's check are what catch bad calls.
- **The offline demo and browser agent use a simulator.** `src/simulator.ts` follows the documented sponsor rules and the gas we measured, but it is a model of Atlantic, not the chain. The live evidence is in [SUBMISSION_PROOF.md](SUBMISSION_PROOF.md).

## Layout

```text
src/tx0x53.ts    build, sign and decode sponsored transactions
src/chain.ts     reads: activation, sponsor budget and preview, base fee, dry runs
src/guard.ts     the safety rules and thrifty sizing (pure, fully tested)
src/explain.ts   who paid each fee, and why
src/agent.ts     the loop behind every tool
src/server.ts    MCP server
src/cli.ts       command line
src/simulator.ts in-memory Atlantic for offline tests and the demo
src/demo.ts      npm run demo
bin/             npx entry point (mcp, demo, config, CLI)
site/            the proof website: npm run site builds it, then serve site/ with any static server
skills/          agent skill file
scripts/         verify.ts (boundary cases), reproduce.ts (keyless re-check), edges.ts, scan.ts
evidence/        recorded runs
docs/            setup guide and fee-attribution write-up
```

## Safety notes

Testnet only. Keys are read from a local `.env` (git-ignored) and never returned to the agent or written to evidence. Use fresh test accounts, never a wallet that holds real funds. Run `npm run scan` before every commit.

MIT licensed.
