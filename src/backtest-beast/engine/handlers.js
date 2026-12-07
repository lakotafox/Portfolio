// Worker request dispatch (CONTRACT.md section 7), separated from worker.js so it can be tested without a Worker.
//
// Request  { id, type: 'run'|'optimize'|'walkForward'|'monteCarlo'|'lookAhead', bars, code, params, config, options }
// Replies  { id, type: 'progress', done, total } | { id, type: 'result', result } | { id, type: 'error', message, line? }
//
// `bars` may be omitted (null/undefined) to reuse the bars of the previous request: client.js skips re-sending the
// same Bars object, which saves a ~50 MB structured clone per request on 1M-bar series.
// The optimizer / walk-forward grid is read from options.grid (or a top-level `grid`); Monte Carlo reads the backtest
// Result from options.result (or a top-level `result`).

import { runBacktest } from './backtest.js';
import { optimize } from './optimize.js';
import { walkForward } from './walkforward.js';
import { monteCarlo } from './montecarlo.js';
import { lookAheadCheck } from './lookahead.js';
import { compileStrategy, errorLine, resolveParams } from './strategy-runtime.js';

const PROGRESS_MS = 50;

/**
 * Create a handler bound to an indicator library. The returned function processes one request and calls `post`
 * with the replies (and, for results, the list of ArrayBuffers that may be transferred).
 * @param {object} ind  indicator library (section 4)
 * @returns {(data:object, post:(msg:object, transfer?:ArrayBuffer[])=>void)=>void}
 */
export function createHandler(ind) {
  let lastBars = null;

  return function handle(data, post) {
    const { id, type } = data || {};
    let lastSent = 0;
    const progress = (done, total) => {
      const now = Date.now();
      if (done >= total || now - lastSent >= PROGRESS_MS) { lastSent = now; post({ id, type: 'progress', done, total }); }
    };
    try {
      if (data.bars) lastBars = data.bars;
      const bars = data.bars || lastBars;
      const options = data.options || {};
      const needsBars = type !== 'monteCarlo';
      if (needsBars && !bars) throw new Error('No price data loaded');
      let result;
      switch (type) {
        case 'run': {
          const compiled = compileStrategy(data.code, { ind });
          const params = resolveParams(compiled.params, data.params || {});
          const target = compiled.run({ data: bars, params, ind });
          result = runBacktest(bars, target, data.config || {});
          result.meta = compiled.meta;
          result.params = params;
          break;
        }
        case 'optimize':
          result = optimize(bars, data.code, options.grid || data.grid, data.config || {}, { ...options, params: data.params || {}, ind }, progress);
          break;
        case 'walkForward':
          result = walkForward(bars, data.code, options.grid || data.grid, data.config || {}, { ...options, params: data.params || {}, ind }, progress);
          break;
        case 'monteCarlo':
          result = monteCarlo(options.result || data.result, options, progress);
          break;
        case 'lookAhead':
          result = lookAheadCheck(bars, data.code, data.params || {}, { ...options, ind }, progress);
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
