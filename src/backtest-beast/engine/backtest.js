// Backtest engine (CONTRACT.md section 3): runBacktest(bars, target, config) -> Result.
//
// One pass over the traded range with plain numbers and typed arrays (1,000,000 bars in well under 300 ms).
//
// Timeline of bar j (all orders come from the target of bar j-1, never from bar j itself):
//   fillAt 'nextOpen' :  OPEN  -> target change of bar j-1 fills at o[j]
//                        INTRA -> stops / take-profit of a position entered on an EARLIER bar (o/h/l of bar j)
//                        CLOSE -> borrow cost, MAE/MFE + trailing reference updated with h/l of bar j, equity marked
//   fillAt 'nextClose':  INTRA -> stops (as above)
//                        CLOSE -> borrow, MAE/MFE update, then the target change of bar j-1 fills at c[j], equity marked
//
// Accounting choices (documented because a tester will ask):
// - A trade's pnl is its net cash flow: sum of -(units bought x price) + (units sold x price) - commissions - borrow,
//   with slippage already inside the fill prices. `costs` = commissions + borrow + slippage (the money lost to
//   frictions), so pnl + costs = the same trade at unslipped prices with zero costs.
// - A flip (long -> short or back) is two fills at the same reference price: exit (closes the trade, reason 'signal')
//   and a fresh entry. Each fill pays commissionPerTrade (conservative).
// - A resize on the same side keeps the trade open: adding units moves the average entry price, removing units
//   realizes part of the pnl at the average price. Trade.units = the largest absolute size held, Trade.entryPrice =
//   the final average entry, Trade.exitPrice = the size-weighted average of all exit fills,
//   pnlPct = pnl / peak cost basis (largest |units| x average entry seen during the trade), equityAtEntry = account
//   equity just before the entry fill (Monte Carlo resamples pnl / equityAtEntry, the trade's return on the account).
// - volTarget sizing needs a realized vol: while it is unknown (fewer than 20 returns) or zero the position stays FLAT,
//   and the target is retried on every following bar until the vol is known (so a constant target still enters).
// - Stops use the position's average entry price (including slippage). The trailing stop trails the best high (long)
//   or low (short) of the bars completed since entry, starting at the entry's reference price; the level used inside
//   bar j only knows bars up to j-1 (we cannot know if the high came before the low).

import { computeMetrics, monthlyReturns, periodsPerYear } from './metrics.js';

/** Default config (CONTRACT section 3). */
export const DEFAULT_CONFIG = Object.freeze({
  initialCapital: 10000,
  range: { from: null, to: null },
  fillAt: 'nextOpen',
  commissionPct: 0.001,
  commissionPerTrade: 0,
  slippagePct: 0.0005,
  sizing: { mode: 'percentEquity', value: 1 },
  leverage: 1,
  allowShort: true,
  fractional: true,
  stops: { stopLossPct: null, takeProfitPct: null, trailingPct: null },
  borrowPctAnnual: 0,
  riskFreeAnnual: 0,
});

const VOL_LOOKBACK = 20;

/** Merge a partial config with the defaults (nested objects merged one level deep). */
export function resolveConfig(config = {}) {
  const c = { ...DEFAULT_CONFIG, ...config };
  c.range = { ...DEFAULT_CONFIG.range, ...(config.range || {}) };
  c.sizing = { ...DEFAULT_CONFIG.sizing, ...(config.sizing || {}) };
  c.stops = { ...DEFAULT_CONFIG.stops, ...(config.stops || {}) };
  if (c.fillAt !== 'nextOpen' && c.fillAt !== 'nextClose') throw new Error(`Unknown fillAt "${c.fillAt}" (use nextOpen or nextClose)`);
  if (!['percentEquity', 'fixedCash', 'fixedUnits', 'volTarget'].includes(c.sizing.mode)) throw new Error(`Unknown sizing mode "${c.sizing.mode}"`);
  if (!(c.initialCapital > 0)) throw new Error('initialCapital must be positive');
  return c;
}

/**
 * Inclusive bar indexes of the traded range. `from`/`to` are ms timestamps compared with bar OPEN times.
 * @returns {{startIndex:number, endIndex:number}}
 */
export function resolveRange(t, range = {}) {
  const n = t.length;
  let s = 0, e = n - 1;
  if (range.from != null) { while (s < n && t[s] < range.from) s++; }
  if (range.to != null) { while (e >= 0 && t[e] > range.to) e--; }
  if (n === 0 || s > e) throw new Error('No bars inside the selected range');
  return { startIndex: s, endIndex: e };
}

/**
 * Clean a strategy's raw output into a Float64Array of targets: NaN/null/undefined keep the previous target (starting
 * at 0), booleans become 1/0, and negative targets become 0 when shorting is off.
 */
export function normalizeTarget(target, n, allowShort = true) {
  if (!target || target.length !== n) {
    throw new Error(`Strategy returned ${target ? target.length : 'nothing'} values for ${n} bars (one target per bar is required)`);
  }
  const out = new Float64Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    let x = target[i];
    if (x === true) x = 1; else if (x === false) x = 0;
    if (x == null || typeof x !== 'number' || x !== x) x = prev; // NaN / null / undefined / junk -> keep previous
    else if (!allowShort && x < 0) x = 0;
    out[i] = x; prev = x;
  }
  return out;
}

/** Annualized realized vol of the last VOL_LOOKBACK close-to-close returns ending at each bar (NaN before enough data). */
function rollingVol(c, ppy) {
  const n = c.length, out = new Float64Array(n).fill(NaN);
  let s = 0, s2 = 0;
  const r = (i) => c[i] / c[i - 1] - 1;
  for (let i = 1; i < n; i++) {
    const x = r(i); s += x; s2 += x * x;
    if (i > VOL_LOOKBACK) { const y = r(i - VOL_LOOKBACK); s -= y; s2 -= y * y; }
    if (i >= VOL_LOOKBACK) {
      const m = s / VOL_LOOKBACK;
      const v = Math.max(0, (s2 - VOL_LOOKBACK * m * m) / (VOL_LOOKBACK - 1)); // sample variance
      out[i] = Math.sqrt(v * ppy);
    }
  }
  return out;
}

/**
 * Run a backtest.
 * @param {object} bars    Bars (CONTRACT section 1)
 * @param {ArrayLike<number|null|undefined|boolean>} target  target exposure per bar (section 2)
 * @param {object} [config]  section 3 config; missing keys take the defaults
 * @param {{benchmark?:boolean}} [opts]  benchmark:false skips the buy & hold run (used by the optimizer)
 * @returns {object} Result (section 3)
 */
export function runBacktest(bars, target, config = {}, opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const cfg = resolveConfig(config);
  const { t, o, h, l, c } = bars;
  const n = c.length;
  const tgt = normalizeTarget(target, n, cfg.allowShort);
  const { startIndex: s, endIndex: e } = resolveRange(t, cfg.range);
  const ppy = periodsPerYear(bars);
  const warnings = [];

  const nextOpen = cfg.fillAt === 'nextOpen';
  const slip = cfg.slippagePct || 0, cPct = cfg.commissionPct || 0, cFix = cfg.commissionPerTrade || 0;
  const lev = cfg.leverage > 0 ? cfg.leverage : 1;
  const frac = cfg.fractional !== false;
  const mode = cfg.sizing.mode, sizeVal = cfg.sizing.value;
  const slPct = cfg.stops.stopLossPct > 0 ? cfg.stops.stopLossPct : 0;
  const tpPct = cfg.stops.takeProfitPct > 0 ? cfg.stops.takeProfitPct : 0;
  const trPct = cfg.stops.trailingPct > 0 ? cfg.stops.trailingPct : 0;
  const anyStop = slPct > 0 || tpPct > 0 || trPct > 0;
  const borrowPerBar = (cfg.borrowPctAnnual || 0) / ppy;
  const vol = mode === 'volTarget' ? rollingVol(c, ppy) : null;

  const len = e - s + 1;
  const equity = new Float64Array(len), exposure = new Float64Array(len);

  // ---- state
  let cash = cfg.initialCapital, units = 0, avg = 0;
  let applied = 0;            // last target value acted upon (re-size only when the target changes)
  let lastEquity = cfg.initialCapital;
  let tradedNotional = 0, totalCosts = 0, ruined = false, volWarned = false;
  const trades = [];
  /** open trade bookkeeping (null when flat) */
  let tr = null;

  /** Execute one fill of `du` units at reference price `ref` (slippage applied here). */
  function fill(du, ref) {
    const price = ref * (du > 0 ? 1 + slip : 1 - slip);
    const notional = Math.abs(du) * price;
    const commission = notional * cPct + cFix;
    const slipCost = Math.abs(du) * ref * slip;
    cash -= du * price + commission;
    tradedNotional += notional;
    totalCosts += commission + slipCost;
    tr.flow -= du * price + commission;
    tr.costs += commission + slipCost;
    return price;
  }

  function openTrade(j, du, ref) {
    tr = { side: du > 0 ? 1 : -1, entryIndex: j, equityAtEntry: cash + units * ref, flow: 0, costs: 0, peakUnits: 0, peakBasis: 0,
      exitUnits: 0, exitValue: 0, hi: ref, lo: ref, barsHeld: 0 };
    const price = fill(du, ref);
    units = du; avg = price;
    tr.peakUnits = Math.abs(units); tr.peakBasis = Math.abs(units) * avg;
  }

  /** Reduce the open position by `du` (opposite sign to units, |du| <= |units|). Closes the trade if it reaches 0. */
  function reduce(j, du, ref, reason) {
    const price = fill(du, ref);
    tr.exitUnits += Math.abs(du); tr.exitValue += Math.abs(du) * price;
    tr.lo = Math.min(tr.lo, ref); tr.hi = Math.max(tr.hi, ref);
    units += du;
    if (Math.abs(units) < 1e-12 * Math.max(1, tr.peakUnits)) { units = 0; closeTrade(j, reason); }
  }

  function closeTrade(j, reason) {
    const side = tr.side;
    const mfe = side > 0 ? tr.hi / avg - 1 : 1 - tr.lo / avg;
    const mae = side > 0 ? tr.lo / avg - 1 : 1 - tr.hi / avg;
    trades.push({
      id: trades.length + 1, side,
      entryIndex: tr.entryIndex, entryTime: t[tr.entryIndex], entryPrice: avg,
      exitIndex: j, exitTime: t[j], exitPrice: tr.exitValue / tr.exitUnits,
      units: tr.peakUnits, pnl: tr.flow, pnlPct: tr.peakBasis > 0 ? tr.flow / tr.peakBasis : 0,
      costs: tr.costs, barsHeld: tr.barsHeld,
      mae: Math.min(0, mae), mfe: Math.max(0, mfe), exitReason: reason,
      equityAtEntry: tr.equityAtEntry,
    });
    tr = null; avg = 0;
  }

  /** Move the position to `newUnits` at reference price `ref`. */
  function rebalance(j, newUnits, ref, reason) {
    if (newUnits === units) return;
    if (units !== 0 && (newUnits === 0 || (newUnits > 0) !== (units > 0))) {
      reduce(j, -units, ref, reason);                       // exit (or first half of a flip)
      if (newUnits !== 0) openTrade(j, newUnits, ref);      // second half of a flip
    } else if (units === 0) {
      openTrade(j, newUnits, ref);
    } else if (Math.abs(newUnits) < Math.abs(units)) {
      reduce(j, newUnits - units, ref, reason);             // partial exit, same side
    } else {
      const du = newUnits - units;                          // add on the same side: new average entry
      const price = fill(du, ref);
      avg = (avg * Math.abs(units) + price * Math.abs(du)) / Math.abs(newUnits);
      units = newUnits;
      tr.peakUnits = Math.max(tr.peakUnits, Math.abs(units));
      tr.peakBasis = Math.max(tr.peakBasis, Math.abs(units) * avg);
    }
  }

  /**
   * Units for target x at reference price `ref`, given the equity known when the order is placed.
   * NaN = volTarget cannot size yet (realized vol unknown or zero): stay flat and retry on the next bar.
   */
  function unitsFor(x, ref, eq, sigIdx) {
    if (x === 0 || !(eq > 0)) return 0;
    const price = ref * (x > 0 ? 1 + slip : 1 - slip);
    let u;
    if (mode === 'percentEquity') u = (x * sizeVal * eq) / price;
    else if (mode === 'fixedCash') u = (x * sizeVal) / price;
    else if (mode === 'fixedUnits') u = x * sizeVal;
    else {
      const v = vol[sigIdx];
      if (!(v > 0)) {
        if (!volWarned) { warnings.push(`volTarget: realized volatility unknown (fewer than ${VOL_LOOKBACK} returns) or zero at bar ${sigIdx}; stayed flat until it is known.`); volWarned = true; }
        return NaN;
      }
      u = (x * (sizeVal / v) * eq) / price;
    }
    const cap = (lev * eq) / price;                          // gross exposure never above leverage x equity
    if (u > cap) u = cap; else if (u < -cap) u = -cap;
    if (!frac) u = Math.trunc(u + (u > 0 ? 1e-9 : -1e-9));   // whole units, rounded toward zero (tolerate fp dust)
    return u;
  }

  /** Stop / take-profit / trailing check inside bar j. Returns true if the position was closed. */
  function checkStops(j) {
    const side = units > 0 ? 1 : -1;
    const oj = o[j];
    let stopLevel = NaN, stopReason = 'stop', tp = NaN;
    if (side > 0) {
      if (slPct) stopLevel = avg * (1 - slPct);
      if (trPct) { const tl = tr.hi * (1 - trPct); if (!(tl <= stopLevel)) { stopLevel = tl; stopReason = 'trailing'; } }
      if (tpPct) tp = avg * (1 + tpPct);
      if (oj <= stopLevel) { reduce(j, -units, oj, stopReason); return true; }        // gapped through the stop
      if (oj >= tp) { reduce(j, -units, oj, 'takeProfit'); return true; }            // gapped through the target
      if (l[j] <= stopLevel) { reduce(j, -units, stopLevel, stopReason); return true; } // stop first if both inside
      if (h[j] >= tp) { reduce(j, -units, tp, 'takeProfit'); return true; }
    } else {
      if (slPct) stopLevel = avg * (1 + slPct);
      if (trPct) { const tl = tr.lo * (1 + trPct); if (!(tl >= stopLevel)) { stopLevel = tl; stopReason = 'trailing'; } }
      if (tpPct) tp = avg * (1 - tpPct);
      if (oj >= stopLevel) { reduce(j, -units, oj, stopReason); return true; }
      if (oj <= tp) { reduce(j, -units, oj, 'takeProfit'); return true; }
      if (h[j] >= stopLevel) { reduce(j, -units, stopLevel, stopReason); return true; }
      if (l[j] <= tp) { reduce(j, -units, tp, 'takeProfit'); return true; }
    }
    return false;
  }

  // ---- main loop
  for (let j = s; j <= e; j++) {
    const k = j - s;
    const sig = j > 0 ? tgt[j - 1] : 0;
    const hasOrder = !ruined && j > 0 && sig !== applied;

    if (nextOpen && hasOrder) {
      const u = unitsFor(sig, o[j], lastEquity, j - 1);
      if (u === u) { applied = sig; rebalance(j, u, o[j], 'signal'); }
      else rebalance(j, 0, o[j], 'signal');                 // volTarget without a vol: flat, retry next bar
    }

    if (anyStop && units !== 0 && j > tr.entryIndex) checkStops(j);

    const cj = c[j];
    if (units !== 0) {
      // position held through this bar's close (nextOpen) / through the bar up to the close fill (nextClose)
      if (h[j] > tr.hi) tr.hi = h[j];
      if (l[j] < tr.lo) tr.lo = l[j];
      tr.barsHeld++;
      if (units < 0 && borrowPerBar > 0) {
        const b = -units * cj * borrowPerBar;
        cash -= b; tr.flow -= b; tr.costs += b; totalCosts += b;
      }
    }
    // a nextClose entry at this close must not see this bar's high/low: the trade is opened after the update above

    if (!nextOpen && hasOrder) {
      const eqNow = cash + units * cj;
      if (j < e) {
        const u = unitsFor(sig, cj, eqNow, j - 1);
        if (u === u) { applied = sig; rebalance(j, u, cj, 'signal'); }
        else rebalance(j, 0, cj, 'signal');                 // volTarget without a vol: flat, retry next bar
      } else {
        applied = sig;
        if (units !== 0 && (sig === 0 || (sig > 0) !== (units > 0))) rebalance(j, 0, cj, 'signal'); // last bar: exits only
      }
    }

    let eq = cash + units * cj;
    exposure[k] = eq > 0 ? (units * cj) / eq : 0;
    if (units !== 0 && !ruined && eq <= 0) {
      warnings.push(`Equity fell to zero or below at bar ${j} (${new Date(t[j]).toISOString()}); the position was closed and trading stopped.`);
      rebalance(j, 0, cj, 'stop');
      ruined = true;
      eq = cash;
    }
    if (j === e && units !== 0) {
      const sideName = units > 0 ? 'long' : 'short';
      rebalance(j, 0, cj, 'end');
      eq = cash;
      warnings.push(`A ${sideName} position was still open at the end of the range and was closed at the last close (${new Date(t[j]).toISOString().slice(0, 10)}).`);
    }
    equity[k] = eq;
    lastEquity = eq;
  }

  // drawdown curve (peak starts at the initial capital, like the metrics)
  const drawdown = new Float64Array(len);
  let peak = cfg.initialCapital;
  for (let k = 0; k < len; k++) { if (equity[k] > peak) peak = equity[k]; drawdown[k] = equity[k] / peak - 1; }

  const benchmark = opts.benchmark === false ? null : runBenchmark(bars, s, e, cfg);
  const metrics = computeMetrics(equity, trades, bars, s, cfg, {
    benchmarkEquity: benchmark ? benchmark.equity : undefined,
    exposure, tradedNotional, totalCosts,
  });
  if (benchmark) benchmark.metrics = computeMetrics(benchmark.equity, benchmark.trades, bars, s, cfg, { tradedNotional: benchmark.tradedNotional });

  return {
    config: cfg, startIndex: s, endIndex: e,
    equity, drawdown, exposure, trades, metrics,
    benchmark: benchmark ? { equity: benchmark.equity, metrics: benchmark.metrics } : null,
    monthly: monthlyReturns(equity, t, s, cfg.initialCapital),
    warnings,
    ms: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
  };
}

/**
 * Buy & hold of the same bars with the same costs: fully invested (units = equity / buy price, whole units when not
 * fractional, leverage 1) at the range's first fill the strategy could also get (first open for nextOpen, first close
 * for nextClose), sold at the last close. A strategy's first possible fill is on bar 1 (bar 0 has no previous signal),
 * so when the range starts at bar 0 the benchmark enters on bar 1 too and holds cash on bar 0.
 */
function runBenchmark(bars, s, e, cfg) {
  const { o, c, t } = bars;
  const slip = cfg.slippagePct || 0, cPct = cfg.commissionPct || 0, cFix = cfg.commissionPerTrade || 0;
  const len = e - s + 1, equity = new Float64Array(len);
  const b = s === 0 ? 1 : s;                                  // entry bar
  if (b > e) { equity.fill(cfg.initialCapital); return { equity, trades: [], tradedNotional: 0, metrics: null }; }
  const ref = cfg.fillAt === 'nextOpen' ? o[b] : c[b];
  const buy = ref * (1 + slip);
  let units = cfg.initialCapital / buy;
  if (cfg.fractional === false) units = Math.floor(units + 1e-9);
  let cash = cfg.initialCapital;
  const buyCost = units * buy + units * buy * cPct + (units > 0 ? cFix : 0);
  for (let k = 0; k < b - s; k++) equity[k] = cash;           // before the entry bar: all cash
  cash -= buyCost;
  for (let k = b - s; k < len; k++) equity[k] = cash + units * c[s + k];
  const sell = c[e] * (1 - slip);
  const sellCommission = units * sell * cPct + (units > 0 ? cFix : 0);
  equity[len - 1] = cash + units * sell - sellCommission;
  const pnl = equity[len - 1] - cfg.initialCapital;
  const trades = units > 0 ? [{
    id: 1, side: 1, entryIndex: b, entryTime: t[b], entryPrice: buy, exitIndex: e, exitTime: t[e], exitPrice: sell,
    units, pnl, pnlPct: pnl / (units * buy), costs: units * (buy * cPct + sell * cPct) + 2 * cFix + units * (ref + c[e]) * slip,
    barsHeld: e - b + 1, mae: 0, mfe: 0, exitReason: 'end', equityAtEntry: cfg.initialCapital,
  }] : [];
  return { equity, trades, tradedNotional: units * (buy + sell), metrics: null };
}
