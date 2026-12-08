import { describe, expect, test } from 'bun:test';
import { runPortfolio } from './portfolio.js';
import { monteCarlo } from './montecarlo.js';
import { boundResult, boundWeights, monteCarloSource, WIRE_LIMITS } from './result-bounds.js';
import { mkPanel } from './test-helpers.js';
import { packMessage, unpackMessage } from '../remote/wire.js';
import { groupSeries } from '../ui/portfolio-util.js';

/** Deterministic random panel: S symbols, n bars, some listed late, some delisted early. */
function randomPanel(S, n, seed = 3) {
  let x = seed >>> 0;
  const rnd = () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296; };
  const symbols = [], c = [];
  for (let k = 0; k < S; k++) {
    symbols.push(`S${k}`);
    const from = k % 7 === 0 ? Math.floor(rnd() * n * 0.3) : 0;
    const to = k % 11 === 0 ? n - Math.floor(rnd() * n * 0.3) : n;
    let p = 50 + rnd() * 100;
    const a = [];
    for (let i = 0; i < n; i++) { p *= 1 + (rnd() - 0.5) * 0.04; a.push(i >= from && i < to ? p : NaN); }
    c.push(a);
  }
  return mkPanel({ symbols, c });
}

/** Rotation weights: every 5 bars hold 4 symbols picked by a moving rule (1/4 each), only where alive. */
function rotation(panel) {
  const S = panel.symbols.length, n = panel.t.length;
  const w = panel.symbols.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    const base = Math.floor(i / 5) * 7;
    let held = 0;
    for (let j = 0; j < S && held < 4; j++) {
      const k = (base + j * 13) % S;
      if (panel.alive[k][i]) { w[k][i] = 0.25; held++; }
    }
  }
  return w;
}

describe('bounded results for the wire (section 16)', () => {
  const panel = randomPanel(120, 1500);
  const res = runPortfolio(panel, rotation(panel), { rebalance: 'bar', commissionPct: 0.0005 });

  test('the engine result really is unbounded (premise)', () => {
    expect(res.weights.w.length).toBe(120);
    expect(res.trades.length).toBeGreaterThan(500);
  });

  test('weights: top N by mean |w| in panel order, the rest summed into others', () => {
    const w = boundWeights(res.weights, 30);
    expect(w.symbols.length).toBeLessThanOrEqual(30);
    expect(w.w.length).toBe(w.symbols.length);
    expect(w.totalSymbols).toBe(120);
    expect(Array.from(w.symbolIndex)).toEqual([...w.symbolIndex].sort((a, b) => a - b));
    expect(w.symbols).toEqual(Array.from(w.symbolIndex, (k) => res.weights.symbols[k]));
    expect(w.times).toBe(res.weights.times); // samples untouched
    expect(w.others.length).toBe(res.weights.times.length);
    // kept + others = all, per sample
    for (let i = 0; i < w.others.length; i += 37) {
      let all = 0, kept = w.others[i];
      for (const a of res.weights.w) all += a[i];
      for (const a of w.w) kept += a[i];
      expect(kept).toBeCloseTo(all, 10);
    }
    // the kept ones are the heaviest
    const mean = (a) => a.reduce((s, x) => s + Math.abs(x), 0) / a.length;
    const minKept = Math.min(...w.w.map(mean));
    const keptSet = new Set(w.symbolIndex);
    for (let k = 0; k < 120; k++) if (!keptSet.has(k)) expect(mean(res.weights.w[k])).toBeLessThanOrEqual(minKept + 1e-15);
    expect(w.othersCount).toBeGreaterThan(0);
    // the chart folds BB's others into its own "Other"
    const groups = groupSeries(w.symbols, w.w, 7, { values: w.others, count: w.othersCount });
    expect(groups.length).toBe(7);
    expect(groups[6].name).toBe(`Other (${w.symbols.length - 6 + w.othersCount})`);
  });

  test('trades: the most recent N, total count, every trade return, cut info', () => {
    const { result: b, trades: full } = boundResult('portfolio', res, { maxTrades: 200 });
    expect(full).toBe(res.trades);
    expect(b.trades.length).toBe(200);
    expect(b.trades[0]).toBe(res.trades[res.trades.length - 200]);
    expect(b.trades[199]).toBe(res.trades[res.trades.length - 1]);
    expect(b.tradesTotal).toBe(res.trades.length);
    expect(b.tradesCut).toEqual({ total: res.trades.length, sent: 200, from: res.trades.length - 200 });
    expect(b.tradeReturns.length).toBe(res.trades.length);
    // per-bar series and metrics are the engine's own
    expect(b.equity).toBe(res.equity);
    expect(b.metrics).toBe(res.metrics);
    expect(b.contrib.length).toBe(120); // one row per symbol
    // Monte Carlo on the bounded result = Monte Carlo on every trade
    const mcFull = monteCarlo({ trades: res.trades, config: res.config }, { runs: 300, seed: 9 });
    const mcCut = monteCarlo(monteCarloSource(b), { runs: 300, seed: 9 });
    expect(mcCut.finalEquity).toEqual(mcFull.finalEquity);
    expect(mcCut.trades).toBe(res.trades.length);
    // the original result is not modified
    expect(res.trades.length).toBe(b.tradesTotal);
    expect(res.weights.w.length).toBe(120);
  });

  test('size: bounded binary is a fraction of the unbounded one; exposure and netExposure travel once', () => {
    const { result: b } = boundResult('portfolio', res, { maxTrades: 200 });
    const before = packMessage(res).byteLength;
    const after = packMessage(b).byteLength;
    expect(after).toBeLessThan(before / 2);
    const back = unpackMessage(packMessage(b));
    expect(back.netExposure).toBe(back.exposure);
    expect(Array.from(back.equity)).toEqual(Array.from(res.equity));
    expect(back.weights.others.length).toBe(res.weights.times.length);
  });

  test('small results pass through unchanged (same object)', () => {
    const small = mkPanel({ symbols: ['A', 'B'], c: [[1, 2, 3, 4, 5, 6], [2, 2, 3, 3, 4, 4]] });
    const r = runPortfolio(small, [new Float64Array(6).fill(0.5), new Float64Array(6).fill(0.5)]);
    const out = boundResult('portfolio', r);
    expect(out.result).toBe(r);
    expect(out.trades).toBe(null);
    expect(boundResult('loadBars', null).result).toBe(null);
  });

  test("an optimizer's out-of-sample run is bounded too", () => {
    const out = boundResult('optimize', { rows: [], oos: res }, { maxTrades: 10, maxSymbols: 5 });
    expect(out.result.oos.trades.length).toBe(10);
    expect(out.result.oos.weights.w.length).toBeLessThanOrEqual(5);
    expect(out.trades).toBe(null); // nothing cut at the top level
  });
});
