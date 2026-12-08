// Section 13 (entry orders) and section 14 (funding, contracts) of the single-asset engine, with hand-worked numbers.
import { describe, expect, test } from 'bun:test';
import { runBacktest } from './backtest.js';
import { mkBars, NO_COSTS, randomBars, DAY, T0 } from './test-helpers.js';

const close = (a, b, d = 9) => expect(a).toBeCloseTo(b, d);
const NaNs = (n) => new Array(n).fill(NaN);
const at = (n, i, v) => { const a = NaNs(n); a[i] = v; return a; };

// bar:   0      1      2      3
// o:   100    100     99    100
// h:   101    102    100    104
// l:    99     97     95     99
// c:   100     99     96    103
const B = mkBars({ o: [100, 100, 99, 100], h: [101, 102, 100, 104], l: [99, 97, 95, 99], c: [100, 99, 96, 103] });
const SLIP = { ...NO_COSTS, slippagePct: 0.01 };

describe('entry orders: limit', () => {
  test('buy limit fills at the limit when the low reaches it, with NO slippage', () => {
    // order placed after bar 0 close, live on bar 1: low 97 <= 98 -> fill at min(100, 98) = 98; units = 10000 / 98
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 98) }, SLIP);
    const tr = r.trades[0];
    expect(tr.entryIndex).toBe(1);
    expect(tr.entryPrice).toBe(98);
    expect(tr.entryOrder).toBe('limit');
    close(tr.units, 10000 / 98);
    close(r.equity[1], (10000 / 98) * 99);
  });

  test('buy limit: a gap below the limit fills at the open', () => {
    const g = mkBars({ o: [100, 96, 99, 100], h: [101, 97, 100, 104], l: [99, 95, 95, 99], c: [100, 96.5, 96, 103] });
    const r = runBacktest(g, { target: [1, 1, 1, 1], limit: at(4, 0, 98) }, SLIP);
    expect(r.trades[0].entryPrice).toBe(96);
  });

  test('unfilled limit is cancelled after tif bars; the same target is not retried', () => {
    // limit 96 on bar 1 only (tif 1): bar 1 low 97 > 96 -> cancelled. Bar 2 (low 95) would have filled: it must not.
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 96) }, NO_COSTS);
    expect(r.trades).toHaveLength(0);
    expect([...r.equity]).toEqual([10000, 10000, 10000, 10000]);
  });

  test('tif 2 keeps the order for two bars: fills on bar 2 at min(open 99, limit 96) = 96', () => {
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 96), tif: 2 }, NO_COSTS);
    expect(r.trades[0].entryIndex).toBe(2);
    expect(r.trades[0].entryPrice).toBe(96);
    close(r.equity[3], (10000 / 96) * 103);
  });

  test('tif per bar (array) is read at the signal bar', () => {
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 96), tif: [2, 1, 1, 1] }, NO_COSTS);
    expect(r.trades[0].entryIndex).toBe(2);
  });

  test('a target retried after it changes: market order when the limit is NaN', () => {
    // bar 0: target 1 with limit 90 (never fills), bar 1: target 0, bar 2: target 1 at market -> buys at o[3] = 100
    const r = runBacktest(B, { target: [1, 0, 1, 1], limit: [90, NaN, NaN, NaN] }, NO_COSTS);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].entryIndex).toBe(3);
    expect(r.trades[0].entryOrder).toBe('market');
    expect(r.trades[0].entryPrice).toBe(100);
  });

  test('sell limit opens a short at max(open, limit) when the high reaches it', () => {
    // bar 1 high 102 >= 101 -> short at 101, no slippage
    const r = runBacktest(B, { target: [-1, -1, -1, -1], limit: at(4, 0, 101) }, SLIP);
    expect(r.trades[0].side).toBe(-1);
    expect(r.trades[0].entryPrice).toBe(101);
    expect(r.trades[0].entryOrder).toBe('limit');
  });

  test('sell limit as an exit: a long is closed at the limit', () => {
    // long at market on bar 1 open 100; target 0 at bar 2 with sell limit 103.5 -> bar 3 high 104 -> exit at 103.5
    const r = runBacktest(B, { target: [1, 1, 0, 0], limit: [NaN, NaN, 103.5, NaN] }, NO_COSTS);
    const tr = r.trades[0];
    expect(tr.entryOrder).toBe('market');
    expect(tr.exitIndex).toBe(3);
    expect(tr.exitPrice).toBe(103.5);
    expect(tr.exitReason).toBe('signal');
    close(tr.pnl, (10000 / 100) * 3.5);
  });
});

describe('entry orders: stop', () => {
  test('buy stop fills at the stop when the high reaches it, WITH slippage', () => {
    // bar 1 high 102 >= 101.5 -> max(100, 101.5) = 101.5, x 1.01 = 102.515
    const r = runBacktest(B, { target: [1, 1, 1, 1], stop: at(4, 0, 101.5) }, SLIP);
    const tr = r.trades[0];
    expect(tr.entryOrder).toBe('stop');
    close(tr.entryPrice, 101.5 * 1.01);
    close(tr.units, 10000 / (101.5 * 1.01));
  });

  test('buy stop: a gap above the stop fills at the open', () => {
    const g = mkBars({ o: [100, 103, 99, 100], h: [101, 104, 100, 104], l: [99, 102, 95, 99], c: [100, 103, 96, 103] });
    const r = runBacktest(g, { target: [1, 1, 1, 1], stop: at(4, 0, 101) }, NO_COSTS);
    expect(r.trades[0].entryPrice).toBe(103);
  });

  test('sell stop opens a short at min(open, stop) when the low reaches it, with slippage', () => {
    // bar 1 low 97 <= 98 -> 98 x 0.99 = 97.02
    const r = runBacktest(B, { target: [-1, -1, -1, -1], stop: at(4, 0, 98) }, SLIP);
    expect(r.trades[0].side).toBe(-1);
    close(r.trades[0].entryPrice, 98 * 0.99);
    expect(r.trades[0].entryOrder).toBe('stop');
  });

  test('unfilled stop: position unchanged', () => {
    const r = runBacktest(B, { target: [1, 1, 1, 1], stop: at(4, 0, 110) }, NO_COSTS);
    expect(r.trades).toHaveLength(0);
  });
});

describe('entry orders: limit and stop together', () => {
  test('both touched inside one bar: the stop fills first', () => {
    // buy limit 98 and buy stop 101.5 on bar 1 (low 97, high 102, open 100): stop at 101.5
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 98), stop: at(4, 0, 101.5) }, NO_COSTS);
    expect(r.trades[0].entryOrder).toBe('stop');
    expect(r.trades[0].entryPrice).toBe(101.5);
  });

  test('the open already crosses the limit: the limit was touched first, fills at the open', () => {
    const g = mkBars({ o: [100, 97.5, 99, 100], h: [101, 102, 100, 104], l: [99, 97, 95, 99], c: [100, 99, 96, 103] });
    const r = runBacktest(g, { target: [1, 1, 1, 1], limit: at(4, 0, 98), stop: at(4, 0, 101.5) }, SLIP);
    expect(r.trades[0].entryOrder).toBe('limit');
    expect(r.trades[0].entryPrice).toBe(97.5);
  });

  test('only one touched: that one fills', () => {
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 98), stop: at(4, 0, 110) }, NO_COSTS);
    expect(r.trades[0].entryOrder).toBe('limit');
    expect(r.trades[0].entryPrice).toBe(98);
  });
});

describe('entry orders: interplay', () => {
  test('a newer target change replaces a pending order', () => {
    // bar 0: buy limit 90 for 3 bars; bar 1: target 0.5 at market -> buys at o[2] = 99
    const r = runBacktest(B, { target: [1, 0.5, 0.5, 0.5], limit: [90, NaN, NaN, NaN], tif: 3 }, NO_COSTS);
    expect(r.trades[0].entryIndex).toBe(2);
    expect(r.trades[0].entryOrder).toBe('market');
    close(r.trades[0].units, (0.5 * 10000) / 99);
  });

  test('nextClose config: limit orders still work inside the next bar', () => {
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 98) }, { ...NO_COSTS, fillAt: 'nextClose' });
    expect(r.trades[0].entryIndex).toBe(1);
    expect(r.trades[0].entryPrice).toBe(98);
  });

  test('commission is still charged on limit fills', () => {
    const r = runBacktest(B, { target: [1, 1, 1, 1], limit: at(4, 0, 98) }, { ...NO_COSTS, commissionPct: 0.001 });
    // units = 10000 / 98 (sizing ignores commission), commission = 10000 * 0.001 = 10 on entry
    close(r.trades[0].units, 10000 / 98);
    close(r.equity[1], (10000 / 98) * 99 - 10);
  });

  test('bare-array strategies are unchanged and record entryOrder market', () => {
    const r = runBacktest(B, [1, 1, 1, 1], NO_COSTS);
    expect(r.trades[0].entryOrder).toBe('market');
    expect(r.trades[0].entryPrice).toBe(100);
  });
});

// ---------------------------------------------------------------------------------------------------------------
const H8 = 8 * 3600000;
/** Flat 100 daily bars with funding every 8 h from T0, rate r. */
function perp(n, r) {
  const b = mkBars({ o: new Array(n).fill(100), c: new Array(n).fill(100) });
  const m = n * 3 + 3;
  b.funding = { t: Float64Array.from({ length: m }, (_, i) => T0 + i * H8), rate: new Float64Array(m).fill(r) };
  return b;
}

describe('perpetual funding', () => {
  // long 100 units (10000 / 100) entered at bar 1 open, held through bar 3 (end). Events charged:
  // bar 1: t1+8h, t1+16h, t2 (end boundary); bar 2: t2+8h, t2+16h, t3; bar 3: t3+8h, t3+16h (the end close comes
  // before t4). The event exactly at t1 (the fill moment) belongs to bar 0, when the account was flat. 8 events.
  test('a long pays positive rates: 8 events x 100 units x 100 x 0.0001 = 8', () => {
    const r = runBacktest(perp(4, 0.0001), [1, 1, 1, 1], NO_COSTS);
    close(r.metrics.fundingPaid, 8);
    close(r.equity[3], 10000 - 8);
    close(r.trades[0].costs, 8);
    close(r.trades[0].pnl, -8);
    // bar 1 close: 3 events charged
    close(r.equity[1], 10000 - 3);
  });

  test('a short receives positive rates', () => {
    const r = runBacktest(perp(4, 0.0001), [-1, -1, -1, -1], NO_COSTS);
    close(r.metrics.fundingPaid, -8);
    close(r.equity[3], 10008);
  });

  test('a long receives negative rates', () => {
    const r = runBacktest(perp(4, -0.0002), [1, 1, 1, 1], NO_COSTS);
    close(r.metrics.fundingPaid, -16);
    close(r.equity[3], 10016);
  });

  test('nextClose: events inside the entry bar come before the close fill', () => {
    // entry at bar 1 CLOSE: t1+8h, t1+16h not charged; t2, bar 2: 3, bar 3: 2 -> 6 events
    const r = runBacktest(perp(4, 0.0001), [1, 1, 1, 1], { ...NO_COSTS, fillAt: 'nextClose' });
    close(r.metrics.fundingPaid, 6);
  });

  test('flat account pays nothing; funding uses the bar close as the price', () => {
    expect(runBacktest(perp(4, 0.01), [0, 0, 0, 0], NO_COSTS).metrics.fundingPaid).toBe(0);
    const b = perp(3, 0.001);
    b.c = Float64Array.from([100, 120, 100]); b.h = Float64Array.from([100, 120, 100]);
    // long 100 units from bar 1 open; bar 1 events (3) at close 120: 3 x 100 x 120 x 0.001 = 36; bar 2 (2 events) at 100: 20
    const r = runBacktest(b, [1, 1, 1], NO_COSTS);
    close(r.metrics.fundingPaid, 56);
  });

  test('the buy & hold benchmark pays funding too', () => {
    const r = runBacktest(perp(4, 0.0001), [0, 0, 0, 0], NO_COSTS);
    close(r.benchmark.metrics.fundingPaid, 8);
    close(r.benchmark.equity[3], 10000 - 8);
  });
});

describe('contracts sizing', () => {
  const fut = (mult) => ({ ...mkBars({ o: [100, 100, 105], c: [100, 102, 110] }), contract: { multiplier: mult } });

  test('P&L = contracts x multiplier x price change, commission on contract notional', () => {
    // 2 contracts x 50: entry at o1 = 100, end at c2 = 110 -> 2 x 50 x 10 = 1000; commission 0.001 x (10000 + 11000) = 21
    const cfg = { ...NO_COSTS, commissionPct: 0.001, sizing: { mode: 'contracts', value: 2 }, leverage: 100 };
    const r = runBacktest(fut(50), [1, 1, 1], cfg);
    const tr = r.trades[0];
    expect(tr.units).toBe(2);
    expect(tr.entryPrice).toBe(100);
    close(tr.pnl, 1000 - 21);
    close(r.equity[1], 10000 - 10 + 2 * 50 * 2);
    close(r.equity[2], 10000 + 1000 - 21);
    close(tr.pnlPct, (1000 - 21) / (2 * 100 * 50));
    close(r.exposure[1], (2 * 50 * 102) / r.equity[1]);
  });

  test('whole contracts and a short side', () => {
    const r = runBacktest(fut(10), [-1.6, -1.6, -1.6], { ...NO_COSTS, sizing: { mode: 'contracts', value: 2 }, leverage: 100 });
    // -1.6 x 2 = -3.2 -> -3 contracts; pnl = -3 x 10 x (110 - 100) = -300
    expect(r.trades[0].units).toBe(3);
    close(r.trades[0].pnl, -300);
  });

  test('the leverage cap still applies, with a warning', () => {
    // 1x leverage, 10000 equity, one contract = 100 x 50 = 5000 -> at most 2 of the 3 asked
    const r = runBacktest(fut(50), [1, 1, 1], { ...NO_COSTS, sizing: { mode: 'contracts', value: 3 } });
    expect(r.trades[0].units).toBe(2);
    expect(r.warnings.some((w) => w.includes('contracts'))).toBe(true);
  });

  test('without a contract the multiplier is 1; other modes ignore it', () => {
    const plain = mkBars({ o: [100, 100, 105], c: [100, 102, 110] });
    const r = runBacktest(plain, [1, 1, 1], { ...NO_COSTS, sizing: { mode: 'contracts', value: 5 } });
    close(r.trades[0].pnl, 50);
    const p = runBacktest(fut(50), [1, 1, 1], NO_COSTS);
    close(p.trades[0].units, 100);
  });
});

describe('invariants with orders and funding', () => {
  test('sum of trade pnl = equity change; costs include funding', () => {
    for (const seed of [3, 11, 29]) {
      const n = 400;
      const b = randomBars(n, { seed });
      const m = n * 3;
      let s = seed * 97 + 1;
      const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
      b.funding = { t: Float64Array.from({ length: m }, (_, i) => T0 + i * H8 + (i % 3 === 0 ? 0 : 1000)), rate: Float64Array.from({ length: m }, () => (rnd() - 0.4) * 0.001) };
      const target = new Float64Array(n), limit = new Float64Array(n).fill(NaN), stop = new Float64Array(n).fill(NaN);
      for (let i = 0; i < n; i++) {
        target[i] = Math.floor(i / 13) % 3 - 1;
        const u = rnd();
        if (u < 0.3) limit[i] = b.c[i] * (1 + (rnd() - 0.5) * 0.02);
        else if (u < 0.5) stop[i] = b.c[i] * (1 + (rnd() - 0.5) * 0.02);
        else if (u < 0.6) { limit[i] = b.c[i] * 0.995; stop[i] = b.c[i] * 1.005; }
      }
      for (const fillAt of ['nextOpen', 'nextClose']) {
        const r = runBacktest(b, { target, limit, stop, tif: 2 }, { fillAt, borrowPctAnnual: 0.05, stops: { stopLossPct: 0.02 } });
        const sum = r.trades.reduce((a, t) => a + t.pnl, 0);
        close(sum, r.equity[n - 1] - 10000, 6);
        const costs = r.trades.reduce((a, t) => a + t.costs, 0);
        close(costs, r.metrics.totalCosts, 6);
        expect(r.trades.some((t) => t.entryOrder === 'limit')).toBe(true);
        expect(r.trades.some((t) => t.entryOrder === 'stop')).toBe(true);
        expect(r.metrics.fundingPaid).not.toBe(0);
      }
    }
  });
});
