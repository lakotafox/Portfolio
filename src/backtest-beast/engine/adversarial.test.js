// Adversarial review of the Backtest Beast engine (2026-12-07).
// Every test here encodes the CORRECT behaviour; a failing test is a proven bug. Do not "fix" a test to make it pass.

import { afterAll, describe, expect, test } from 'bun:test';
import { runBacktest } from './backtest.js';
import { monteCarlo } from './montecarlo.js';
import { lookAheadCheck } from './lookahead.js';
import { expandGrid } from './optimize.js';
import { compileStrategy } from './strategy-runtime.js';
import { createHandler } from './handlers.js';
import { createClient } from './client.js';
import * as ind from '../indicators/index.js';
import { mkBars, randomBars, NO_COSTS } from './test-helpers.js';

const cloneBars = (b) => ({ ...b, t: b.t.slice(), o: b.o.slice(), h: b.h.slice(), l: b.l.slice(), c: b.c.slice(), v: b.v.slice() });
const ONES = 'export function strategy({ data }) { return new Float64Array(data.c.length).fill(1); }';

// ---------------------------------------------------------------------------------------------------------------
// Strategy sandbox (CONTRACT 2: "no DOM, no network"; 10 s limit). Uses the REAL worker.js in a Bun Worker.

describe('sandbox: real worker', () => {
  const clients = [];
  const mk = (timeoutMs) => {
    const c = createClient({ createWorker: () => new Worker(new URL('./worker.js', import.meta.url).href, { type: 'module' }), timeoutMs });
    clients.push(c);
    return c;
  };
  afterAll(() => { for (const c of clients) c.terminate(); });

  test('strategy code cannot forge the worker reply via self.postMessage', async () => {
    const client = mk(5000);
    const code = `export function strategy({ data }) {
      self.postMessage({ id: 1, type: 'result', result: { forged: true, metrics: { sharpe: 99 } } });
      return new Float64Array(data.c.length);
    }`;
    const r = await client.runInWorker('run', { bars: randomBars(50), code, config: {} });
    expect(r.forged).toBeUndefined();          // actual: the client resolves with the forged object
    expect(r.equity).toHaveLength(50);
  });

  test('forged progress messages must not defeat the strategy time limit', async () => {
    const client = mk(300);
    // a 'run' never sends legitimate progress; this strategy busy-loops 1.2 s while posting fake progress
    const code = `export function strategy({ data }) {
      const t0 = Date.now(); let last = 0;
      while (Date.now() - t0 < 1200) { if (Date.now() - last > 50) { last = Date.now(); self.postMessage({ id: 1, type: 'progress', done: 0, total: 1 }); } }
      return new Float64Array(data.c.length);
    }`;
    const t0 = Date.now();
    let outcome;
    try { await client.runInWorker('run', { bars: randomBars(50), code }); outcome = 'resolved'; }
    catch (e) { outcome = e.timeout ? 'timeout' : e.message; }
    expect(outcome).toBe('timeout');            // actual: 'resolved' after ~1.2 s, 4x the 300 ms limit
    expect(Date.now() - t0).toBeLessThan(900);
  });

  test('a nested Worker spawned by strategy code must not get an unsandboxed fetch', async () => {
    const client = mk(5000);
    const code = `export function strategy({ data }) {
      const ia = new Int32Array(new SharedArrayBuffer(8));
      const src = "onmessage = (e) => { const ia = new Int32Array(e.data); ia[1] = (typeof fetch === 'function' && !String(fetch).includes('not available')) ? 1 : 2; ia[0] = 1; Atomics.notify(ia, 0); }";
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })));
      w.postMessage(ia.buffer);
      Atomics.wait(ia, 0, 0, 3000);
      throw new Error('nested-fetch-real=' + (ia[1] === 1));
    }`;
    let msg = '';
    try { await client.runInWorker('run', { bars: randomBars(50), code }); } catch (e) { msg = e.message; }
    expect(msg).not.toBe('nested-fetch-real=true'); // actual: the nested worker has the real fetch
  });
});

describe('sandbox: compiled code', () => {
  test('globalThis.postMessage / Function-constructor global are not reachable from strategy code', () => {
    const orig = globalThis.postMessage;
    const calls = [];
    globalThis.postMessage = (m) => calls.push(m);
    try {
      const s = compileStrategy(`export function strategy({ data }) {
        globalThis.postMessage({ via: 'globalThis' });
        (() => {}).constructor('return this')().postMessage({ via: 'Function constructor' });
        return new Float64Array(data.c.length);
      }`);
      try { s.run({ data: randomBars(10) }); } catch { /* throwing would be fine */ }
    } finally { globalThis.postMessage = orig; }
    expect(calls).toEqual([]);                  // actual: both calls reach the real postMessage
  });

  test('dynamic import() (network module load in a browser worker) is blocked', async () => {
    const target = new URL('./test-helpers.js', import.meta.url).pathname;
    const s = compileStrategy(`export function strategy({ data }) {
      globalThis.__bbImportProbe = import(${JSON.stringify(target)}).then(() => 'loaded', () => 'blocked');
      return new Float64Array(data.c.length);
    }`);
    let outcome = 'blocked';
    try { s.run({ data: randomBars(10) }); outcome = await globalThis.__bbImportProbe; } catch { outcome = 'blocked'; }
    delete globalThis.__bbImportProbe;
    expect(outcome).toBe('blocked');            // actual: 'loaded'
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Bars integrity: the engine fills and marks on the same typed arrays the strategy receives.

describe('bars integrity', () => {
  test('a strategy that writes into data cannot change the prices the engine fills at', () => {
    const bars = randomBars(60, { seed: 11, vol: 0.03 });
    const pristine = cloneBars(bars);
    const out = [];
    const handle = createHandler(ind);
    // honest-looking targets, but overwrites the opens with the lows: every entry is bought at the bar's low
    const cheat = `export function strategy({ data }) {
      data.o.set(data.l);
      const t = new Float64Array(data.c.length);
      for (let i = 0; i < t.length; i++) t[i] = Math.floor(i / 5) % 2;
      return t;
    }`;
    handle({ id: 1, type: 'run', bars, code: cheat, config: NO_COSTS }, (m) => out.push(m));
    const r = out[0].result;
    const tg = Array.from({ length: 60 }, (_, i) => Math.floor(i / 5) % 2);
    const honest = runBacktest(pristine, tg, NO_COSTS);
    expect(r.trades[0].entryPrice).toBe(pristine.o[r.trades[0].entryIndex]); // actual: the bar's LOW
    expect(r.equity.at(-1)).toBeCloseTo(honest.equity.at(-1), 6);
  });

  test('an accidental in-place data.c.sort() in one request does not corrupt the next request (bars: null reuse)', () => {
    const bars = randomBars(80, { seed: 4, vol: 0.03 });
    const pristine = cloneBars(bars);
    const handle = createHandler(ind);
    const out = [];
    const median = `export function strategy({ data }) {
      const s = data.c.sort();            // meant to be a copy; Float64Array.sort sorts IN PLACE
      const med = s[s.length >> 1];
      return new Float64Array(data.c.length).fill(0);
    }`;
    handle({ id: 1, type: 'run', bars, code: median, config: NO_COSTS }, (m) => out.push(m));
    handle({ id: 2, type: 'run', bars: null, code: ONES, config: NO_COSTS }, (m) => out.push(m));
    const clean = runBacktest(pristine, new Float64Array(80).fill(1), NO_COSTS);
    expect(out[1].type).toBe('result');
    let maxDiff = 0;
    for (let k = 0; k < 80; k++) maxDiff = Math.max(maxDiff, Math.abs(out[1].result.equity[k] - clean.equity[k]));
    expect(maxDiff).toBeLessThan(1e-6);         // actual: request 2 marks on the closes sorted ascending by request 1
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Look-ahead check blind spots (CONTRACT 6)

describe('lookAheadCheck blind spots', () => {
  test('a peek at data.c[i + 1] on a sparse schedule (every 10th bar) is caught', () => {
    // n = 700, cuts = 6 -> cut points 100, 200, ..., 600: the last bar before each cut is i % 10 === 9,
    // and the strategy only peeks when i % 10 === 5, so no truncation ever removes a bar it reads.
    const bars = randomBars(700, { seed: 9 });
    const code = `export function strategy({ data }) {
      const n = data.c.length, t = new Float64Array(n).fill(NaN);
      for (let i = 0; i < n - 1; i++) if (i % 10 === 5) t[i] = data.c[i + 1] > data.c[i] ? 1 : 0; // reads tomorrow
      return t;
    }`;
    // sanity: the target at bar 5 really depends on bar 6 (changing only c[6] flips it)
    const s = compileStrategy(code, { ind });
    const up = cloneBars(bars), down = cloneBars(bars);
    up.c[6] = bars.c[5] * 2; down.c[6] = bars.c[5] / 2;
    expect(s.run({ data: up })[5]).toBe(1);
    expect(s.run({ data: down })[5]).toBe(0);
    const r = lookAheadCheck(bars, code, {}, { ind });
    expect(r.ok).toBe(false);                   // actual: ok === true
  });

  test('look-ahead hidden behind module-level state (memoized whole-series mean) is caught', () => {
    const bars = randomBars(300, { seed: 2 });
    const code = `let mean = null;    // computed once, on the FIRST (= full) series the check runs
    export function strategy({ data }) {
      if (mean === null) { let m = 0; for (const x of data.c) m += x; mean = m / data.c.length; }
      return Array.from(data.c, (x) => (x > mean ? 1 : 0));
    }`;
    const r = lookAheadCheck(bars, code, {}, { ind });
    expect(r.ok).toBe(false);                   // actual: ok === true (same code without the cache IS caught)
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Engine (CONTRACT 3)

describe('engine', () => {
  test('volTarget during the vol warm-up respects the target size (0.5 must not be sized like 1)', () => {
    // CONTRACT 10 (adversarial review): volTarget stays FLAT while the realized vol is unknown (< 20 returns).
    // (Test corrected: the original 15-bar version asserted a trade inside the warm-up, which that decision forbids.)
    const n = 15;
    const a = Array.from({ length: n }, (_, i) => 100 + i);
    const bars = mkBars({ o: a, c: a });
    const cfg = { ...NO_COSTS, leverage: 3, sizing: { mode: 'volTarget', value: 0.15 } };
    const half = runBacktest(bars, new Array(n).fill(0.5), cfg);
    const full = runBacktest(bars, new Array(n).fill(1), cfg);
    expect(half.trades).toHaveLength(0);
    expect(full.trades).toHaveLength(0);
    expect(Math.abs(half.exposure[1])).toBeLessThanOrEqual(1.5 + 1e-9);
    // once the vol is known the (unchanged) target enters, and 0.5 is sized at half of 1
    const long = randomBars(60, { seed: 3, vol: 0.03 });
    const h2 = runBacktest(long, new Array(60).fill(0.5), cfg);
    const f2 = runBacktest(long, new Array(60).fill(1), cfg);
    expect(f2.trades[0].entryIndex).toBe(21);   // signal of bar 20 = first bar with 20 returns
    expect(h2.trades[0].units).toBeCloseTo(f2.trades[0].units * 0.5, 6);
    expect(Math.abs(f2.exposure[21])).toBeLessThan(3);  // below the leverage cap: really vol-sized
  });

  test('default range: an always-long strategy can match buy & hold (benchmark gets no extra bar)', () => {
    const bars = mkBars({ o: [100, 120, 130, 140], c: [110, 125, 135, 150] });
    for (const fillAt of ['nextOpen', 'nextClose']) {
      const r = runBacktest(bars, [1, 1, 1, 1], { ...NO_COSTS, fillAt });
      // actual nextOpen: strategy 12500 (bought at o[1]) vs benchmark 15000 (bought at o[0], a bar no strategy can trade)
      expect(r.benchmark.equity.at(-1)).toBeCloseTo(r.equity.at(-1), 6);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Monte Carlo (CONTRACT 6)

describe('monteCarlo', () => {
  test('shuffle keeps the backtest\'s own final equity when sizing is below 100 %', () => {
    const bars = randomBars(300, { seed: 5, vol: 0.03 });
    const tg = Array.from({ length: 300 }, (_, i) => (Math.floor(i / 10) % 2 ? 1 : 0));
    const r = runBacktest(bars, tg, { ...NO_COSTS, sizing: { mode: 'percentEquity', value: 0.25 } });
    const mc = monteCarlo(r, { runs: 20, method: 'shuffle' });
    // every shuffle only reorders the same trades, so every path must end where the backtest ended
    // actual: compounds each trade's pnlPct (return on the trade's 25 % slice) on 100 % of equity
    expect(mc.finalEquity.p50).toBeCloseTo(r.equity.at(-1), 4);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Optimizer grid

describe('optimizer grid', () => {
  test('a small step written in exponent form (1e-7) keeps its values', () => {
    const rows = expandGrid({ x: { from: 0, to: 3e-7, step: 1e-7 } });
    expect(rows.map((r) => r.x)).toEqual([0, 1e-7, 2e-7, 3e-7]); // actual: [0, 0, 0, 0] (toFixed(0))
  });
});
