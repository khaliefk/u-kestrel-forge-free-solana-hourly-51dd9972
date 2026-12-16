// Kestrel probe-and-scale bot for agent-fun/bars-replay/v1 (hourly Solana bars, long only).
//
// Idea: stay close to cash until the tape earns more exposure. The first tradable bar buys a
// small equal probe across the whole universe (14% of equity in total), which also clears the
// minimum-trades guardrail early. Every 24 bars after that, the bot re-reads the regime and
// moves toward a target portfolio of at most four symbols:
//
//   score(symbol)  = 0.7 * return(8 bars) + 1.0 * return(30 bars) - 0.3 * hourly vol(24 bars)
//   regime         = median 30-bar return across the universe, plus breadth (share above zero)
//   target exposure = clamp(12% + 15 * clamp(regime, -4%, +4%), 5%, 85%),
//                     plus 12 points when at least 70% of symbols have a positive 30-bar return
//
// Only symbols scoring above 0.5% enter the target. If none do, the bot holds a single 10%
// probe in the best-scoring symbol instead of going fully flat, so a turn is never missed
// from zero. Positions outside the target are sold whole; positions above target weight by
// more than 4 points of equity are trimmed back. Buys use cash already in hand, never the
// proceeds of a sell in the same reply, and each buy respects the harness weight cap.
//
// Between rebalances, three exits guard each position, checked on every bar: a 4.5% stop
// against cost, a 3.5% trailing stop once the position is up more than 3%, and a 15%
// take-profit. A bar that fires a risk exit sends only those sells; the rebalance waits for
// the next scheduled bar, which keeps turnover (and the 10 bps fee plus impact on every
// fill) low. Slippage caps are 250 bps on buys and 500 bps on sells.
//
// Everything is a pure function of the bars received: no clock, no randomness, no network,
// no environment reads. Ties in ranking break by symbol name, so two runs on the same
// window produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_EXPOSURE = 0.14;
const REBALANCE_EVERY = 24;
const TOP_K = 4;
const FAST_BARS = 8;
const SLOW_BARS = 30;
const VOL_BARS = 24;
const W_FAST = 0.7;
const W_SLOW = 1.0;
const VOL_PENALTY = 0.3;
const MIN_SCORE = 0.005;
const BASE_EXPOSURE = 0.12;
const EXPOSURE_SLOPE = 15; // exposure points per unit of median 30-bar return, regime clamped to +-4%
const MIN_EXPOSURE = 0.05;
const MAX_EXPOSURE = 0.85;
const BREADTH_HI = 0.7;
const BREADTH_BONUS = 0.12;
const PROBE_EXPOSURE = 0.1;
const MAX_WEIGHT = 0.24; // under the 2500 bps harness cap
const BAND = 0.04; // equity fraction of drift tolerated before trimming or topping up
const NEW_BUY_MIN = 0.008; // equity fraction a fresh position must reach to be worth opening
const STOP_LOSS = 0.045;
const TRAIL_ARM = 0.03;
const TRAIL_STOP = 0.035;
const TAKE_PROFIT = 0.15;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 500;

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

function momentum(symbol: string, bars: number): number | null {
  const h = history(symbol);
  if (h.length <= bars) return null;
  const then = h[h.length - 1 - bars]!;
  return then > 0 ? h[h.length - 1]! / then - 1 : null;
}

const FALLBACK_VOL = 0.01;
const MIN_VOL_CLOSES = 6;
const MIN_VOL_RETURNS = 2;

function hourlyVol(symbol: string): number {
  const h = history(symbol).slice(-(VOL_BARS + 1));
  if (h.length < MIN_VOL_CLOSES) return FALLBACK_VOL;
  const rets: number[] = [];
  for (let i = 1; i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < MIN_VOL_RETURNS) return FALLBACK_VOL;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

await runBars({
  onBatch(state: BarsState, batch) {
    const unit = 10 ** state.hello.capital.quote_scale;
    const symbols = [...state.symbols.keys()].sort();

    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      history(bar.symbol).push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const equity = Number(state.equity) / unit;
    const cash = Number(state.cash) / unit;
    if (equity <= 0) return [];

    const heldValue = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / unit;
    };

    // Track each held symbol's highest close since it entered the book.
    for (const symbol of symbols) {
      const h = history(symbol);
      if (state.positions.has(symbol) && h.length > 0) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, h[h.length - 1]!));
      } else if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
      }
    }

    // Risk exits, checked every bar. A bar with an exit sends nothing else.
    const exits: OrderInput[] = [];
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const cost = Number(pos.cost) / unit;
      const h = history(symbol);
      if (cost <= 0 || h.length === 0) continue;
      const pnl = heldValue(symbol) / cost - 1;
      const peak = peakClose.get(symbol) ?? h[h.length - 1]!;
      const trail = peak > 0 ? h[h.length - 1]! / peak - 1 : 0;
      if (pnl <= -STOP_LOSS || pnl >= TAKE_PROFIT || (pnl > TRAIL_ARM && trail <= -TRAIL_STOP)) {
        exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    if (exits.length > 0) return exits;

    if (rel !== 0 && rel % REBALANCE_EVERY !== 0) return [];

    // Scores and regime.
    const score = new Map<string, number>();
    for (const symbol of symbols) {
      const h = history(symbol);
      const fast = momentum(symbol, FAST_BARS) ?? (h.length > 0 ? 0 : 0);
      const slow = momentum(symbol, SLOW_BARS) ?? fast;
      score.set(symbol, W_FAST * fast + W_SLOW * slow - VOL_PENALTY * hourlyVol(symbol));
    }
    const ranked = [...symbols].sort((a, b) => {
      const diff = score.get(b)! - score.get(a)!;
      return diff !== 0 ? diff : a < b ? -1 : 1;
    });

    let exposure: number;
    let target: string[];
    if (rel === 0) {
      exposure = INIT_EXPOSURE;
      target = symbols.filter((s) => history(s).length > 0);
    } else {
      const regime = median(symbols.map((s) => momentum(s, SLOW_BARS) ?? score.get(s)!));
      const REGIME_CLAMP = 0.04;
      exposure = clamp(
        BASE_EXPOSURE + EXPOSURE_SLOPE * clamp(regime, -REGIME_CLAMP, REGIME_CLAMP),
        MIN_EXPOSURE,
        MAX_EXPOSURE,
      );
      if (rel >= SLOW_BARS) {
        const breadth = symbols.filter((s) => (momentum(s, SLOW_BARS) ?? 0) > 0).length / symbols.length;
        if (breadth >= BREADTH_HI) exposure = Math.min(MAX_EXPOSURE, exposure + BREADTH_BONUS);
      }
      target = ranked.slice(0, TOP_K).filter((s) => score.get(s)! > MIN_SCORE && history(s).length > 0);
      if (target.length === 0 && ranked.length > 0) {
        target = [ranked[0]!];
        exposure = Math.min(exposure, PROBE_EXPOSURE);
      }
    }
    if (target.length === 0) return [];

    const weight = Math.min(MAX_WEIGHT, exposure / target.length);
    const orders: OrderInput[] = [];

    // Sells: anything held outside the target, and trims of overweight target positions.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const value = heldValue(symbol);
      if (!target.includes(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (value > equity * (weight + BAND)) {
        const keepFraction = (equity * weight) / value;
        const sellQty = (pos.qty * BigInt(Math.floor((1 - keepFraction) * 1_000_000))) / 1_000_000n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    // Buys: funded only by cash already settled, capped by the harness weight room.
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / unit;
    let cashLeft = cash;
    for (const symbol of target) {
      const value = heldValue(symbol);
      const want = equity * weight - value;
      const threshold = equity * (value === 0 ? NEW_BUY_MIN : BAND);
      if (want <= threshold || cashLeft <= minNotional) continue;
      const room = (Number(state.weightRoom(symbol)) / unit) * 0.99;
      const amount = Math.min(want, cashLeft * 0.995, room);
      if (amount < Math.max(minNotional, 1)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(amount * unit)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      cashLeft -= amount;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
