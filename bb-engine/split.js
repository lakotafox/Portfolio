// Job splitting for the BB worker pool (CONTRACT.md section 16): pure planning and merging, no workers here.
//
// The split jobs give the SAME answer as the single-threaded engine functions (engine/optimize.js, walkforward.js):
// every chunk runs the engine's own evaluateGrid over a slice of the grid's combinations, and the merge keeps the
// engine's ordering and tie rule (first combination with the strictly highest score among those with enough trades).
// Monte Carlo splits its runs; each chunk uses its own seed (seed + 7919 x chunk), so a split run is reproducible but
// not bit-identical to a single-threaded run with the same seed.

import { expandGrid, splitRange, objectiveValue } from '../src/backtest-beast/engine/optimize.js';
import { resolveConfig, resolveRange } from '../src/backtest-beast/engine/backtest.js';
import { deflatedSharpe, computeMetrics, drawdownStats } from '../src/backtest-beast/engine/metrics.js';

export const MC_SPLIT_MIN_RUNS = 4000;   // below this a Monte Carlo runs in one worker (exactly the browser's numbers)
export const MC_MAX_RUNS = 200_000;      // bounds memory: runs x band steps (<= 501) doubles
export const MC_SEED_STRIDE = 7919;
export const OPT_SPLIT_MIN = 8;          // fewer combinations than this: one worker

/** Split [0, n) into at most k contiguous, near-equal [start, end) ranges (no empty ones). */
export function chunkRanges(n, k) {
  const parts = Math.max(1, Math.min(n, Math.floor(k) || 1));
  const out = [];
  for (let i = 0; i < parts; i++) {
    const a = Math.floor((i * n) / parts), b = Math.floor(((i + 1) * n) / parts);
    if (b > a) out.push([a, b]);
  }
  return out;
}

/** Sample variance of the per-bar Sharpe ratios (same as engine/optimize.js, which does not export it). */
export function sharpeVariance(rows) {
  const x = rows.map((r) => r.metrics.sharpePerBar).filter(Number.isFinite);
  if (x.length < 2) return 0;
  const m = x.reduce((a, b) => a + b, 0) / x.length;
  return x.reduce((a, b) => a + (b - m) * (b - m), 0) / (x.length - 1);
}

/** Index of the engine's best row: strictly highest score among rows with trades >= minTrades, first wins. */
export function bestRowIndex(rows, minTrades = 0) {
  let best = -1, bestScore = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.metrics.trades >= minTrades && r.score > bestScore) { bestScore = r.score; best = i; }
  }
  return best;
}

/**
 * Plan an optimize job.
 * @returns {{combos:object[], split:{is:object, oos:object|null}, cfg:object, chunks:[number,number][], single:boolean}}
 */
export function planOptimize(bars, grid, config, options, workers) {
  const { objective = 'sharpe', isFraction = null } = options || {};
  objectiveValue({}, objective);
  const cfg = resolveConfig(config || {});
  const combos = expandGrid(grid);
  const split = splitRange(bars, cfg.range, isFraction);
  const single = workers <= 1 || combos.length < OPT_SPLIT_MIN;
  // ~3 chunks per worker evens out slow and fast parameter regions
  const chunks = single ? [[0, combos.length]] : chunkRanges(combos.length, workers * 3);
  return { combos, split, cfg, chunks, single };
}

/**
 * Merge optimize chunks (each { rows } in combination order, from evaluateGrid) into the engine's optimize() shape
 * minus `oos` (the caller runs the best params on the out-of-sample range).
 */
export function mergeOptimize(chunkRows, { minTrades = 0, split }) {
  const rows = [].concat(...chunkRows);
  const bi = bestRowIndex(rows, minTrades);
  const best = bi >= 0 ? rows[bi] : null;
  let dsr = null;
  if (best) {
    const m = best.metrics;
    dsr = deflatedSharpe(m.sharpePerBar, rows.length, sharpeVariance(rows), m.bars, m.skew, m.kurtosis);
  }
  return { rows, best, trials: rows.length, deflatedSharpe: dsr, isRange: split.is, oosRange: split.oos };
}

/**
 * Walk-forward window layout, identical to engine/walkforward.js.
 * @returns {{cfg:object, combos:object[], layout:{trainStart:number,trainEnd:number,testStart:number,testEnd:number}[], s:number, e:number}}
 */
export function planWalkForward(bars, grid, config, options) {
  const { trainBars, testBars, anchored = false, objective = 'sharpe' } = options || {};
  if (!(trainBars >= 2) || !(testBars >= 1)) throw new Error('walkForward needs trainBars >= 2 and testBars >= 1');
  objectiveValue({}, objective);
  const cfg = resolveConfig(config || {});
  const t = bars.t;
  const { startIndex: s, endIndex: e } = resolveRange(t, cfg.range);
  const combos = expandGrid(grid);
  const layout = [];
  for (let k = 0; ; k++) {
    const trainStart = anchored ? s : s + k * testBars;
    const trainEnd = s + trainBars - 1 + k * testBars;
    const testStart = trainEnd + 1;
    if (testStart > e) break;
    layout.push({ trainStart, trainEnd, testStart, testEnd: Math.min(testStart + testBars - 1, e) });
  }
  if (!layout.length) throw new Error(`The range has ${e - s + 1} bars: not enough for ${trainBars} train bars plus a test window`);
  return { cfg, combos, layout, s, e };
}

/** Training tasks: every window, its combinations cut into enough chunks to keep `workers` busy. */
export function walkForwardTrainTasks(layout, nCombos, workers) {
  const perWindow = Math.max(1, Math.ceil((workers * 2) / layout.length));
  const tasks = [];
  layout.forEach((w, wi) => {
    for (const [a, b] of chunkRanges(nCombos, Math.min(perWindow, nCombos))) tasks.push({ window: wi, from: a, to: b });
  });
  return tasks;
}

/**
 * Pick each window's best from its chunk answers ({ window, from, bestIndex (chunk-local, -1 none), score, metrics }).
 * Chunks are visited in combination order with a strict >, so ties go to the earliest combination like the engine.
 * @returns {({params:object, metrics:object}|null)[]} one per window
 */
export function mergeWalkForwardTraining(nWindows, answers, combos) {
  const out = new Array(nWindows).fill(null);
  const bestScore = new Array(nWindows).fill(-Infinity);
  const sorted = [...answers].sort((a, b) => a.window - b.window || a.from - b.from);
  for (const r of sorted) {
    if (r.bestIndex < 0) continue;
    if (r.score > bestScore[r.window]) {
      bestScore[r.window] = r.score;
      out[r.window] = { params: combos[r.from + r.bestIndex], metrics: r.metrics };
    }
  }
  return out;
}

/**
 * Stitch test segments into the engine's walkForward() result (same fields, same formulas).
 * @param {object} bars
 * @param {{cfg:object, layout:object[]}} plan
 * @param {({params:object, metrics:object}|null)[]} bests  per window
 * @param {{equity:Float64Array, trades:object[], metrics:object}[]} segs  per window, run in order with carried capital
 * @param {{equity:Float64Array, metrics:object}} bench  buy & hold over the whole out-of-sample span
 */
export function stitchWalkForward(bars, plan, bests, segs, bench) {
  const { cfg, layout } = plan;
  const t = bars.t;
  const windows = [], trades = [], warnings = [], isCagrs = [];
  layout.forEach((w, k) => {
    const best = bests[k], seg = segs[k];
    const trainRange = { from: t[w.trainStart], to: t[w.trainEnd] };
    const testRange = { from: t[w.testStart], to: t[w.testEnd] };
    if (best && seg.withParams) isCagrs.push(best.metrics.cagr);
    else warnings.push(`Window testing ${new Date(testRange.from).toISOString().slice(0, 10)}: no parameter set met the requirements in training; stayed in cash.`);
    for (const tr of seg.trades) trades.push({ ...tr, id: trades.length + 1 });
    windows.push({
      trainFrom: trainRange.from, trainTo: trainRange.to, testFrom: testRange.from, testTo: testRange.to,
      params: best ? best.params : null, isMetrics: best ? best.metrics : null, oosMetrics: seg.metrics,
    });
  });
  const startIndex = layout[0].testStart, endIndex = layout[layout.length - 1].testEnd;
  const equity = new Float64Array(endIndex - startIndex + 1);
  let off = 0;
  for (const s of segs) { equity.set(s.equity, off); off += s.equity.length; }
  const metrics = computeMetrics(equity, trades, bars, startIndex, cfg, { benchmarkEquity: bench.equity });
  const isMean = isCagrs.length ? isCagrs.reduce((a, b) => a + b, 0) / isCagrs.length : NaN;
  const efficiency = isMean > 0 ? metrics.cagr / isMean : null;
  return {
    windows, equity, drawdown: drawdownStats(equity, cfg.initialCapital).dd, trades, startIndex, endIndex,
    metrics, benchmark: bench, efficiency, warnings,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Monte Carlo (mirrors engine/montecarlo.js; chunks return raw finals, drawdowns and paths at the band steps)

/** mulberry32, same PRNG as engine/montecarlo.js. */
export function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Band steps 0..n thinned to at most ~500 points (same as the engine). */
export function mcSteps(n) {
  const stride = Math.max(1, Math.ceil(n / 500));
  const steps = [];
  for (let k = 0; k <= n; k += stride) steps.push(k);
  if (steps[steps.length - 1] !== n) steps.push(n);
  return steps;
}

/** A trade's return on account equity (same rule as engine/montecarlo.js tradeReturn). */
export const tradeReturn = (t) => (t.equityAtEntry > 0 && Number.isFinite(t.pnl) ? t.pnl / t.equityAtEntry : t.pnlPct);

/**
 * One chunk of Monte Carlo runs.
 * @returns {{finals:Float64Array, dds:Float64Array, path:Float64Array (runs x steps), ruined:number}}
 */
export function mcChunk(rets, { runs, method = 'bootstrap', ruinDrawdown = 0.5, seed = 12345, initialCapital = 10000 }, onProgress) {
  if (method !== 'bootstrap' && method !== 'shuffle') throw new Error(`Unknown Monte Carlo method "${method}"`);
  const n = rets.length;
  if (!n) throw new Error('Monte Carlo needs at least one trade');
  const steps = mcSteps(n), S = steps.length, R = runs;
  const path = new Float64Array(R * S), finals = new Float64Array(R), dds = new Float64Array(R);
  const rand = rng(seed);
  const perm = new Float64Array(rets);
  let ruined = 0;
  for (let r = 0; r < R; r++) {
    if (method === 'shuffle') {
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const x = perm[i]; perm[i] = perm[j]; perm[j] = x; }
    }
    let eq = initialCapital, peak = initialCapital, mdd = 0, si = 0;
    path[r * S + si++] = eq;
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
  return { finals, dds, path, ruined };
}

function pct(sorted, q) {
  const n = sorted.length;
  if (!n) return NaN;
  const pos = q * (n - 1), k = Math.floor(pos), f = pos - k;
  return k + 1 < n ? sorted[k] + f * (sorted[k + 1] - sorted[k]) : sorted[k];
}
const QS = [['p5', 0.05], ['p25', 0.25], ['p50', 0.5], ['p75', 0.75], ['p95', 0.95]];
const summarize = (sorted) => Object.fromEntries(QS.map(([k, q]) => [k, pct(sorted, q)]));

/** Plan the Monte Carlo chunks: [{ runs, seed }]. */
export function planMonteCarlo(options, workers) {
  const runs = Math.max(1, Math.floor(options.runs ?? 1000));
  if (runs > MC_MAX_RUNS) throw new Error(`Monte Carlo is limited to ${MC_MAX_RUNS.toLocaleString()} runs`);
  const seed = options.seed ?? 12345;
  if (workers <= 1 || runs < MC_SPLIT_MIN_RUNS) return { single: true, chunks: [{ runs, seed }] };
  return { single: false, chunks: chunkRanges(runs, workers).map(([a, b], c) => ({ runs: b - a, seed: (seed + MC_SEED_STRIDE * c) >>> 0 })) };
}

/** Merge chunk outputs into the engine's monteCarlo() result shape. */
export function mergeMonteCarlo(parts, nTrades) {
  const steps = mcSteps(nTrades), S = steps.length;
  const R = parts.reduce((a, p) => a + p.finals.length, 0);
  const finals = new Float64Array(R), dds = new Float64Array(R);
  let off = 0, ruined = 0;
  for (const p of parts) { finals.set(p.finals, off); dds.set(p.dds, off); off += p.finals.length; ruined += p.ruined; }
  const bands = { p5: [], p25: [], p50: [], p75: [], p95: [] };
  const col = new Float64Array(R);
  for (let k = 0; k < S; k++) {
    let r = 0;
    for (const p of parts) { const pr = p.finals.length; for (let j = 0; j < pr; j++) col[r++] = p.path[j * S + k]; }
    col.sort();
    for (const [key, q] of QS) bands[key].push(pct(col, q));
  }
  return { finalEquity: summarize(finals.sort()), maxDD: summarize(dds.sort()), bands, steps, probRuin: ruined / R, runs: R, trades: nTrades };
}

// ---------------------------------------------------------------------------------------------------------------
// Portfolio sweeps: a 'portfolio' request with options.grid runs every combination and keeps metrics only.

export function planPortfolioSweep(grid, workers, options = {}) {
  objectiveValue({}, options.objective ?? 'sharpe');
  const combos = expandGrid(grid);
  return { combos, chunks: workers <= 1 ? [[0, combos.length]] : chunkRanges(combos.length, workers * 3) };
}

export function mergePortfolioSweep(chunkRows, { minTrades = 0 } = {}) {
  const rows = [].concat(...chunkRows);
  const bi = bestRowIndex(rows, minTrades);
  return { rows, best: bi >= 0 ? rows[bi] : null, trials: rows.length };
}
