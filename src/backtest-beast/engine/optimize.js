// Grid optimizer (CONTRACT.md section 6).
//
// Every parameter combination runs a FRESH strategy instance (compileStrategy re-instantiates the code per run, so no
// module-level state leaks between combinations) ONCE over the full series (targets never depend on the range, which
// keeps warm-up honest), then a backtest over the in-sample part of the range. With isFraction, the best parameters
// are re-run on the remaining out-of-sample bars. `bars` may be a Panel when the strategy is a portfolio (section 12):
// the same code path then runs runPortfolio with the strategy's rebalance / band exports. The deflated Sharpe ratio of the best row tells how much of its
// Sharpe is explained by having tried `trials` combinations.

import { resolveConfig, resolveRange } from './backtest.js';
import { simulate, strategyConfig } from './portfolio.js';
import { deflatedSharpe } from './metrics.js';
import { compileStrategy, resolveParams } from './strategy-runtime.js';

export const MAX_COMBINATIONS = 5000;
export const OBJECTIVES = ['sharpe', 'cagr', 'calmar', 'profitFactor', 'sortino', 'totalReturn', 'returnOverMaxDD'];

/** Score of a metrics object for an objective (higher is better; NaN -> -Infinity). */
export function objectiveValue(metrics, objective = 'sharpe') {
  let v;
  if (objective === 'returnOverMaxDD') v = metrics.maxDrawdown < 0 ? metrics.totalReturn / -metrics.maxDrawdown : metrics.totalReturn > 0 ? Infinity : 0;
  else if (OBJECTIVES.includes(objective)) v = metrics[objective];
  else throw new Error(`Unknown objective "${objective}"`);
  return typeof v === 'number' && v === v ? v : -Infinity;
}

/** Decimal places of a number as JS prints it, exponent form included (1e-7 -> 7, 2.5e-8 -> 9, 1.5e3 -> 0). */
export function decimals(x) {
  const m = /^-?\d*(?:\.(\d+))?(?:e([+-]\d+))?$/i.exec(String(x));
  if (!m) return 0;
  return Math.max(0, (m[1] ? m[1].length : 0) - (m[2] ? +m[2] : 0));
}

/**
 * Expand a grid `{ name: { from, to, step } }` (1-3 params) into parameter objects. Values are rounded to the step's
 * decimals so 0.1 + 0.2 style float dust never appears.
 */
export function expandGrid(grid) {
  const keys = Object.keys(grid || {});
  if (keys.length < 1 || keys.length > 3) throw new Error('The optimizer grid needs 1 to 3 parameters');
  const axes = keys.map((k) => {
    const { from, to, step } = grid[k];
    if (![from, to, step].every(Number.isFinite) || step <= 0 || to < from) throw new Error(`Bad grid for "${k}": need from <= to and step > 0`);
    const dec = Math.min(20, Math.max(decimals(step), decimals(from)));
    const vals = [];
    const count = Math.floor((to - from) / step + 1e-9) + 1;
    if (count > MAX_COMBINATIONS) throw new Error(`Grid for "${k}" has ${count} values (max ${MAX_COMBINATIONS} combinations)`);
    for (let i = 0; i < count; i++) vals.push(+(from + i * step).toFixed(dec));
    return vals;
  });
  const total = axes.reduce((p, a) => p * a.length, 1);
  if (total > MAX_COMBINATIONS) throw new Error(`The grid has ${total} combinations (max ${MAX_COMBINATIONS}); use larger steps`);
  const out = [];
  const rec = (d, cur) => {
    if (d === keys.length) { out.push({ ...cur }); return; }
    for (const v of axes[d]) { cur[keys[d]] = v; rec(d + 1, cur); }
  };
  rec(0, {});
  return out;
}

/**
 * Split the traded range into in-sample (first isFraction of the bars) and out-of-sample (the rest).
 * @returns {{is:{from:number,to:number}, oos:{from:number,to:number}|null}} ms ranges
 */
export function splitRange(bars, range, isFraction) {
  const { startIndex: s, endIndex: e } = resolveRange(bars.t, range);
  if (!(isFraction > 0 && isFraction < 1)) return { is: { from: bars.t[s], to: bars.t[e] }, oos: null };
  const isLen = Math.floor((e - s + 1) * isFraction);
  if (isLen < 2 || e - (s + isLen) + 1 < 2) throw new Error('The range is too short to split into in-sample and out-of-sample parts');
  const isEnd = s + isLen - 1;
  return { is: { from: bars.t[s], to: bars.t[isEnd] }, oos: { from: bars.t[isEnd + 1], to: bars.t[e] } };
}

/**
 * Core loop shared with walk-forward: evaluate every combination on `range`.
 * @returns {{rows:{params:object, metrics:object, score:number}[], bestIndex:number}}
 */
export function evaluateGrid(bars, compiled, combos, baseParams, config, range, { objective = 'sharpe', minTrades = 0, ind, onProgress, progressOffset = 0, progressTotal } = {}) {
  const rows = [];
  let bestIndex = -1, bestScore = -Infinity;
  const total = progressTotal ?? combos.length;
  for (let i = 0; i < combos.length; i++) {
    const params = resolveParams(compiled.params, { ...baseParams, ...combos[i] });
    const target = compiled.run({ data: bars, params, ind });
    const res = simulate(bars, target, strategyConfig(compiled, { ...config, range }), { benchmark: false });
    const score = objectiveValue(res.metrics, objective);
    rows.push({ params: combos[i], metrics: res.metrics, score });
    if (res.metrics.trades >= minTrades && score > bestScore) { bestScore = score; bestIndex = i; }
    if (onProgress) onProgress(progressOffset + i + 1, total);
  }
  return { rows, bestIndex };
}

/** Variance (sample) of the per-bar Sharpe ratios of all rows, as needed by the deflated Sharpe ratio. */
function sharpeVariance(rows) {
  const x = rows.map((r) => r.metrics.sharpePerBar).filter(Number.isFinite);
  if (x.length < 2) return 0;
  const m = x.reduce((a, b) => a + b, 0) / x.length;
  return x.reduce((a, b) => a + (b - m) * (b - m), 0) / (x.length - 1);
}

/**
 * Grid-search the strategy's parameters.
 * @param {object} bars
 * @param {string|object} code  strategy code, or an already compiled strategy
 * @param {Record<string,{from:number,to:number,step:number}>} grid
 * @param {object} config        engine config (its range is the full optimization range)
 * @param {{objective?:string, minTrades?:number, isFraction?:number, params?:object, ind?:object}} [options]
 *        params = fixed values for parameters not in the grid; ind = indicator library
 * @param {(done:number,total:number)=>void} [onProgress]
 * @returns {{rows:{params:object,metrics:object,score:number}[], best:{params:object,metrics:object,score:number}|null,
 *            oos?:object, trials:number, deflatedSharpe:number|null, isRange:object, oosRange:object|null}}
 */
export function optimize(bars, code, grid, config = {}, options = {}, onProgress) {
  const { objective = 'sharpe', minTrades = 0, isFraction = null, params: baseParams = {}, ind } = options;
  objectiveValue({}, objective); // validates the objective name early
  const compiled = typeof code === 'string' ? compileStrategy(code, { ind }) : code;
  const cfg = resolveConfig(config);
  const combos = expandGrid(grid);
  const split = splitRange(bars, cfg.range, isFraction);
  const total = combos.length + (split.oos ? 1 : 0);

  const { rows, bestIndex } = evaluateGrid(bars, compiled, combos, baseParams, cfg, split.is, { objective, minTrades, ind, onProgress, progressTotal: total });
  const best = bestIndex >= 0 ? rows[bestIndex] : null;

  let dsr = null;
  if (best) {
    const m = best.metrics;
    dsr = deflatedSharpe(m.sharpePerBar, rows.length, sharpeVariance(rows), m.bars, m.skew, m.kurtosis);
  }

  const out = { rows, best, trials: rows.length, deflatedSharpe: dsr, isRange: split.is, oosRange: split.oos };
  if (best && split.oos) {
    const params = resolveParams(compiled.params, { ...baseParams, ...best.params });
    const target = compiled.run({ data: bars, params, ind });
    out.oos = simulate(bars, target, strategyConfig(compiled, { ...cfg, range: split.oos }));
    if (onProgress) onProgress(total, total);
  }
  return out;
}

