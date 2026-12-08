import { describe, expect, test } from 'bun:test';
import * as ind from './index.js';

const F = (a) => Float64Array.from(a);

describe('ind.ols (rolling OLS of y on x)', () => {
  test('exact line: beta, alpha, zero residuals', () => {
    const x = F([1, 2, 3, 4, 5, 6]);
    const y = F(x.map((v) => 3 + 2 * v));
    const r = ind.ols(x, y, 3);
    expect(Number.isNaN(r.beta[0])).toBe(true);
    expect(Number.isNaN(r.beta[1])).toBe(true);
    for (let i = 2; i < 6; i++) {
      expect(r.beta[i]).toBeCloseTo(2, 12);
      expect(r.alpha[i]).toBeCloseTo(3, 12);
      expect(r.resid[i]).toBeCloseTo(0, 12);
    }
  });

  test('hand-worked window', () => {
    // window x = [1, 2, 4], y = [2, 3, 7]: mean x = 7/3, mean y = 4
    // Sxx = (1-7/3)^2 + (2-7/3)^2 + (4-7/3)^2 = 16/9 + 1/9 + 25/9 = 42/9
    // Sxy = (-4/3)(-2) + (-1/3)(-1) + (5/3)(3) = 8/3 + 1/3 + 5 = 8
    // beta = 8 / (42/9) = 72/42 = 12/7; alpha = 4 - 12/7 * 7/3 = 0; resid at the last bar = 7 - 12/7*4 = 1/7
    const r = ind.ols(F([1, 2, 4]), F([2, 3, 7]), 3);
    expect(r.beta[2]).toBeCloseTo(12 / 7, 12);
    expect(r.alpha[2]).toBeCloseTo(0, 12);
    expect(r.resid[2]).toBeCloseTo(1 / 7, 12);
  });

  test('NaN in the window -> NaN, constant x -> NaN, large price levels stay accurate', () => {
    const r = ind.ols(F([1, NaN, 3, 4, 5]), F([1, 2, 3, 4, 5]), 2);
    expect(Number.isNaN(r.beta[1])).toBe(true);
    expect(Number.isNaN(r.beta[2])).toBe(true);
    expect(r.beta[3]).toBeCloseTo(1, 12);
    const c = ind.ols(F([5, 5, 5]), F([1, 2, 3]), 3);
    expect(Number.isNaN(c.beta[2])).toBe(true);
    const big = ind.ols(F([1e6, 1e6 + 1, 1e6 + 3]), F([5e6, 5e6 + 0.5, 5e6 + 1.5]), 3);
    expect(big.beta[2]).toBeCloseTo(0.5, 9);
  });

  test('no look-ahead: truncated input gives the same values', () => {
    const x = F(Array.from({ length: 50 }, (_, i) => 100 + Math.sin(i) * 5 + i));
    const y = F(Array.from({ length: 50 }, (_, i) => 50 + Math.cos(i * 1.3) * 3 + 0.7 * i));
    const full = ind.ols(x, y, 10), part = ind.ols(x.subarray(0, 30), y.subarray(0, 30), 10);
    for (let i = 0; i < 30; i++) {
      for (const k of ['beta', 'alpha', 'resid']) {
        if (Number.isNaN(full[k][i])) expect(Number.isNaN(part[k][i])).toBe(true);
        else expect(part[k][i]).toBeCloseTo(full[k][i], 12);
      }
    }
  });

  test('rejects n < 2 and length mismatch', () => {
    expect(() => ind.ols(F([1, 2]), F([1, 2]), 1)).toThrow();
    expect(() => ind.ols(F([1, 2]), F([1]), 2)).toThrow();
  });
});

describe('ind.spread', () => {
  test('y - beta * x with an array or a number', () => {
    const x = F([10, 20, 30]), y = F([25, 41, 70]);
    expect([...ind.spread(x, y, 2)]).toEqual([5, 1, 10]);
    const s = ind.spread(x, y, F([NaN, 2, 1]));
    expect(Number.isNaN(s[0])).toBe(true);
    expect(s[1]).toBe(1);
    expect(s[2]).toBe(40);
  });
});
