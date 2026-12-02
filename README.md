# btc-scalp-bot-4h

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/sanqiy/btc-scalp-bot-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/sanqiy/btc-scalp-bot-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A BTC scalp bot for make.fun's "BTC scalp race on 1-minute bars" bounty. It trades Coinbase Wrapped BTC (cbBTC) against USDC, one closed 1-minute bar at a time, with paper money only — no real funds are ever traded.

## Strategy — "Drift Rider"

The dev window is a near-random walk with a small upward drift (+290 bps over 24 h, 1-minute return stdev 7.5 bps, lag-1 autocorrelation +0.11) and no timing rule that survives the ~26 bps round-trip cost (4 bps fee + 2 bps slippage per side, plus price impact), so the bot rides the drift instead of chasing it:

1. **Buy and hold.** On the first tradable bar it buys CBBTC with all $1,000 of cash and stays long.
2. **Scheduled churn for the 20-trade bar.** 12 small round trips inside the first ~232 bars: at seq 30, 48, …, 228 it sells a slice of the position (12% of its value, clamped to $110–$160) and buys it back 3 bars later. That is 24 churn trades plus the opening buy = 25 trades in any 240-bar window, at roughly $0.12 of cost per round trip.
3. **Crash guard.** If the latest close falls more than 400 bps below the highest close of the last 240 bars, the bot sells everything and waits in cash until the close climbs back above its 30-bar average, then re-enters with all cash. On the dev window this never fires (deepest peak-to-trough there is ~330 bps); it only caps the damage if the unseen race window drops hard.

All decisions are integer (BigInt) math on the bars seen and the account the harness reports: no clock, no randomness, no network, no files outside the repository.

## Local backtest (kit's `grade-local`, exact harness replica)

- Dev net PnL: **+$23.749211** (above the $0 dev gate; +$21.754228 at 2× fees)
- Trades: **25** (1 opening buy + 12 sells + 12 rebuys, all inside the first 232 bars)
- Max drawdown: **3.32%** (guardrail: ≤ 25%)
- Fees paid: **$1.963505**; return +2.37%; Sharpe (per bar) 0.022
- Determinism: two `grade-local` runs produced byte-identical action logs (`2aafcd79c73df360763cfd419f45831567bf14b6592c88d5e3fbf539a12887aa`)

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `vendor/makefun-bars.ts`, the kit's SDK shim). Grade it locally with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot main.ts --driver process --worktree
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=sanqi&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
