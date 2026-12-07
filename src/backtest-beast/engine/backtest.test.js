import { describe, expect, test } from 'bun:test';
import { runBacktest, normalizeTarget, resolveRange } from './backtest.js';
import { mkBars, flat, NO_COSTS, randomBars, DAY, T0 } from './test-helpers.js';

const close = (a, b, d = 9) => expect(a).toBeCloseTo(b, d);

describe('fill timing', () => {
  // o = [100, 105, 115, 125], c = [100, 110, 121, 133.1]; target 1 from bar 0.
  // Signal at bar 0 close -> buy at bar 1 OPEN 105: units = 10000 / 105 = 95.238095...
  // equity: bar0 10000 (no position yet), bar1 95.238*110 = 10476.19, bar2 *121 = 11523.81, bar3 closed at 133.1 = 12676.19
  const bars = mkBars({ o: [100, 105, 115, 125], c: [100, 110, 121, 133.1] });

  test('nextOpen: signal at bar i executes at bar i+1 open, never on bar i', () => {
    const r = runBacktest(bars, [1, 1, 1, 1], NO_COSTS);
    expect(r.equity[0]).toBe(10000);
    close(r.equity[1], (10000 / 105) * 110);
    close(r.equity[2], (10000 / 105) * 121);
    close(r.equity[3], (10000 / 105) * 133.1);
    expect(r.trades).toHaveLength(1);
    const tr = r.trades[0];
    expect(tr.entryIndex).toBe(1);
    expect(tr.entryPrice).toBe(105);
    expect(tr.exitIndex).toBe(3);
    expect(tr.exitPrice).toBe(133.1);
    expect(tr.exitReason).toBe('end');
    expect(tr.barsHeld).toBe(3); // closes of bars 1, 2, 3
    close(tr.pnl, (10000 / 105) * 133.1 - 10000);
    expect(r.warnings.some((w) => w.includes('end of the range'))).toBe(true);
  });

  test('nextClose: signal at bar i executes at bar i+1 close', () => {
    // buy at c[1] = 110: units = 10000/110; equity bar1 = 10000 (bought at the close), bar3 = 10000 * 133.1/110 = 12100
    const r = runBacktest(bars, [1, 1, 1, 1], { ...NO_COSTS, fillAt: 'nextClose' });
    expect(r.equity[0]).toBe(10000);
    close(r.equity[1], 10000);
    close(r.equity[3], 12100);
    expect(r.trades[0].entryIndex).toBe(1);
    expect(r.trades[0].entryPrice).toBe(110);
    expect(r.trades[0].barsHeld).toBe(2); // held through bars 2 and 3
  });

  test('a signal on the last bar is never executed (no future bar)', () => {
    const r = runBacktest(bars, [0, 0, 0, 1], NO_COSTS);
    expect(r.trades).toHaveLength(0);
    expect(r.equity[3]).toBe(10000);
  });

  test('target changing only at bar 2 enters at bar 3 open', () => {
    const r = runBacktest(bars, [0, 0, 1, 1], NO_COSTS);
    expect(r.trades[0].entryIndex).toBe(3);
    expect(r.trades[0].entryPrice).toBe(125);
  });

  test('NaN / null / undefined keep the previous target', () => {
    expect([...normalizeTarget([NaN, 1, null, undefined, 0, NaN], 6)]).toEqual([0, 1, 1, 1, 0, 0]);
    expect([...normalizeTarget([true, false, -1], 3, false)]).toEqual([1, 0, 0]);
    expect(() => normalizeTarget([1, 2], 3)).toThrow();
  });
});

describe('costs', () => {
  test('slippage and commission on entry and exit', () => {
    // flat price 100, slippage 1%, commission 0.1% + 1 per fill. target [1,1,0,0,0]
    // buy at bar1 open: price 101, units 10000/101 = 99.00990099, commission 99.0099*101*0.001 + 1 = 11
    //   cash = 10000 - 10000 - 11 = -11; equity bar1 = -11 + 9900.990099 = 9889.990099
    // sell at bar3 open: price 99, proceeds 9801.980198, commission 9.801980198 + 1 = 10.801980198
    //   cash = -11 + 9801.980198 - 10.801980 = 9780.178218
    // costs = commissions 21.80198 + slippage 2 x 99.0099 x 100 x 0.01 = 198.0198 -> 219.8218 = -pnl
    const r = runBacktest(flat(5), [1, 1, 0, 0, 0], { commissionPct: 0.001, commissionPerTrade: 1, slippagePct: 0.01 });
    const u = 10000 / 101;
    close(r.equity[1], -11 + u * 100, 6);
    close(r.equity[4], -11 + u * 99 - (u * 99 * 0.001 + 1), 6);
    const tr = r.trades[0];
    expect(tr.entryPrice).toBeCloseTo(101, 12);
    expect(tr.exitPrice).toBeCloseTo(99, 12);
    close(tr.units, u);
    close(tr.pnl, -219.8217821782, 6);
    close(tr.costs, 219.8217821782, 6);
    close(tr.pnlPct, -219.8217821782 / 10000, 9);
    close(r.metrics.totalCosts, 219.8217821782, 6);
  });

  test('short sells at open x (1 - slippage), covers at open x (1 + slippage)', () => {
    const r = runBacktest(flat(5), [-1, -1, 0, 0, 0], { ...NO_COSTS, slippagePct: 0.01 });
    const tr = r.trades[0];
    expect(tr.side).toBe(-1);
    close(tr.entryPrice, 99);
    close(tr.exitPrice, 101);
    close(tr.units, 10000 / 99);
    close(tr.pnl, (10000 / 99) * (99 - 101));
  });

  test('short borrow cost accrues per bar on short notional', () => {
    // 1d crypto -> 365 bars/year; borrow 36.5%/yr -> 0.1% per bar. Short 100 units at 100, held through
    // closes of bars 1, 2, 3 (exit at bar 4 open): 3 x 100 x 100 x 0.001 = 30
    const r = runBacktest(flat(6), [-1, -1, -1, 0, 0, 0], { ...NO_COSTS, borrowPctAnnual: 0.365 });
    close(r.trades[0].pnl, -30);
    close(r.trades[0].costs, 30);
    close(r.equity[5], 9970);
  });
});

describe('sizing', () => {
  const bars = mkBars({ o: [100, 105, 105, 105], c: [100, 105, 105, 105] });
  test('percentEquity uses value x equity at the previous close / fill price', () => {
    const r = runBacktest(bars, [1, 1, 1, 1], { ...NO_COSTS, sizing: { mode: 'percentEquity', value: 0.5 } });
    close(r.trades[0].units, 5000 / 105);
  });
  test('fixedCash', () => {
    const r = runBacktest(bars, [1, 1, 1, 1], { ...NO_COSTS, sizing: { mode: 'fixedCash', value: 2000 } });
    close(r.trades[0].units, 2000 / 105);
  });
  test('fixedUnits, scaled by a partial target', () => {
    const r = runBacktest(bars, [0.5, 0.5, 0.5, 0.5], { ...NO_COSTS, sizing: { mode: 'fixedUnits', value: 7 } });
    expect(r.trades[0].units).toBe(3.5);
  });
  test('whole units round down when not fractional', () => {
    const r = runBacktest(bars, [1, 1, 1, 1], { ...NO_COSTS, fractional: false });
    expect(r.trades[0].units).toBe(95); // 10000 / 105 = 95.24
  });
  test('leverage caps gross exposure', () => {
    const r2 = runBacktest(bars, [3, 3, 3, 3], { ...NO_COSTS, leverage: 2 });
    close(r2.trades[0].units, 20000 / 105);
    const r1 = runBacktest(bars, [3, 3, 3, 3], NO_COSTS);
    close(r1.trades[0].units, 10000 / 105);
    const rc = runBacktest(bars, [1, 1, 1, 1], { ...NO_COSTS, sizing: { mode: 'fixedCash', value: 50000 } });
    close(rc.trades[0].units, 10000 / 105);
  });
  test('negative targets are flat when shorting is off', () => {
    const r = runBacktest(bars, [-1, -1, -1, -1], { ...NO_COSTS, allowShort: false });
    expect(r.trades).toHaveLength(0);
  });
  test('volTarget: units = target x (vol target / realized annual vol of last 20 returns) x equity / price', () => {
    // closes alternate +1% / -1%: 20 returns with mean 0, sample std = 0.01 x sqrt(20/19) = 0.010259784
    // annual vol (365 bars/yr) = 0.010259784 x sqrt(365) = 0.196013; target 10% -> fraction 0.510170
    // signal at bar 20 (first bar with 20 returns) -> buy at bar 21 open (= c[20])
    const c = [100];
    for (let i = 1; i < 30; i++) c.push(c[i - 1] * (i % 2 ? 1.01 : 0.99));
    const o = c.map((x, i) => (i ? c[i - 1] : x));
    const tg = c.map((_, i) => (i >= 20 ? 1 : 0));
    const r = runBacktest(mkBars({ o, c }), tg, { ...NO_COSTS, sizing: { mode: 'volTarget', value: 0.1 } });
    const vol = 0.01 * Math.sqrt(20 / 19) * Math.sqrt(365);
    expect(r.trades[0].entryIndex).toBe(21);
    close(r.trades[0].units, ((0.1 / vol) * 10000) / c[20], 6);
    close(0.1 / vol, 0.51017, 4);
    // 50% vol target would be 2.55x: capped at leverage 1
    const r2 = runBacktest(mkBars({ o, c }), tg, { ...NO_COSTS, sizing: { mode: 'volTarget', value: 0.5 } });
    close(r2.trades[0].units, 10000 / c[20], 6);
  });
  test('re-sizes only when the target changes (no drift rebalancing)', () => {
    const b = mkBars({ o: [100, 100, 200, 50, 100], c: [100, 200, 50, 100, 100] });
    const r = runBacktest(b, [1, 1, 1, 1, 1], NO_COSTS);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].units).toBe(100);
    close(r.trades[0].pnl, 0);
  });
});

describe('trade accounting: resize, flip, exit', () => {
  // o: [10, 10, 12, 14, 16, 14, 12, 12]   c: [10, 11, 13, 15, 15, 13, 12, 12]   target [0.5, 1, 1, -1, -1, 0, 0, 0]
  // bar1 open 10: 0.5 x 10000 / 10 = 500 units, cash 5000; close equity 5000 + 500 x 11 = 10500
  // bar2 open 12: target 1 -> 10500 / 12 = 875 units (+375 at 12), avg = (5000 + 4500) / 875 = 10.857142857, cash 500
  //   close: 500 + 875 x 13 = 11875. bar3: unchanged target, no trade; close 500 + 875 x 15 = 13625
  // bar4 open 16: flip. exit 875 at 16 -> cash 14500, trade 1 pnl = 14500 - 10000 = 4500, pnlPct = 4500 / 9500
  //   short 13625 / 16 = 851.5625 units, cash 28125; close 28125 - 851.5625 x 15 = 15351.5625
  // bar5 close: 28125 - 851.5625 x 13 = 17054.6875
  // bar6 open 12: cover -> cash 28125 - 10218.75 = 17906.25; trade 2 pnl 3406.25, pnlPct 0.25
  const bars = mkBars({ o: [10, 10, 12, 14, 16, 14, 12, 12], c: [10, 11, 13, 15, 15, 13, 12, 12] });
  const r = runBacktest(bars, [0.5, 1, 1, -1, -1, 0, 0, 0], NO_COSTS);

  test('equity path', () => {
    const want = [10000, 10500, 11875, 13625, 15351.5625, 17054.6875, 17906.25, 17906.25];
    want.forEach((w, i) => close(r.equity[i], w));
    expect(r.warnings).toHaveLength(0);
  });
  test('resize keeps one trade and moves the average entry', () => {
    const t1 = r.trades[0];
    expect(r.trades).toHaveLength(2);
    expect(t1.side).toBe(1);
    close(t1.entryPrice, 9500 / 875);
    expect(t1.units).toBe(875);
    expect(t1.entryIndex).toBe(1);
    expect(t1.exitIndex).toBe(4);
    expect(t1.exitPrice).toBe(16);
    close(t1.pnl, 4500);
    close(t1.pnlPct, 4500 / 9500);
    expect(t1.barsHeld).toBe(3);
    expect(t1.exitReason).toBe('signal');
  });
  test('flip = exit + new entry at the same bar', () => {
    const t2 = r.trades[1];
    expect(t2.side).toBe(-1);
    expect(t2.entryIndex).toBe(4);
    expect(t2.entryPrice).toBe(16);
    close(t2.units, 851.5625);
    expect(t2.exitIndex).toBe(6);
    close(t2.pnl, 3406.25);
    close(t2.pnlPct, 0.25);
    expect(t2.barsHeld).toBe(2);
  });
  test('exposure per bar = signed notional / equity', () => {
    close(r.exposure[1], (500 * 11) / 10500);
    close(r.exposure[2], (875 * 13) / 11875);
    close(r.exposure[4], (-851.5625 * 15) / 15351.5625);
    expect(r.exposure[6]).toBe(0);
  });
  test('partial exit on the same side realizes part of the trade', () => {
    // buy 1000 at 10; at 20 cut to 500 (0.5 x 20000 / 20); later exit 500 at 20. One trade, pnl 10000,
    // exitPrice = size-weighted 20, units = peak 1000, pnlPct = 10000 / (1000 x 10) = 1
    const b = mkBars({ o: [10, 10, 20, 20, 20, 20], c: [10, 20, 20, 20, 20, 20] });
    const rr = runBacktest(b, [1, 0.5, 0.5, 0, 0, 0], NO_COSTS);
    expect(rr.trades).toHaveLength(1);
    const t = rr.trades[0];
    expect(t.units).toBe(1000);
    expect(t.entryPrice).toBe(10);
    expect(t.exitPrice).toBe(20);
    close(t.pnl, 10000);
    close(t.pnlPct, 1);
    expect(t.exitIndex).toBe(4);
  });
  test('MAE / MFE as fractions of the entry price', () => {
    // long entry at bar 1 open 100; bars 1..2 lows 95/97, highs 108/112; exit at bar 3 open 105
    const b = mkBars({ o: [100, 100, 104, 105, 105], c: [100, 104, 110, 105, 105], h: [100, 108, 112, 106, 105], l: [100, 95, 97, 100, 105] });
    const rr = runBacktest(b, [1, 1, 0, 0, 0], NO_COSTS);
    close(rr.trades[0].mae, -0.05);
    close(rr.trades[0].mfe, 0.12);
  });
});

describe('stops', () => {
  const cfg = (stops, extra = {}) => ({ ...NO_COSTS, stops, ...extra });

  test('stop-loss inside a bar fills at the level; the entry bar is not checked', () => {
    // entry at bar1 open 100 (bar1 low 90 is ignored: stops start on the bar after the entry fill)
    // bar2: o 98, l 94 -> stop 95 hits, fill 95
    const b = mkBars({ o: [100, 100, 98, 96, 96], c: [100, 98, 96, 96, 96], h: [100, 101, 99, 97, 96], l: [100, 90, 94, 95, 96] });
    const r = runBacktest(b, [1, 1, 1, 1, 1], cfg({ stopLossPct: 0.05 }));
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].exitIndex).toBe(2);
    expect(r.trades[0].exitPrice).toBe(95);
    expect(r.trades[0].exitReason).toBe('stop');
    close(r.trades[0].pnl, -500);
    expect(r.warnings).toHaveLength(0); // flat at the end: no re-entry while the target stays 1
  });

  test('gap through the stop fills at the open', () => {
    const b = mkBars({ o: [100, 100, 90, 90], c: [100, 98, 90, 90], h: [100, 101, 91, 90], l: [100, 97, 88, 90] });
    const r = runBacktest(b, [1, 1, 1, 1], cfg({ stopLossPct: 0.05 }));
    expect(r.trades[0].exitPrice).toBe(90);
    expect(r.trades[0].exitReason).toBe('stop');
  });

  test('stop before take-profit when both are inside one bar', () => {
    const b = mkBars({ o: [100, 100, 100, 100], c: [100, 100, 100, 100], h: [100, 101, 106, 100], l: [100, 99, 94, 100] });
    const r = runBacktest(b, [1, 1, 1, 1], cfg({ stopLossPct: 0.05, takeProfitPct: 0.05 }));
    expect(r.trades[0].exitPrice).toBe(95);
    expect(r.trades[0].exitReason).toBe('stop');
  });

  test('take-profit fills at the level, or at the open on a gap up', () => {
    const b = mkBars({ o: [100, 100, 101, 100], c: [100, 100, 104, 100], h: [100, 101, 106, 100], l: [100, 99, 99, 100] });
    const r = runBacktest(b, [1, 1, 1, 1], cfg({ takeProfitPct: 0.05 }));
    expect(r.trades[0].exitPrice).toBe(105);
    expect(r.trades[0].exitReason).toBe('takeProfit');
    const g = mkBars({ o: [100, 100, 110, 110], c: [100, 100, 111, 110], h: [100, 101, 112, 110], l: [100, 99, 109, 110] });
    expect(runBacktest(g, [1, 1, 1, 1], cfg({ takeProfitPct: 0.05 })).trades[0].exitPrice).toBe(110);
  });

  test('trailing stop trails the best high since entry (bars before the current one)', () => {
    // entry bar1 open 100, bar1 high 110 -> level 99. bar2: low 100 > 99 survives, high 120 -> level 108.
    // bar3: low 107 <= 108 -> exit at 108 (trailing)
    const b = mkBars({ o: [100, 100, 109, 115, 110], c: [100, 109, 115, 110, 110], h: [100, 110, 120, 116, 110], l: [100, 99.5, 100, 107, 110] });
    const r = runBacktest(b, [1, 1, 1, 1, 1], cfg({ trailingPct: 0.1 }));
    expect(r.trades[0].exitIndex).toBe(3);
    close(r.trades[0].exitPrice, 108);
    expect(r.trades[0].exitReason).toBe('trailing');
  });

  test('the tighter of stop-loss and trailing wins', () => {
    // SL 5% -> 95, trailing 10% from 100 -> 90: SL is tighter
    const b = mkBars({ o: [100, 100, 98, 98], c: [100, 98, 98, 98], h: [100, 100, 98, 98], l: [100, 97, 94, 98] });
    const r = runBacktest(b, [1, 1, 1, 1], cfg({ stopLossPct: 0.05, trailingPct: 0.1 }));
    expect(r.trades[0].exitPrice).toBe(95);
    expect(r.trades[0].exitReason).toBe('stop');
  });

  test('short stop-loss and take-profit', () => {
    const b = mkBars({ o: [100, 100, 101, 100], c: [100, 101, 103, 100], h: [100, 102, 106, 100], l: [100, 99, 100, 100] });
    const r = runBacktest(b, [-1, -1, -1, -1], cfg({ stopLossPct: 0.05 }));
    expect(r.trades[0].exitPrice).toBe(105);
    expect(r.trades[0].exitReason).toBe('stop');
    const tp = mkBars({ o: [100, 100, 98, 98], c: [100, 99, 96, 98], h: [100, 101, 99, 98], l: [100, 98, 94, 98] });
    const r2 = runBacktest(tp, [-1, -1, -1, -1], cfg({ takeProfitPct: 0.05 }));
    expect(r2.trades[0].exitPrice).toBe(95);
    expect(r2.trades[0].exitReason).toBe('takeProfit');
  });

  test('stop fills pay slippage', () => {
    const b = mkBars({ o: [100, 100, 98, 98], c: [100, 98, 98, 98], h: [100, 100, 98, 98], l: [100, 97, 94, 98] });
    const r = runBacktest(b, [1, 1, 1, 1], cfg({ stopLossPct: 0.05 }, { slippagePct: 0.01 }));
    // entry 101 (slipped), stop level 101 x 0.95 = 95.95, sell at 95.95 x 0.99
    close(r.trades[0].exitPrice, 101 * 0.95 * 0.99);
  });

  test('no re-entry until the target changes to a different value', () => {
    // stopped out at bar 2; target stays 1 through bar 3, goes 0 at bar 4, back to 1 at bar 5 -> re-enter at bar 6
    const o = [100, 100, 98, 96, 96, 96, 96, 96], c = [100, 98, 96, 96, 96, 96, 96, 96];
    const l = [100, 99, 94, 96, 96, 96, 96, 96];
    const r = runBacktest(mkBars({ o, c, l }), [1, 1, 1, 1, 0, 1, 1, 1], cfg({ stopLossPct: 0.05 }));
    expect(r.trades).toHaveLength(2);
    expect(r.trades[0].exitReason).toBe('stop');
    expect(r.trades[1].entryIndex).toBe(6);
  });

  test('nextClose: stops checked intrabar, signal fills at the close', () => {
    // buy at bar1 close 100; bar2 low 94 -> stop 95
    const b = mkBars({ o: [100, 100, 99, 96], c: [100, 100, 96, 96], h: [100, 100, 99, 96], l: [100, 90, 94, 96] });
    const r = runBacktest(b, [1, 1, 1, 1], cfg({ stopLossPct: 0.05 }, { fillAt: 'nextClose' }));
    expect(r.trades[0].entryIndex).toBe(1);
    expect(r.trades[0].exitIndex).toBe(2);
    expect(r.trades[0].exitPrice).toBe(95);
  });
});

describe('range, benchmark, monthly', () => {
  test('warm-up before the range, trades only inside, end close flagged', () => {
    // 10 bars, range = bars 5..8. Target is 1 from bar 2 (warm-up): first fill is bar 5's open.
    const o = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19], c = o.map((x) => x + 0.5);
    const b = mkBars({ o, c });
    const r = runBacktest(b, [0, 0, 1, 1, 1, 1, 1, 1, 1, 1], { ...NO_COSTS, range: { from: T0 + 5 * DAY, to: T0 + 8 * DAY } });
    expect(r.startIndex).toBe(5);
    expect(r.endIndex).toBe(8);
    expect(r.equity).toHaveLength(4);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].entryIndex).toBe(5);
    expect(r.trades[0].entryPrice).toBe(15);
    expect(r.trades[0].exitIndex).toBe(8);
    expect(r.trades[0].exitPrice).toBe(18.5);
    expect(r.trades[0].exitReason).toBe('end');
    close(r.equity[3], (10000 / 15) * 18.5);
    expect(r.warnings.length).toBe(1);
    expect(r.benchmark.equity).toHaveLength(4);
  });

  test('resolveRange is inclusive and errors on an empty range', () => {
    const t = Float64Array.from([0, 10, 20, 30]);
    expect(resolveRange(t, { from: 5, to: 20 })).toEqual({ startIndex: 1, endIndex: 2 });
    expect(() => resolveRange(t, { from: 31 })).toThrow();
  });

  test('benchmark = buy & hold with the same costs', () => {
    // o: 100, 100, 110; c: 100, 105, 120; slippage 1%, commission 0.1%
    // the range starts at bar 0, where no strategy can fill: the benchmark holds cash on bar 0 (eq0 = 10000) and
    // buys at o[1] x 1.01 = 101, units 10000/101, commission 10 -> cash -10
    // eq1 = -10 + 99.0099 x 105; last: sell at 120 x 0.99 = 118.8, commission 0.1% of 11762.376
    const b = mkBars({ o: [100, 100, 110], c: [100, 105, 120] });
    const r = runBacktest(b, [0, 0, 0], { commissionPct: 0.001, commissionPerTrade: 0, slippagePct: 0.01 });
    const u = 10000 / 101;
    close(r.benchmark.equity[0], 10000, 6);
    close(r.benchmark.equity[1], -10 + u * 105, 6);
    close(r.benchmark.equity[2], -10 + u * 118.8 * 0.999, 6);
    close(r.benchmark.metrics.totalReturn, (-10 + u * 118.8 * 0.999) / 10000 - 1, 9);
    expect(r.metrics.beta).toBe(0); // flat strategy
  });

  test('monthly returns table', () => {
    // equity closes: Jan30 10100, Jan31 10200, Feb1 10302, Feb29 10404, Mar1 9363.6 (start 10000)
    // Jan = 10200/10000-1 = 2%, Feb = 10404/10200-1 = 2%, Mar = 9363.6/10404-1 = -10%, year = -6.364%
    // price path that reproduces this equity with 100 units bought at 100 on the range's first open (no costs);
    // one warm-up bar before the range carries the signal
    const t = [Date.UTC(2024, 0, 30), Date.UTC(2024, 0, 31), Date.UTC(2024, 1, 1), Date.UTC(2024, 1, 29), Date.UTC(2024, 2, 1)];
    const eq = [10100, 10200, 10302, 10404, 9363.6];
    const c = eq.map((e) => e / 100);
    const pre = mkBars({ o: [100, 100, ...c.slice(0, 4)], c: [100, ...c], t: [t[0] - DAY, ...t] });
    const r = runBacktest(pre, [1, 1, 1, 1, 1, 1], { ...NO_COSTS, range: { from: t[0] } });
    eq.forEach((e, i) => close(r.equity[i], e, 6));
    expect(r.monthly).toHaveLength(1);
    const row = r.monthly[0];
    expect(row.year).toBe(2024);
    close(row.months[0], 0.02);
    close(row.months[1], 0.02);
    close(row.months[2], -0.1);
    expect(row.months.slice(3).every((m) => m === null)).toBe(true);
    close(row.total, 9363.6 / 10000 - 1);
  });

  test('monthly table across a year boundary', () => {
    const t = [Date.UTC(2023, 11, 30), Date.UTC(2023, 11, 31), Date.UTC(2024, 0, 1), Date.UTC(2024, 0, 2)];
    const b = mkBars({ o: [100, 100, 110, 121], c: [100, 110, 121, 121], t });
    const r = runBacktest(b, [1, 1, 1, 1], NO_COSTS);
    // bought at Dec 31 open 100: Dec = 11000/10000-1 = 10%; Jan = 12100/11000-1 = 10%
    expect(r.monthly.map((m) => m.year)).toEqual([2023, 2024]);
    close(r.monthly[0].months[11], 0.1);
    close(r.monthly[0].total, 0.1);
    close(r.monthly[1].months[0], 0.1);
    close(r.monthly[1].total, 0.1);
  });
});

describe('robustness', () => {
  test('equity hitting zero stops trading', () => {
    const up = mkBars({ o: [100, 100, 100, 300, 300], c: [100, 100, 250, 300, 300] });
    const rs = runBacktest(up, [-2, -2, -2, -2, -2], { ...NO_COSTS, leverage: 2 });
    // short 200 units at 100 with 10000 equity: close 250 -> equity 10000 - 200 x 150 = -20000 -> liquidated
    expect(rs.warnings.some((w) => w.includes('zero'))).toBe(true);
    expect(rs.trades).toHaveLength(1);
    expect(rs.trades[0].exitIndex).toBe(2);
  });

  test('result shape', () => {
    const b = randomBars(300);
    const tg = Array.from({ length: 300 }, (_, i) => (Math.floor(i / 17) % 3) - 1);
    const r = runBacktest(b, tg, { stops: { stopLossPct: 0.02, takeProfitPct: 0.04, trailingPct: 0.03 }, borrowPctAnnual: 0.05 });
    expect(r.equity).toBeInstanceOf(Float64Array);
    expect(r.drawdown).toHaveLength(300);
    expect(r.exposure).toHaveLength(300);
    expect(r.metrics.trades).toBe(r.trades.length);
    expect(typeof r.ms).toBe('number');
    for (const t of r.trades) {
      expect(t.exitIndex).toBeGreaterThan(t.entryIndex - 1);
      expect(['signal', 'stop', 'takeProfit', 'trailing', 'end']).toContain(t.exitReason);
    }
    // cash accounting closes: sum of trade pnl = final equity - initial capital
    const sum = r.trades.reduce((a, t) => a + t.pnl, 0);
    close(sum, r.equity[r.equity.length - 1] - 10000, 6);
  });
});

describe('performance', () => {
  test('1,000,000 bars in under ~300 ms', () => {
    const N = 1_000_000;
    const b = randomBars(N, { interval: '1m', stepMs: 60000, vol: 0.002 });
    const tg = new Float64Array(N);
    for (let i = 0; i < N; i++) tg[i] = (Math.floor(i / 500) % 3) - 1;
    const cfg = { stops: { stopLossPct: 0.01, takeProfitPct: 0.02, trailingPct: 0.015 }, borrowPctAnnual: 0.03 };
    runBacktest(b, tg, cfg); // warm-up (JIT)
    const times = [];
    for (let k = 0; k < 3; k++) {
      const a = performance.now();
      runBacktest(b, tg, cfg);
      times.push(performance.now() - a);
    }
    const best = Math.min(...times);
    console.log(`runBacktest 1,000,000 bars: ${times.map((x) => x.toFixed(1)).join(' / ')} ms (best ${best.toFixed(1)} ms)`);
    expect(best).toBeLessThan(300);
  });
});
