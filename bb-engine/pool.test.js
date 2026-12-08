// Pool + job splitting under bun, with in-process fake workers running the real worker-tasks handler.
// The split optimize / walk-forward must return exactly what the single-threaded engine returns.
import { describe, expect, test } from 'bun:test';
import { createPool, defaultPoolSize } from './pool.js';
import { createTaskHandler } from './worker-tasks.js';
import { chunkRanges, planMonteCarlo, mcSteps, walkForwardTrainTasks, mergeWalkForwardTraining, bestRowIndex } from './split.js';
import * as ind from '../src/backtest-beast/indicators/index.js';
import { optimize } from '../src/backtest-beast/engine/optimize.js';
import { walkForward } from '../src/backtest-beast/engine/walkforward.js';
import { monteCarlo } from '../src/backtest-beast/engine/montecarlo.js';
import { randomBars } from '../src/backtest-beast/engine/test-helpers.js';

const SMA = `// @name SMA cross
export const params = { fast: { default: 10 }, slow: { default: 30 } };
export function strategy({ data, ind, params, util }) {
  return util.where(util.gt(ind.sma(data.c, params.fast), ind.sma(data.c, params.slow)), 1, 0);
}`;
const HANG = `export function strategy({ data }) { for (;;) {} }`;

/** Fake Worker: the real task handler, run in-process (asynchronously) behind the same MessagePort protocol. */
function fakeFactory(log = []) {
  return () => {
    const handle = createTaskHandler(ind);
    const w = {
      onmessage: null, onerror: null, dead: false,
      postMessage(msg) {
        const port = msg.port;
        port.onmessage = (ev) => {
          if (w.dead) return;
          log.push(ev.data.type);
          if (ev.data.code === HANG) return; // never answers: only terminate() ends it
          setTimeout(() => { if (!w.dead) handle(ev.data, (m) => { if (!w.dead) port.postMessage(m); }); }, 0);
        };
      },
      terminate() { w.dead = true; },
    };
    return w;
  };
}

const bars = randomBars(800, { seed: 5 });
const config = { commissionPct: 0.0005, slippagePct: 0.0002 };
const grid = { fast: { from: 5, to: 14, step: 1 }, slow: { from: 20, to: 60, step: 5 } }; // 90 combinations

const strip = (x) => JSON.parse(JSON.stringify(x, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : k === 'ms' ? 0 : v)));

describe('split helpers', () => {
  test('chunkRanges covers [0,n) with no empty chunk', () => {
    expect(chunkRanges(10, 3)).toEqual([[0, 3], [3, 6], [6, 10]]);
    expect(chunkRanges(2, 8)).toEqual([[0, 1], [1, 2]]);
    expect(chunkRanges(0, 4)).toEqual([]);
  });
  test('pool size = threads - 2, at least 1', () => {
    expect(defaultPoolSize(24)).toBe(22);
    expect(defaultPoolSize(2)).toBe(1);
    expect(defaultPoolSize(0)).toBe(1);
  });
  test('Monte Carlo plan: small runs stay single, big ones split with distinct seeds', () => {
    expect(planMonteCarlo({ runs: 1000 }, 22).single).toBe(true);
    const p = planMonteCarlo({ runs: 10000, seed: 1 }, 4);
    expect(p.single).toBe(false);
    expect(p.chunks.reduce((a, c) => a + c.runs, 0)).toBe(10000);
    expect(new Set(p.chunks.map((c) => c.seed)).size).toBe(4);
    expect(() => planMonteCarlo({ runs: 1e7 }, 4)).toThrow(/limited/);
    expect(mcSteps(3)).toEqual([0, 1, 2, 3]);
  });
  test('walk-forward training merge keeps the first best combination', () => {
    const tasks = walkForwardTrainTasks([{}, {}], 10, 4);
    expect(tasks.filter((t) => t.window === 0).map((t) => [t.from, t.to])).toEqual([[0, 2], [2, 5], [5, 7], [7, 10]]);
    expect(tasks.length).toBe(8);
    const combos = Array.from({ length: 10 }, (_, i) => ({ p: i }));
    const best = mergeWalkForwardTraining(2, [
      { window: 0, from: 5, bestIndex: 0, score: 2, metrics: { m: 'b' } },
      { window: 0, from: 0, bestIndex: 3, score: 2, metrics: { m: 'a' } },
      { window: 1, from: 0, bestIndex: -1, score: -Infinity, metrics: null },
    ], combos);
    expect(best[0]).toEqual({ params: { p: 3 }, metrics: { m: 'a' } }); // tie -> earlier combination
    expect(best[1]).toBe(null);
    expect(bestRowIndex([{ metrics: { trades: 0 }, score: 9 }, { metrics: { trades: 5 }, score: 1 }], 1)).toBe(1);
  });
});

describe('pool jobs (fake workers)', () => {
  test('run goes to one worker unchanged', async () => {
    const pool = createPool({ size: 3, createWorker: fakeFactory() });
    const r = await pool.runJob('run', { bars, code: SMA, params: {}, config });
    expect(r.metrics.trades).toBeGreaterThan(0);
    expect(r.meta.name).toBe('SMA cross');
    pool.close();
  });

  test('split optimize == engine optimize (with out-of-sample)', async () => {
    const log = [];
    const pool = createPool({ size: 4, createWorker: fakeFactory(log) });
    const options = { grid, objective: 'sharpe', minTrades: 3, isFraction: 0.7 };
    const progress = [];
    const got = await pool.runJob('optimize', { bars, code: SMA, params: {}, config, options }, (d, t) => progress.push([d, t]));
    const want = optimize(bars, SMA, grid, config, { ...options, ind });
    expect(log.filter((t) => t === 'optChunk').length).toBe(12); // 4 workers x 3 chunks
    expect(got.split.chunks).toBe(12);
    expect(got.trials).toBe(90);
    expect(strip(got.rows)).toEqual(strip(want.rows));
    expect(strip(got.best)).toEqual(strip(want.best));
    expect(got.deflatedSharpe).toBe(want.deflatedSharpe);
    expect(strip(got.oos.metrics)).toEqual(strip(want.oos.metrics));
    expect(got.oos.equity.length).toBe(want.oos.equity.length);
    expect(progress[progress.length - 1]).toEqual([91, 91]);
    pool.close();
  });

  test('split walk-forward == engine walk-forward', async () => {
    const pool = createPool({ size: 4, createWorker: fakeFactory() });
    const options = { grid, trainBars: 200, testBars: 100, objective: 'sharpe', minTrades: 2 };
    const got = await pool.runJob('walkForward', { bars, code: SMA, params: {}, config, options });
    const want = walkForward(bars, SMA, grid, config, { ...options, ind });
    expect(got.windows.length).toBe(want.windows.length);
    expect(strip(got.windows.map((w) => [w.params, w.isMetrics, w.trainFrom, w.testTo]))).toEqual(strip(want.windows.map((w) => [w.params, w.isMetrics, w.trainFrom, w.testTo])));
    expect(strip(got.equity)).toEqual(strip(want.equity));
    expect(strip(got.trades)).toEqual(strip(want.trades));
    expect(strip(got.metrics)).toEqual(strip(want.metrics));
    expect(got.efficiency).toBe(want.efficiency);
    expect(got.warnings).toEqual(want.warnings);
    pool.close();
  });

  test('Monte Carlo: small runs match the engine exactly; big runs split and stay sane', async () => {
    const pool = createPool({ size: 4, createWorker: fakeFactory() });
    const result = await pool.runJob('run', { bars, code: SMA, params: {}, config });
    const small = await pool.runJob('monteCarlo', { options: { result, runs: 500, seed: 3 } });
    expect(strip(small)).toEqual(strip(monteCarlo(result, { runs: 500, seed: 3 })));
    const big = await pool.runJob('monteCarlo', { options: { result, runs: 8000, seed: 3, method: 'bootstrap' } });
    const ref = monteCarlo(result, { runs: 8000, seed: 3 });
    expect(big.runs).toBe(8000);
    expect(big.split.chunks).toBe(4);
    expect(big.steps).toEqual(ref.steps);
    expect(big.bands.p50.length).toBe(ref.bands.p50.length);
    expect(Math.abs(big.finalEquity.p50 / ref.finalEquity.p50 - 1)).toBeLessThan(0.05); // same distribution
    // shuffle: final equity is identical in every run, split or not
    const sh = await pool.runJob('monteCarlo', { options: { result, runs: 8000, method: 'shuffle' } });
    expect(sh.finalEquity.p5).toBeCloseTo(monteCarlo(result, { runs: 10, method: 'shuffle' }).finalEquity.p50, 6);
    pool.close();
  });

  test('strategy errors come back with their line', async () => {
    const pool = createPool({ size: 2, createWorker: fakeFactory() });
    await expect(pool.runJob('optimize', { bars, code: 'export function strategy( {', config, options: { grid } })).rejects.toThrow(/Syntax error/);
    pool.close();
  });

  test('cancel stops a running job, the worker is replaced, the pool keeps working', async () => {
    const pool = createPool({ size: 1, createWorker: fakeFactory() });
    const job = pool.runJob('run', { bars, code: HANG, config });
    await new Promise((r) => setTimeout(r, 5));
    expect(pool.status().busy).toBe(1);
    job.cancel();
    const err = await job.catch((e) => e);
    expect(err.cancelled).toBe(true);
    const r = await pool.runJob('run', { bars, code: SMA, config });
    expect(r.metrics.trades).toBeGreaterThan(0);
    expect(pool.status().jobs).toBe(0);
    pool.close();
  });

  test('wall limit stops a job', async () => {
    const pool = createPool({ size: 1, createWorker: fakeFactory(), wallMs: 30 });
    const err = await pool.runJob('run', { bars, code: HANG, config }).catch((e) => e);
    expect(err.timeout).toBe(true);
    expect(err.message).toMatch(/wall limit/);
    pool.close();
  });

  test('queued tasks wait for a free worker; bars are sent once per worker', async () => {
    const sent = [];
    const factory = () => {
      const inner = fakeFactory()();
      const post = inner.postMessage.bind(inner);
      inner.postMessage = (msg) => {
        post(msg);
        const orig = msg.port.onmessage;
        msg.port.onmessage = (ev) => { sent.push(!!ev.data.bars); orig(ev); };
      };
      return inner;
    };
    const pool = createPool({ size: 2, createWorker: factory });
    const jobs = Array.from({ length: 6 }, () => pool.runJob('run', { bars, code: SMA, config }));
    expect(pool.status().queued).toBe(4);
    await Promise.all(jobs);
    expect(sent.filter(Boolean).length).toBe(2); // the other 4 reused the worker's copy
    pool.close();
  });
});
