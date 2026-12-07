import { describe, expect, test } from 'bun:test';
import { optimize, expandGrid, objectiveValue, splitRange } from './optimize.js';
import { walkForward } from './walkforward.js';
import { monteCarlo } from './montecarlo.js';
import { lookAheadCheck } from './lookahead.js';
import { runBacktest } from './backtest.js';
import { randomBars, indStub } from './test-helpers.js';

const SMA = `// @name SMA trend
export const params = { n: { default: 10, min: 2, max: 50, step: 1 }, side: { default: 1 } };
export function strategy({ data, ind, params, util }) {
  return util.where(util.gt(data.c, ind.sma(data.c, params.n)), params.side, 0);
}`;

const bars = randomBars(600, { seed: 11 });
const cfg = { commissionPct: 0.0005, slippagePct: 0.0002 };

describe('optimize', () => {
  test('grid expansion, float-safe values, cap', () => {
    expect(expandGrid({ a: { from: 0.1, to: 0.3, step: 0.1 } }).map((p) => p.a)).toEqual([0.1, 0.2, 0.3]);
    expect(expandGrid({ a: { from: 1, to: 3, step: 1 }, b: { from: 10, to: 20, step: 10 } })).toHaveLength(6);
    expect(() => expandGrid({ a: { from: 1, to: 100, step: 1 }, b: { from: 1, to: 100, step: 1 } })).toThrow(/5000/);
    expect(() => expandGrid({})).toThrow();
  });

  test('objectives', () => {
    expect(objectiveValue({ totalReturn: 0.2, maxDrawdown: -0.1 }, 'returnOverMaxDD')).toBeCloseTo(2, 12);
    expect(objectiveValue({ sharpe: NaN }, 'sharpe')).toBe(-Infinity);
    expect(() => objectiveValue({}, 'nope')).toThrow();
  });

  test('every combination is evaluated and the best maximizes the objective', () => {
    const done = [];
    const res = optimize(bars, SMA, { n: { from: 5, to: 30, step: 5 } }, cfg, { objective: 'sharpe', ind: indStub }, (d, t) => done.push([d, t]));
    expect(res.trials).toBe(6);
    expect(res.rows).toHaveLength(6);
    const max = Math.max(...res.rows.map((r) => r.metrics.sharpe));
    expect(res.best.metrics.sharpe).toBe(max);
    expect(done[done.length - 1]).toEqual([6, 6]);
    expect(res.deflatedSharpe).toBeGreaterThanOrEqual(0);
    expect(res.deflatedSharpe).toBeLessThanOrEqual(1);
    // row metrics equal a standalone backtest with the same params
    const row = res.rows[2];
    const one = runBacktest(bars, compileTargets(row.params.n), cfg);
    expect(row.metrics.sharpe).toBeCloseTo(one.metrics.sharpe, 12);
  });

  test('minTrades excludes rows from being best', () => {
    const res = optimize(bars, SMA, { n: { from: 5, to: 30, step: 5 } }, cfg, { minTrades: 1e9, ind: indStub });
    expect(res.best).toBeNull();
  });

  test('isFraction: in-sample on the first part, best params re-run out of sample', () => {
    const res = optimize(bars, SMA, { n: { from: 5, to: 20, step: 5 } }, cfg, { isFraction: 0.7, ind: indStub });
    const split = splitRange(bars, {}, 0.7);
    expect(split.is.to).toBe(bars.t[419]);
    expect(split.oos.from).toBe(bars.t[420]);
    expect(res.oos.startIndex).toBe(420);
    expect(res.oos.endIndex).toBe(599);
    expect(res.oos.equity).toHaveLength(180);
    expect(res.rows[0].metrics.bars).toBe(420);
  });
});

function compileTargets(n) {
  const s = indStub.sma(bars.c, n);
  return Array.from(bars.c, (x, i) => (x > s[i] ? 1 : 0));
}

describe('walkForward', () => {
  test('rolling windows, stitched out-of-sample equity with capital carried over', () => {
    const res = walkForward(bars, SMA, { n: { from: 5, to: 15, step: 5 } }, cfg, { trainBars: 200, testBars: 100, objective: 'totalReturn', ind: indStub });
    // test windows: 200-299, 300-399, 400-499, 500-599
    expect(res.windows).toHaveLength(4);
    expect(res.windows[0].trainFrom).toBe(bars.t[0]);
    expect(res.windows[1].trainFrom).toBe(bars.t[100]);
    expect(res.windows[3].testTo).toBe(bars.t[599]);
    expect(res.equity).toHaveLength(400);
    expect(res.startIndex).toBe(200);
    // each window's OOS segment starts from the previous segment's final equity
    let cap = 10000;
    for (const w of res.windows) cap *= 1 + w.oosMetrics.totalReturn;
    expect(res.equity[399]).toBeCloseTo(cap, 6);
    expect(res.metrics.totalReturn).toBeCloseTo(cap / 10000 - 1, 9);
    for (const w of res.windows) expect([5, 10, 15]).toContain(w.params.n);
  });

  test('anchored windows keep the train start', () => {
    const res = walkForward(bars, SMA, { n: { from: 5, to: 10, step: 5 } }, cfg, { trainBars: 300, testBars: 150, anchored: true, ind: indStub });
    expect(res.windows.map((w) => w.trainFrom)).toEqual([bars.t[0], bars.t[0]]);
    expect(res.windows[1].trainTo).toBe(bars.t[449]);
  });
});

describe('monteCarlo', () => {
  const result = { config: { initialCapital: 1000 }, trades: [0.1, -0.05, 0.2, -0.1, 0.05].map((p) => ({ pnlPct: p })) };

  test('shuffle: every run ends at E0 x prod(1 + r); drawdowns vary', () => {
    // 1000 x 1.1 x .95 x 1.2 x .9 x 1.05 = 1185.03
    const mc = monteCarlo(result, { runs: 200, method: 'shuffle' });
    expect(mc.finalEquity.p5).toBeCloseTo(1185.03, 6);
    expect(mc.finalEquity.p95).toBeCloseTo(1185.03, 6);
    expect(mc.maxDD.p5).toBeLessThanOrEqual(mc.maxDD.p95);
    // worst ordering: -.1 then -.05 first -> dd = .9 x .95 - 1 = -0.145; best: a single -.05 or -.1 after gains
    expect(mc.maxDD.p5).toBeGreaterThanOrEqual(-0.145 - 1e-12);
    expect(mc.bands.p50).toHaveLength(6);
    expect(mc.bands.p50[0]).toBe(1000);
  });

  test('bootstrap is reproducible with a seed and brackets the mean outcome', () => {
    const a = monteCarlo(result, { runs: 500, seed: 3 });
    const b = monteCarlo(result, { runs: 500, seed: 3 });
    expect(a).toEqual(b);
    expect(a.finalEquity.p5).toBeLessThan(a.finalEquity.p95);
  });

  test('probability of ruin', () => {
    const ruin = monteCarlo({ config: { initialCapital: 100 }, trades: [{ pnlPct: -0.6 }] }, { runs: 50 });
    expect(ruin.probRuin).toBe(1);
    expect(ruin.finalEquity.p50).toBeCloseTo(40, 9);
    const safe = monteCarlo({ config: { initialCapital: 100 }, trades: [{ pnlPct: 0.01 }] }, { runs: 50 });
    expect(safe.probRuin).toBe(0);
  });

  test('bands are thinned for long trade lists', () => {
    const many = { trades: Array.from({ length: 5000 }, (_, i) => ({ pnlPct: i % 2 ? 0.01 : -0.009 })) };
    const mc = monteCarlo(many, { runs: 20 });
    expect(mc.steps.length).toBeLessThanOrEqual(502);
    expect(mc.steps[mc.steps.length - 1]).toBe(5000);
    expect(mc.bands.p50).toHaveLength(mc.steps.length);
  });
});

describe('lookAheadCheck', () => {
  test('honest strategy passes', () => {
    const r = lookAheadCheck(bars, SMA, {}, { ind: indStub });
    expect(r.ok).toBe(true);
    expect(r.cutsChecked).toBe(54); // 600 bars: 6 evenly spaced + 48 seeded random cuts
    expect(r.heuristic).toBe(true);
  });
  test('negative shift is caught', () => {
    const code = 'export function strategy({ data, util }) { return util.where(util.gt(util.shift(data.c, -1), data.c), 1, 0); }';
    const r = lookAheadCheck(bars, code, {}, {});
    expect(r.ok).toBe(false);
    expect(r.firstBadIndex).toBeGreaterThan(0);
    expect(r.detail).toMatch(/future/);
  });
  test('whole-series normalization is caught', () => {
    const code = `export function strategy({ data }) {
      let m = 0; for (const x of data.c) m += x; m /= data.c.length;   // mean of the WHOLE series
      return Array.from(data.c, (x) => (x > m ? 1 : 0));
    }`;
    const r = lookAheadCheck(bars, code, {}, {});
    expect(r.ok).toBe(false);
  });
});
