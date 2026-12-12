# GaslessMCP

**Gasless Pharos transactions for AI agents, with the safety rules in code instead of in the prompt.**

GaslessMCP is an [MCP](https://modelcontextprotocol.io) server. Plug it into Claude Desktop, Claude Code, Cursor or any MCP client, and the assistant can run actions on Pharos Atlantic as native sponsored transactions (type `0x53`): a sponsor contract pays the gas, and the user's own address stays `msg.sender`.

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

Each refusal comes back with a plain-English reason and a next step the agent can repeat to the user. Transactions are also sized to waste as little quota as possible (base fee, measured gas), which on the challenge sponsor buys **about 9× more actions** from the same budget than estimate + 20% at `eth_gasPrice` ([why](docs/FEE_ATTRIBUTION.md#thrifty-sizing)).

Built for **Build Gasless on Pharos**, Track 3 (minimal gasless app or agent loop). Atlantic testnet, chain ID `688689`.

## Check it in a minute, no keys needed

```bash
npm ci
npm test            # offline: 0x53 encoding vs the official test vector, every safety rule, the MCP server
npm run reproduce   # re-derives recorded outcomes (who paid, quota before/after) from the public chain
npm run cli -- explain 0x3e3c74016c1b27f8f444fdf3b98b69f4ce605717f7c532dff300ae3a4d862a12
```

## The tools the agent gets

| Tool | What it does |
| --- | --- |
| `gasless_accounts` | Account labels (A, B, C) and public addresses. Never keys. |
| `gasless_status` | Activated? Sponsor budget left? Session limit used? |
| `gasless_plan` | How many actions the budget and session limit still allow, and what each reserves |
| `gasless_send` | One action, sponsored, after all safety rules. `dryRun` checks without sending |
| `gasless_explain` | For any transaction: sponsored or not, did the call succeed, who paid, how the budget moved |

The same operations are available from the command line: `npm run cli -- help`.

## Use it from Claude Desktop

1. `npm ci`, then `cp .env.example .env` and add your test keys (see [docs/SETUP.md](docs/SETUP.md)).
2. Add this to Claude Desktop's `claude_desktop_config.json` (Settings → Developer → Edit Config), with your own path:

```json
{
  "mcpServers": {
    "gasless": {
      "command": "npx",
      "args": ["-y", "tsx", "/full/path/to/gaslessmcp/src/server.ts"]
    }
  }
}
```

3. Restart Claude Desktop and ask: *"Check my Pharos gasless status for account A, then do 3 actions."*

**Claude Code** (CLI or the desktop app's Code tab): open this folder and approve the `gasless` server from the repo's `.mcp.json` when asked.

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
| Fee attribution (`explain`) | Done. Checked against live Atlantic transactions |
| MCP server and CLI | Done |
| Keyless reproduce | Done, on a public reference set ([evidence/reference-observations.json](evidence/reference-observations.json)) |
| Live boundary run with our A/B/C accounts | Waiting for the organizers to activate and fund our accounts |
| Demo video | After the live run |

## Layout

```text
src/tx0x53.ts    build, sign and decode sponsored transactions
src/chain.ts     reads: activation, sponsor budget and preview, base fee, dry runs
src/guard.ts     the safety rules and thrifty sizing (pure, fully tested)
src/explain.ts   who paid each fee, and why
src/agent.ts     the loop behind every tool
src/server.ts    MCP server
src/cli.ts       command line
scripts/         verify.ts (boundary cases) and reproduce.ts (keyless re-check)
evidence/        recorded runs
docs/            setup guide and fee-attribution write-up
```

## Safety notes

Testnet only. Keys are read from a local `.env` (git-ignored) and never returned to the agent or written to evidence. Use fresh test accounts, never a wallet that holds real funds.

MIT licensed.
