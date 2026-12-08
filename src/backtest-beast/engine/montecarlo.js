// Monte Carlo on the trade sequence (CONTRACT.md section 6).
//
// Each run rebuilds an equity path from the trades' returns ON EQUITY (pnl / equity at entry, i.e. what the trade did
// to the whole account; falls back to pnlPct for trades without equityAtEntry), compounded on the start capital.
// pnlPct (return on the trade's own cost basis) would overstate every trade when sizing is below 100 %.
//   bootstrap: draw n trades with replacement (varies final equity AND path)
//   shuffle:   random permutation of the n trades (final equity is identical in every run, only the path and the
//              drawdowns change)
// Drawdowns are measured per trade step (trade-close granularity), with the start capital as the first peak.
// A seeded PRNG keeps results reproducible (options.seed).

/** mulberry32: small, fast, good-enough PRNG for resampling. */
export function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Type-7 percentile of an ascending-sorted array. */
function pct(sorted, q) {
  const n = sorted.length;
  if (!n) return NaN;
  const pos = q * (n - 1), k = Math.floor(pos), f = pos - k;
  return k + 1 < n ? sorted[k] + f * (sorted[k + 1] - sorted[k]) : sorted[k];
}
const QS = [['p5', 0.05], ['p25', 0.25], ['p50', 0.5], ['p75', 0.75], ['p95', 0.95]];
const summarize = (sorted) => Object.fromEntries(QS.map(([k, q]) => [k, pct(sorted, q)]));

const MAX_BAND_POINTS = 500;

/** A trade's return on account equity: pnl / equity at entry (pnlPct when the trade does not carry equityAtEntry). */
export function tradeReturn(t) {
  return t.equityAtEntry > 0 && Number.isFinite(t.pnl) ? t.pnl / t.equityAtEntry : t.pnlPct;
}

/**
 * @param {{trades:{pnl?:number, equityAtEntry?:number, pnlPct:number}[], tradeReturns?:ArrayLike<number>, config?:{initialCapital?:number}}} result  a backtest Result
 *   (only trades, tradeReturns and config are read; tradeReturns, when present, replaces the trades)
 * @param {{runs?:number, method?:'bootstrap'|'shuffle', ruinDrawdown?:number, seed?:number, initialCapital?:number}} [options]
 * @param {(done:number,total:number)=>void} [onProgress]
 * @returns {{finalEquity:{p5:number,p25:number,p50:number,p75:number,p95:number}, maxDD:{p5:number,p25:number,p50:number,p75:number,p95:number},
 *   bands:{p5:number[],p25:number[],p50:number[],p75:number[],p95:number[]}, steps:number[], probRuin:number, runs:number, trades:number}}
 *   bands[k] = equity percentiles after trade steps[k] (steps are 0..n, thinned to at most 500 points);
 *   maxDD values are negative fractions, so maxDD.p5 is the bad tail; probRuin = share of runs whose max drawdown
 *   reached -ruinDrawdown or worse.
 */
export function monteCarlo(result, options = {}, onProgress) {
  const { runs = 1000, method = 'bootstrap', ruinDrawdown = 0.5, seed = 12345 } = options;
  if (method !== 'bootstrap' && method !== 'shuffle') throw new Error(`Unknown Monte Carlo method "${method}"`);
  const E0 = options.initialCapital ?? result.config?.initialCapital ?? 10000;
  // a bounded BB result (engine/result-bounds.js) carries every trade's return as tradeReturns
  const rets = result.tradeReturns && result.tradeReturns.length ? Float64Array.from(result.tradeReturns) : Float64Array.from((result.trades || []).map(tradeReturn));
  const n = rets.length;
  if (!n) throw new Error('Monte Carlo needs at least one trade');
  const R = Math.max(1, Math.floor(runs));

  // equity is recorded only at the band steps to bound memory (runs x steps)
  const stride = Math.max(1, Math.ceil(n / MAX_BAND_POINTS));
  const steps = [];
  for (let k = 0; k <= n; k += stride) steps.push(k);
  if (steps[steps.length - 1] !== n) steps.push(n);
  const S = steps.length;
  const path = new Float64Array(R * S);
  const finals = new Float64Array(R), dds = new Float64Array(R);
  const rand = rng(seed);
  const perm = new Float64Array(rets);
  let ruined = 0;

  for (let r = 0; r < R; r++) {
    if (method === 'shuffle') {
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const x = perm[i]; perm[i] = perm[j]; perm[j] = x; }
    }
    let eq = E0, peak = E0, mdd = 0, si = 0;
    path[r * S + si++] = eq; // step 0
    for (let k = 1; k <= n; k++) {
      const x = method === 'shuffle' ? perm[k - 1] : rets[Math.floor(rand() * n)];
      eq *= 1 + x;
      if (eq < 0) eq = 0;
      if (eq > peak) peak = eq;
      const d = peak > 0 ? eq / peak - 1 : -1;
      if (d < mdd) mdd = d;
      if (si < S && steps[si] === k) path[r * S + si++] = eq;
    }
    finals[r] = eq; dds[r] = mdd;
    if (mdd <= -ruinDrawdown) ruined++;
    if (onProgress && (r % 50 === 49 || r === R - 1)) onProgress(r + 1, R);
  }

  const bands = { p5: [], p25: [], p50: [], p75: [], p95: [] };
  const col = new Float64Array(R);
  for (let k = 0; k < S; k++) {
    for (let r = 0; r < R; r++) col[r] = path[r * S + k];
    col.sort();
    for (const [key, q] of QS) bands[key].push(pct(col, q));
  }
  return {
    finalEquity: summarize(finals.sort()), maxDD: summarize(dds.sort()), bands, steps,
    probRuin: ruined / R, runs: R, trades: n,
  };
}
