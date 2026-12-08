import { describe, expect, test } from 'bun:test';
import { PRESETS } from './index.js';
import { compileStrategy } from '../engine/strategy-runtime.js';
import { runBacktest } from '../engine/backtest.js';
import { lookAheadCheck } from '../engine/lookahead.js';
import { randomBars } from '../engine/test-helpers.js';
import { presetKind } from '../ui/portfolio-util.js';
import * as ind from '../indicators/index.js';

const bars = randomBars(3000, { seed: 11, vol: 0.015 });

// the single-asset presets run on Bars here; the portfolio ones (presets/portfolio.test.js) need a Panel
const SINGLE = PRESETS.filter((p) => presetKind(p) === 'single');

describe('presets', () => {
  test('ten single-asset presets plus six portfolio ones, unique ids and headers', () => {
    expect(PRESETS.length).toBe(16);
    expect(SINGLE.length).toBe(10);
    expect(PRESETS.filter((p) => presetKind(p) === 'portfolio').length).toBe(6);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(16);
    for (const p of PRESETS) {
      expect(p.name).not.toBe('Untitled strategy');
      expect(p.description.length).toBeGreaterThan(20);
    }
  });

  for (const p of SINGLE) {
    describe(p.id, () => {
      const compiled = compileStrategy(p.code, { ind });
      test('targets stay in [-1, 1] or NaN', () => {
        const t = compiled.run({ data: bars, ind });
        expect(t.length).toBe(bars.c.length);
        for (const x of t) if (x === x) { expect(x).toBeGreaterThanOrEqual(-1); expect(x).toBeLessThanOrEqual(1); }
      });
      test('backtest runs and trades', () => {
        const res = runBacktest(bars, compiled.run({ data: bars, ind }), {});
        if (p.id === 'buy-hold') expect(res.trades.length).toBe(1);
        else expect(res.trades.length).toBeGreaterThanOrEqual(1);
        expect(Number.isFinite(res.equity[res.equity.length - 1])).toBe(true);
      });
      test('no look-ahead', () => {
        const r = lookAheadCheck(bars, p.code, {}, { ind });
        expect(r.ok).toBe(true);
      });
      test('params schema matches the compiled one', () => {
        expect(p.params).toEqual(compiled.params);
      });
    });
  }
});
