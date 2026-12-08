// Bounded results for the wire (CONTRACT.md section 16). A result that leaves BB is shaped so its size does not grow
// with the universe or the number of trades:
//   - per-bar series (equity, drawdown, exposure, grossExposure, turnover, benchmark.equity) travel once each (the binary
//     packer stores an array referenced twice, like exposure / netExposure, once);
//   - weights: the ~500 sampled closes runPortfolio already keeps, but at most `maxSymbols` series (the symbols with the
//     largest mean |weight| over the samples, in panel order) plus `others` = the per-sample sum of every other symbol;
//   - contrib: one row per symbol (unchanged);
//   - trades: the most recent `maxTrades` round trips; `tradesTotal` = all of them, `tradeReturns` = every trade's return
//     on equity (what Monte Carlo needs) and `tradesCut = { total, sent, from }` (BB adds `key` for the paged
//     'trades' request).
// Results under the limits pass through unchanged (same object), so small universes behave exactly as before.

import { tradeReturn } from './montecarlo.js';

export const WIRE_LIMITS = Object.freeze({ maxSymbols: 30, maxTrades: 20000, maxTradeReturns: 2_000_000 });

/**
 * Keep the `maxSymbols` most-weighted series of result.weights ({ symbols, times, index, w }) and fold the rest into
 * `others`. Returns the same object when nothing has to go.
 */
export function boundWeights(weights, maxSymbols = WIRE_LIMITS.maxSymbols) {
  if (!weights || !Array.isArray(weights.w) || !Array.isArray(weights.symbols)) return weights;
  const S = weights.w.length;
  if (S <= maxSymbols) return weights;
  const len = weights.w[0] ? weights.w[0].length : 0;
  const score = [];
  for (let k = 0; k < S; k++) {
    const a = weights.w[k];
    let s = 0, c = 0;
    for (let i = 0; i < a.length; i++) { const x = a[i]; if (x === x) { s += Math.abs(x); c++; } }
    score.push([k, c ? s / c : 0]);
  }
  score.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const keep = score.slice(0, maxSymbols).filter((x) => x[1] > 0).map((x) => x[0]).sort((a, b) => a - b);
  const kept = new Uint8Array(S);
  for (const k of keep) kept[k] = 1;
  const others = new Float64Array(len);
  let othersCount = 0;
  for (let k = 0; k < S; k++) {
    if (kept[k]) continue;
    const a = weights.w[k];
    let any = false;
    for (let i = 0; i < len; i++) { const x = a[i]; if (x === x && x !== 0) { others[i] += x; any = true; } }
    if (any) othersCount++;
  }
  return {
    ...weights,
    symbols: keep.map((k) => weights.symbols[k]),
    w: keep.map((k) => weights.w[k]),
    symbolIndex: Int32Array.from(keep),
    others, othersCount, totalSymbols: S,
  };
}

/**
 * Cut result.trades to the most recent `maxTrades`. Returns { result, full } where `full` is the complete trade list
 * when something was cut (BB keeps it for paging), else null and the same result object.
 */
export function boundTrades(result, { maxTrades = WIRE_LIMITS.maxTrades, maxTradeReturns = WIRE_LIMITS.maxTradeReturns } = {}) {
  const trades = result && result.trades;
  if (!Array.isArray(trades) || trades.length <= maxTrades) return { result, full: null };
  const total = trades.length;
  const from = total - maxTrades;
  const r0 = Math.max(0, total - maxTradeReturns);
  const tradeReturns = new Float64Array(total - r0);
  for (let i = r0; i < total; i++) tradeReturns[i - r0] = tradeReturn(trades[i]);
  return {
    result: { ...result, trades: trades.slice(from), tradesTotal: total, tradeReturns, tradesCut: { total, sent: maxTrades, from } },
    full: trades,
  };
}

/**
 * Bound one job result for the wire. `run` / `portfolio` results and an optimizer's out-of-sample run get their weights
 * and trades bounded; a walk-forward result its stitched trades. Other results pass through.
 * @returns {{ result:any, trades:object[]|null }} trades = the full list when the top-level trades were cut
 */
export function boundResult(type, result, limits = {}) {
  const L = { ...WIRE_LIMITS, ...limits };
  if (!result || typeof result !== 'object' || ArrayBuffer.isView(result)) return { result, trades: null };
  let res = result;
  if (res.weights && Array.isArray(res.weights.w)) {
    const w = boundWeights(res.weights, L.maxSymbols);
    if (w !== res.weights) res = { ...res, weights: w };
  }
  const cut = boundTrades(res, L);
  res = cut.result;
  if (type === 'optimize' && res.oos && typeof res.oos === 'object') {
    const inner = boundResult('run', res.oos, L).result;
    if (inner !== res.oos) res = { ...res, oos: inner };
  }
  return { result: res, trades: cut.full };
}

/** Trades of a result for Monte Carlo: every trade's return when the list was cut, else the trades themselves. */
export function monteCarloSource(res) {
  if (res && res.tradeReturns && res.tradeReturns.length) return { trades: [], tradeReturns: res.tradeReturns, config: res.config };
  return { trades: (res && res.trades) || [], config: res ? res.config : undefined };
}
