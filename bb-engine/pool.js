// Worker pool + job runner for the BB engine (CONTRACT.md section 16).
//
// - size = hardware threads - 2 (at least 1). Workers are Deno Workers created with deno.permissions 'none'
//   (pool-worker.js); they are spawned lazily and kept warm.
// - A JOB is one client request (run, optimize, walkForward, monteCarlo, lookAhead, portfolio). Big optimize /
//   walk-forward / Monte Carlo / portfolio-sweep jobs are split into chunk TASKS (split.js) that run on every free
//   worker; small ones go to one worker unchanged, so they return exactly what the browser would.
// - Every job has a wall limit (default 30 min) and can be cancelled. Stopping a running task terminates its worker
//   (the only way to interrupt a busy loop) and spawns a fresh one.
//
// createWorker is injectable so the queue / split / merge logic is tested under bun with in-process fake workers.

import {
  planOptimize, mergeOptimize, planWalkForward, walkForwardTrainTasks, mergeWalkForwardTraining, stitchWalkForward,
  planMonteCarlo, mergeMonteCarlo, tradeReturn, planPortfolioSweep, mergePortfolioSweep,
} from './split.js';

export const DEFAULT_WALL_MS = 30 * 60 * 1000;
const INIT_TYPE = 'bb-init';

/** Pool size for a machine: hardware threads - 2, at least 1. */
export function defaultPoolSize(hw = globalThis.navigator?.hardwareConcurrency) {
  return Math.max(1, (Number(hw) || 2) - 2);
}

/** Deno worker factory: no permissions at all for strategy code. */
export function denoWorkerFactory(url = new URL('./pool-worker.js', import.meta.url)) {
  return () => new Worker(url, { type: 'module', deno: { permissions: 'none' } });
}

/**
 * @param {{size?:number, createWorker?:()=>Worker, wallMs?:number}} [opts]
 */
export function createPool({ size = defaultPoolSize(), createWorker = denoWorkerFactory(), wallMs = DEFAULT_WALL_MS } = {}) {
  const slots = [];
  const queue = [];
  const jobs = new Map();
  let nextTaskId = 1, nextJobId = 1;
  let closed = false;

  function spawn(slot) {
    const w = createWorker();
    const ch = new MessageChannel();
    slot.worker = w;
    slot.port = ch.port1;
    slot.sentBars = null;
    slot.sentPanel = null;
    w.onmessage = null; // untrusted: strategy code could write there
    slot.port.onmessage = (ev) => onReply(slot, ev.data);
    w.onerror = (ev) => {
      if (ev && ev.preventDefault) ev.preventDefault();
      const task = slot.busy;
      replace(slot);
      if (task) task.reject(new Error(`Worker crashed: ${(ev && ev.message) || 'unknown error'}`));
      pump();
    };
    w.postMessage({ type: INIT_TYPE, port: ch.port2 }, [ch.port2]);
  }

  function replace(slot) {
    try { slot.worker.terminate(); } catch { /* gone */ }
    try { slot.port.onmessage = null; slot.port.close(); } catch { /* closed */ }
    slot.busy = null;
    if (!closed) spawn(slot);
  }

  function onReply(slot, msg) {
    const task = slot.busy;
    if (!task || !msg || msg.id !== task.id) return;
    if (msg.type === 'progress') { if (task.onProgress) task.onProgress(msg.done, msg.total); return; }
    slot.busy = null;
    task.running = null;
    if (msg.type === 'result') task.resolve(msg.result);
    else {
      const err = new Error(msg.message || 'Worker error');
      if (msg.line != null) err.line = msg.line;
      task.reject(err);
    }
    pump();
  }

  function freeSlot() {
    for (const s of slots) if (!s.busy) return s;
    if (slots.length < size) { const s = { busy: null }; slots.push(s); spawn(s); return s; }
    return null;
  }

  function pump() {
    while (queue.length) {
      const slot = freeSlot();
      if (!slot) return;
      const task = queue.shift();
      slot.busy = task;
      task.running = slot;
      let bars = task.payload.bars;
      if (bars && bars === slot.sentBars) bars = null; // the worker still holds them
      else if (bars) slot.sentBars = bars;
      // same for a panel: a 1,700-symbol point-in-time panel is ~1 GB, cloned once per worker, not once per job
      let panel = task.payload.panel;
      if (panel && panel === slot.sentPanel) panel = null;
      else if (panel) slot.sentPanel = panel;
      const msg = { ...task.payload, id: task.id, type: task.type, bars };
      if ('panel' in task.payload) msg.panel = panel;
      try {
        slot.port.postMessage(msg);
      } catch (e) {
        slot.busy = null; task.running = null; slot.sentBars = null; slot.sentPanel = null;
        task.reject(e);
      }
    }
  }

  /** Queue one task on any worker. */
  function exec(type, payload, onProgress, job) {
    if (closed) return Promise.reject(new Error('The pool is shut down'));
    if (job && job.stopped) return Promise.reject(job.stopError);
    return new Promise((resolve, reject) => {
      const task = { id: nextTaskId++, type, payload, onProgress, running: null, job };
      task.resolve = (v) => { if (job) job.tasks.delete(task); resolve(v); };
      task.reject = (e) => { if (job) job.tasks.delete(task); reject(e); };
      if (job) job.tasks.add(task);
      queue.push(task);
      pump();
    });
  }

  function stopTask(task, err) {
    const qi = queue.indexOf(task);
    if (qi >= 0) queue.splice(qi, 1);
    else if (task.running) replace(task.running);
    task.reject(err);
  }

  function stopJob(job, err) {
    if (job.stopped) return;
    job.stopped = true;
    job.stopError = err;
    for (const task of [...job.tasks]) stopTask(task, err);
    pump();
  }

  /**
   * Run one client request, split across the pool when it is big.
   * @returns {Promise<any> & {cancel:(reason?:string)=>void, jobId:number}}
   */
  function runJob(type, payload = {}, onProgress = () => {}, { wallMs: jobWall = wallMs } = {}) {
    const job = { id: nextJobId++, type, tasks: new Set(), stopped: false, stopError: null, startedAt: Date.now() };
    jobs.set(job.id, job);
    let timer = null;
    const promise = new Promise((resolve, reject) => {
      job.fail = reject;
      if (jobWall > 0) {
        timer = setTimeout(() => {
          const limit = jobWall >= 60000 ? `${+(jobWall / 60000).toFixed(1)} min` : `${+(jobWall / 1000).toFixed(1)} s`;
          const err = Object.assign(new Error(`Stopped: the job ran longer than ${limit} (the BB wall limit)`), { timeout: true });
          stopJob(job, err);
          reject(err);
        }, jobWall);
      }
      dispatch(job, type, payload, onProgress).then(resolve, reject);
    }).finally(() => { clearTimeout(timer); jobs.delete(job.id); });
    promise.jobId = job.id;
    promise.cancel = (reason = 'Cancelled') => {
      const err = Object.assign(new Error(reason), { cancelled: true });
      stopJob(job, err);
      job.fail(err);
    };
    return promise;
  }

  async function dispatch(job, type, payload, onProgress) {
    const n = Math.max(1, size);
    const options = payload.options || {};
    const run = (t, p, prog) => exec(t, p, prog, job);
    if (type === 'optimize') return runOptimize(job, payload, options, onProgress, run, n);
    if (type === 'walkForward') return runWalkForward(payload, options, onProgress, run, n);
    if (type === 'monteCarlo') return runMonteCarlo(payload, options, onProgress, run, n);
    if (type === 'portfolio' && options.grid) return runPortfolioSweep(payload, options, onProgress, run, n);
    return run(type, payload, onProgress);
  }

  function status() {
    return { size, workers: slots.length, busy: slots.filter((s) => s.busy).length, queued: queue.length, jobs: jobs.size };
  }

  function cancelAll(reason = 'Cancelled') {
    for (const job of [...jobs.values()]) { const err = Object.assign(new Error(reason), { cancelled: true }); stopJob(job, err); job.fail(err); }
  }

  function close() {
    cancelAll('Server shutting down');
    closed = true;
    for (const s of slots) { try { s.worker.terminate(); } catch { /* gone */ } try { s.port.close(); } catch { /* closed */ } }
    slots.length = 0;
  }

  return { runJob, exec, status, cancelAll, close, size };
}

/** Progress aggregator over several chunks: report(chunkIndex)(done, total). */
function aggregate(total, onProgress) {
  const done = new Map();
  let sum = 0, last = 0;
  return (key) => (d) => {
    sum += d - (done.get(key) || 0);
    done.set(key, d);
    const now = Date.now();
    if (now - last >= 50 || sum >= total) { last = now; onProgress(Math.min(sum, total), total); }
  };
}

/** A portfolio strategy (section 12) runs on a panel: those optimize / walk-forward jobs go to one worker unsplit. */
export const isPortfolioJob = (payload) => !!payload.panel || /export\s+const\s+kind\s*=\s*['"]portfolio['"]/.test(String(payload.code || ''));

async function runOptimize(job, payload, options, onProgress, run, workers) {
  const bars = payload.bars;
  if (!bars || isPortfolioJob(payload)) return run('optimize', payload, onProgress); // let the worker report "No price data loaded"
  const grid = options.grid || payload.grid;
  const plan = planOptimize(bars, grid, payload.config || {}, options, workers);
  if (plan.single) return run('optimize', payload, onProgress);
  const { combos, split, cfg, chunks } = plan;
  const total = combos.length + (split.oos ? 1 : 0);
  const prog = aggregate(total, onProgress);
  const base = { bars, code: payload.code, params: payload.params || {}, config: { ...cfg, range: split.is }, objective: options.objective || 'sharpe', minTrades: options.minTrades || 0 };
  const parts = await Promise.all(chunks.map(([a, b], k) =>
    run('optChunk', { ...base, combos: combos.slice(a, b) }, prog(k)).then((r) => r.rows)));
  const out = mergeOptimize(parts, { minTrades: base.minTrades, split });
  if (out.best && split.oos) {
    out.oos = await run('run', { bars, code: payload.code, params: { ...base.params, ...out.best.params }, config: { ...cfg, range: split.oos } });
    onProgress(total, total);
  }
  out.split = { chunks: chunks.length, workers };
  return out;
}

async function runWalkForward(payload, options, onProgress, run, workers) {
  const bars = payload.bars;
  if (!bars || workers <= 1 || isPortfolioJob(payload)) return run('walkForward', payload, onProgress);
  const grid = options.grid || payload.grid;
  const plan = planWalkForward(bars, grid, payload.config || {}, options);
  const { cfg, combos, layout } = plan;
  if (layout.length * combos.length < 8) return run('walkForward', payload, onProgress);
  const t = bars.t;
  const total = layout.length * combos.length;
  const prog = aggregate(total, onProgress);
  const objective = options.objective || 'sharpe', minTrades = options.minTrades || 0, baseParams = payload.params || {};
  const benchP = run('bench', { bars, config: { ...cfg, range: { from: t[layout[0].testStart], to: t[layout[layout.length - 1].testEnd] } } });
  const tasks = walkForwardTrainTasks(layout, combos.length, workers);
  const answers = await Promise.all(tasks.map((tk, k) => {
    const w = layout[tk.window];
    return run('wfTrain', {
      bars, code: payload.code, params: baseParams, objective, minTrades, combos: combos.slice(tk.from, tk.to),
      config: { ...cfg, range: { from: t[w.trainStart], to: t[w.trainEnd] } },
    }, prog(k)).then((r) => ({ ...r, window: tk.window, from: tk.from }));
  }));
  const bests = mergeWalkForwardTraining(layout.length, answers, combos);
  // test segments in order: each starts with the capital the previous one ended with
  const segs = [];
  let capital = cfg.initialCapital;
  for (let k = 0; k < layout.length; k++) {
    const w = layout[k];
    const best = bests[k];
    const useParams = best && capital > 0;
    const seg = await run('wfTest', {
      bars, code: payload.code, baseParams, params: useParams ? best.params : null,
      config: { ...cfg, initialCapital: useParams ? capital : Math.max(capital, 1e-9), range: { from: t[w.testStart], to: t[w.testEnd] } },
    });
    segs.push(seg);
    capital = seg.equity[seg.equity.length - 1];
  }
  const out = stitchWalkForward(bars, plan, bests, segs, await benchP);
  out.split = { tasks: tasks.length, workers };
  return out;
}

async function runMonteCarlo(payload, options, onProgress, run, workers) {
  const result = options.result || payload.result;
  if (!result) return run('monteCarlo', payload, onProgress);
  // only trades and config are read: never ship the equity arrays to the workers. A bounded result (cut trade list,
  // engine/result-bounds.js) carries every trade's return as tradeReturns instead.
  const given = result.tradeReturns && result.tradeReturns.length ? Float64Array.from(result.tradeReturns) : null;
  const slim = given
    ? { trades: [], tradeReturns: given, config: { initialCapital: result.config?.initialCapital } }
    : { trades: (result.trades || []).map((x) => ({ pnl: x.pnl, equityAtEntry: x.equityAtEntry, pnlPct: x.pnlPct })), config: { initialCapital: result.config?.initialCapital } };
  const plan = planMonteCarlo(options, workers);
  if (plan.single) return run('monteCarlo', { ...payload, bars: undefined, options: { ...options, result: slim } }, onProgress);
  const rets = given || Float64Array.from(slim.trades.map(tradeReturn));
  if (!rets.length) throw new Error('Monte Carlo needs at least one trade');
  const initialCapital = options.initialCapital ?? result.config?.initialCapital ?? 10000;
  const total = plan.chunks.reduce((a, c) => a + c.runs, 0);
  const prog = aggregate(total, onProgress);
  const parts = await Promise.all(plan.chunks.map((c, k) => run('mcChunk', {
    rets, runs: c.runs, seed: c.seed, method: options.method || 'bootstrap', ruinDrawdown: options.ruinDrawdown ?? 0.5, initialCapital,
  }, prog(k))));
  const out = mergeMonteCarlo(parts, rets.length);
  out.split = { chunks: parts.length, workers };
  return out;
}

async function runPortfolioSweep(payload, options, onProgress, run, workers) {
  const { grid, ...rest } = options;
  const plan = planPortfolioSweep(grid, workers, options);
  const prog = aggregate(plan.combos.length, onProgress);
  const inner = { ...payload, options: rest };
  // the panel rides at the top level so each worker receives it once (pump() skips a panel the worker already holds)
  const parts = await Promise.all(plan.chunks.map(([a, b], k) => run('pfSweep', {
    bars: payload.bars, panel: payload.panel, payload: { ...inner, bars: undefined, panel: undefined }, combos: plan.combos.slice(a, b), objective: options.objective || 'sharpe',
  }, prog(k)).then((r) => r.rows)));
  return mergePortfolioSweep(parts, { minTrades: options.minTrades || 0 });
}
