import { test, expect } from 'bun:test';
import {
  correlationMatrix, groupSeries, isPortfolioCode, normalizeWeights, universePresets, toUniverse, presetKind, FALLBACK_PORTFOLIO_CODE, BUILTIN_UNIVERSES,
} from './portfolio-util.js';

test('portfolio code detection', () => {
  expect(isPortfolioCode(FALLBACK_PORTFOLIO_CODE)).toBe(true);
  expect(isPortfolioCode('export function strategy() {}')).toBe(false);
  expect(presetKind({ kind: 'portfolio' })).toBe('portfolio');
  expect(presetKind({ code: "export const kind = 'portfolio';" })).toBe('portfolio');
});

test('universe presets merge a module with the built-ins', () => {
  expect(universePresets(null).length).toBe(BUILTIN_UNIVERSES.length);
  const mod = { UNIVERSES: { tech: { name: 'Tech', members: ['AAPL', 'MSFT'] }, sp500: { name: 'S&P PIT', pointInTime: 'sp500', members: [] } } };
  const list = universePresets(mod);
  expect(list[0].members).toEqual([{ source: 'yahoo', symbol: 'AAPL', interval: '1d' }, { source: 'yahoo', symbol: 'MSFT', interval: '1d' }]);
  expect(list[1].bbOnly).toBe(true);
  expect(list.filter((u) => u.pointInTime === 'sp500').length).toBe(1); // the built-in one is dropped
  expect(list.map((u) => u.id)).toEqual(['tech', 'sp500', 'sixty-forty', 'dual-momentum']);
  expect(toUniverse(list[1])).toEqual({ name: 'S&P PIT', members: [], align: 'union', pointInTime: 'sp500' });
});

test('correlation of member returns', () => {
  const T = 60;
  const a = new Float64Array(T), b = new Float64Array(T), c = new Float64Array(T);
  let x = 100;
  for (let i = 0; i < T; i++) { x *= 1 + Math.sin(i * 1.7) * 0.02; a[i] = x; b[i] = x * 2; c[i] = 10000 / x; }
  c[5] = NaN;
  const { labels, values } = correlationMatrix({ symbols: ['A', 'B', 'C'], c: [a, b, c] });
  expect(labels).toEqual(['A', 'B', 'C']);
  expect(values[0][1]).toBeCloseTo(1, 6);
  expect(values[0][2]).toBeLessThan(-0.95);
  expect(values[2][0]).toBe(values[0][2]);
});

test('weights normalisation and grouping', () => {
  const times = [1, 2, 3, 4];
  const n1 = normalizeWeights([[0.5, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]], ['A', 'B'], times);
  expect(n1.times).toBe(times);
  expect(n1.series[0]).toBeInstanceOf(Float64Array);
  const n2 = normalizeWeights({ index: [0, 2], w: [[1, 0], [0, 1]] }, ['A', 'B'], times, [10, 20, 30, 40]);
  expect(n2.times).toEqual([10, 30]);
  const n3 = normalizeWeights({ t: [5, 6], rows: [[0.2, 0.8], [0.6, 0.4]] }, ['A', 'B'], times);
  expect(Array.from(n3.series[1])).toEqual([0.8, 0.4]);
  const syms = 'ABCDEFGHIJ'.split('');
  const series = syms.map((_, i) => new Float64Array([0.01 * (i + 1), 0.01 * (i + 1)]));
  const g = groupSeries(syms, series);
  expect(g.length).toBe(7);
  expect(g[0].name).toBe('J');
  expect(g[6].name).toBe('Other (4)');
  expect(g[6].values[0]).toBeCloseTo(0.01 + 0.02 + 0.03 + 0.04);
});
