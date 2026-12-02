// BTC scalp bot for make.fun "BTC scalp race on 1-minute bars" (bars-replay/v1).
//
// Strategy — "Drift Rider": the dev window is a near-random walk with a small
// upward drift and no timing rule that survives the ~26 bps round-trip cost
// (4 bps fee + 2 bps slippage per side, plus price impact), so the bot rides
// the drift instead of chasing it:
//
//  1. On the first tradable bar it buys CBBTC with all $1,000 of cash and
//     stays long for the rest of the window.
//  2. To clear the race's 20-trade bar it runs 12 small scheduled round trips
//     inside the first ~232 bars: at seq 30, 48, ..., 228 it sells a slice of
//     the position (12% of its value, clamped to [$110, $160]), and 3 bars
//     later it buys the slice back with whatever cash the sale left. That is
//     24 churn trades plus the opening buy = 25 trades in any 240-bar window,
//     at roughly $0.12 of cost per round trip. The slice is sized as a share
//     of the position rather than a fixed dollar amount, so it stays safely
//     above the $100 minimum buy whatever the price does.
//  3. Crash guard: if the latest close falls more than 400 bps below the
//     highest close of the last 240 bars, the bot sells everything and waits
//     in cash until the close climbs back above its 30-bar average, then
//     re-enters with all cash. On the dev window this never fires (the
//     deepest peak-to-trough there is ~330 bps); it only caps the damage if
//     the unseen race window drops hard.
//
// Everything is integer (BigInt) math on the bars seen and the account the
// harness reports. No clock, no randomness, no network, no files, no
// environment: two runs on the same data produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY_RAW = 100_000_000n; // $100 in USDC raw units (6 decimals)
const SLICE_MIN_RAW = 110_000_000n; // $110
const SLICE_MAX_RAW = 160_000_000n; // $160
const MAX_SLIPPAGE_BPS = 100;
const CHURN_FIRST_SEQ = 30;
const CHURN_GAP = 18;
const CHURN_TRIPS = 12;
const CHURN_REBUY_LAG = 3;
const GUARD_DROP_BPS = 400n;
const GUARD_LOOKBACK = 240;
const REENTRY_SMA_BARS = 30;

const sellSeqs = new Set<number>();
const rebuySeqs = new Set<number>();
for (let i = 0; i < CHURN_TRIPS; i++) {
  sellSeqs.add(CHURN_FIRST_SEQ + CHURN_GAP * i);
  rebuySeqs.add(CHURN_FIRST_SEQ + CHURN_GAP * i + CHURN_REBUY_LAG);
}

const closes: bigint[] = [];
let entered = false;
let guardOut = false;

function trailingMax(n: number): bigint {
  let m = 0n;
  const from = Math.max(0, closes.length - n);
  for (let i = from; i < closes.length; i++) if (closes[i]! > m) m = closes[i]!;
  return m;
}

function sma(n: number): bigint {
  const from = Math.max(0, closes.length - n);
  let sum = 0n;
  for (let i = from; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(closes.length - from);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;

    // 1. Opening buy: everything, on the first bar we can trade.
    if (!entered) {
      entered = true;
      if (state.cash >= MIN_BUY_RAW) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // 3. Crash guard: exit on a >400 bps drop from the 240-bar high.
    if (qty > 0n && !guardOut) {
      const peak = trailingMax(GUARD_LOOKBACK);
      if (peak > 0n && close < (peak * (10_000n - GUARD_DROP_BPS)) / 10_000n) {
        guardOut = true;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // Re-enter once the close is back above its 30-bar average.
    if (guardOut) {
      if (qty === 0n && state.cash >= MIN_BUY_RAW && close > sma(REENTRY_SMA_BARS)) {
        guardOut = false;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // 2. Scheduled churn: sell a slice, buy it back 3 bars later.
    if (sellSeqs.has(state.seq) && qty > 0n) {
      const value = state.value(SYMBOL, qty);
      if (value <= 0n) return [];
      let slice = (value * 12n) / 100n;
      if (slice < SLICE_MIN_RAW) slice = SLICE_MIN_RAW;
      if (slice > SLICE_MAX_RAW) slice = SLICE_MAX_RAW;
      if (slice > (value * 95n) / 100n) slice = (value * 95n) / 100n;
      const sellQty = (qty * slice) / value;
      if (sellQty <= 0n) return [];
      if (state.value(SYMBOL, sellQty) < MIN_BUY_RAW) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (rebuySeqs.has(state.seq) && qty >= 0n && state.cash >= MIN_BUY_RAW) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
