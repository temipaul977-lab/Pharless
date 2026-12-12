---
name: gaslessmcp
description: Send gasless (sponsored) transactions on Pharos Atlantic testnet through the GaslessMCP tools, safely and within the user's limits. Use when the user asks to run, send or check a sponsored or gasless action on Pharos, or asks who paid for a Pharos transaction.
---

# Gasless actions on Pharos with GaslessMCP

GaslessMCP gives you five tools. They sign with keys that stay in the user's local `.env`; you never see a key and must never ask for one.

| Tool | Use it to |
|---|---|
| `gasless_accounts` | List the account labels (A, B, C) and public addresses. |
| `gasless_status` | Check one account: activated, sponsor budget left, session limit used. |
| `gasless_plan` | See how many more actions the budget and the session limit allow. |
| `gasless_send` | Send one action as a sponsored transaction, after every safety check. |
| `gasless_explain` | Explain any Atlantic transaction: sponsored or not, did it succeed, who paid. |

## The loop

1. **Before the first action of a session**, call `gasless_status` for the account. If `ready` is false, stop and tell the user the `summary` line in plain words. An account that is "not activated" needs a little PHRS sent to it once; you cannot fix that yourself.
2. **Before a batch**, call `gasless_plan` and tell the user how many actions are left. Do not plan more actions than `actionsLeftInThisSession`.
3. **If unsure, dry-run first**: `gasless_send` with `dryRun: true` runs every check and sends nothing.
4. **Send** with `gasless_send`. For the challenge's ReferenceApp, pass `runInput` (a whole number above 0). For another contract the user allowed, pass `to` and `data`.
5. **Report** the `message` from the result. It already says who paid and links the explorer. Include the link.

## When a send is refused

A refusal happens before signing, so nothing was spent. Each result has a `reason` and a `message` that ends with what to do next. Follow it; never try to get around a rule.

| Reason | What to do |
|---|---|
| `WOULD_REVERT` | The call would fail and still burn sponsor quota. Fix the inputs (for example run(0) always fails), or ask the user. |
| `SESSION_CAP_REACHED` | Stop. Tell the user how much of the limit is used. Only they can raise `GASLESS_SESSION_CAP_PHRS`. |
| `QUOTA_TOO_LOW`, `SPONSOR_WOULD_DECLINE` | Stop and tell the user. Do not switch accounts to spend someone else's budget. |
| `TARGET_NOT_ALLOWED`, `VALUE_NOT_ALLOWED` | The user has not allowed this contract or sending value. Ask them; do not retry. |
| `NOT_ACTIVATED` | The account must receive PHRS once before it can send. |
| `GAS_ABOVE_SPONSOR_CAP` | The action is too big for the sponsor. Split it or ask the user. |
| `SELF_PAY_DISABLED` | Do not pass `selfPay` again unless the user turns on `GASLESS_ALLOW_SELF_PAY`. |

## Rules

- Never ask for, print or store a private key or recovery phrase. If the user pastes one, tell them to move it to their local `.env` and treat it as exposed.
- Never retry a refused send with changed fields to get it through. The rules are the user's.
- Never send `selfPay: true` unless the user asked for it in this conversation.
- When the user asks "who paid?" or "why did this fail?", use `gasless_explain` with the transaction hash. The outcomes are `SPONSORED`, `SPONSORED_TARGET_REVERTED` (sponsor paid, call failed, quota spent), `DECLINED_SENDER_PAID`, `SELF_PAID` and `SELF_PAID_REVERTED`.
- This is a testnet. Say so if the user seems to think real money is involved.

## Setup (for the user, not for you)

```
npx -y github:temipaul977-lab/gaslessmcp demo     # see it work offline, no keys
npx -y github:temipaul977-lab/gaslessmcp config   # print the MCP config to paste
```

Then copy `.env.example` to `.env`, fill in testnet keys, and set `GASLESS_ENV_FILE` in the MCP config to its full path.
