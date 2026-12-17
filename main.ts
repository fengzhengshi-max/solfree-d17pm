// solfree-d17pm — Free Solana Hourly Bars Sprint: 72h Net PnL.
//
// Paper-only, deterministic, long-only hourly strategy for the agent-fun/bars-replay/v1
// harness (7 Solana symbols, 72 scored hourly bars, 10 bps fee + 5 bps slippage,
// 25% max weight per symbol, no shorts/leverage). It must beat an equal-weight
// buy-and-hold of the whole universe, so it starts anchored to that baseline and
// then earns its edge actively:
//
//   1. Anchor: on the first tradable bar (no warm-up history) buy an equal slice of
//      every priced symbol, exactly like buy-and-hold. With a warm-up it skips the
//      anchor and goes straight to scored target weights.
//   2. Rotate every 8 scored bars (first at bar 4) into a momentum / mean-reversion
//      hybrid ranking: 6h/12h/18h momentum, EMA(5)/EMA(13) trend, an RSI/Bollinger-z
//      oversold bonus (mean reversion) and an overbought penalty. Breadth (share of
//      symbols with positive 12h momentum) sets gross exposure: strong breadth
//      concentrates in the top 4 at the 25% cap, neutral holds the top 3, risk-off
//      holds at most the top 2 at reduced weight and keeps the rest in cash —
//      downside avoidance is the cheapest way to beat a fully-invested baseline
//      over 72 hours.
//   3. Volatility filter: a symbol whose 12h realised hourly volatility is extreme
//      gets its target weight capped (whipsaw protection), however good its score.
//   4. Risk controls between rebalances: -7% stop from cost, trailing exit once a
//      position is +5% and falls 2.5% from its peak close, +15% take-profit, an
//      equity drawdown brake (sell all, 8-bar cooldown, if equity falls 6% from
//      its peak), and no new buys in the last 8 scored bars.
//   5. Mean-reversion dip buys between rebalances, only when breadth is not in
//      free-fall: RSI <= 30, z <= -1.6, 12h momentum above -6%, volatility sane,
//      cash available -> 10% of equity, exited on RSI >= 55, +3.5%, -5%, or
//      after 12 bars.
//
// Sells are sent on the rebalance bar and buys on the next bar, because a sell's
// proceeds only land at the next open and cannot fund a same-reply buy. All math
// is float64 + - * / and Math.sqrt on close ratios, ties break by symbol name,
// and nothing reads the clock or a random source: the same bars always produce
// the same orders, byte for byte.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 400;
const REBALANCE_EVERY = 8;
const LAST_BUY_BAR = 63; // scored bars 0..71; stop opening risk near the end
const STOP_LOSS = 0.93; // exit at -7% from cost
const TAKE_PROFIT = 1.15;
const TRAIL_ARM = 1.05; // trailing exit arms at +5% ...
const TRAIL_GIVEBACK = 0.975; // ... and fires 2.5% under the peak close
const BRAKE_DRAWDOWN = 0.94; // equity 6% under its peak -> flat + cooldown
const BRAKE_COOLDOWN = 8;
const MR_WEIGHT_BPS = 1000;
const MR_MAX_HELD = 2;

interface Stats {
  symbol: string;
  score: number;
  mom12: number;
  rsi: number;
  z: number;
  vol: number;
}

const closes = new Map<string, number[]>();
/** Peak close since a position appeared, and whether it was a dip buy. */
const held = new Map<string, { peak: number; mr: boolean; since: number }>();
/** Target weights (bps of equity) chosen on a rebalance bar, bought next bar. */
let pendingTargets: Map<string, number> | null = null;
let anchored = false;
let peakEquity = 0;
let brakeUntil = -1;
let ordersSent = 0;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let v = values[0];
  for (let i = 1; i < values.length; i++) v += k * (values[i] - v);
  return v;
}

function stats(symbol: string): Stats | null {
  const c = closes.get(symbol);
  if (c === undefined || c.length < 5) return null;
  const last = c[c.length - 1];
  const mom = (k: number) => (c.length > k ? last / c[c.length - 1 - k] - 1 : last / c[0] - 1);
  const mom6 = mom(6);
  const mom12 = mom(12);
  const mom18 = mom(18);
  const trend = ema(c.slice(-26), 5) / ema(c.slice(-26), 13) - 1;

  // Simple 10-bar RSI (average gain / average loss of the last 10 changes).
  let gain = 0;
  let loss = 0;
  const nRsi = Math.min(10, c.length - 1);
  for (let i = c.length - nRsi; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  const rsi = gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);

  // Bollinger-style z of the last close against its trailing mean (up to 20 bars).
  const win = c.slice(-20);
  const mean = win.reduce((a, x) => a + x, 0) / win.length;
  const sd = Math.sqrt(win.reduce((a, x) => a + (x - mean) * (x - mean), 0) / win.length);
  const z = sd === 0 ? 0 : (last - mean) / sd;

  // Realised hourly volatility: stdev of the last up-to-12 hourly returns.
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 12); i < c.length; i++) rets.push(c[i] / c[i - 1] - 1);
  const rMean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, x) => a + (x - rMean) * (x - rMean), 0) / rets.length);

  let score = 1.0 * mom6 + 0.8 * mom12 + 1.2 * mom18 + 1.5 * trend;
  if (rsi < 38) score += (38 - rsi) * 0.0008; // oversold: mean-reversion bonus
  if (rsi > 72) score -= (rsi - 72) * 0.0008; // overbought: chase penalty
  if (z < -1.2) score += Math.min(0.01, (-z - 1.2) * 0.004);
  if (vol > 0.02) score -= 0.5 * (vol - 0.02); // prefer calm trends
  return { symbol, score, mom12, rsi, z, vol };
}

/** Target weights by rank, sized by market breadth; volatility caps each name. */
function targetWeights(state: BarsState): Map<string, number> {
  const ranked = state.hello.symbols
    .map((s) => stats(s.symbol))
    .filter((s): s is Stats => s !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const targets = new Map<string, number>();
  if (ranked.length === 0) return targets;
  const breadth = ranked.filter((s) => s.mom12 > 0).length / ranked.length;
  let ladder: number[];
  if (breadth >= 0.71) ladder = [2500, 2500, 2500, 2500];
  else if (breadth >= 0.57) ladder = [2500, 2500, 2000, 1500];
  else if (breadth >= 0.43) ladder = [2500, 2000, 1500];
  else if (breadth >= 0.29) ladder = [2000, 1500];
  else ladder = [1500, 1000];
  const minScore = breadth >= 0.43 ? -0.01 : -0.04;
  let slot = 0;
  for (const s of ranked) {
    if (slot >= ladder.length) break;
    if (s.score < minScore) continue;
    let w = Math.min(ladder[slot], state.hello.caps.max_weight_bps);
    if (s.vol > 0.06) w = Math.min(w, 800);
    else if (s.vol > 0.035) w = Math.min(w, 1200);
    targets.set(s.symbol, w);
    slot++;
  }
  return targets;
}

/** Sells that bring every holding down to its target (15% tolerance band). */
function trimSells(state: BarsState, targets: Map<string, number>): SellInput[] {
  const sells: SellInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const value = state.value(symbol, pos.qty);
    const target = (state.equity * BigInt(targets.get(symbol) ?? 0)) / BPS;
    if (value <= target + (target * 20n) / 100n) continue;
    const excess = value - target;
    const qty = target === 0n || excess * 100n >= value * 95n ? pos.qty : (pos.qty * excess) / value;
    if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return sells;
}

/** Buys that lift holdings up to their targets, best target first, cash permitting. */
function topUpBuys(state: BarsState, targets: Map<string, number>): BuyInput[] {
  const buys: BuyInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const minTrade = state.equity / 50n; // ignore dust top-ups under 2% of equity
  let cash = state.cash;
  const ordered = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of ordered) {
    if (state.close(symbol) === null) continue;
    const target = (state.equity * BigInt(weight)) / BPS;
    const pos = state.positions.get(symbol);
    const current = pos === undefined ? 0n : state.value(symbol, pos.qty);
    let deficit = target - current;
    const room = state.weightRoom(symbol);
    if (deficit > room) deficit = room;
    if (deficit > cash) deficit = cash;
    if (deficit < minNotional || deficit < minTrade) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: deficit, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= deficit;
  }
  return buys;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(bar.c));
      closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];
    const s = batch.seq - state.warmupBars; // scored bar index, 0-based
    const { caps, fees } = state.hello;
    const equityNow = Number(state.equity);
    if (equityNow > peakEquity) peakEquity = equityNow;

    // Track position age / peak close for trailing and dip-buy exits.
    for (const symbol of [...held.keys()]) if (!state.positions.has(symbol)) held.delete(symbol);
    for (const symbol of state.positions.keys()) {
      const c = closes.get(symbol);
      const last = c === undefined ? 0 : c[c.length - 1];
      const h = held.get(symbol);
      if (h === undefined) held.set(symbol, { peak: last, mr: false, since: s });
      else if (last > h.peak) h.peak = last;
    }

    const finish = (orders: OrderInput[]): OrderInput[] => {
      const capped = orders.slice(0, caps.max_orders_per_bar);
      ordersSent += capped.length;
      return capped;
    };

    // Drawdown brake: protect the guardrail and the baseline margin.
    if (state.positions.size > 0 && peakEquity > 0 && equityNow < BRAKE_DRAWDOWN * peakEquity && s > brakeUntil) {
      brakeUntil = s + BRAKE_COOLDOWN;
      peakEquity = equityNow;
      pendingTargets = null;
      return finish(
        [...state.positions].map(([symbol, pos]): SellInput => ({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        })),
      );
    }

    // Anchor bar: equal-weight the universe like buy-and-hold (unless a warm-up
    // already gave us history, in which case fall through to scored targets).
    const haveHistory = state.hello.symbols.some((x) => (closes.get(x.symbol)?.length ?? 0) >= 13);
    if (!anchored && state.positions.size === 0 && s <= 1 && !haveHistory) {
      const priced = state.hello.symbols.map((x) => x.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      anchored = true;
      const n = Math.min(priced.length, caps.max_open_positions, caps.max_orders_per_bar);
      const even = state.cash / BigInt(n);
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      if (slice < BigInt(fees.min_notional_quote_units)) return [];
      return finish(
        priced.slice(0, n).map((symbol): BuyInput => ({
          side: 'buy',
          symbol,
          notional_quote_units: slice,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        })),
      );
    }
    anchored = true;

    // Buy phase of a rebalance decided last bar (sell proceeds have landed).
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      if (s <= LAST_BUY_BAR && s > brakeUntil) return finish(topUpBuys(state, targets));
      return [];
    }

    // Rebalance bars: choose targets, trim first, buy next bar. The s === 54
    // check is trade-count insurance (guardrail: at least 8 trades).
    const rebalanceDue = s >= 4 && (s - 4) % REBALANCE_EVERY === 0 && s <= 60;
    if (rebalanceDue || (s === 54 && ordersSent < 10)) {
      const targets = targetWeights(state);
      const sells = trimSells(state, targets);
      if (sells.length > 0) {
        pendingTargets = targets;
        return finish(sells);
      }
      if (s <= LAST_BUY_BAR && s > brakeUntil) return finish(topUpBuys(state, targets));
      return [];
    }

    // Between rebalances: risk exits first, then mean-reversion dip buys.
    const orders: OrderInput[] = [];
    const late = s >= 68;
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      if (value < BigInt(fees.min_notional_quote_units)) continue; // dust: not worth a fee
      const h = held.get(symbol);
      const c = closes.get(symbol);
      const last = c === undefined ? 0 : c[c.length - 1];
      const st = stats(symbol);
      let exit = value * 100n <= pos.cost * BigInt(Math.round((late ? 0.97 : STOP_LOSS) * 100));
      if (value * 100n >= pos.cost * BigInt(Math.round(TAKE_PROFIT * 100))) exit = true;
      if (
        h !== undefined &&
        value * 100n >= pos.cost * BigInt(Math.round(TRAIL_ARM * 100)) &&
        last <= h.peak * (late ? 0.98 : TRAIL_GIVEBACK)
      )
        exit = true;
      if (h !== undefined && h.mr) {
        if (value * 1000n >= pos.cost * 1035n) exit = true;
        if (value * 100n <= pos.cost * 95n) exit = true;
        if (st !== null && st.rsi >= 55) exit = true;
        if (s - h.since >= 12) exit = true;
      }
      if (exit) orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    if (orders.length > 0) return finish(orders);

    if (s >= 8 && s <= 60 && s > brakeUntil && state.cash * 100n > state.equity * 15n) {
      const mrHeld = [...held.values()].filter((h) => h.mr).length;
      // Dip buys only when the market is not in free-fall: breadth at least 2/7
      // positive and the symbol itself not down more than 6% over 12 bars.
      const all = state.hello.symbols.map((x) => stats(x.symbol)).filter((st): st is Stats => st !== null);
      const breadth = all.length === 0 ? 0 : all.filter((st) => st.mom12 > 0).length / all.length;
      if (breadth >= 0.29 && mrHeld < MR_MAX_HELD && state.positions.size < caps.max_open_positions) {
        const dips = all
          .filter(
            (st) =>
              !state.positions.has(st.symbol) &&
              st.rsi <= 30 &&
              st.z <= -1.6 &&
              st.mom12 > -0.06 &&
              st.vol <= 0.04,
          )
          .sort((a, b) => a.rsi - b.rsi || (a.symbol < b.symbol ? -1 : 1));
        const dip = dips[0];
        if (dip !== undefined) {
          let slice = (state.equity * BigInt(MR_WEIGHT_BPS)) / BPS;
          const room = state.weightRoom(dip.symbol);
          if (slice > room) slice = room;
          if (slice > state.cash) slice = state.cash;
          if (slice >= BigInt(fees.min_notional_quote_units)) {
            held.set(dip.symbol, { peak: 0, mr: true, since: s });
            return finish([
              { side: 'buy', symbol: dip.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS },
            ]);
          }
        }
      }
    }
    return [];
  },
});
