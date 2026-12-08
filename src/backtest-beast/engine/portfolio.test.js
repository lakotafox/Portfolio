// Section 12: runPortfolio, with hand-worked numbers for every rule plus a randomized accounting invariant.
import { describe, expect, test } from 'bun:test';
import { runPortfolio, panelBarsInfo, simulate, flatSignal } from './portfolio.js';
import { mkPanel, NO_COSTS, DAY } from './test-helpers.js';

const close = (a, b, d = 9) => expect(a).toBeCloseTo(b, d);
const constW = (n, ...ws) => ws.map((w) => new Array(n).fill(w));

// A: o = [100, 100, 110, 120, 130], c = [100, 110, 120, 130, 130]
// B: o = [ 50,  50,  50,  40,  40], c = [ 50,  50,  40,  40,  40]
const P = mkPanel({ symbols: ['A', 'B'], o: [[100, 100, 110, 120, 130], [50, 50, 50, 40, 40]], c: [[100, 110, 120, 130, 130], [50, 50, 40, 40, 40]] });

describe('rebalance math', () => {
  test('50/50 rebalanced every 2 bars', () => {
    // rebalance bars: 1 (first tradable) and 3.
    // bar 1 open, equity 10000: A 5000/100 = 50 units, B 5000/50 = 100 units. close: 50x110 + 100x50 = 10500
    // bar 2: no rebalance. close: 50x120 + 100x40 = 10000
    // bar 3 open, previous-close equity 10000: A -> 5000/120 = 41.667 (sell 8.333 at 120), B -> 5000/40 = 125 (buy 25 at 40)
    //   close: 41.667x130 + 125x40 = 10416.667. bar 4: no rebalance, end close at the same prices.
    const r = runPortfolio(P, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 2 });
    close(r.equity[0], 10000);
    close(r.equity[1], 10500);
    close(r.equity[2], 10000);
    close(r.equity[3], (5000 / 120) * 130 + 5000);
    close(r.equity[4], (5000 / 120) * 130 + 5000);
    const [a, b] = r.contrib;
    // A: -50x100 + 8.333x120 + 41.667x130 ; B: -100x50 - 25x40 + 125x40
    close(a.pnl, -5000 + (50 - 5000 / 120) * 120 + (5000 / 120) * 130);
    close(b.pnl, -1000);
    close(a.pnl + b.pnl, r.equity[4] - 10000);
    expect(a.trades).toBe(1);
    expect(r.trades.map((t) => t.symbol).sort()).toEqual(['A', 'B']);
    expect(r.trades.every((t) => t.exitReason === 'end')).toBe(true);
    // exposure at bar 1 close: A 5500 + B 5000 over 10500
    close(r.grossExposure[1], 1);
    close(r.netExposure[1], 1);
    close(r.turnover[1], 10000 / 10500);
    close(r.turnover[3], 2000 / r.equity[3]);
  });

  test("rebalance 'bar' trades back to the weights every bar", () => {
    // bar 2 open: equity 10500 at bar 1 close -> A 5250/110, B 5250/50 = 105
    const r = runPortfolio(P, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 'bar' });
    close(r.equity[2], (5250 / 110) * 120 + 105 * 40);
  });

  test('costs: slippage and commission per fill, per-symbol overrides', () => {
    // bar 1: A buy at 100 x 1.01 -> units 5000/101; commission 0.001 x notional (= 5000) = 5
    // B with symbolCosts: no slippage, commission 0 -> 100 units at 50
    const r = runPortfolio(P, constW(5, 0.5, 0.5), {
      commissionPct: 0.001, commissionPerTrade: 0, slippagePct: 0.01, rebalance: 99,
      symbolCosts: { B: { slippagePct: 0, commissionPct: 0 } },
    });
    close(r.equity[1], 10000 - 5000 - 5 + (5000 / 101) * 110 + 100 * 50 - 5000);
    close(r.contrib[1].costs, 0);
    // A costs: entry slippage 5000/101 x 100 x 0.01, commission 5, exit at 130 x 0.99 with commission
    const uA = 5000 / 101;
    close(r.contrib[0].costs, uA * 100 * 0.01 + 5 + uA * 130 * 0.01 + uA * 130 * 0.99 * 0.001);
  });

  test('band: weight changes smaller than the band are skipped, exits always trade', () => {
    // at bar 3 the actual weights are A 50x120/10000 = 0.6 and B 0.4: a 0.1 change. band 0.15 skips both.
    const r = runPortfolio(P, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 2, band: 0.15 });
    close(r.equity[3], 50 * 130 + 100 * 40);
    const r2 = runPortfolio(P, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 2, band: 0.05 });
    close(r2.equity[3], (5000 / 120) * 130 + 5000);
    // exit: B (100 units) collapses to 5, so at bar 3 its weight is 100 x 5 / (50 x 120 + 100 x 5) = 0.077 < band 0.3,
    // yet the exit to weight 0 (decided at bar 2) still trades
    const q = mkPanel({ symbols: ['A', 'B'], o: [P.o[0], [50, 50, 50, 5, 5]], c: [P.c[0], [50, 50, 5, 5, 5]] });
    const w = [new Array(5).fill(0.5), [0.5, 0.5, 0, 0, 0]];
    const r3 = runPortfolio(q, w, { ...NO_COSTS, band: 0.3 });
    const tb = r3.trades.find((t) => t.symbol === 'B');
    expect(tb.exitIndex).toBe(3);
    expect(tb.exitReason).toBe('signal');
    // and an entry smaller than the band is skipped
    const r4 = runPortfolio(P, [new Array(5).fill(0.5), new Array(5).fill(0.2)], { ...NO_COSTS, band: 0.3 });
    expect(r4.trades.some((t) => t.symbol === 'B')).toBe(false);
  });

  test('NaN weights keep the previous weight', () => {
    const a = runPortfolio(P, [[0.5, NaN, NaN, NaN, NaN], [0.5, NaN, null, undefined, NaN]], { ...NO_COSTS, rebalance: 2 });
    const b = runPortfolio(P, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 2 });
    expect([...a.equity]).toEqual([...b.equity]);
  });
});

describe('leverage, shorts, members', () => {
  test('gross weights above leverage are scaled down (warning)', () => {
    const a = runPortfolio(P, constW(5, 1, 1), { ...NO_COSTS, rebalance: 2 });
    const b = runPortfolio(P, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 2 });
    expect([...a.equity]).toEqual([...b.equity]);
    expect(a.warnings.some((w) => w.includes('leverage'))).toBe(true);
    // leverage 2 keeps 1 / 1: bar 1 A 100 units, B 200 units -> close 100x110 + 200x50 - 10000 borrowed cash = 11000
    const c = runPortfolio(P, constW(5, 1, 1), { ...NO_COSTS, rebalance: 99, leverage: 2 });
    close(c.equity[1], 100 * 110 + 200 * 50 - 10000);
    close(c.grossExposure[1], 21000 / 11000);
  });

  test('long/short: net exposure, borrow on the short leg', () => {
    // A +0.5, B -0.5: bar 1 A 50 units, B -100 units; cash = 10000 - 5000 + 5000 = 10000
    // bar 1 close: 10000 + 50x110 - 100x50 = 10500, net = (5500 - 5000)/10500
    const r = runPortfolio(P, constW(5, 0.5, -0.5), { ...NO_COSTS, rebalance: 99 });
    close(r.equity[1], 10500);
    close(r.netExposure[1], 500 / 10500);
    close(r.grossExposure[1], 10500 / 10500);
    const nb = runPortfolio(P, constW(5, 0.5, -0.5), { ...NO_COSTS, rebalance: 99, allowShort: false });
    expect(nb.trades.every((t) => t.side === 1)).toBe(true);
    // borrow 36.5 % a year on 365-day crypto bars = 0.1 % a bar of the short notional at the close: 100 x 50 x 0.001 = 5
    const bw = runPortfolio(P, constW(5, 0.5, -0.5), { ...NO_COSTS, rebalance: 99, borrowPctAnnual: 0.365 });
    close(bw.equity[1], 10500 - 5);
  });

  test('non-members get weight 0 automatically (with a warning)', () => {
    // A is not a member at bar 0: decision of bar 0 -> A 0, B 0.5 (no rescaling up). A enters at bar 2 (rebalance 'bar').
    const m = mkPanel({ symbols: ['A', 'B'], o: P.o.map((x) => [...x]), c: P.c.map((x) => [...x]), member: [[0, 1, 1, 1, 1], [1, 1, 1, 1, 1]] });
    const r = runPortfolio(m, constW(5, 0.5, 0.5), NO_COSTS);
    const ta = r.trades.find((t) => t.symbol === 'A');
    expect(ta.entryIndex).toBe(2);
    close(r.equity[1], 5000 + 100 * 50);
    expect(r.warnings.some((w) => w.includes('not index members') && w.includes('A at'))).toBe(true);
  });
});

describe('alive, waiting orders, delisting', () => {
  test('an order for a symbol without a bar waits for its next real bar', () => {
    // A has no bar at 1. Bar 1: B 100 units (cash 5000). close 10000. Bar 2 open: A at 110 with equity 10000 -> 5000/110
    const w = mkPanel({ symbols: ['A', 'B'], o: [[100, NaN, 110, 120, 130], [50, 50, 50, 40, 40]], c: [[100, NaN, 120, 130, 130], [50, 50, 40, 40, 40]] });
    const r = runPortfolio(w, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 'monthly' });
    const ta = r.trades.find((t) => t.symbol === 'A');
    expect(ta.entryIndex).toBe(2);
    close(ta.units, 5000 / 110);
    close(r.equity[2], (5000 / 110) * 120 + 100 * 40);
  });

  test('a held position is marked on its last real close while the symbol has no bar', () => {
    const w = mkPanel({ symbols: ['A', 'B'], o: [[100, 100, NaN, 120, 130], [50, 50, 50, 40, 40]], c: [[100, 110, NaN, 130, 130], [50, 50, 40, 40, 40]] });
    const r = runPortfolio(w, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 'monthly' });
    close(r.equity[2], 50 * 110 + 100 * 40);
  });

  test('delisting closes at the last real close x (1 + delistReturn)', () => {
    // B has bars 0..2 only. 50/50 from bar 1: B 100 units. B's last close 40 x (1 - 0.5) = 20 -> 2000 cash, no costs
    const d = mkPanel({ symbols: ['A', 'B'], o: P.o.map((x) => [...x]), c: [P.c[0], [50, 50, 40, NaN, NaN]] });
    const r = runPortfolio(d, constW(5, 0.5, 0.5), { ...NO_COSTS, commissionPct: 0.01, rebalance: 'monthly', delistReturn: -0.5 });
    const tb = r.trades.find((t) => t.symbol === 'B');
    expect(tb.exitReason).toBe('delisted');
    expect(tb.exitIndex).toBe(2);
    expect(tb.exitPrice).toBe(20);
    const uA = 5000 / 100, uB = 5000 / 50;
    // commissions: 1 % on both entries (50 + 50), none on the delisting
    close(r.equity[2], 10000 - 100 - 5000 - 5000 + uA * 120 + uB * 20);
    close(tb.pnl, -5000 - 50 + 2000);
    expect(r.warnings.some((w) => w.includes('B has no bars after'))).toBe(true);
    // default delistReturn 0: closed at 40
    const r0 = runPortfolio(d, constW(5, 0.5, 0.5), { ...NO_COSTS, rebalance: 'monthly' });
    expect(r0.trades.find((t) => t.symbol === 'B').exitPrice).toBe(40);
  });
});

describe('schedules', () => {
  // 2024-01-29 (Mon) .. 2024-02-06: 9 daily bars
  const t = Array.from({ length: 9 }, (_, i) => Date.UTC(2024, 0, 29) + i * DAY);
  const up = Array.from({ length: 9 }, (_, i) => 100 + i * 10);
  const flat = new Array(9).fill(100);
  const S = mkPanel({ symbols: ['A', 'B'], c: [up, flat], o: [[100, ...up.slice(0, 8)], flat], t });
  const rebalanceBars = (r) => [...new Set(r.trades.flatMap((x) => [x.entryIndex]))];

  test("'monthly' trades on the first bar and on the first bar of each month", () => {
    // weights flip at bar 2 (decided at bar 2 close): monthly only acts on Feb 1 = bar 3
    const w = [[1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 0, 1, 1, 1, 1, 1, 1, 1]];
    const r = runPortfolio(S, w, { ...NO_COSTS, rebalance: 'monthly' });
    expect(r.trades.find((x) => x.symbol === 'A').exitIndex).toBe(3);
    expect(r.trades.find((x) => x.symbol === 'B').entryIndex).toBe(3);
  });

  test("'weekly' acts on Mondays (2024-02-05 = bar 7)", () => {
    const w = [[1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 0, 1, 1, 1, 1, 1, 1, 1]];
    const r = runPortfolio(S, w, { ...NO_COSTS, rebalance: 'weekly' });
    expect(r.trades.find((x) => x.symbol === 'B').entryIndex).toBe(7);
    expect(rebalanceBars(r).sort()).toEqual([1, 7]);
  });

  test('a number N acts every N bars from the first tradable bar', () => {
    const w = [[1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 0, 1, 1, 1, 1, 1, 1, 1]];
    const r = runPortfolio(S, w, { ...NO_COSTS, rebalance: 4 });
    expect(r.trades.find((x) => x.symbol === 'B').entryIndex).toBe(5);
  });

  test('bad schedule throws', () => {
    expect(() => runPortfolio(S, constW(9, 0, 0), { rebalance: 'daily' })).toThrow(/rebalance/);
  });
});

describe('benchmark', () => {
  test('equal weight of the alive members, rebalanced monthly', () => {
    // Jan 30, Jan 31, Feb 1, Feb 2. A: o [100,100,200,200], c [100,200,200,100]; B flat 100.
    // bar 1: A 50, B 50 -> close 15000. Feb 1 (bar 2) rebalance on equity 15000: A 37.5, B 75 -> close 15000.
    // bar 3: 37.5 x 100 + 75 x 100 = 11250 (without the monthly rebalance it would be 10000).
    const t = [Date.UTC(2024, 0, 30), Date.UTC(2024, 0, 31), Date.UTC(2024, 1, 1), Date.UTC(2024, 1, 2)];
    const p = mkPanel({ symbols: ['A', 'B'], o: [[100, 100, 200, 200], [100, 100, 100, 100]], c: [[100, 200, 200, 100], [100, 100, 100, 100]], t });
    const r = runPortfolio(p, constW(4, 0, 0), NO_COSTS);
    expect([...r.equity]).toEqual([10000, 10000, 10000, 10000]);
    close(r.benchmark.equity[1], 15000);
    close(r.benchmark.equity[2], 15000);
    close(r.benchmark.equity[3], 11250);
    expect(r.benchmark.metrics.totalReturn).toBeCloseTo(0.125, 9);
  });

  test('config.benchmarkSymbol: buy & hold of that symbol', () => {
    const r = runPortfolio(P, constW(5, 0, 0), { ...NO_COSTS, benchmarkSymbol: 'A' });
    // 100 units of A bought at o1 = 100: equity = 100 x close
    close(r.benchmark.equity[2], 12000);
    close(r.benchmark.equity[4], 13000);
    expect(r.metrics.beta).toBe(0);
  });

  test('members only: a non-member is left out of the benchmark', () => {
    const m = mkPanel({ symbols: ['A', 'B'], o: P.o.map((x) => [...x]), c: P.c.map((x) => [...x]), member: [[1, 1, 1, 1, 1], [0, 0, 0, 0, 0]] });
    const r = runPortfolio(m, constW(5, 0, 0), NO_COSTS);
    close(r.benchmark.equity[4], 13000);
  });
});

describe('result shape and helpers', () => {
  test('fields of a PortfolioResult', () => {
    const r = runPortfolio(P, constW(5, 0.5, 0.5), NO_COSTS);
    for (const k of ['equity', 'drawdown', 'exposure', 'grossExposure', 'netExposure', 'turnover']) expect(r[k]).toHaveLength(5);
    expect(r.weights.symbols).toEqual(['A', 'B']);
    expect(r.weights.w[0]).toHaveLength(r.weights.times.length);
    close(r.weights.w[0][1], 5500 / 10500);
    expect(r.contrib.map((c) => c.symbol)).toEqual(['A', 'B']);
    expect(typeof r.metrics.sharpe).toBe('number');
    expect(r.monthly.length).toBeGreaterThan(0);
    expect(r.benchmark.equity).toHaveLength(5);
  });

  test('weights are sampled to at most ~500 points', () => {
    const n = 2000;
    const c = Array.from({ length: n }, (_, i) => 100 + Math.sin(i / 10));
    const p = mkPanel({ symbols: ['X'], c: [c] });
    const r = runPortfolio(p, [new Array(n).fill(1)], NO_COSTS, { benchmark: false });
    expect(r.weights.times.length).toBeLessThanOrEqual(501);
    expect(r.weights.index[r.weights.index.length - 1]).toBe(n - 1);
  });

  test('panelBarsInfo: 24/7 crypto vs weekday equities', () => {
    expect(panelBarsInfo(P).assetClass).toBe('crypto');
    const t = Array.from({ length: 20 }, (_, i) => Date.UTC(2024, 0, 1) + i * DAY).filter((x) => { const d = new Date(x).getUTCDay(); return d !== 0 && d !== 6; });
    const e = mkPanel({ symbols: ['A'], c: [t.map(() => 1)], t });
    e.meta[0].assetClass = 'equity';
    expect(panelBarsInfo(e).assetClass).toBe('equity');
  });

  test('simulate / flatSignal route Bars and Panels', () => {
    const fs = flatSignal(P);
    expect(fs).toHaveLength(2);
    expect(simulate(P, fs, NO_COSTS).symbols).toEqual(['A', 'B']);
  });

  test('bad weights throw', () => {
    expect(() => runPortfolio(P, [new Array(5).fill(1)], NO_COSTS)).toThrow(/2 symbols/);
    expect(() => runPortfolio(P, [new Array(4).fill(1), new Array(5).fill(1)], NO_COSTS)).toThrow(/4 values/);
  });
});

describe('randomized invariant', () => {
  test('per-symbol pnl sums to the equity change; gross pnl - costs too', () => {
    let s = 12345;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (let run = 0; run < 40; run++) {
      const S = 2 + Math.floor(rnd() * 5), n = 60 + Math.floor(rnd() * 200);
      const o = [], c = [], h = [], l = [];
      for (let k = 0; k < S; k++) {
        const start = rnd() < 0.3 ? Math.floor(rnd() * n * 0.5) : 0;
        const end = rnd() < 0.3 ? start + 5 + Math.floor(rnd() * (n - start - 5)) : n - 1;
        let p = 20 + rnd() * 200;
        const ok = [], ck = [], hk = [], lk = [];
        for (let i = 0; i < n; i++) {
          const has = i >= start && i <= end && rnd() > 0.05;
          const op = p * (1 + (rnd() - 0.5) * 0.02);
          p = op * (1 + (rnd() - 0.5) * 0.06);
          ok.push(has ? op : NaN); ck.push(has ? p : NaN);
          hk.push(has ? Math.max(op, p) * 1.01 : NaN); lk.push(has ? Math.min(op, p) * 0.99 : NaN);
        }
        o.push(ok); c.push(ck); h.push(hk); l.push(lk);
      }
      const member = rnd() < 0.5 ? null : Array.from({ length: S }, () => Array.from({ length: n }, () => (rnd() < 0.85 ? 1 : 0)));
      const p = mkPanel({ symbols: Array.from({ length: S }, (_, k) => 'S' + k), o, c, h, l, member });
      const w = Array.from({ length: S }, () => Array.from({ length: n }, () => (rnd() < 0.3 ? NaN : (rnd() - 0.35) * 1.2)));
      const cfg = {
        commissionPct: rnd() * 0.002, commissionPerTrade: rnd() < 0.5 ? 0 : 1, slippagePct: rnd() * 0.002,
        borrowPctAnnual: rnd() * 0.1, leverage: 0.5 + rnd() * 2, fractional: rnd() < 0.7,
        fillAt: rnd() < 0.5 ? 'nextOpen' : 'nextClose', band: rnd() < 0.5 ? 0 : rnd() * 0.1,
        rebalance: ['bar', 'weekly', 'monthly', 3][Math.floor(rnd() * 4)], delistReturn: rnd() < 0.5 ? 0 : -rnd(),
        initialCapital: 100000,
      };
      const r = runPortfolio(p, w, cfg);
      const change = r.equity[n - 1] - 100000;
      const pnl = r.contrib.reduce((a, x) => a + x.pnl, 0);
      const gross = r.contrib.reduce((a, x) => a + x.pnl + x.costs, 0);
      const tradePnl = r.trades.reduce((a, x) => a + x.pnl, 0);
      expect(Number.isFinite(r.equity[n - 1])).toBe(true);
      expect(Math.abs(pnl - change)).toBeLessThan(1e-6 * 100000);
      expect(Math.abs(gross - r.metrics.totalCosts - change)).toBeLessThan(1e-6 * 100000);
      expect(Math.abs(tradePnl - change)).toBeLessThan(1e-6 * 100000);
      for (let k = 0; k < r.grossExposure.length; k++) expect(r.grossExposure[k]).toBeLessThan(cfg.leverage * 3 + 1);
    }
  });
});
