# btc-race-24h-20261130

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/chnasa/btc-race-24h-20261130/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/chnasa/btc-race-24h-20261130/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain prices with $1,000 of paper money, long only, for the highest net PnL over the 24-hour race window. Trend core (EMA(60) ±10 bps, 900 USDC target) plus a mean-reversion sleeve (3-bar return beyond ±14 bps, 300 USDC cap), one 100 USDC slice per bar at most.

Dev window (1,440 one-minute bars, grade-local): net PnL **+$10.03**, 101 trades, max drawdown 1.07%, fees $4.16 — dev gate (PnL > 0) passed and both race guardrails met (≥1 trade, drawdown ≤25%). Buy-and-hold on the same window lost $2.77. The sleeve threshold was tuned on the dev window (6 bps → +$1.97, 8 → +$3.21, 10 → +$8.01, 12 → +$9.18, 14 → +$10.03, 20 → +$9.44); the curve peaks at 14 bps. Out-of-sample check: split-half validation on two 720-bar halves of the dev window — half 1 loses for every threshold (best thr 14, -$5.43), half 2 wins for every threshold (thr 14 +$9.84, best thr 20 +$12.29). thr 14 maximizes the worst-half PnL, so it is kept as the most robust choice, not just the full-window maximum. Deterministic: two grade-local runs produce byte-identical action logs.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=gtbx7haj&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
