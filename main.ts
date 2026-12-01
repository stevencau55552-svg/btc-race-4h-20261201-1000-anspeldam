// BTC scalp race bot for agent-fun/bars-replay/v1 (btc-race-4h-20261201-1000).
//
// Strategy, from the dev window's own arithmetic: a 1-minute bar moves ~7.5 bps
// (stdev) while a full-size round trip pays ~26-40 bps in fee, slippage and
// price impact, so active signal trading bleeds fees (the kit's EMA-cross
// house bot loses ~$74 on dev). What pays is the drift itself. This bot
// therefore holds a full long core from the first batch, and only churns a
// minimum-size slice ($105, just over the $100 min notional) to meet the
// race guardrail of at least 20 trades in 240 bars:
//   - sell one slice when the trailing 3-bar return rips >= +24 bps, or
//     forcibly when 8 bars passed since the last order (count guarantee);
//   - buy the slice back when the trailing 3-bar return dips <= -14 bps, or
//     after an 8-bar timeout.
// A $105 slice round trip costs ~15 bps of $105 (~$0.16), so even ~30 churn
// trades in a flat race window cost only a few dollars against the core's
// drift capture. A disaster stop sells everything if the position falls
// below 85% of its cost, and re-enters once the close recovers above the
// 120-bar simple average. Everything is a pure function of the hello, each
// batch and each bar: no clock, no randomness, no network, so two executions
// produce identical orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Slice size in quote units (USDC, 6 decimals): $105, safely over the $100 minimum. */
const SLICE_QUOTE = 105_000_000n;
/** Only churn while the position is worth at least this much ($300). */
const MIN_POSITION_QUOTE = 300_000_000n;
/** Trailing return window, in bars. */
const RET_BARS = 3;
/** Sell a slice on a rip of at least this many bps over RET_BARS. */
const RIP_BPS = 24n;
/** Buy a slice back on a dip of at most this many bps over RET_BARS. */
const DIP_BPS = -14n;
/** Minimum bars between two churn orders triggered by a signal. */
const MIN_GAP_BARS = 3;
/** Force a slice sell when this many bars passed since the last order. */
const FORCE_SELL_BARS = 8;
/** Force a slice buy-back this many bars after the slice went out. */
const BUYBACK_TIMEOUT_BARS = 8;
/** Disaster stop: exit when position value < 85% of cost. */
const STOP_NUM = 85n;
const STOP_DEN = 100n;
/** Re-entry average length after a disaster stop. */
const REENTRY_SMA_BARS = 120;
/** Slippage cap on every order: wide enough that fills are never refused. */
const MAX_SLIPPAGE_BPS = 500;

/** Closes of every CBBTC bar seen, oldest first, at the symbol's price scale. */
const closes: bigint[] = [];
/** Seq of the last batch on which this bot sent any order (-1: none yet). */
let lastOrderSeq = -1;
/** Seq of the batch where the slice was first seen out (cash idle while holding). */
let sliceOutSeq = -1;
/** True after a disaster stop until the re-entry average is recovered. */
let stoppedOut = false;

/** Trailing return over RET_BARS in bps as an exact comparison: close vs close[RET_BARS ago]. */
function retBpsAtLeast(bps: bigint): boolean {
  const n = closes.length;
  if (n <= RET_BARS) return false;
  const now = closes[n - 1]!;
  const then = closes[n - 1 - RET_BARS]!;
  // now / then - 1 >= bps / 10000  <=>  now * 10000 >= then * (10000 + bps)
  return now * 10_000n >= then * (10_000n + bps);
}

function retBpsAtMost(bps: bigint): boolean {
  const n = closes.length;
  if (n <= RET_BARS) return false;
  const now = closes[n - 1]!;
  const then = closes[n - 1 - RET_BARS]!;
  return now * 10_000n <= then * (10_000n + bps);
}

/** Whether the latest close is above the REENTRY_SMA_BARS simple average (needs a full window). */
function aboveReentryAverage(): boolean {
  const n = closes.length;
  if (n < REENTRY_SMA_BARS) return false;
  let sum = 0n;
  for (let i = n - REENTRY_SMA_BARS; i < n; i++) sum += closes[i]!;
  return closes[n - 1]! * BigInt(REENTRY_SMA_BARS) > sum;
}

/** Quantity (at qty scale) worth at least `quote` USDC units at `close`, rounded up. */
function qtyForQuote(state: BarsState, quote: bigint, close: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = quote * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    closes.push(BigInt(bar.c));
    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const close = BigInt(bar.c);
    const seq = batch.seq;

    // Flat: enter (or re-enter after a disaster stop) with all cash.
    if (held === undefined || held.qty === 0n) {
      sliceOutSeq = -1;
      if (stoppedOut && !aboveReentryAverage()) return [];
      if (state.cash < minNotional) return [];
      stoppedOut = false;
      lastOrderSeq = seq;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    const posValue = state.value(SYMBOL, held.qty, close);

    // Disaster stop: protect the drawdown guardrail in a crash.
    if (held.cost > 0n && posValue * STOP_DEN < held.cost * STOP_NUM) {
      stoppedOut = true;
      sliceOutSeq = -1;
      lastOrderSeq = seq;
      return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    const sliceOut = state.cash >= minNotional;
    if (sliceOut) {
      // Buy the slice back on a dip, or when the timeout runs out.
      if (sliceOutSeq < 0) sliceOutSeq = seq;
      if (retBpsAtMost(DIP_BPS) || seq - sliceOutSeq >= BUYBACK_TIMEOUT_BARS) {
        const spend = state.cash < SLICE_QUOTE ? state.cash : SLICE_QUOTE;
        sliceOutSeq = -1;
        lastOrderSeq = seq;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Fully invested: sell one slice on a rip, or forcibly to keep the trade count up.
    sliceOutSeq = -1;
    if (posValue < MIN_POSITION_QUOTE) return [];
    const sinceLast = lastOrderSeq < 0 ? Number.MAX_SAFE_INTEGER : seq - lastOrderSeq;
    const rip = sinceLast >= MIN_GAP_BARS && retBpsAtLeast(RIP_BPS);
    const forced = sinceLast >= FORCE_SELL_BARS;
    if (!rip && !forced) return [];
    let qty = qtyForQuote(state, SLICE_QUOTE, close);
    if (qty > held.qty) qty = held.qty;
    if (qty === 0n) return [];
    lastOrderSeq = seq;
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
