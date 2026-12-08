// Walk-forward analysis (CONTRACT.md section 6).
//
// The traded range is cut into consecutive windows: optimize on `trainBars`, trade the best parameters on the next
// `testBars`, slide forward by `testBars` (rolling) or keep the train start fixed (anchored). Only the test segments
// are stitched into the result, with capital carried from one segment to the next, so every bar of the curve is
// out of sample. `bars` may be a Panel for a portfolio strategy (section 12). Each combination's targets come from a fresh strategy instance (compileStrategy re-instantiates the
// code per run), so module-level state cannot leak from one combination or window into another. Each test segment starts flat and is closed at its last bar (the engine flags those 'end' exits).

import { resolveConfig, resolveRange } from './backtest.js';
import { flatSignal, isPanel, metricsBars, simulate, strategyConfig } from './portfolio.js';
import { computeMetrics, drawdownStats } from './metrics.js';
import { expandGrid, objectiveValue } from './optimize.js';
import { compileStrategy, resolveParams } from './strategy-runtime.js';

// Keep per-combination targets in memory between windows while they fit (values, 8 bytes each).
const TARGET_CACHE_VALUES = 8_000_000;

/**
 * @param {object} bars
 * @param {string|object} code   strategy code or a compiled strategy
 * @param {Record<string,{from:number,to:number,step:number}>} grid
 * @param {object} config
 * @param {{trainBars:number, testBars:number, anchored?:boolean, objective?:string, minTrades?:number, params?:object, ind?:object}} options
 * @param {(done:number,total:number)=>void} [onProgress]
 * @returns {{windows:{trainFrom:number,trainTo:number,testFrom:number,testTo:number,params:object|null,isMetrics:object|null,oosMetrics:object}[],
 *            equity:Float64Array, drawdown:Float64Array, trades:object[], startIndex:number, endIndex:number,
 *            metrics:object, benchmark:{equity:Float64Array, metrics:object}, efficiency:number|null, warnings:string[]}}
 */
export function walkForward(bars, code, grid, config = {}, options = {}, onProgress) {
  const { trainBars, testBars, anchored = false, objective = 'sharpe', minTrades = 0, params: baseParams = {}, ind } = options;
  if (!(trainBars >= 2) || !(testBars >= 1)) throw new Error('walkForward needs trainBars >= 2 and testBars >= 1');
  objectiveValue({}, objective);
  const compiled = typeof code === 'string' ? compileStrategy(code, { ind }) : code;
  const cfg = strategyConfig(compiled, resolveConfig(config));
  const t = bars.t, n = t.length;
  const width = isPanel(bars) ? bars.symbols.length : 1;
  const { startIndex: s, endIndex: e } = resolveRange(t, cfg.range);
  const combos = expandGrid(grid);

  // window layout
  const layout = [];
  for (let k = 0; ; k++) {
    const trainStart = anchored ? s : s + k * testBars;
    const trainEnd = s + trainBars - 1 + k * testBars;
    const testStart = trainEnd + 1;
    if (testStart > e) break;
    layout.push({ trainStart, trainEnd, testStart, testEnd: Math.min(testStart + testBars - 1, e) });
  }
  if (!layout.length) throw new Error(`The range has ${e - s + 1} bars: not enough for ${trainBars} train bars plus a test window`);

  const cache = combos.length * n * width <= TARGET_CACHE_VALUES ? new Map() : null;
  const targetFor = (p) => {
    const key = cache ? JSON.stringify(p) : null;
    if (cache && cache.has(key)) return cache.get(key);
    const tg = compiled.run({ data: bars, params: resolveParams(compiled.params, { ...baseParams, ...p }), ind });
    if (cache) cache.set(key, tg);
    return tg;
  };

  const total = layout.length * combos.length;
  let done = 0, capital = cfg.initialCapital;
  const windows = [], parts = [], trades = [], warnings = [], isCagrs = [];

  for (const w of layout) {
    const trainRange = { from: t[w.trainStart], to: t[w.trainEnd] };
    let best = null, bestScore = -Infinity;
    for (const p of combos) {
      const res = simulate(bars, targetFor(p), { ...cfg, range: trainRange }, { benchmark: false });
      const score = objectiveValue(res.metrics, objective);
      if (res.metrics.trades >= minTrades && score > bestScore) { bestScore = score; best = { params: p, metrics: res.metrics }; }
      if (onProgress) onProgress(++done, total);
    }
    const testRange = { from: t[w.testStart], to: t[w.testEnd] };
    let seg;
    if (best && capital > 0) {
      seg = simulate(bars, targetFor(best.params), { ...cfg, initialCapital: capital, range: testRange }, { benchmark: false });
      isCagrs.push(best.metrics.cagr);
    } else {
      // nothing met minTrades in training (or capital is gone): stay in cash for this test window
      seg = simulate(bars, flatSignal(bars), { ...cfg, initialCapital: Math.max(capital, 1e-9), range: testRange }, { benchmark: false });
      warnings.push(`Window testing ${new Date(testRange.from).toISOString().slice(0, 10)}: no parameter set met the requirements in training; stayed in cash.`);
    }
    parts.push(seg.equity);
    for (const tr of seg.trades) trades.push({ ...tr, id: trades.length + 1 });
    capital = seg.equity[seg.equity.length - 1];
    windows.push({
      trainFrom: trainRange.from, trainTo: trainRange.to, testFrom: testRange.from, testTo: testRange.to,
      params: best ? best.params : null, isMetrics: best ? best.metrics : null, oosMetrics: seg.metrics,
    });
  }

  // stitch the out-of-sample segments
  const startIndex = layout[0].testStart, endIndex = layout[layout.length - 1].testEnd;
  const equity = new Float64Array(endIndex - startIndex + 1);
  let off = 0;
  for (const p of parts) { equity.set(p, off); off += p.length; }

  // buy & hold over the same out-of-sample span, for alpha / beta
  const bench = simulate(bars, flatSignal(bars), { ...cfg, range: { from: t[startIndex], to: t[endIndex] } }).benchmark;
  const metrics = computeMetrics(equity, trades, metricsBars(bars), startIndex, cfg, { benchmarkEquity: bench.equity });
  const isMean = isCagrs.length ? isCagrs.reduce((a, b) => a + b, 0) / isCagrs.length : NaN;
  // efficiency only makes sense against a positive in-sample return
  const efficiency = isMean > 0 ? metrics.cagr / isMean : null;

  return {
    windows, equity, drawdown: drawdownStats(equity, cfg.initialCapital).dd, trades, startIndex, endIndex,
    metrics, benchmark: bench, efficiency, warnings,
  };
}
