# Fee attribution and what we measured

## How GaslessMCP decides who paid

The sponsor's vault in `SponsorRegistry` is shared by every participant, so its balance moving says nothing about any one transaction. `src/explain.ts` uses only per-transaction evidence:

| Evidence | Where it comes from | What it tells us |
| --- | --- | --- |
| Transaction type and `payer` | `eth_getTransactionByHash` (Atlantic returns `payer` and `payerData` for `0x53`) | Whether sponsorship was requested, and from whom |
| `status`, `gasUsed`, `effectiveGasPrice` | The receipt | Whether the app call succeeded, and the fee (`gasUsed × effectiveGasPrice`) |
| `QuotaReserved(sender, nonce, reservedWei, remainingWei)` | The sponsor's log inside the receipt | `willPay` approved. Logs from a declined `willPay` are rolled back, so its absence means no approval |
| Sender balance at block N−1 and N | `eth_getBalance` at both heights | Who was charged: an unchanged balance (after any value sent) means the sponsor paid |
| Sender budget at block N−1 and N | `ChallengeSponsor.remainingBudgetWei(sender)` at both heights | How much quota this transaction consumed |

If the sender has other transactions in the same block, the balance change covers them too. `explain` counts those and says so.

## Outcomes

| Outcome | Meaning | Quota | Fee paid by |
| --- | --- | --- | --- |
| `SPONSORED` | Approved and the app call succeeded | Reserved `gasLimit × maxFeePerGas` | Sponsor |
| `SPONSORED_TARGET_REVERTED` | Approved, then the app call reverted | Still reserved: expected protocol behavior, not a bug | Sponsor |
| `DECLINED_SENDER_PAID` | The sponsor declined, yet the transaction was included | Unchanged | Sender |
| `SELF_PAID` / `SELF_PAID_REVERTED` | An ordinary transaction | Unchanged, unless it calls `willPay` itself (case B3) | Sender |

## Thrifty sizing

`ChallengeSponsor.willPay` reserves `gasLimit × maxFeePerGas` up front and never refunds the difference, while the fee actually charged is `gasUsed × effectiveGasPrice`. On Atlantic the base fee is 1 gwei, `eth_gasPrice` returns 10 gwei and the tip can be 0. Every quota unit spent above the real fee is wasted.

Measured on two public transactions by other participants ([evidence/reference-observations.json](../evidence/reference-observations.json)):

| Transaction | Gas limit × max fee | Quota reserved | Fee actually paid | Reserved ÷ paid |
| --- | --- | --- | --- | --- |
| [`0xbae3…944a`](https://atlantic.pharosscan.xyz/tx/0xbae307e3a52058838623214b04d1368e8b83ecc9220a1a611cd1c36d1103944a) run(1) | 53,477 × 1.2 gwei | 0.0000641724 PHRS | 0.000034266 PHRS | 1.87× |
| [`0x3e3c…2a12`](https://atlantic.pharosscan.xyz/tx/0x3e3c74016c1b27f8f444fdf3b98b69f4ce605717f7c532dff300ae3a4d862a12) run(0) | 37,693 × 2 gwei | 0.000075386 PHRS | 0.000034233 PHRS | 2.2× |

GaslessMCP signs at the base fee with no tip, and at the call's estimate plus the payer's `willPay` overhead plus 10%. For `run(1)` that is about 38,500 gas × 1 gwei, about 1.12× the real fee. On a budget of 0.018 PHRS this buys 468 actions, against 51 with estimate + 20% at `eth_gasPrice` (`npm run cli -- plan <address>`).

## The `willPay` overhead

The payer's `willPay` runs inside the sponsored transaction and uses its gas. `ReferenceApp.run(1)` estimates 29,022 gas as a plain call and uses 34,266 gas when sponsored: 5,244 gas for authorization. Estimating `willPay` as a separate call reports about 23,600, because that charges intrinsic and cold-access costs again. Using it would inflate every reservation by about 50%. GaslessMCP starts from a measured 6,000 and learns the real overhead from each receipt.

## Expected behavior versus discrepancies

Everything above matches the [proposal](https://github.com/PharosNetwork/pharos-proposal/blob/main/proposals/sponsored_transaction.md) and the challenge notes. One difference is worth stating: the proposal says a failed payer authorization makes a transaction invalid, with no receipt and no fee. The challenge guide documents that on Atlantic v0.19 a declined `0x53` is included with a failed receipt and the sender pays. GaslessMCP is built for the observed behavior, which is why it never sends a transaction the sponsor's preview would decline. Our live run records which behavior the boundary cases actually show.
