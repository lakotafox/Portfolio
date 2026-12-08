// Job results on their way out of BB (CONTRACT.md section 16): bounded (src/backtest-beast/engine/result-bounds.js),
// a correlation matrix for portfolio results computed here (the browser may not hold the panel's prices), and the full
// trade list of a cut result kept for the paged 'trades' request.

import { boundResult, WIRE_LIMITS } from '../src/backtest-beast/engine/result-bounds.js';
import { correlationMatrix, correlationPick } from '../src/backtest-beast/ui/portfolio-util.js';

export const CORR_CAP = 30;
const SHAPED = new Set(['run', 'portfolio', 'optimize', 'walkForward']);

const isPortfolioResult = (r) => !!r && Array.isArray(r.contrib) && !!r.weights && Number.isInteger(r.startIndex);

/**
 * @param {string} type  request type
 * @param {any} result   what the pool returned
 * @param {{ panel?:object|null, limits?:object }} [ctx]
 * @returns {{ result:any, trades:object[]|null }} trades = the full list when the result's trades were cut
 */
export function shapeResult(type, result, { panel = null, limits = {} } = {}) {
  if (!SHAPED.has(type) || !result || typeof result !== 'object') return { result, trades: null };
  let res = result;
  if (panel && isPortfolioResult(res) && !res.correlation && Array.isArray(panel.c)) {
    try {
      const pick = correlationPick(panel.symbols, res.contrib, CORR_CAP);
      res = { ...res, correlation: correlationMatrix(panel, { i0: res.startIndex, i1: res.endIndex, pick }) };
    } catch { /* the heatmap just stays empty */ }
  }
  return boundResult(type, res, { ...WIRE_LIMITS, ...limits });
}

/** Per-session store of cut trade lists: the last `max` results. */
export function createTradeStore({ max = 4 } = {}) {
  const lists = new Map();
  let n = 0;
  return {
    /** Keep a full trade list, returns its key. */
    put(trades) {
      const key = `t${++n}`;
      lists.set(key, trades);
      while (lists.size > max) lists.delete(lists.keys().next().value);
      return key;
    },
    /** One page: { key, total, offset, trades }. */
    page(key, offset = 0, limit = WIRE_LIMITS.maxTrades) {
      const all = lists.get(key);
      if (!all) throw new Error('That trade list is no longer on BB (it keeps the last few results per connection). Run the backtest again.');
      const lim = Math.max(1, Math.min(WIRE_LIMITS.maxTrades, Math.floor(Number(limit) || WIRE_LIMITS.maxTrades)));
      const off = Math.max(0, Math.min(all.length, Math.floor(Number(offset) || 0)));
      return { key, total: all.length, offset: off, trades: all.slice(off, off + lim) };
    },
    get size() { return lists.size; },
  };
}
