// Backtest engine (CONTRACT.md sections 3, 13, 14): runBacktest(bars, target, config) -> Result.
//
// One pass over the traded range with plain numbers and typed arrays (1,000,000 bars in well under 300 ms).
//
// Timeline of bar j (all orders come from the target of bar j-1, never from bar j itself):
//   fillAt 'nextOpen' :  OPEN  -> market order for a target change of bar j-1 fills at o[j]
//                        ORDER -> a pending limit / stop entry order (section 13) that the open already touches fills
//                        INTRA -> stops / take-profit of a position entered on an EARLIER bar (o/h/l of bar j),
//                                 then a pending limit / stop order touched inside the bar
//                        CLOSE -> funding events inside the bar, borrow cost, MAE/MFE + trailing reference updated with
//                                 h/l of bar j, funding event at the bar's end, equity marked
//   fillAt 'nextClose':  ORDER / INTRA as above (limit / stop orders always work inside bars j .. j-1+tif)
//                        CLOSE -> funding inside the bar, borrow, MAE/MFE update, then the MARKET order of bar j-1 fills
//                                 at c[j], funding event at the bar's end, equity marked
//
// Accounting choices (documented because a tester will ask):
// - A trade's pnl is its net cash flow: sum of -(units bought x price) + (units sold x price) - commissions - borrow
//   - funding, with slippage already inside the fill prices. `costs` = commissions + borrow + slippage + funding (the
//   money lost to frictions), so pnl + costs = the same trade at unslipped prices with zero costs.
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
//
// Entry orders (section 13): when target[i] changes and limit[i] or stop[i] is a price, the order is placed for bars
// i+1 .. i+tif. Its side is the direction the position must move. Fills: buy limit min(open, limit) if low <= limit,
// sell limit max(open, limit) if high >= limit, buy stop max(open, stop) if high >= stop, sell stop min(open, stop)
// if low <= stop. Limit fills pay no slippage, stop fills do. With both prices the one touched first fills: a level
// the OPEN already crosses fills first (the stop if the open crosses both), inside the bar the stop fills first.
// Units are sized at the fill price with the equity of the previous close. An order that is still unfilled after its
// last bar is cancelled and the position stays as it was; the target is retried only when it changes again. A newer
// target change replaces a pending order. A protective stop / take-profit exit cancels a pending order (conservative:
// inside one bar we cannot tell which came first).
//
// Funding (section 14): bars.funding = { t, rate }. An event at time te is charged on the position held at te:
// events strictly inside bar j (t[j] < te < t[j+1]) on the position held during the bar (before a nextClose fill),
// an event exactly at t[j+1] on the position held at bar j's close (after a nextClose fill). Amount = units x
// multiplier x close of bar j x rate, cash -= amount (longs pay positive rates, shorts receive them).
//
// Contracts (section 14): sizing.mode 'contracts' trades `value` whole contracts per unit of target; every notional
// (P&L, commission, exposure, leverage cap) is units x price x bars.contract.multiplier (default 1).

import { barDurationMs, computeMetrics, monthlyReturns, periodsPerYear } from './metrics.js';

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

export const SIZING_MODES = ['percentEquity', 'fixedCash', 'fixedUnits', 'volTarget', 'contracts'];

const VOL_LOOKBACK = 20;

/** Merge a partial config with the defaults (nested objects merged one level deep). */
export function resolveConfig(config = {}) {
  const c = { ...DEFAULT_CONFIG, ...config };
  c.range = { ...DEFAULT_CONFIG.range, ...(config.range || {}) };
  c.sizing = { ...DEFAULT_CONFIG.sizing, ...(config.sizing || {}) };
  c.stops = { ...DEFAULT_CONFIG.stops, ...(config.stops || {}) };
  if (c.fillAt !== 'nextOpen' && c.fillAt !== 'nextClose') throw new Error(`Unknown fillAt "${c.fillAt}" (use nextOpen or nextClose)`);
  if (!SIZING_MODES.includes(c.sizing.mode)) throw new Error(`Unknown sizing mode "${c.sizing.mode}"`);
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

const isArrayLike = (a) => a != null && typeof a === 'object' && typeof a.length === 'number';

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

/** Order prices per bar: Float64Array with NaN = market (null/undefined/non-positive/non-finite become NaN). */
function normalizePrices(a, n, name) {
  if (a == null) return null;
  if (!isArrayLike(a) || a.length !== n) throw new Error(`Strategy returned ${isArrayLike(a) ? a.length : 'no'} ${name} prices for ${n} bars`);
  const out = new Float64Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    const x = a[i];
    if (typeof x === 'number' && x > 0 && x < Infinity) { out[i] = x; any = true; } else out[i] = NaN;
  }
  return any ? out : null;
}

/** Time in force: a number (bars) or one per bar; anything below 1 or not a number becomes 1. */
function normalizeTif(tif, n) {
  const one = (x) => (typeof x === 'number' && x >= 1 ? Math.floor(Math.min(x, 1e9)) : 1);
  if (tif == null) return 1;
  if (isArrayLike(tif)) {
    if (tif.length !== n) throw new Error(`Strategy returned ${tif.length} tif values for ${n} bars`);
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = one(tif[i]);
    return out;
  }
  return one(tif);
}

/**
 * A strategy's output as engine inputs: a bare target array, or `{ target, limit?, stop?, tif? }` (section 13).
 * @returns {{target:Float64Array, limit:Float64Array|null, stop:Float64Array|null, tif:number|Float64Array}}
 */
export function normalizeSignal(out, n, allowShort = true) {
  if (out != null && typeof out === 'object' && !isArrayLike(out) && 'target' in out) {
    return {
      target: normalizeTarget(out.target, n, allowShort),
      limit: normalizePrices(out.limit, n, 'limit'),
      stop: normalizePrices(out.stop, n, 'stop'),
      tif: normalizeTif(out.tif, n),
    };
  }
  return { target: normalizeTarget(out, n, allowShort), limit: null, stop: null, tif: 1 };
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

/** Contract multiplier used for P&L: bars.contract.multiplier in 'contracts' mode, else 1. */
export function contractMultiplier(bars, cfg) {
  if (!cfg || !cfg.sizing || cfg.sizing.mode !== 'contracts') return 1;
  const m = bars && bars.contract && bars.contract.multiplier;
  return typeof m === 'number' && m > 0 ? m : 1;
}

/**
 * Run a backtest.
 * @param {object} bars    Bars (CONTRACT section 1), optionally with `funding: {t, rate}` and `contract: {multiplier}`
 * @param {ArrayLike<number|null|undefined|boolean>|{target:ArrayLike<number>, limit?:ArrayLike<number>, stop?:ArrayLike<number>, tif?:number|ArrayLike<number>}} target
 *        target exposure per bar (section 2), or an entry-order object (section 13)
 * @param {object} [config]  section 3 config; missing keys take the defaults
 * @param {{benchmark?:boolean}} [opts]  benchmark:false skips the buy & hold run (used by the optimizer)
 * @returns {object} Result (section 3)
 */
export function runBacktest(bars, target, config = {}, opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const cfg = resolveConfig(config);
  const { t, o, h, l, c } = bars;
  const n = c.length;
  const signal = normalizeSignal(target, n, cfg.allowShort);
  const tgt = signal.target, limA = signal.limit, stpA = signal.stop, tifA = signal.tif;
  const hasOrders = limA !== null || stpA !== null;
  const { startIndex: s, endIndex: e } = resolveRange(t, cfg.range);
  const ppy = periodsPerYear(bars);
  const warnings = [];

  const nextOpen = cfg.fillAt === 'nextOpen';
  const slip = cfg.slippagePct || 0, cPct = cfg.commissionPct || 0, cFix = cfg.commissionPerTrade || 0;
  const lev = cfg.leverage > 0 ? cfg.leverage : 1;
  const mode = cfg.sizing.mode, sizeVal = cfg.sizing.value;
  const frac = cfg.fractional !== false && mode !== 'contracts';
  const mult = contractMultiplier(bars, cfg);
  const slPct = cfg.stops.stopLossPct > 0 ? cfg.stops.stopLossPct : 0;
  const tpPct = cfg.stops.takeProfitPct > 0 ? cfg.stops.takeProfitPct : 0;
  const trPct = cfg.stops.trailingPct > 0 ? cfg.stops.trailingPct : 0;
  const anyStop = slPct > 0 || tpPct > 0 || trPct > 0;
  const borrowPerBar = (cfg.borrowPctAnnual || 0) / ppy;
  const vol = mode === 'volTarget' ? rollingVol(c, ppy) : null;

  // funding events (section 14)
  const fund = bars.funding && bars.funding.t && bars.funding.rate && bars.funding.t.length ? bars.funding : null;
  const fT = fund ? fund.t : null, fR = fund ? fund.rate : null, nf = fund ? fT.length : 0;
  const barMs = fund ? barDurationMs(bars) : 0;
  let fp = 0;
  if (fund) while (fp < nf && fT[fp] <= t[s]) fp++;

  const len = e - s + 1;
  const equity = new Float64Array(len), exposure = new Float64Array(len);

  // ---- state
  let cash = cfg.initialCapital, units = 0, avg = 0;
  let applied = 0;            // last target value acted upon (re-size only when the target changes)
  let lastEquity = cfg.initialCapital;
  let tradedNotional = 0, totalCosts = 0, fundingPaid = 0, ruined = false, volWarned = false, capWarned = false;
  const trades = [];
  /** open trade bookkeeping (null when flat) */
  let tr = null;
  /** pending limit / stop entry order (null when none) */
  let pend = null;

  /** Execute one fill of `du` units at reference price `ref` with slippage `sl`. */
  function fill(du, ref, sl) {
    const price = ref * (du > 0 ? 1 + sl : 1 - sl);
    const notional = Math.abs(du) * price * mult;
    const commission = notional * cPct + cFix;
    const slipCost = Math.abs(du) * ref * sl * mult;
    cash -= du * price * mult + commission;
    tradedNotional += notional;
    totalCosts += commission + slipCost;
    tr.flow -= du * price * mult + commission;
    tr.costs += commission + slipCost;
    return price;
  }

  function openTrade(j, du, ref, sl, kind) {
    tr = { side: du > 0 ? 1 : -1, entryIndex: j, equityAtEntry: cash + units * ref * mult, flow: 0, costs: 0, peakUnits: 0, peakBasis: 0,
      exitUnits: 0, exitValue: 0, hi: ref, lo: ref, barsHeld: 0, entryOrder: kind };
    const price = fill(du, ref, sl);
    units = du; avg = price;
    tr.peakUnits = Math.abs(units); tr.peakBasis = Math.abs(units) * avg * mult;
  }

  /** Reduce the open position by `du` (opposite sign to units, |du| <= |units|). Closes the trade if it reaches 0. */
  function reduce(j, du, ref, reason, sl) {
    const price = fill(du, ref, sl);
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
      equityAtEntry: tr.equityAtEntry, entryOrder: tr.entryOrder,
    });
    tr = null; avg = 0;
  }

  /** Move the position to `newUnits` at reference price `ref` (slippage `sl`, entry order kind `kind`). */
  function rebalance(j, newUnits, ref, reason, sl = slip, kind = 'market') {
    if (newUnits === units) return;
    if (units !== 0 && (newUnits === 0 || (newUnits > 0) !== (units > 0))) {
      reduce(j, -units, ref, reason, sl);                   // exit (or first half of a flip)
      if (newUnits !== 0) openTrade(j, newUnits, ref, sl, kind); // second half of a flip
    } else if (units === 0) {
      openTrade(j, newUnits, ref, sl, kind);
    } else if (Math.abs(newUnits) < Math.abs(units)) {
      reduce(j, newUnits - units, ref, reason, sl);         // partial exit, same side
    } else {
      const du = newUnits - units;                          // add on the same side: new average entry
      const price = fill(du, ref, sl);
      avg = (avg * Math.abs(units) + price * Math.abs(du)) / Math.abs(newUnits);
      units = newUnits;
      tr.peakUnits = Math.max(tr.peakUnits, Math.abs(units));
      tr.peakBasis = Math.max(tr.peakBasis, Math.abs(units) * avg * mult);
    }
  }

  /**
   * Units for target x at reference price `ref` (slippage `sl`), given the equity known when the order is placed.
   * NaN = volTarget cannot size yet (realized vol unknown or zero): stay flat and retry on the next bar.
   */
  function unitsFor(x, ref, eq, sigIdx, sl = slip) {
    if (x === 0 || !(eq > 0)) return 0;
    const price = ref * (x > 0 ? 1 + sl : 1 - sl);
    let u;
    if (mode === 'percentEquity') u = (x * sizeVal * eq) / (price * mult);
    else if (mode === 'fixedCash') u = (x * sizeVal) / (price * mult);
    else if (mode === 'fixedUnits' || mode === 'contracts') u = x * sizeVal;
    else {
      const v = vol[sigIdx];
      if (!(v > 0)) {
        if (!volWarned) { warnings.push(`volTarget: realized volatility unknown (fewer than ${VOL_LOOKBACK} returns) or zero at bar ${sigIdx}; stayed flat until it is known.`); volWarned = true; }
        return NaN;
      }
      u = (x * (sizeVal / v) * eq) / (price * mult);
    }
    const cap = (lev * eq) / (price * mult);                 // gross exposure never above leverage x equity
    if (u > cap) u = cap; else if (u < -cap) u = -cap;
    if (!frac) {
      const w = Math.trunc(u + (u > 0 ? 1e-9 : -1e-9));      // whole units, rounded toward zero (tolerate fp dust)
      if (mode === 'contracts' && w !== Math.trunc(x * sizeVal) && !capWarned) {
        capWarned = true;
        warnings.push(`contracts: ${Math.abs(x * sizeVal)} contract(s) need more than ${lev}x equity at bar ${sigIdx}; the size was capped to ${Math.abs(w)} by the leverage limit.`);
      }
      u = w;
    }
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
      if (oj <= stopLevel) { reduce(j, -units, oj, stopReason, slip); return true; }        // gapped through the stop
      if (oj >= tp) { reduce(j, -units, oj, 'takeProfit', slip); return true; }            // gapped through the target
      if (l[j] <= stopLevel) { reduce(j, -units, stopLevel, stopReason, slip); return true; } // stop first if both inside
      if (h[j] >= tp) { reduce(j, -units, tp, 'takeProfit', slip); return true; }
    } else {
      if (slPct) stopLevel = avg * (1 + slPct);
      if (trPct) { const tl = tr.lo * (1 + trPct); if (!(tl >= stopLevel)) { stopLevel = tl; stopReason = 'trailing'; } }
      if (tpPct) tp = avg * (1 - tpPct);
      if (oj >= stopLevel) { reduce(j, -units, oj, stopReason, slip); return true; }
      if (oj <= tp) { reduce(j, -units, oj, 'takeProfit', slip); return true; }
      if (h[j] >= stopLevel) { reduce(j, -units, stopLevel, stopReason, slip); return true; }
      if (l[j] <= tp) { reduce(j, -units, tp, 'takeProfit', slip); return true; }
    }
    return false;
  }

  /** Place the limit / stop order of target change `sig` (decided at bar i) for bars i+1 .. i+tif. */
  function placeOrder(sig, i, lv, sv) {
    const ref = lv === lv ? lv : sv;
    const u = unitsFor(sig, ref, lastEquity, i, 0);
    const dir = u === u ? Math.sign(u - units) : Math.sign(sig - (units > 0 ? 1 : units < 0 ? -1 : 0));
    const tif = typeof tifA === 'number' ? tifA : tifA[i];
    pend = dir === 0 ? null : { sig, sigIdx: i, limit: lv, stop: sv, dir, last: i + tif };
  }

  /** Try the pending order on bar j: `atOpen` = only a level the open already crossed. Returns true if it filled. */
  function tryOrder(j, atOpen) {
    const p = pend, oj = o[j], lv = p.limit, sv = p.stop;
    let kind = null, ref = 0;
    if (p.dir > 0) {
      if (sv === sv && (atOpen ? oj >= sv : h[j] >= sv)) { kind = 'stop'; ref = Math.max(oj, sv); }
      else if (lv === lv && (atOpen ? oj <= lv : l[j] <= lv)) { kind = 'limit'; ref = Math.min(oj, lv); }
    } else {
      if (sv === sv && (atOpen ? oj <= sv : l[j] <= sv)) { kind = 'stop'; ref = Math.min(oj, sv); }
      else if (lv === lv && (atOpen ? oj >= lv : h[j] >= lv)) { kind = 'limit'; ref = Math.max(oj, lv); }
    }
    if (kind === null) return false;
    const sl = kind === 'limit' ? 0 : slip;
    const u = unitsFor(p.sig, ref, lastEquity, p.sigIdx, sl);
    if (u !== u) return false;                               // volTarget without a vol: the order keeps waiting
    pend = null;
    rebalance(j, u, ref, 'signal', sl, kind);
    return true;
  }

  function chargeFunding(rate, price) {
    if (units === 0 || rate !== rate) return;
    const amt = units * mult * price * rate;
    cash -= amt; tr.flow -= amt; tr.costs += amt; totalCosts += amt; fundingPaid += amt;
  }

  // ---- main loop
  for (let j = s; j <= e; j++) {
    const k = j - s;
    const sig = j > 0 ? tgt[j - 1] : 0;
    let market = !ruined && j > 0 && sig !== applied;

    if (market && hasOrders) {
      const lv = limA !== null ? limA[j - 1] : NaN, sv = stpA !== null ? stpA[j - 1] : NaN;
      if (lv === lv || sv === sv) { applied = sig; placeOrder(sig, j - 1, lv, sv); market = false; }
      else pend = null;                                      // a market order replaces a pending one
    }

    if (nextOpen && market) {
      const u = unitsFor(sig, o[j], lastEquity, j - 1);
      if (u === u) { applied = sig; rebalance(j, u, o[j], 'signal'); }
      else rebalance(j, 0, o[j], 'signal');                 // volTarget without a vol: flat, retry next bar
    }

    if (pend !== null && !ruined) tryOrder(j, true);

    if (anyStop && units !== 0 && j > tr.entryIndex && checkStops(j)) pend = null;

    if (pend !== null && !ruined) {
      tryOrder(j, false);
      if (pend !== null && j >= pend.last) pend = null;    // unfilled after its last bar: cancelled
    }

    const cj = c[j];
    let tNext = 0;
    if (fund) {
      tNext = j + 1 < n ? t[j + 1] : t[j] + barMs;
      while (fp < nf && fT[fp] < tNext) { chargeFunding(fR[fp], cj); fp++; }
    }
    if (units !== 0) {
      // position held through this bar's close (nextOpen) / through the bar up to the close fill (nextClose)
      if (h[j] > tr.hi) tr.hi = h[j];
      if (l[j] < tr.lo) tr.lo = l[j];
      tr.barsHeld++;
      if (units < 0 && borrowPerBar > 0) {
        const b = -units * cj * borrowPerBar * mult;
        cash -= b; tr.flow -= b; tr.costs += b; totalCosts += b;
      }
    }
    // a nextClose entry at this close must not see this bar's high/low: the trade is opened after the update above

    if (!nextOpen && market) {
      const eqNow = cash + units * cj * mult;
      if (j < e) {
        const u = unitsFor(sig, cj, eqNow, j - 1);
        if (u === u) { applied = sig; rebalance(j, u, cj, 'signal'); }
        else rebalance(j, 0, cj, 'signal');                 // volTarget without a vol: flat, retry next bar
      } else {
        applied = sig;
        if (units !== 0 && (sig === 0 || (sig > 0) !== (units > 0))) rebalance(j, 0, cj, 'signal'); // last bar: exits only
      }
    }

    if (fund && j < e) while (fp < nf && fT[fp] === tNext) { chargeFunding(fR[fp], cj); fp++; }

    let eq = cash + units * cj * mult;
    exposure[k] = eq > 0 ? (units * cj * mult) / eq : 0;
    if (units !== 0 && !ruined && eq <= 0) {
      warnings.push(`Equity fell to zero or below at bar ${j} (${new Date(t[j]).toISOString()}); the position was closed and trading stopped.`);
      rebalance(j, 0, cj, 'stop');
      ruined = true; pend = null;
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
  metrics.fundingPaid = fundingPaid;
  if (benchmark) {
    benchmark.metrics = computeMetrics(benchmark.equity, benchmark.trades, bars, s, cfg, { tradedNotional: benchmark.tradedNotional });
    benchmark.metrics.fundingPaid = benchmark.fundingPaid;
  }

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
 * so when the range starts at bar 0 the benchmark enters on bar 1 too and holds cash on bar 0. Perpetual funding is
 * charged on the held position with the same timing rule as the strategy (section 14). The benchmark holds the
 * underlying price (no contract multiplier).
 */
function runBenchmark(bars, s, e, cfg) {
  const { o, c, t } = bars;
  const n = c.length;
  const slip = cfg.slippagePct || 0, cPct = cfg.commissionPct || 0, cFix = cfg.commissionPerTrade || 0;
  const len = e - s + 1, equity = new Float64Array(len);
  const b = s === 0 ? 1 : s;                                  // entry bar
  if (b > e) { equity.fill(cfg.initialCapital); return { equity, trades: [], tradedNotional: 0, fundingPaid: 0, metrics: null }; }
  const nextOpen = cfg.fillAt === 'nextOpen';
  const ref = nextOpen ? o[b] : c[b];
  const buy = ref * (1 + slip);
  let units = cfg.initialCapital / buy;
  if (cfg.fractional === false) units = Math.floor(units + 1e-9);
  let cash = cfg.initialCapital;
  const buyCost = units * buy + units * buy * cPct + (units > 0 ? cFix : 0);
  for (let k = 0; k < b - s; k++) equity[k] = cash;           // before the entry bar: all cash
  cash -= buyCost;
  // funding: events after the entry fill (after t[b] for nextOpen, from t[b+1] for nextClose) and before the last close
  const fund = units > 0 && bars.funding && bars.funding.t && bars.funding.t.length ? bars.funding : null;
  const barMs = fund ? barDurationMs(bars) : 0;
  let fp = 0, fundingPaid = 0;
  if (fund) {
    const fT = fund.t, nf = fT.length;
    while (fp < nf && (nextOpen ? fT[fp] <= t[b] : fT[fp] < (b + 1 < n ? t[b + 1] : t[b] + barMs))) fp++;
  }
  for (let k = b - s; k < len; k++) {
    const j = s + k;
    if (fund) {
      const fT = fund.t, nf = fT.length;
      const tNext = j + 1 < n ? t[j + 1] : t[j] + barMs;
      while (fp < nf && (fT[fp] < tNext || (j < e && fT[fp] === tNext))) {
        const r = fund.rate[fp++];
        if (r === r) { const amt = units * c[j] * r; cash -= amt; fundingPaid += amt; }
      }
    }
    equity[k] = cash + units * c[j];
  }
  const sell = c[e] * (1 - slip);
  const sellCommission = units * sell * cPct + (units > 0 ? cFix : 0);
  equity[len - 1] = cash + units * sell - sellCommission;
  const pnl = equity[len - 1] - cfg.initialCapital;
  const trades = units > 0 ? [{
    id: 1, side: 1, entryIndex: b, entryTime: t[b], entryPrice: buy, exitIndex: e, exitTime: t[e], exitPrice: sell,
    units, pnl, pnlPct: pnl / (units * buy), costs: units * (buy * cPct + sell * cPct) + 2 * cFix + units * (ref + c[e]) * slip + fundingPaid,
    barsHeld: e - b + 1, mae: 0, mfe: 0, exitReason: 'end', equityAtEntry: cfg.initialCapital, entryOrder: 'market',
  }] : [];
  return { equity, trades, tradedNotional: units * (buy + sell), fundingPaid, metrics: null };
}
