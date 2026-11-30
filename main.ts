// BTC race 24h — trend core + mean-reversion sleeve, long only.
//
// Race: cbBTC/USDC on 1-minute bars, $1,000 paper, 1,440 bars in the dev window
// and 1,440 bars in the live race window. Dev gate: net PnL > 0 on the dev
// window. Race guardrails: at least 1 filled trade and max drawdown <= 25%.
// Ranked by net PnL on the race window; ties go to the smaller max drawdown.
// A full-size round trip costs ~26 bps (4 bps fee + 2 bps slippage + impact),
// so every slice is the 100 USDC minimum and the bot only trades on a signal.
//
// Strategy:
//   - CORE (trend): EMA(60) of closes with a +/-10 bps hysteresis band. Buy one
//     100 USDC slice when the close is above EMA60 + 10 bps and the core is below
//     its 900 USDC target; sell one 100 USDC slice when the close is below EMA60 -
//     10 bps. The core rides the drift and steps aside in a downtrend.
//   - SLEEVE (mean reversion): every 4th bar on which the core does not act, look
//     at the 3-bar return. Buy one 100 USDC slice on a dip (3-bar return < -8 bps),
//     sell one 100 USDC slice on a rip (3-bar return > +8 bps). Capped at 300 USDC.
//     The 1-minute price mean-reverts over a few bars, and the sleeve harvests it.
//   - One order per bar at most, core first. No wall clock, no Math.random, no
//     network, no files: every decision is a pure function of the bars seen, so two
//     runs on the same data produce the same orders.
//   - The same structure ran the 4h race bot (EMA(60) core + sleeve), which passed
//     its dev gate at +$6.79 net PnL with 105 trades and 1.07% max drawdown. The
//     24h race needs only >= 1 trade, so the sleeve threshold was tuned for PnL,
//     not for trade count, on this dev window (grade-local, 1,440 bars):
//     thr 6 bps -> +$1.97 (149 trades), thr 8 -> +$3.21 (127), thr 10 -> +$8.01
//     (105), thr 12 -> +$9.18 (103), thr 14 -> +$10.03 (101), thr 20 -> +$9.44
//     (97). The curve peaks at 14 bps, so the sleeve only fires on real dips and
//     rips; every variant stayed deterministic with max drawdown under 1.5%.
//     Out-of-sample check (split-half validation: grade-local on two 720-bar
//     half-window kits cut from the same dev dataset): half 1 (bars 0-719)
//     loses for every threshold, half 2 (bars 720-1439) wins for every
//     threshold — the market regime moves PnL by ~$15-18, the threshold only
//     by ~$3-4. thr 14 is the best threshold on the losing half (-$5.43 vs
//     -$6.04 next best) and mid-pack on the winning half (+$9.84 vs +$12.29
//     best), so it maximizes the worst-half PnL (maximin: thr 6 -$8.17,
//     thr 8 -$8.84, thr 10 -$6.17, thr 12 -$6.04, thr 14 -$5.43,
//     thr 20 -$6.15). No threshold rescues the losing half, so the choice
//     is not a knife-edge fit to one window; thr 14 is kept because it is
//     the most robust across halves, not only the full-window maximum.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SLICE_USDC = 100_000_000n; // 100 USDC, in USDC raw units (6 decimals)
const CORE_TARGET_USDC = 900_000_000n; // 900 USDC core target
const SLEEVE_MAX_USDC = 300_000_000n; // 300 USDC sleeve cap
const DUST_USDC = 105_000_000n; // sell the whole bucket when it is worth <= 105 USDC
const EMA_SPAN = 60;
const HYST_BPS = 10; // +/-10 bps band around EMA(60) for the core
const REV3_THR_BPS = 14; // 3-bar return threshold (bps) for the sleeve
const SLEEVE_CLOCK_K = 4; // check the sleeve every 4th bar the core does not act on
const MAX_SLIPPAGE_BPS = 100; // 1% past the close, same as the house baselines
const WARMUP_CLOSES = 63; // bars of history before the first trade

let symbol = '';
let ema60: number | null = null;
let closesSeen = 0;
const hist: number[] = []; // last 4 closes, oldest first
let clock = 0;
let coreQty = 0n; // cbBTC satoshis held by the core bucket
let sleeveQty = 0n; // cbBTC satoshis held by the sleeve bucket
let coreSeq = 0;
let sleeveSeq = 0;

/** Quantity to sell for a ~100 USDC slice of a bucket, or the whole bucket if small.
 *  Ceiling division: the sell must be worth at least the 100 USDC minimum at the
 *  latest close, and truncating down can land a fraction of a cent below it (the
 *  harness then rejects the order as below_min_notional and the bot gets stuck
 *  retrying the same sell every bar). Returns 0n when no valid sell exists: a
 *  bucket worth under 100 USDC can only be sold if it empties the TOTAL position
 *  (the other bucket is empty); otherwise the order would be rejected. */
function sellQty(state: BarsState, bucketQty: bigint, otherQty: bigint): bigint {
  if (bucketQty <= 0n) return 0n;
  const val = state.value(symbol, bucketQty);
  if (val <= 0n) return 0n;
  if (val <= DUST_USDC) {
    if (val >= SLICE_USDC) return bucketQty;
    return otherQty <= 0n ? bucketQty : 0n;
  }
  let q = (bucketQty * SLICE_USDC + val - 1n) / val;
  if (q <= 0n) q = 1n;
  if (q > bucketQty) q = bucketQty;
  return q;
}

await runBars({
  onBatch(state, batch) {
    if (symbol === '') symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    // 1. Fold in the fills from the orders decided on the previous bar, so the
    //    core/sleeve buckets track what actually filled (not what was asked for).
    for (const f of batch.fills ?? []) {
      if (f.status !== 'filled') continue;
      const q = BigInt(f.qty);
      if (f.client_id.startsWith('c')) {
        coreQty += f.side === 'buy' ? q : -q;
      } else if (f.client_id.startsWith('s')) {
        sleeveQty += f.side === 'buy' ? q : -q;
      }
    }
    if (coreQty < 0n) coreQty = 0n;
    if (sleeveQty < 0n) sleeveQty = 0n;
    // Reconcile against the harness account: the two buckets must sum to the
    // total position. If they ever drift, trust the sleeve and fix the core.
    const total = state.positions.get(symbol)?.qty ?? 0n;
    if (coreQty + sleeveQty !== total) {
      console.error(`reconcile: core ${coreQty} + sleeve ${sleeveQty} != total ${total}`);
      coreQty = total - sleeveQty;
      if (coreQty < 0n) { coreQty = 0n; sleeveQty = total; }
    }

    // 2. Update indicators from this bar's close.
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    if (ema60 === null) ema60 = close;
    else ema60 += (2 / (EMA_SPAN + 1)) * (close - ema60);
    hist.push(close);
    if (hist.length > 4) hist.shift();
    closesSeen += 1;

    if (state.warmingUp) return [];
    if (closesSeen < WARMUP_CLOSES || hist.length < 4 || ema60 === null) return [];

    const coreVal = state.value(symbol, coreQty);
    const sleeveVal = state.value(symbol, sleeveQty);
    const cash = state.cash;

    // 3. Core: trend-following on EMA(60) with a +/-10 bps hysteresis band.
    if (close > ema60 * (1 + HYST_BPS / 10_000)) {
      if (coreVal < CORE_TARGET_USDC && cash >= SLICE_USDC) {
        coreSeq += 1;
        const order: BuyInput = { side: 'buy', symbol, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${coreSeq}` };
        return [order];
      }
    } else if (close < ema60 * (1 - HYST_BPS / 10_000)) {
      if (coreVal > 0n) {
        const q = sellQty(state, coreQty, sleeveQty);
        if (q > 0n) {
          coreSeq += 1;
          const order: SellInput = { side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${coreSeq}` };
          return [order];
        }
      }
    }

    // 4. Sleeve: mean reversion on the 3-bar return, checked every Kth bar the
    //    core does not act on. The clock resets when it fires, whether or not a
    //    trade is placed, so the sleeve is rate-limited in volatile stretches.
    clock += 1;
    if (clock >= SLEEVE_CLOCK_K) {
      clock = 0;
      const r3bps = (hist[3] / hist[0] - 1) * 10_000;
      if (r3bps < -REV3_THR_BPS) {
        if (sleeveVal < SLEEVE_MAX_USDC && cash >= SLICE_USDC) {
          sleeveSeq += 1;
          const order: BuyInput = { side: 'buy', symbol, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${sleeveSeq}` };
          return [order];
        }
      } else if (r3bps > REV3_THR_BPS) {
        if (sleeveVal > 0n) {
          const q = sellQty(state, sleeveQty, coreQty);
          if (q > 0n) {
            sleeveSeq += 1;
            const order: SellInput = { side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${sleeveSeq}` };
            return [order];
          }
        }
      }
    }

    return [];
  },
});
