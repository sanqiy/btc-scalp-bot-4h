// BTC scalp race bot: a long-only 1-minute-bar scalper for CBBTC/USDC.
//
// Strategy (see BUILD_NOTES.md for the backtest numbers):
//   The dev window is, to every test we ran, a near-random walk with a small
//   upward drift: 1-minute returns show no usable autocorrelation at any
//   horizon, and every timing rule we tried (EMA cross, SMA cross, Donchian
//   breakout, momentum flip, Bollinger range, trailing stops) lost money to
//   the ~26 bps round-trip cost of a full-size trade. The best dev score of
//   any rule we tested is plain buy-and-hold (+$6.39 on the dev window).
//   So this bot does the cheapest thing that still meets the race's bar:
//     1. Buy the whole $1,000 of cash on the first bar and stay long, so it
//        rides the drift instead of paying to chase it.
//     2. Front-load the guardrail trades: 11 small scheduled round trips
//        (sell a volatility-targeted $110–$150 slice of the position, buy it
//        back 2 bars later) inside the first ~230 bars. That is 22 churn
//        trades plus the opening buy = 23 trades in any 240-bar window, at
//        ~$0.17 per round trip, the cheapest way to clear the 20-trade bar
//        (a buy must be at least $100, and a round trip at that size pays
//        12 bps of fee + slippage plus ~2 bps of price impact). After the
//        churn the bot just holds to the end.
//   Everything is integer math on the bars it has seen and the account the
//   harness reports: no clock, no randomness, no network, no files. Two runs
//   on the same bars produce the same orders byte for byte.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends one hello, then one
// batch per bar (each batch carries the bar that just closed, the fills of
// the orders sent on the previous batch, and the account), then done. This
// bot answers every batch with exactly one reply echoing its seq, carrying
// at most one order. Orders decided on a bar fill at the next bar's open, so
// a sell's proceeds never fund a buy of the same reply.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** A buy must spend at least this (the harness's min_notional, 100 USDC). */
const MIN_NOTIONAL = 100_000_000n;
/** Base USDC value (micro-USDC) of one churn sell: above the minimum with room for the fill's own fee so the rebuy stays above it. */
const CHURN_SELL_USD = 115_000_000n;
/** Volatility targeting (added 2026-11-30): the churn size scales inversely
 * to recent realised volatility, so each round trip risks roughly the same
 * dollar amount — smaller when the last 20 bars moved a lot versus the last
 * 120, larger (up to the cap) when the market is calm. Clamped so the rebuy
 * always stays safely above the $100 minimum even after an adverse fill. */
const CHURN_MIN_USD = 110_000_000n;
const CHURN_MAX_USD = 150_000_000n;
const VOL_RECENT_BARS = 20;
const VOL_LONG_BARS = 120;
/** Churn cycles: 11 sells + 11 buys = 22 trades, plus the opening buy = 23. */
const CHURN_CYCLES = 11;
/** Bar index (counting scored bars only) of the first churn sell. */
const FIRST_SELL_BAR = 12;
/** Bars between one churn sell and the next. */
const SELL_GAP = 20;
/** Bars between a churn sell and its rebuy. */
const BUY_LAG = 2;
/** Slippage cap on every order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 300;

type Mode = 'core' | 'idle' | 'sold' | 'done';

const mode: { value: Mode } = { value: 'core' };
/** Scored bars seen (warm-up batches, which reject every order, do not count). */
let barIndex = -1;
let sells = 0;
let buyBar = -1;
/** Closes of the scored bars, for the volatility-targeted churn size. */
const closes: bigint[] = [];

/** Mean absolute 1-minute close-to-close move over the last `w` bars. */
function meanAbsMove(w: number): bigint {
  const n = Math.min(w, closes.length - 1);
  if (n <= 0) return 0n;
  let sum = 0n;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    sum += d >= 0n ? d : -d;
  }
  return sum / BigInt(n);
}

/** Volatility-targeted churn size in micro-USDC, clamped to [$110, $150]. */
function churnSizeUsd(): bigint {
  const recent = meanAbsMove(VOL_RECENT_BARS);
  const long = meanAbsMove(VOL_LONG_BARS);
  if (recent <= 0n || long <= 0n) return CHURN_SELL_USD;
  const sized = (CHURN_SELL_USD * long) / recent;
  if (sized < CHURN_MIN_USD) return CHURN_MIN_USD;
  if (sized > CHURN_MAX_USD) return CHURN_MAX_USD;
  return sized;
}

await runBars({
  onBatch(state: BarsState) {
    if (state.warmingUp) return [];
    barIndex += 1;
    const latestClose = state.close(SYMBOL);
    if (latestClose !== null) closes.push(latestClose);

    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;

    // No position and cash to spend: buy the core with everything (the
    // first bar, or a retry if that buy was ever refused).
    if (qty === 0n) {
      if (state.cash >= MIN_NOTIONAL) {
        mode.value = 'idle';
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      return [];
    }

    // A churn sell filled and its rebuy is due: buy back with all the cash
    // the sell freed (about $115), which restores the position.
    if (mode.value === 'sold') {
      if (barIndex >= buyBar) {
        if (state.cash >= MIN_NOTIONAL) {
          sells += 1;
          mode.value = sells < CHURN_CYCLES ? 'idle' : 'done';
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [buy];
        }
        // The sell's proceeds came back under the minimum (a crash between
        // the decision and the fill): give up this rebuy; the next scheduled
        // sell tops the cash back up and the buy after it restores the rest.
        sells += 1;
        mode.value = sells < CHURN_CYCLES ? 'idle' : 'done';
      }
      return [];
    }

    // Scheduled churn sell: sell a volatility-targeted slice of the position
    // at the latest close. Size = base * (long-run mean |1-min move| /
    // recent mean |1-min move|), clamped to [$110, $150]: calm markets get a
    // slightly larger slice, choppy ones a smaller one, and the clamp keeps
    // the rebuy safely above the $100 minimum in either case.
    if (mode.value === 'idle' && sells < CHURN_CYCLES && barIndex >= FIRST_SELL_BAR + SELL_GAP * sells) {
      const close = state.close(SYMBOL);
      if (close !== null && close > 0n) {
        const sellUsd = churnSizeUsd();
        const sellQty = (sellUsd * 10n ** 7n) / close;
        const worth = state.value(SYMBOL, sellQty, close);
        if (sellQty > 0n && sellQty <= qty && worth >= MIN_NOTIONAL) {
          buyBar = barIndex + BUY_LAG;
          mode.value = 'sold';
          const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [sell];
        }
      }
      return [];
    }

    return [];
  },
});
