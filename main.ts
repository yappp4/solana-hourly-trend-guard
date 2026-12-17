// SPDX-License-Identifier: MIT
// Hourly Solana trend guard for the agent-fun/bars-replay/v1 hello/batch/orders protocol.
//
// Idea, in one paragraph: the house buy-and-hold baseline is fully invested, equal weight,
// from the first bar. To finish strictly above it over a 72-hour forward window this bot
// keeps most of that beta but refuses to ride a falling tape at full size. It opens at
// 60% exposure spread evenly, waits half a day for a readable trend, then rebalances
// every 6 bars into only the symbols whose trailing trend (up to 48 hourly bars) is
// positive, scaling total exposure by the cross-sectional median 12-bar return. A
// hysteresis band and a minimum trade size keep fee and price-impact churn down, and a
// fast 6-bar drop in a symbol that is already in a downtrend cuts that position between
// rebalances. Everything is a pure function of the bars received: no clock, no random,
// no network, no environment reads, so both sandbox runs produce identical orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- tuning constants (fractions of equity unless noted) ---
const INITIAL_EXPOSURE = 0.6; // opening beta before any trend is readable
const FIRST_REBALANCE_BAR = 12; // half a day of hourly bars before the first rotation
const REBALANCE_EVERY = 6; // bars between rotations after that
const TREND_LOOKBACK = 48; // trailing bars for the per-symbol trend filter
const REGIME_LOOKBACK = 12; // trailing bars for the market-wide regime median
const MAX_SYMBOL_WEIGHT = 0.24; // safely under the 25% house weight cap
const HYSTERESIS = 0.05; // ignore target-weight changes smaller than 5% of equity
const MIN_TRADE_FRACTION = 0.025; // never send an order worth under 2.5% of equity
const STOP_RETURN_6 = -0.04; // 6-bar drop that cuts a downtrending position early
const BUY_SLIPPAGE_BPS = 120; // do not chase a buy far above the last close
const SELL_SLIPPAGE_BPS = 250; // exits get more room than entries

// Close history per symbol, in bar order, as plain numbers (ratios only, so the
// price scale cancels and float precision is far beyond what the signals need).
const history = new Map<string, number[]>();
// Target weight last decided per symbol; the hysteresis band compares against this.
let lastTarget = new Map<string, number>();
let opened = false;
let filledOrders = 0;

function recordBars(batch: Batch): void {
  for (const bar of batch.bars) {
    const closes = history.get(bar.symbol) ?? [];
    closes.push(Number(BigInt(bar.c)));
    history.set(bar.symbol, closes);
  }
}

// Return over the last k bars, or since the first bar when fewer than k are known.
function trailingReturn(symbol: string, k: number): number | null {
  const closes = history.get(symbol);
  if (!closes || closes.length < 2) return null;
  const back = Math.min(k, closes.length - 1);
  const then = closes[closes.length - 1 - back]!;
  const now = closes[closes.length - 1]!;
  if (then <= 0) return null;
  return now / then - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Total exposure for the regime: full size only when the median symbol is rising,
// quarter size when the whole complex is falling over the last 12 bars.
function regimeExposure(symbols: string[]): number {
  const returns: number[] = [];
  for (const symbol of symbols) {
    const r = trailingReturn(symbol, REGIME_LOOKBACK);
    if (r !== null) returns.push(r);
  }
  if (returns.length === 0) return INITIAL_EXPOSURE;
  const med = median(returns);
  if (med < -0.02) return 0.25;
  if (med < -0.005) return 0.55;
  if (med < 0.01) return 0.85;
  return 1.0;
}

// Equal weight across the symbols in an uptrend, scaled by regime exposure and
// capped per symbol; symbols in a downtrend get a zero target (cash instead).
function trendTarget(symbols: string[]): Map<string, number> {
  const rising = symbols.filter((symbol) => {
    const trend = trailingReturn(symbol, TREND_LOOKBACK);
    return trend !== null && trend > 0;
  });
  const target = new Map<string, number>(symbols.map((symbol) => [symbol, 0]));
  if (rising.length === 0) return target;
  const weight = Math.min(regimeExposure(symbols) / rising.length, MAX_SYMBOL_WEIGHT);
  for (const symbol of rising) target.set(symbol, weight);
  return target;
}

// Apply the hysteresis band: keep the previous target where the new one barely
// moved, so small signal wiggles do not turn into fee-paying orders.
function withHysteresis(target: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [symbol, weight] of target) {
    const previous = lastTarget.get(symbol) ?? 0;
    out.set(symbol, Math.abs(weight - previous) < HYSTERESIS ? previous : weight);
  }
  return out;
}

// Turn target weights into orders against the account as it stands on this batch.
// Sells are listed before buys; a sell's proceeds never fund a same-reply buy in
// this protocol, so buys are additionally capped by the cash already on hand.
function ordersForTarget(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;
  const minTrade = MIN_TRADE_FRACTION * equity;
  let cashLeft = Number(state.cash);

  for (const [symbol, weight] of target) {
    const position = state.positions.get(symbol);
    if (!position || position.qty === 0n) continue;
    const currentValue = Number(state.value(symbol, position.qty));
    const excess = currentValue - weight * equity;
    if (excess < minTrade || currentValue <= 0) continue;
    // Sell the excess fraction of the holding; a zero target sells it all.
    const sellQty = weight === 0
      ? position.qty
      : (position.qty * BigInt(Math.floor((excess / currentValue) * 1_000_000))) / 1_000_000n;
    if (sellQty > 0n) {
      orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  for (const [symbol, weight] of target) {
    if (weight <= 0) continue;
    const position = state.positions.get(symbol);
    const currentValue = position ? Number(state.value(symbol, position.qty)) : 0;
    const shortfall = weight * equity - currentValue;
    if (shortfall < minTrade) continue;
    // Respect the house weight cap with a small safety margin, and the cash on hand.
    const room = Number(state.weightRoom(symbol)) * 0.98;
    const spend = Math.min(shortfall, room, cashLeft * 0.995);
    if (spend < minTrade) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    recordBars(batch);
    for (const fill of batch.fills) if (fill.status === 'filled') filledOrders++;
    if (state.warmingUp) return [];
    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => state.close(symbol) !== null);
    if (symbols.length === 0) return [];

    // Opening batch: diversified beta at reduced size, before any trend exists.
    if (!opened) {
      opened = true;
      const weight = Math.min(INITIAL_EXPOSURE / symbols.length, MAX_SYMBOL_WEIGHT);
      lastTarget = new Map(symbols.map((symbol) => [symbol, weight]));
      return ordersForTarget(state, lastTarget);
    }

    const isRebalance =
      batch.seq >= FIRST_REBALANCE_BAR &&
      (batch.seq - FIRST_REBALANCE_BAR) % REBALANCE_EVERY === 0;

    if (isRebalance) {
      // The first rotation ignores hysteresis (it is the move from opening beta to
      // the trend book); later ones keep the band. If fills so far are somehow
      // under the guardrail pace, drop the band so real orders go out.
      const raw = trendTarget(symbols);
      const urgent = batch.seq >= 30 && filledOrders < 12;
      lastTarget = batch.seq === FIRST_REBALANCE_BAR || urgent ? raw : withHysteresis(raw);
      return ordersForTarget(state, lastTarget);
    }

    // Between rebalances, only the fast stop acts: a held symbol down 4%+ over
    // 6 bars while its longer trend is also negative is cut to cash at once.
    if (batch.seq >= 6) {
      let changed = false;
      const target = new Map(lastTarget);
      for (const symbol of symbols) {
        if ((target.get(symbol) ?? 0) <= 0) continue;
        const fast = trailingReturn(symbol, 6);
        const slow = trailingReturn(symbol, TREND_LOOKBACK);
        if (fast !== null && slow !== null && fast < STOP_RETURN_6 && slow < 0) {
          target.set(symbol, 0);
          changed = true;
        }
      }
      if (changed) {
        lastTarget = target;
        return ordersForTarget(state, target);
      }
    }
    return [];
  },
});
