// Request handler that runs INSIDE each pool worker (pool-worker.js). It wraps the browser's own handler
// (src/backtest-beast/engine/handlers.js: run, optimize, walkForward, monteCarlo, lookAhead and whatever the engine
// adds, e.g. portfolio) and adds the chunk tasks the pool uses to split big jobs:
//
//   optChunk  { combos, params, config, objective, minTrades }        -> { rows }  (engine evaluateGrid on config.range)
//   wfTrain   { combos, params, config, objective, minTrades }        -> { bestIndex, score, metrics }  (best only)
//   wfTest    { params|null, baseParams, config }                     -> { equity, trades, metrics, withParams }
//   bench     { config }                                              -> buy & hold { equity, metrics } over config.range
//   mcChunk   { rets: Float64Array, runs, method, ruinDrawdown, seed, initialCapital } -> raw chunk (split.js mcChunk)
//   pfSweep   { combos, panel, payload: <portfolio request>, objective } -> { rows:[{params, metrics, score}] } (panel null = the previous one)
//
// Strategy code is compiled here (never in the server's main thread). Message shapes follow CONTRACT section 7:
// progress { id, type:'progress', done, total }, result { id, type:'result', result }, error { id, type:'error', message, line? }.

import { createHandler, transferables } from '../src/backtest-beast/engine/handlers.js';
import { evaluateGrid, objectiveValue } from '../src/backtest-beast/engine/optimize.js';
import { runBacktest } from '../src/backtest-beast/engine/backtest.js';
import { compileStrategy, errorLine, resolveParams } from '../src/backtest-beast/engine/strategy-runtime.js';
import { mcChunk } from './split.js';

const PROGRESS_MS = 100;
const CUSTOM = new Set(['optChunk', 'wfTrain', 'wfTest', 'bench', 'mcChunk', 'pfSweep']);

/**
 * @param {object} ind  indicator library
 * @returns {(data:object, post:(msg:object, transfer?:ArrayBuffer[])=>void)=>void}
 */
export function createTaskHandler(ind) {
  const shared = createHandler(ind);
  let lastBars = null;
  let lastPanel = null; // the shared handler keeps its own copy too; both see every message, so they agree
  let lastCompiled = null; // { code, compiled }: chunks of one job reuse the compiled strategy

  const compile = (code) => {
    if (lastCompiled && lastCompiled.code === code) return lastCompiled.compiled;
    const compiled = compileStrategy(code, { ind });
    lastCompiled = { code, compiled };
    return compiled;
  };

  return function handle(data, post) {
    const { id, type } = data || {};
    if (data && data.bars) lastBars = data.bars;
    if (data && data.panel) lastPanel = data.panel;
    if (!CUSTOM.has(type)) {
      // the shared handler keeps its own "previous bars"; always hand it ours so the two never disagree
      shared(data && !data.bars && lastBars ? { ...data, bars: lastBars } : data, post);
      return;
    }
    let lastSent = 0;
    const progress = (done, total) => {
      const now = Date.now();
      if (done >= total || now - lastSent >= PROGRESS_MS) { lastSent = now; post({ id, type: 'progress', done, total }); }
    };
    try {
      const bars = lastBars;
      let result;
      switch (type) {
        case 'optChunk': {
          if (!bars) throw new Error('No price data loaded');
          const compiled = compile(data.code);
          const cfg = data.config;
          const { rows } = evaluateGrid(bars, compiled, data.combos, data.params || {}, cfg, cfg.range,
            { objective: data.objective, minTrades: data.minTrades, ind, onProgress: progress });
          result = { rows };
          break;
        }
        case 'wfTrain': {
          if (!bars) throw new Error('No price data loaded');
          const compiled = compile(data.code);
          const cfg = data.config;
          const { rows, bestIndex } = evaluateGrid(bars, compiled, data.combos, data.params || {}, cfg, cfg.range,
            { objective: data.objective, minTrades: data.minTrades, ind, onProgress: progress });
          result = bestIndex >= 0 ? { bestIndex, score: rows[bestIndex].score, metrics: rows[bestIndex].metrics } : { bestIndex: -1, score: -Infinity, metrics: null };
          break;
        }
        case 'wfTest': {
          if (!bars) throw new Error('No price data loaded');
          const n = bars.t.length;
          let target, withParams = false;
          if (data.params) {
            const compiled = compile(data.code);
            target = compiled.run({ data: bars, params: resolveParams(compiled.params, { ...(data.baseParams || {}), ...data.params }), ind });
            withParams = true;
          } else target = new Float64Array(n);
          const seg = runBacktest(bars, target, data.config, { benchmark: false });
          result = { equity: seg.equity, trades: seg.trades, metrics: seg.metrics, withParams };
          break;
        }
        case 'bench': {
          if (!bars) throw new Error('No price data loaded');
          result = runBacktest(bars, new Float64Array(bars.t.length), data.config).benchmark;
          break;
        }
        case 'mcChunk':
          result = mcChunk(data.rets, data, progress);
          break;
        case 'pfSweep': {
          const rows = [];
          const objective = data.objective || 'sharpe';
          const combos = data.combos || [];
          for (let i = 0; i < combos.length; i++) {
            let out = null;
            const req = { ...data.payload, id, type: 'portfolio', params: { ...(data.payload.params || {}), ...combos[i] }, bars: data.payload.bars || lastBars, panel: data.payload.panel || lastPanel };
            shared(req, (msg) => { if (msg.type === 'result' || msg.type === 'error') out = msg; });
            if (!out) throw new Error('The portfolio engine did not answer');
            if (out.type === 'error') { const e = new Error(out.message); if (out.line != null) e.line = out.line; throw e; }
            const metrics = out.result && out.result.metrics;
            rows.push({ params: combos[i], metrics, score: metrics ? objectiveValue(metrics, objective) : -Infinity });
            progress(i + 1, combos.length);
          }
          result = { rows };
          break;
        }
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
