// Worker request dispatch (CONTRACT.md section 7), separated from worker.js so it can be tested without a Worker.
//
// Request  { id, type: 'run'|'portfolio'|'optimize'|'walkForward'|'monteCarlo'|'lookAhead', bars, panel, code, params, config, options }
// Replies  { id, type: 'progress', done, total } | { id, type: 'result', result } | { id, type: 'error', message, line? }
//
// `bars` may be omitted (null/undefined) to reuse the bars of the previous request: client.js skips re-sending the
// same Bars object, which saves a ~50 MB structured clone per request on 1M-bar series.
// The optimizer / walk-forward grid is read from options.grid (or a top-level `grid`); Monte Carlo reads the backtest
// Result from options.result (or a top-level `result`).
//
// Portfolios (section 12): type 'portfolio' runs a `kind = 'portfolio'` strategy on `panel` with runPortfolio (the
// strategy's rebalance / band exports apply unless config sets them). optimize / walkForward / lookAhead (and 'run')
// accept a portfolio strategy too: the panel is then used instead of the bars. `panel` may be omitted to reuse the
// previous request's panel, exactly like `bars`.

import { runBacktest } from './backtest.js';
import { runPortfolio, strategyConfig } from './portfolio.js';
import { optimize } from './optimize.js';
import { walkForward } from './walkforward.js';
import { monteCarlo } from './montecarlo.js';
import { lookAheadCheck } from './lookahead.js';
import { compileStrategy, errorLine, resolveParams } from './strategy-runtime.js';

const PROGRESS_MS = 50;
const KNOWN = ['run', 'portfolio', 'optimize', 'walkForward', 'lookAhead'];

/**
 * Create a handler bound to an indicator library. The returned function processes one request and calls `post`
 * with the replies (and, for results, the list of ArrayBuffers that may be transferred).
 * @param {object} ind  indicator library (section 4)
 * @returns {(data:object, post:(msg:object, transfer?:ArrayBuffer[])=>void)=>void}
 */
export function createHandler(ind) {
  let lastBars = null;
  let lastPanel = null;

  return function handle(data, post) {
    const { id, type } = data || {};
    let lastSent = 0;
    const progress = (done, total) => {
      const now = Date.now();
      if (done >= total || now - lastSent >= PROGRESS_MS) { lastSent = now; post({ id, type: 'progress', done, total }); }
    };
    try {
      if (data.bars) lastBars = data.bars;
      if (data.panel) lastPanel = data.panel;
      const options = data.options || {};
      let result;
      if (type === 'monteCarlo') {
        result = monteCarlo(options.result || data.result, options, progress);
        post({ id, type: 'result', result }, transferables(result));
        return;
      }
      if (!KNOWN.includes(type)) throw new Error(`Unknown request type "${type}"`);
      const compiled = compileStrategy(data.code, { ind });
      const portfolio = compiled.kind === 'portfolio';
      if (type === 'portfolio' && !portfolio) throw new Error("A 'portfolio' request needs a portfolio strategy (export const kind = 'portfolio')");
      const series = portfolio ? data.panel || lastPanel : data.bars || lastBars;
      if (!series) throw new Error(portfolio ? 'No portfolio data loaded (load a universe first)' : 'No price data loaded');
      switch (type) {
        case 'run':
        case 'portfolio': {
          const params = resolveParams(compiled.params, data.params || {});
          const out = compiled.run({ data: series, panel: portfolio ? series : undefined, params, ind });
          const config = strategyConfig(compiled, data.config || {});
          result = portfolio ? runPortfolio(series, out, config) : runBacktest(series, out, config);
          result.meta = { ...compiled.meta, kind: compiled.kind };
          result.params = params;
          break;
        }
        case 'optimize':
          result = optimize(series, compiled, options.grid || data.grid, data.config || {}, { ...options, params: data.params || {}, ind }, progress);
          break;
        case 'walkForward':
          result = walkForward(series, compiled, options.grid || data.grid, data.config || {}, { ...options, params: data.params || {}, ind }, progress);
          break;
        case 'lookAhead':
          result = lookAheadCheck(series, compiled, data.params || {}, { ...options, ind }, progress);
          break;
        default:
          throw new Error(`Unknown request type "${type}"`);
      }
      post({ id, type: 'result', result }, transferables(result));
    } catch (err) {
      const line = errorLine(err);
      const msg = { id, type: 'error', message: err && err.message ? err.message : String(err) };
      if (line != null) msg.line = line;
      post(msg);
    }
  };
}

/** ArrayBuffers of the typed arrays in a result (a few levels deep), so they move instead of being copied. */
export function transferables(obj, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > 3) return [...seen];
  if (ArrayBuffer.isView(obj)) {
    // only whole-buffer views: transferring a buffer shared with other views would detach them too
    if (obj.byteOffset === 0 && obj.byteLength === obj.buffer.byteLength) seen.add(obj.buffer);
    return [...seen];
  }
  if (Array.isArray(obj)) return [...seen];
  for (const k of Object.keys(obj)) transferables(obj[k], depth + 1, seen);
  return [...seen];
}
