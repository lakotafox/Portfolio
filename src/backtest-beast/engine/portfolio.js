// Portfolio engine (CONTRACT.md section 12): runPortfolio(panel, weights, config) -> PortfolioResult.
//
// Panel = { symbols, t, o,h,l,c,v: Float64Array[] (NaN where a symbol has no bar), alive: Uint8Array[], member: Uint8Array[]|null, meta, warnings }.
// weights[k][i] = signed fraction of equity wanted in symbol k, decided at bar i's close (NaN = keep the previous one).
//
// Timeline of bar j (orders come from the weights of bar j-1, never bar j):
//   1. if j is a REBALANCE bar (config.rebalance: 'bar' | 'weekly' | 'monthly' | N bars; the first tradable bar of the
//      range always is one), the decided weights of bar j-1 become the new targets: non-members (member = 0) -> 0
//      (with a warning if the strategy set one), shorts -> 0 when allowShort is false, then the whole vector is scaled
//      down so gross sum |w| <= leverage. Every symbol gets an order to move to its target weight.
//   2. nextOpen: orders fill at o[k][j] for every symbol ALIVE at bar j; an order for a symbol without a real bar waits
//      (it fills at the next bar where the symbol is alive, still at the latest target). nextClose: at c[k][j].
//      Units = w x equity / fill price, the equity being the previous close's (nextOpen) or this close's before
//      trading (nextClose). An order whose weight change |w - current weight| is smaller than `band` is skipped,
//      except a full exit (w = 0), which always trades.
//   3. close: last real close per symbol updated, borrow charged on shorts (per-symbol rate), equity = cash + sum of
//      units x last real close (a symbol without a bar is marked on its last real close).
//   4. delisting: a held symbol whose bars end before the range does (its last alive bar) is closed at that bar's
//      close x (1 + config.delistReturn) with no commission or slippage, exit reason 'delisted', with a warning.
//   5. the last bar of the range closes everything at the last real closes (slippage + commission, reason 'end').
//
// Costs per symbol: config.symbolCosts = { SYM: { commissionPct?, commissionPerTrade?, slippagePct?, borrowPctAnnual? } }
// overrides the config's costs for that symbol. Stops are not supported in portfolios (config.stops is ignored).
// Trades are round trips per symbol, with the section 3 fields plus `symbol`; their pnl includes their costs.
// The invariant: sum over symbols of contrib.pnl = final equity - initial capital (tested on random panels).

import { resolveConfig, resolveRange, runBacktest } from './backtest.js';
import { computeMetrics, monthlyReturns, periodsPerYear } from './metrics.js';

const DAY = 86400000;
const MAX_WEIGHT_SAMPLES = 500;

/** True when `x` looks like a Panel (section 12) rather than Bars. */
export function isPanel(x) {
  return !!x && Array.isArray(x.symbols) && Array.isArray(x.c);
}

/**
 * A Bars-like object for metrics (t, interval, assetClass). The interval comes from panel.interval or the first
 * meta entry (else metrics fall back to the median bar spacing); the calendar is fx (260 weekdays, 24 h) when every
 * member is fx, 24/7 when every member is crypto/fx or when the timeline has weekend bars, else 252 trading days.
 */
export function panelBarsInfo(panel) {
  const meta = Array.isArray(panel.meta) ? panel.meta : [];
  const interval = panel.interval || (meta[0] && meta[0].interval) || '';
  let assetClass = panel.assetClass;
  if (!assetClass) {
    if (meta.length && meta.every((m) => m && m.assetClass === 'fx')) assetClass = 'fx'; // 24 h on weekdays (260 days)
    else if (meta.length && meta.every((m) => m && (m.assetClass === 'crypto' || m.assetClass === 'fx'))) assetClass = 'crypto';
    else {
      const t = panel.t, n = t.length;
      let wk = 0;
      for (let i = 0; i < n; i++) { const d = new Date(t[i]).getUTCDay(); if (d === 0 || d === 6) wk++; }
      assetClass = n && wk / n > 0.1 ? 'crypto' : 'equity';
    }
  }
  return { symbol: 'PORTFOLIO', source: 'panel', interval, assetClass, t: panel.t };
}

/** Clean strategy weights: one Float64Array per symbol, NaN/null/undefined keep the previous value (starting at 0). */
export function normalizeWeights(weights, nSym, n, allowShort = true) {
  if (!Array.isArray(weights) && !(weights && typeof weights.length === 'number')) throw new Error('A portfolio strategy must return an array of weight series (one per symbol)');
  if (weights.length !== nSym) throw new Error(`Portfolio strategy returned ${weights.length} weight series for ${nSym} symbols`);
  const out = new Array(nSym);
  for (let k = 0; k < nSym; k++) {
    const w = weights[k];
    if (!w || w.length !== n) throw new Error(`Weights for symbol #${k} have ${w ? w.length : 'no'} values for ${n} bars`);
    const a = new Float64Array(n);
    let prev = 0;
    for (let i = 0; i < n; i++) {
      let x = w[i];
      if (x === true) x = 1; else if (x === false) x = 0;
      if (x == null || typeof x !== 'number' || x !== x) x = prev;
      else if (!allowShort && x < 0) x = 0;
      a[i] = x; prev = x;
    }
    out[k] = a;
  }
  return out;
}

const weekKey = (ms) => Math.floor((Math.floor(ms / DAY) - 4) / 7);   // weeks start on Monday (1970-01-05 was one)
const monthKey = (ms) => { const d = new Date(ms); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };

/** Validate a rebalance schedule: 'bar' | 'weekly' | 'monthly' | positive integer bars. */
export function checkRebalance(r) {
  if (r == null) return 'bar';
  if (r === 'bar' || r === 'weekly' || r === 'monthly') return r;
  if (typeof r === 'number' && r >= 1 && Number.isFinite(r)) return Math.floor(r);
  if (typeof r === 'string' && /^\d+$/.test(r) && +r >= 1) return +r;
  throw new Error(`Unknown rebalance "${r}" (use 'bar', 'weekly', 'monthly' or a number of bars)`);
}

/**
 * Run a portfolio backtest.
 * @param {object} panel   Panel (section 12)
 * @param {ArrayLike<number>[]} weights  one weight series per symbol
 * @param {object} [config]  section 3 config plus { rebalance, band, delistReturn, benchmarkSymbol, symbolCosts }
 * @param {{benchmark?:boolean}} [opts]
 * @returns {object} PortfolioResult: Result fields + weights, contrib, turnover, grossExposure, netExposure
 */
export function runPortfolio(panel, weights, config = {}, opts = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (!isPanel(panel)) throw new Error('runPortfolio needs a Panel { symbols, t, o, h, l, c, ... }');
  const cfg = resolveConfig(config);
  cfg.rebalance = checkRebalance(config.rebalance);
  cfg.band = config.band > 0 ? +config.band : 0;
  cfg.delistReturn = typeof config.delistReturn === 'number' && config.delistReturn === config.delistReturn ? config.delistReturn : 0;
  cfg.benchmarkSymbol = config.benchmarkSymbol || null;
  const symbols = panel.symbols, S = symbols.length, t = panel.t, n = t.length;
  if (!S) throw new Error('The panel has no symbols');
  const { o, h, l, c } = panel;
  const W = normalizeWeights(weights, S, n, cfg.allowShort);
  const { startIndex: s, endIndex: e } = resolveRange(t, cfg.range);
  const info = panelBarsInfo(panel);
  const ppy = periodsPerYear(info);
  const warnings = [];
  if (cfg.stops && (cfg.stops.stopLossPct > 0 || cfg.stops.takeProfitPct > 0 || cfg.stops.trailingPct > 0)) {
    warnings.push('Stops are not supported in portfolio backtests and were ignored.');
  }

  const nextOpen = cfg.fillAt === 'nextOpen';
  const lev = cfg.leverage > 0 ? cfg.leverage : 1;
  const frac = cfg.fractional !== false;
  const band = cfg.band, dr = cfg.delistReturn, reb = cfg.rebalance;
  const E0 = cfg.initialCapital;

  // alive / member masks
  const alive = new Array(S), member = panel.member || null;
  for (let k = 0; k < S; k++) {
    const a = panel.alive && panel.alive[k];
    if (a && a.length === n) alive[k] = a;
    else { const m = new Uint8Array(n); const ck = c[k]; for (let i = 0; i < n; i++) m[i] = ck[i] === ck[i] ? 1 : 0; alive[k] = m; }
  }
  const lastAlive = new Int32Array(S).fill(-1);
  for (let k = 0; k < S; k++) { const a = alive[k]; for (let i = n - 1; i >= 0; i--) if (a[i]) { lastAlive[k] = i; break; } }

  // per-symbol costs
  const sc = cfg.symbolCosts || {};
  const cost = symbols.map((sym) => {
    const x = sc[sym] || {};
    const pick = (key) => (typeof x[key] === 'number' ? x[key] : cfg[key] || 0);
    return { cPct: pick('commissionPct'), cFix: pick('commissionPerTrade'), slip: pick('slippagePct'), borrow: pick('borrowPctAnnual') / ppy };
  });

  const len = e - s + 1;
  const equity = new Float64Array(len), grossExposure = new Float64Array(len), netExposure = new Float64Array(len), turnover = new Float64Array(len);

  // ---- state
  let cash = E0, lastEquity = E0, ruined = false, tradedNotional = 0, totalCosts = 0, barTraded = 0;
  const units = new Float64Array(S), avg = new Float64Array(S), lc = new Float64Array(S).fill(NaN);
  const want = new Float64Array(S), pend = new Uint8Array(S);
  const trs = new Array(S).fill(null);
  const pnlBy = new Float64Array(S), costsBy = new Float64Array(S), tradesBy = new Int32Array(S), wSum = new Float64Array(S);
  const trades = [];
  let maskedCount = 0, maskedFirst = null, scaledCount = 0;

  // last real close known before the range (positions start flat, but a band / weight needs a price only once held)
  for (let k = 0; k < S; k++) { const ck = c[k]; for (let i = s - 1; i >= 0; i--) if (alive[k][i] && ck[i] === ck[i]) { lc[k] = ck[i]; break; } }

  /** One fill of `du` units of symbol k at reference `ref` with slippage `sl`; `free` = no commission (delisting). */
  function fill(k, du, ref, sl, free) {
    const cs = cost[k];
    const price = ref * (du > 0 ? 1 + sl : 1 - sl);
    const notional = Math.abs(du) * price;
    const commission = free ? 0 : notional * cs.cPct + cs.cFix;
    const slipCost = Math.abs(du) * ref * sl;
    const flow = du * price + commission;
    cash -= flow; pnlBy[k] -= flow;
    tradedNotional += notional; barTraded += notional;
    totalCosts += commission + slipCost; costsBy[k] += commission + slipCost;
    const tr = trs[k];
    tr.flow -= flow; tr.costs += commission + slipCost;
    return price;
  }

  function openTrade(k, j, du, ref, sl, free) {
    trs[k] = { side: du > 0 ? 1 : -1, entryIndex: j, equityAtEntry: lastEquity, flow: 0, costs: 0, peakUnits: 0, peakBasis: 0,
      exitUnits: 0, exitValue: 0, hi: ref, lo: ref, barsHeld: 0 };
    const price = fill(k, du, ref, sl, free);
    units[k] = du; avg[k] = price;
    trs[k].peakUnits = Math.abs(du); trs[k].peakBasis = Math.abs(du) * price;
  }

  function closeTrade(k, j, reason) {
    const tr = trs[k], side = tr.side, a = avg[k];
    const mfe = side > 0 ? tr.hi / a - 1 : 1 - tr.lo / a;
    const mae = side > 0 ? tr.lo / a - 1 : 1 - tr.hi / a;
    trades.push({
      id: trades.length + 1, symbol: symbols[k], symbolIndex: k, side,
      entryIndex: tr.entryIndex, entryTime: t[tr.entryIndex], entryPrice: a,
      exitIndex: j, exitTime: t[j], exitPrice: tr.exitValue / tr.exitUnits,
      units: tr.peakUnits, pnl: tr.flow, pnlPct: tr.peakBasis > 0 ? tr.flow / tr.peakBasis : 0,
      costs: tr.costs, barsHeld: tr.barsHeld,
      mae: Math.min(0, mae), mfe: Math.max(0, mfe), exitReason: reason,
      equityAtEntry: tr.equityAtEntry, entryOrder: 'market',
    });
    tradesBy[k]++;
    trs[k] = null; avg[k] = 0;
  }

  function reduce(k, j, du, ref, reason, sl, free) {
    const tr = trs[k];
    const price = fill(k, du, ref, sl, free);
    tr.exitUnits += Math.abs(du); tr.exitValue += Math.abs(du) * price;
    if (ref < tr.lo) tr.lo = ref; if (ref > tr.hi) tr.hi = ref;
    units[k] += du;
    if (Math.abs(units[k]) < 1e-12 * Math.max(1, tr.peakUnits)) { units[k] = 0; closeTrade(k, j, reason); }
  }

  /** Move symbol k to `nu` units at reference price `ref`. */
  function trade(k, j, nu, ref, reason, sl = cost[k].slip, free = false) {
    const u = units[k];
    if (nu === u) return;
    if (u !== 0 && (nu === 0 || (nu > 0) !== (u > 0))) {
      reduce(k, j, -u, ref, reason, sl, free);
      if (nu !== 0) openTrade(k, j, nu, ref, sl, free);
    } else if (u === 0) openTrade(k, j, nu, ref, sl, free);
    else if (Math.abs(nu) < Math.abs(u)) reduce(k, j, nu - u, ref, reason, sl, free);
    else {
      const du = nu - u, price = fill(k, du, ref, sl, free), tr = trs[k];
      avg[k] = (avg[k] * Math.abs(u) + price * Math.abs(du)) / Math.abs(nu);
      units[k] = nu;
      if (Math.abs(nu) > tr.peakUnits) tr.peakUnits = Math.abs(nu);
      if (Math.abs(nu) * avg[k] > tr.peakBasis) tr.peakBasis = Math.abs(nu) * avg[k];
    }
  }

  const first = Math.max(s, 1);
  function isRebalanceBar(j) {
    if (j === first) return true;
    if (reb === 'bar') return true;
    if (reb === 'weekly') return weekKey(t[j]) !== weekKey(t[j - 1]);
    if (reb === 'monthly') return monthKey(t[j]) !== monthKey(t[j - 1]);
    return (j - first) % reb === 0;
  }

  /** New targets from the weights decided at bar i. */
  function decide(i) {
    let gross = 0;
    for (let k = 0; k < S; k++) {
      let w = W[k][i];
      if (member && member[k] && !member[k][i]) {
        if (w !== 0) { maskedCount++; if (!maskedFirst) maskedFirst = `${symbols[k]} at ${new Date(t[i]).toISOString().slice(0, 10)}`; }
        w = 0;
      }
      want[k] = w; gross += Math.abs(w);
    }
    if (gross > lev * (1 + 1e-12)) {
      const f = lev / gross;
      for (let k = 0; k < S; k++) want[k] *= f;
      scaledCount++;
    }
    for (let k = 0; k < S; k++) pend[k] = 1;
  }

  /** Fill waiting orders of symbols alive at bar j, at open or close prices, sized on equity `eq`. */
  function execute(j, atOpen, eq) {
    if (!(eq > 0)) return;
    for (let k = 0; k < S; k++) {
      if (!pend[k] || !alive[k][j]) continue;
      const ref = atOpen ? o[k][j] : c[k][j];
      if (!(ref > 0)) continue;                             // no usable price: the order waits
      pend[k] = 0;
      const w = want[k], u = units[k];
      if (w === 0 && u === 0) continue;
      if (band > 0 && w !== 0 && Math.abs(w - (u * ref) / eq) < band) continue; // inside the band: skip
      const sl = cost[k].slip;
      let nu = w === 0 ? 0 : (w * eq) / (ref * (w > 0 ? 1 + sl : 1 - sl));
      if (!frac) nu = Math.trunc(nu + (nu > 0 ? 1e-9 : -1e-9));
      if (lc[k] !== lc[k]) lc[k] = ref;
      trade(k, j, nu, ref, 'signal');
    }
  }

  function markValue() {
    let v = 0;
    for (let k = 0; k < S; k++) if (units[k] !== 0) v += units[k] * lc[k];
    return v;
  }

  // actual weights (units x last close / equity at the close) sampled for charts
  const wStep = Math.max(1, Math.ceil(len / MAX_WEIGHT_SAMPLES));
  const nSamples = Math.floor((len - 1) / wStep) + 1 + ((len - 1) % wStep ? 1 : 0);
  const wTimes = new Float64Array(nSamples), wIndex = new Int32Array(nSamples);
  const wVals = symbols.map(() => new Float64Array(nSamples));
  let wm = 0;

  // ---- main loop
  for (let j = s; j <= e; j++) {
    const kk = j - s;
    barTraded = 0;
    if (!ruined && j > 0 && isRebalanceBar(j)) decide(j - 1);
    if (nextOpen && !ruined) execute(j, true, lastEquity);

    // close: marks, MAE/MFE, borrow
    for (let k = 0; k < S; k++) {
      if (alive[k][j]) { const x = c[k][j]; if (x === x) lc[k] = x; }
      const u = units[k];
      if (u === 0) continue;
      const tr = trs[k];
      if (alive[k][j]) {
        if (h[k][j] > tr.hi) tr.hi = h[k][j];
        if (l[k][j] < tr.lo) tr.lo = l[k][j];
      }
      tr.barsHeld++;
      if (u < 0 && cost[k].borrow > 0) {
        const b = -u * lc[k] * cost[k].borrow;
        cash -= b; pnlBy[k] -= b; costsBy[k] += b; totalCosts += b; tr.flow -= b; tr.costs += b;
      }
    }

    if (!nextOpen && !ruined) {
      if (j < e) execute(j, false, cash + markValue());
      else for (let k = 0; k < S; k++) pend[k] = 0;        // last bar: the end close below handles everything
    }

    // delisting: the symbol's bars end here, before the range does
    for (let k = 0; k < S; k++) {
      if (lastAlive[k] !== j || j >= e) continue;
      pend[k] = 0;
      if (units[k] === 0) continue;
      warnings.push(`${symbols[k]} has no bars after ${new Date(t[j]).toISOString().slice(0, 10)} (delisted or data ends): the position was closed at its last close${dr ? ` x (1 ${dr < 0 ? '-' : '+'} ${Math.abs(dr)})` : ''}.`);
      trade(k, j, 0, lc[k] * (1 + dr), 'delisted', 0, true);
    }

    let pos = markValue();
    let eq = cash + pos;
    if (!ruined && eq <= 0 && units.some((u) => u !== 0)) {
      warnings.push(`Equity fell to zero or below at bar ${j} (${new Date(t[j]).toISOString()}); every position was closed and trading stopped.`);
      for (let k = 0; k < S; k++) if (units[k] !== 0) trade(k, j, 0, lc[k], 'stop');
      ruined = true; pend.fill(0);
      eq = cash; pos = 0;
    }
    // gross / net exposure and weights at this close (before the end close, like the single-asset exposure)
    let gross = 0, net = 0;
    for (let k = 0; k < S; k++) {
      if (units[k] === 0) continue;
      const v = units[k] * lc[k];
      gross += Math.abs(v); net += v;
      if (eq > 0) wSum[k] += v / eq;
    }
    grossExposure[kk] = eq > 0 ? gross / eq : 0;
    netExposure[kk] = eq > 0 ? net / eq : 0;
    if (kk % wStep === 0 || kk === len - 1) {
      wTimes[wm] = t[j]; wIndex[wm] = kk;
      if (eq > 0) for (let k = 0; k < S; k++) if (units[k] !== 0) wVals[k][wm] = (units[k] * lc[k]) / eq;
      wm++;
    }
    if (j === e) {
      let closed = 0;
      for (let k = 0; k < S; k++) if (units[k] !== 0) { trade(k, j, 0, lc[k], 'end'); closed++; }
      if (closed) warnings.push(`${closed} position(s) were still open at the end of the range and were closed at their last close (${new Date(t[j]).toISOString().slice(0, 10)}).`);
      eq = cash;
    }
    equity[kk] = eq;
    turnover[kk] = eq > 0 ? barTraded / eq : 0;
    lastEquity = eq;
  }

  if (maskedCount) warnings.push(`The strategy set weights on symbols that were not index members ${maskedCount} time(s) (first: ${maskedFirst}); they were set to 0.`);
  if (scaledCount) warnings.push(`Gross weights exceeded the leverage limit (${lev}x) on ${scaledCount} rebalance(s) and were scaled down.`);

  const drawdown = new Float64Array(len);
  let peak = E0;
  for (let k = 0; k < len; k++) { if (equity[k] > peak) peak = equity[k]; drawdown[k] = equity[k] / peak - 1; }

  const weightsSample = { symbols: symbols.slice(), times: wTimes, index: wIndex, w: wVals };

  let benchmark = null;
  if (opts.benchmark !== false) benchmark = runPanelBenchmark(panel, cfg, s, e, alive, warnings);

  const metrics = computeMetrics(equity, trades, info, s, cfg, {
    benchmarkEquity: benchmark ? benchmark.equity : undefined,
    exposure: grossExposure, tradedNotional, totalCosts,
  });
  metrics.fundingPaid = 0;

  const contrib = symbols.map((sym, k) => ({
    symbol: sym, pnl: pnlBy[k], pnlPct: pnlBy[k] / E0, trades: tradesBy[k], avgWeight: wSum[k] / len, costs: costsBy[k],
  }));

  return {
    config: cfg, startIndex: s, endIndex: e, symbols: symbols.slice(),
    equity, drawdown, exposure: netExposure, trades, metrics,
    benchmark,
    monthly: monthlyReturns(equity, t, s, E0),
    weights: weightsSample, contrib, turnover, grossExposure, netExposure,
    warnings,
    ms: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
  };
}

/**
 * Benchmark: equal-weight buy & hold of the alive members, rebalanced monthly, with the same costs (or 100 % in
 * config.benchmarkSymbol, bought once). Run through runPortfolio itself so delistings and waiting orders behave the same.
 */
function runPanelBenchmark(panel, cfg, s, e, alive, warnings) {
  const S = panel.symbols.length, n = panel.t.length, member = panel.member || null;
  const w = panel.symbols.map(() => new Float64Array(n));
  let rebalance = 'monthly';
  let k0 = -1;
  if (cfg.benchmarkSymbol) {
    k0 = panel.symbols.indexOf(cfg.benchmarkSymbol);
    if (k0 < 0) warnings.push(`Benchmark symbol ${cfg.benchmarkSymbol} is not in the panel; using the equal-weight benchmark.`);
  }
  if (k0 >= 0) { w[k0].fill(1); rebalance = n + 1; }
  else {
    for (let i = 0; i < n; i++) {
      let cnt = 0;
      for (let k = 0; k < S; k++) if (alive[k][i] && (!member || !member[k] || member[k][i])) cnt++;
      if (!cnt) continue;
      for (let k = 0; k < S; k++) if (alive[k][i] && (!member || !member[k] || member[k][i])) w[k][i] = 1 / cnt;
    }
  }
  const r = runPortfolio(panel, w, { ...cfg, rebalance, band: 0, leverage: 1, allowShort: true, stops: {} }, { benchmark: false });
  return { equity: r.equity, metrics: r.metrics };
}

/**
 * Run a strategy output on Bars or a Panel with the right engine.
 * @param {object} series  Bars or Panel
 * @param {any} out        targets / order object (Bars) or weights (Panel)
 */
export function simulate(series, out, config = {}, opts = {}) {
  return isPanel(series) ? runPortfolio(series, out, config, opts) : runBacktest(series, out, config, opts);
}

/** A do-nothing signal for a series: zero targets (Bars) or zero weights (Panel). */
export function flatSignal(series) {
  const n = series.t.length;
  return isPanel(series) ? series.symbols.map(() => new Float64Array(n)) : new Float64Array(n);
}

/** Bars-like object for computeMetrics: the Bars themselves or panelBarsInfo(panel). */
export function metricsBars(series) {
  return isPanel(series) ? panelBarsInfo(series) : series;
}

/** Config with a compiled portfolio strategy's `rebalance` / `band` exports (config values win when set). */
export function strategyConfig(compiled, config = {}) {
  if (!compiled || compiled.kind !== 'portfolio') return config;
  return {
    ...config,
    rebalance: config.rebalance != null ? config.rebalance : compiled.rebalance,
    band: config.band != null ? config.band : compiled.band,
  };
}
