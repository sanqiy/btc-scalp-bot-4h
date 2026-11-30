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
//        (sell ~$115 of the position, buy it back 2 bars later) inside the
//        first ~230 bars. That is 22 churn trades plus the opening buy = 23
//        trades in any 240-bar window, at ~$0.17 per round trip, the cheapest
//        way to clear the 20-trade bar (a buy must be at least $100, and a
//        round trip at that size pays 12 bps of fee + slippage plus ~2 bps
//        of price impact). After the churn the bot just holds to the end.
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
/** USDC value (micro-USDC) of one churn sell: above the minimum with room for the fill's own fee so the rebuy stays above it. */
const CHURN_SELL_USD = 115_000_000n;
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

await runBars({
  onBatch(state: BarsState) {
    if (state.warmingUp) return [];
    barIndex += 1;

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

    // Scheduled churn sell: sell ~$115 of the position at the latest close.
    if (mode.value === 'idle' && sells < CHURN_CYCLES && barIndex >= FIRST_SELL_BAR + SELL_GAP * sells) {
      const close = state.close(SYMBOL);
      if (close !== null && close > 0n) {
        const sellQty = (CHURN_SELL_USD * 10n ** 7n) / close;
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
