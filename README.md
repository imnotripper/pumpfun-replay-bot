[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/imnotripper/pumpfun-replay-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/imnotripper/pumpfun-replay-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

# pumpfun-replay-bot

A paper trading bot for [Pump.fun Replay Sprint — Paper Bot, Real Ranking](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122). It trades 10 SOL of paper money on a 24h pump.fun replay; the score is net PnL above holding cash, after every fee.

## Strategy

Hot-launch sniper — buy launches that already hold serious real SOL in their first three slots, take a quick +10%, cut at −30%, never hold past 10 slots:

- **Entry (age ≤ 3 slots, one buy per coin):** real SOL reserve in [12, 30]; creator's own opening buy ≤ 2.5 SOL; creator has not sold; non-creators have not net-sold the launch; size = min(0.3 SOL, 1% of the real reserve) — the 1% cap binds first on every launch this young, and at ≥ 12 SOL of reserve the fixed 105k-lamport tx fee stays a small share of the trade. Buys go out at 1500 bps slippage, so a buy whose price jumps > 15% in the 2-slot latency is refused instead of filling at the top of a spike.
- **Exit (whole position):** take profit at +10% over cost (cost + tx fees), stop loss at −30%, max hold 10 slots, or immediately when the creator sells while held.
- **No adds, no order splitting:** pyramiding into the same coin lost money in every sweep, and splitting an order only multiplies the per-order tx fee.

Why this shape: on the kit's dev window (24h, 1222 coins) every momentum, mean-reversion and early-sniper variant the kit ships loses money (momentum −9.39 SOL, reversion −4.00 SOL, sniper default −0.47 SOL). The 2-slot latency kills spike-chasing — a bot that buys a spike fills at its top. The only entries that survived were young, liquid launches taken at size, exited fast. Sweep results around the chosen settings (TP 8–12%, SL 20–50%, minRealSol 10–12 SOL) all land at +0.41…+0.46 SOL, so the result is a flat region, not a single lucky cell.

## How to run

```sh
node main.ts
```

Zero dependencies; runs on Node 22.18+ (the grader runs Node 22.23.4). Deterministic: no clock, no randomness, no network, no environment reads — the two graded executions produce byte-identical action logs.

## Grade-local results (dev window)

`node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process` at commit `1d09fb7` (final):

- **Net PnL +0.436520245 SOL** (return +4.37%; 90% interval −0.153…+0.998 SOL)
- 116 fills over 58 coins, 58 round trips, win rate 50%, max drawdown 0.0146
- Top 3 coins made 35% of the gains; without them net PnL is +0.08 SOL (still positive)
- Fees: 0.251 SOL curve + 0.0126 SOL tx; at 2× fees net PnL +0.170 SOL
- Guardrails met: 58 coins hold a round trip of ≥ 0.01 SOL; drawdown ok
- L1 regrade reproduced byte for byte (deterministic)
- `result_sha256 44c006d961767fec645150e355dfbf1f26e8d57d3b117f9a800d9337c54fc6ac` (process driver, Node 24.22.1 — the server's Node 26.13.1 hash will differ)

Stress (20 block surrogates of the dev window, full run): **median −0.05 SOL, p10 −0.78, p90 +0.31; 11 of 20 copies lost money; the dev score sits above 19 of 20 copies.** The kit warns the dev score leans on this window's particular coins. A broader retune was tried and stressed worse (minRealSol 8 SOL, TP +8% / SL −20%, 127 coins, dev +0.183 SOL: only 1 of its first 7 stress copies positive; without its top 3 coins −0.17 SOL; at 2× fees −0.254 SOL), so this cell stays the submission — best of ~100 swept cells across four strategy families, but no robustly proven edge: the final window is a fresh 24h draw.
