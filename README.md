[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/qsc985/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/qsc985/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

# Tide Rider — a cbBTC swing bot for btc-race-24h-20261201-1800

A selective swing-trading bot for the [make.fun](https://make.fun/bounty/btc-race-24h-20261201-1800) 24-hour BTC race. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper money, long only.

## Strategy

One-minute returns are tiny (std ~7 bps) while a full-size round trip costs ~26 bps in fees, slippage and price impact, so the bot never scalps: it waits for multi-hour swings and rides them in small $200 tranches, each fill paying almost no price impact.

- **Breakout entry** — the close prints a new 60-bar high (by ≥8 bps) with EMA-12 above EMA-40, the last hour already rising (60-bar return ≥ +50 bps) and the last 4 hours not already run up (240-bar return < +350 bps).
- **Recovery entry** — after a deep 4-hour drop (240-bar return < −150 bps), a 30-minute bounce of +40 bps or more with EMA-12 above EMA-40 buys the turn.
- **Scale in** $200 per bar, up to $1,000, stopping if the price runs more than 100 bps above the first fill.
- **Exits** scale out $200 per bar on a confirmed trend break (EMA-12 crossing back below EMA-40 while the 60-bar return is down more than 80 bps), a trailing stop (+300 bps profit, 200 bps giveback), or a breakdown below the 120-bar low. A hard stop dumps everything at −150 bps from the average fill price; a 1,200-bar max hold, a 90-bar post-exit cooldown and no new entries in the last 2 hours stop re-entry churn. Exits are deliberately slow to fire: on this window the uptrend's pullbacks run 100–130 bps, and a tight exit turns winners into breakeven churn.

## Running

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol (NDJSON on stdin/stdout) via the vendored shim in `vendor/` (a byte-for-byte copy of the kit's `sdk/makefun-bars.ts`). Node 22, standard library only, no network, no wall clock, no files — every decision is a pure function of the bars seen so far, so two runs on the same data produce identical orders.

## Dev-window result

Graded locally with the kit's `grade-local` on the published 24-hour dev window: **net PnL +$33.25** (+3.32%), 11 trades, max drawdown 1.29%, fees $0.81, 0 rejected orders, reproduced byte-for-byte across two runs. One round trip: bought ~$58,500 early in the window and scaled out ~$60,660 after the trend broke down.
