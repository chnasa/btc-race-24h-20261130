// BTC race 24h — cbBTC/USDC bot: trend core + mean-reversion sleeve.
//
// The bot trades Coinbase Wrapped BTC against USDC, one minute at a time,
// on the replay's 1-minute bars. Every decision is a pure function of the
// bars seen so far: no clock, no randomness, no network, no file reads, so
// two runs on the same data answer identically.
//
// Two independent books share the one long-only position, tracked as two
// buckets of cbBTC (core and sleeve). Fills are attributed to a bucket by
// the client_id prefix of the order that produced them ('c' core, 's'
// sleeve), so the buckets always match what the replay actually holds.
//
//   * Trend core: EMA(60) of the closes with a ±10 bps hysteresis band.
//     Above the band the core wants 900 USDC of cbBTC; below it, flat.
//     It walks toward that target in 100 USDC slices, one order per bar.
//   * Mean-reversion sleeve: the 3-bar return. A dip below −14 bps buys
//     100 USDC into the sleeve (never more than 300 USDC held); a rip
//     above +14 bps sells 100 USDC out of it. The sleeve is decided first;
//     the core acts only when the sleeve has nothing to do on that bar.
//   * The 14 bps sleeve threshold is the maximin choice on the dev window:
//     split in half, every threshold loses on the first half and wins on
//     the second, and 14 bps loses the least on the losing half.
//
// Amounts are bigints in quote units (1 USDC = 1,000,000 units); prices are
// bigints at the symbol's price_scale, quantities at its qty_scale. The
// kit's SDK (vendor/makefun-bars.ts) owns the wire; this file only decides.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Strategy constants.
const CORE_TARGET = 900_000_000n; // 900 USDC of cbBTC while the trend is up
const SLEEVE_CAP = 300_000_000n; // 300 USDC is the most the sleeve ever holds
const SLICE = 100_000_000n; // 100 USDC per order
const MIN_NOTIONAL = 1_000_000n; // 1 USDC: smallest buy, smallest non-flattening sell
const EMA_SPAN = 60n;
const HYST_BPS = 10n; // hysteresis band around the EMA, in basis points
const REV3_THR_BPS = 14n; // sleeve trigger on the 3-bar return, in basis points
const MAX_SLIPPAGE_BPS = 200; // bound on the move from the latest close
const WINDOW_BARS = 1440; // dev and race windows are both 1,440 minutes

// Run state, all of it derived from the bars seen so far.
let closes: bigint[] = [];
let ema: bigint | null = null;
let coreTarget = 0n; // 0 or CORE_TARGET, moved by the hysteresis band
let coreQty = 0n; // cbBTC units (qty_scale) attributed to the core bucket
let sleeveQty = 0n; // cbBTC units attributed to the sleeve bucket
let orderNo = 0;
let closesSeen = 0; // closes counted since the run started
let sleeveClock = 0; // bars since the sleeve was last evaluated

function nextId(bucket: 'c' | 's'): string {
  orderNo += 1;
  return `${bucket}${orderNo}`;
}

function minBig(...values: bigint[]): bigint {
  let m = values[0]!;
  for (const v of values) if (v < m) m = v;
  return m;
}

// Quantity of the symbol worth `value` quote units at `price`, truncated.
// This inverts BarsState.value: value = qty * price * 10^quote_scale /
// 10^(qty_scale + price_scale).
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  return (value * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (price * 10n ** quoteScale);
}

// Quantity to sell out of a bucket holding `bucketQty`: one 100 USDC slice,
// or the whole bucket when it holds less. Returns 0n when the sale would be
// below the 1 USDC minimum and would not empty the whole position (the
// replay only lets a sub-minimum sell flatten the entire position, so dust
// below 1 USDC stays put until the end).
function sellQty(state: BarsState, bucketQty: bigint, price: bigint, totalQty: bigint): bigint {
  if (bucketQty <= 0n) return 0n;
  const sliceQty = qtyForValue(state, SLICE, price);
  const qty = sliceQty < bucketQty ? sliceQty : bucketQty;
  const value = state.value(SYMBOL, qty, price);
  if (value < MIN_NOTIONAL && qty < totalQty) return 0n;
  return qty;
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  // Warm-up batches cannot trade, and a batch without our symbol carries no
  // new price to decide on.
  if (state.warmingUp) return [];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];

  // Fold in the fills of the orders decided on the previous batch, so the
  // two buckets track what the replay actually holds.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
    const qty = BigInt(fill.qty);
    const isCore = fill.client_id.startsWith('c');
    if (fill.side === 'buy') {
      if (isCore) coreQty += qty;
      else sleeveQty += qty;
    } else if (isCore) {
      coreQty = coreQty > qty ? coreQty - qty : 0n;
    } else {
      sleeveQty = sleeveQty > qty ? sleeveQty - qty : 0n;
    }
  }

  const close = BigInt(bar.c);

  // No orders on the last bar: they would be rejected (after_end).
  if (state.seq >= WINDOW_BARS - 1) return [];

  // Trend state from this close: EMA(60), seeded on the first close.
  // Only the last four closes are kept: the 3-bar return needs close_{k-3}.
  closes.push(close);
  if (closes.length > 4) closes.shift();
  if (ema === null) {
    ema = close;
  } else {
    ema = ema + ((close - ema) * 2n) / (EMA_SPAN + 1n);
  }
  if (close * 10_000n > ema * (10_000n + HYST_BPS)) coreTarget = CORE_TARGET;
  else if (close * 10_000n < ema * (10_000n - HYST_BPS)) coreTarget = 0n;

  // No trading until 63 closes have been seen: the EMA(60) needs its
  // history to settle before its signal means anything.
  closesSeen += 1;
  if (closesSeen < 63) return [];

  // Mean-reversion state from the 3-bar return, compared exactly (no
  // truncation): a dip is a return below −14 bps, a rip above +14 bps.
  let dip = false;
  let rip = false;
  if (closes.length >= 4) {
    const prev = closes[0]!; // close_{k-3}: the oldest of the four kept closes
    const scaled = (close - prev) * 10_000n;
    if (scaled < -REV3_THR_BPS * prev) dip = true;
    else if (scaled > REV3_THR_BPS * prev) rip = true;
  }

  const price = close;
  const coreHeld = state.value(SYMBOL, coreQty, price);
  const sleeveHeld = state.value(SYMBOL, sleeveQty, price);
  const totalQty = coreQty + sleeveQty;

  // Core first: act only while the close sits outside the hysteresis band.
  // Inside the band the core holds still instead of chasing its target.
  const aboveBand = close * 10_000n > ema * (10_000n + HYST_BPS);
  const belowBand = close * 10_000n < ema * (10_000n - HYST_BPS);
  if (aboveBand && coreHeld < CORE_TARGET) {
    const notional = minBig(SLICE, coreTarget - coreHeld, state.cash, state.weightRoom(SYMBOL));
    if (notional >= MIN_NOTIONAL) {
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('c'),
        },
      ];
    }
  }
  if (belowBand && coreQty > 0n) {
    const qty = sellQty(state, coreQty, price, totalQty);
    if (qty > 0n) {
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('c'),
        },
      ];
    }
  }

  // The core did not act: advance the sleeve clock. The sleeve is
  // evaluated only every 4th bar the core leaves alone, and its clock
  // resets when it fires, whether or not it places an order.
  sleeveClock += 1;
  const sleeveTurn = sleeveClock >= 4;
  if (sleeveTurn) sleeveClock = 0;
  if (sleeveTurn && dip && sleeveHeld < SLEEVE_CAP) {
    const notional = minBig(SLICE, SLEEVE_CAP - sleeveHeld, state.cash, state.weightRoom(SYMBOL));
    if (notional >= MIN_NOTIONAL) {
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('s'),
        },
      ];
    }
  }
  if (sleeveTurn && rip && sleeveQty > 0n) {
    const qty = sellQty(state, sleeveQty, price, totalQty);
    if (qty > 0n) {
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('s'),
        },
      ];
    }
  }
  return [];
}

await runBars({ onBatch });
