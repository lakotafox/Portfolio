// Bulk store sources (BB only): resolution and aliases, S&P / 2011-2026 merge rules, Yahoo continuation, split
// confirmation, OTC tails, Carver futures with the Yahoo splice, point-in-time panels. No network, no disk.
import { describe, expect, test } from 'bun:test';
import { makeStore, weekdays, dayNo, yahooFetch } from './bulk-fixture.js';
import { openBulk, resolveEquity, parseEquityCsv, searchBulk } from './bulk-store.js';
import { loadBulk, findOtcTail } from './bulk.js';
import { loadFuturesCarver, resolveCarver } from './futures-carver.js';
import { loadBars, searchSymbols } from './index.js';
import { loadPanel } from './panel.js';

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 8, 20); // 2026-12-08 20:00 UTC
const dateOf = (t) => new Date(t).toISOString().slice(0, 10);
const idxOf = (bars, iso) => Array.from(bars.t).findIndex((t) => dateOf(t) === iso);

const rowsFrom = (days, fn) => days.map((d, i) => ({ d, ...fn(i, d) }));
const ohlc = (c, extra = {}) => ({ o: c, h: c + 1, l: c - 1, c, v: 1000, ...extra });

function fixture() {
  const lehDays = weekdays('2008-09-01', '2008-09-17');
  const leh = rowsFrom(lehDays, (i) => { const c = i < lehDays.length - 3 ? 20 - i * 0.5 : [0.21, 0.3, 0.13][i - (lehDays.length - 3)]; return { c, a: c }; });
  const aaplDays = weekdays('2026-11-02', '2026-11-30');
  const aapl = rowsFrom(aaplDays, (i) => ohlc(100 + i, { a: (100 + i) * 0.98 }));
  const xyz = rowsFrom(aaplDays, (i) => ohlc(50 + i, { a: 50 + i }));
  // SIVB: normal, collapse day, halted flat bars with gaps, then the OTC tail
  const sivb = [
    ...rowsFrom(weekdays('2023-02-20', '2023-03-08'), (i) => ohlc(280 - i, { a: 280 - i })),
    { d: dayNo('2023-03-09'), o: 176.55, h: 177.75, l: 100, c: 106.04, v: 1, a: 106.04 },
    ...['2023-03-10', '2023-03-13', '2023-03-14', '2023-03-21'].map((s) => ({ d: dayNo(s), o: 106.04, h: 106.04, l: 106.04, c: 106.04, v: 5, a: 106.04 })),
    ...rowsFrom(weekdays('2023-03-28', '2023-04-05'), (i) => ohlc(0.4 + i * 0.05, { h: 0.5 + i * 0.05, l: 0.3, a: 0.4 + i * 0.05 })),
  ];
  // NEWCO: unadjusted 2011-2026 series with a 2:1 split on 2025-06-02, live to the set end 2026-01-28
  const newDays = weekdays('2025-05-01', '2026-01-28');
  const split = dayNo('2025-06-02');
  const newco = rowsFrom(newDays, (i, d) => ohlc(d < split ? 200 : 100));
  const deadDays = weekdays('2014-01-01', '2014-03-31');
  const deadco = rowsFrom(deadDays, (i, d) => ohlc(d < dayNo('2014-02-03') ? 30 : 10));
  // EQR: S&P set stops 2018-03-27, the 2011-2026 set continues (overlapping on 03-27)
  const eqrSp = rowsFrom(weekdays('2018-03-01', '2018-03-27'), (i) => ohlc(50 + i * 0.1, { a: (50 + i * 0.1) * 0.9 }));
  const eqrUs = rowsFrom(weekdays('2018-03-27', '2018-04-30'), (i) => ohlc(100 + i * 0.2));
  // XLNX: dead S&P copy plus a dead unadjusted copy of the same company
  const xlnxSp = rowsFrom(weekdays('2021-12-01', '2022-02-11'), (i) => ohlc(200 + i, { a: 200 + i }));
  const xlnxUs = rowsFrom(weekdays('2021-12-01', '2022-02-11'), (i) => ohlc(200 + i));
  const bbbyOld = rowsFrom(weekdays('2023-01-02', '2023-05-01'), () => ohlc(1));
  const bbbyNew = rowsFrom(weekdays('2025-11-03', '2026-01-28'), () => ohlc(8));
  return makeStore({
    series: [
      { s: 'LEHMQ-201203', set: 'sp500', rows: leh },
      { s: 'AAPL', set: 'sp500', rows: aapl },
      { s: 'XYZ', set: 'sp500', rows: xyz },
      { s: 'SIVB', set: 'sp500', rows: sivb },
      { s: 'NEWCO', set: 'us', rows: newco },
      { s: 'DEADCO', set: 'us', rows: deadco },
      { s: 'EQR', set: 'sp500', rows: eqrSp },
      { s: 'EQR', set: 'us', cont: true, rows: eqrUs },
      { s: 'XLNX-202202', set: 'sp500', rows: xlnxSp },
      { s: 'XLNX', set: 'us', rows: xlnxUs },
      { s: 'BBBY-202305', set: 'sp500', rows: bbbyOld },
      { s: 'BBBY', set: 'us', rows: bbbyNew },
    ],
    splits: [
      { s: 'NEWCO', d: '2025-06-02', f: 2, r: 2, conf: null },
      { s: 'DEADCO', d: '2014-02-03', f: 3, r: 3, conf: null },
    ],
  });
}

describe('bulk store index', () => {
  test('resolution: S&P tickers, aliases, dead S&P copies, live 2011-2026 tickers', async () => {
    const store = await openBulk(fixture());
    expect(resolveEquity(store, 'LEH').entry.s).toBe('LEHMQ-201203');
    expect(resolveEquity(store, 'lehmq-201203').entry.s).toBe('LEHMQ-201203');
    expect(resolveEquity(store, 'XLNX').entry).toMatchObject({ s: 'XLNX-202202', set: 'sp500' }); // same company, adjusted copy wins
    expect(resolveEquity(store, 'BBBY').entry).toMatchObject({ s: 'BBBY', set: 'us' }); // the live listing, not the bankrupt one
    expect(resolveEquity(store, 'NEWCO').entry).toMatchObject({ s: 'NEWCO', set: 'us', live: true });
    expect(resolveEquity(store, 'NOPE')).toBeNull();
  });

  test('CSV parsing: empty cells are NaN, unsorted rows are sorted', () => {
    const p = parseEquityCsv('d,o,h,l,c,v,a\n3,,,,10,,9\n1,1,2,0.5,1.5,100,1.4\n');
    expect(Array.from(p.d)).toEqual([1, 3]);
    expect(Number.isNaN(p.o[1])).toBe(true);
    expect(p.v[1]).toBe(0);
    expect(p.a[1]).toBe(9);
  });

  test('outside BB there is no store', async () => {
    await expect(loadBars({ source: 'bulk', symbol: 'LEH', interval: '1d' })).rejects.toThrow(/only on the Backtest Beast engine/);
    await expect(loadBars({ source: 'futures-carver', symbol: 'ES', interval: '1d' })).rejects.toThrow(/only on the Backtest Beast engine/);
  });
});

describe('source bulk', () => {
  test('LEH: real 2008 closes, close-only bars, delisted, no Yahoo call', async () => {
    const calls = [];
    const b = await loadBars({ source: 'bulk', symbol: 'LEH', interval: '1d' }, undefined, { bulk: fixture(), fetch: yahooFetch({}, calls), now: () => NOW });
    expect(b.symbol).toBe('LEHMQ-201203');
    expect(b.name).toBe('LEH (LEHMQ-201203)');
    expect(dateOf(b.t[b.t.length - 1])).toBe('2008-09-17');
    expect(b.c[b.c.length - 1]).toBeCloseTo(0.13, 10);
    expect(b.o[0]).toBe(b.c[0]); // close only
    expect(b.delisted).toBe(true);
    expect(b.warnings.join(' ')).toMatch(/only a close/);
    expect(b.warnings.join(' ')).toMatch(/delisted: the last bar is 2008-09-17/);
    expect(calls).toEqual([]);
    expect(new Date(b.t[0]).getUTCHours()).toBe(14); // stamped 14:30 UTC on the New York date
  });

  test('live S&P ticker: Yahoo continues it and the history is rescaled to Yahoo (adjusted and not)', async () => {
    const days = weekdays('2026-11-02', '2026-12-08'); // 12-08 is still forming at NOW
    const y = { days, c: days.map((_, i) => 100 + i), adjc: days.map((_, i) => (100 + i) * 0.97) };
    const calls = [];
    const deps = { bulk: fixture(), fetch: yahooFetch({ AAPL: y }, calls), now: () => NOW };
    const adj = await loadBulk({ symbol: 'AAPL', interval: '1d' }, undefined, deps);
    expect(adj.adjusted).toBe(true);
    expect(adj.delisted).toBe(false);
    expect(dateOf(adj.t[adj.t.length - 1])).toBe('2026-12-07');
    expect(adj.c[idxOf(adj, '2026-11-02')]).toBeCloseTo(100 * 0.97, 9); // = Yahoo's adjusted close
    expect(adj.c[idxOf(adj, '2026-12-04')]).toBeCloseTo(y.adjc[days.indexOf(dayNo('2026-12-04'))], 9);
    expect(adj.warnings.join(' ')).toMatch(/Yahoo AAPL continues the series after 2026-11-30/);
    const raw = await loadBulk({ symbol: 'AAPL', interval: '1d', adjusted: false }, undefined, deps);
    expect(raw.adjusted).toBe(false);
    expect(raw.c[idxOf(raw, '2026-11-02')]).toBeCloseTo(100, 9);
    // a range that ends inside the bulk data needs no Yahoo
    calls.length = 0;
    const early = await loadBulk({ symbol: 'AAPL', interval: '1d', to: Date.UTC(2026, 10, 15) }, undefined, deps);
    expect(calls).toEqual([]);
    expect(early.c[0]).toBeCloseTo(100 * 0.98, 9);
  });

  test('Yahoo with another listing under the same ticker is not joined', async () => {
    const days = weekdays('2026-11-02', '2026-12-07');
    const y = { days, c: days.map((_, i) => (i % 2 ? 50 : 80) + i) };
    const b = await loadBulk({ symbol: 'XYZ', interval: '1d' }, undefined, { bulk: fixture(), fetch: yahooFetch({ XYZ: y }), now: () => NOW });
    expect(dateOf(b.t[b.t.length - 1])).toBe('2026-11-30');
    expect(b.warnings.join(' ')).toMatch(/disagrees with the bulk data/);
  });

  test('SIVB: the post-halt OTC tail is flagged and kept', async () => {
    const b = await loadBulk({ symbol: 'SIVB', interval: '1d' }, undefined, { bulk: fixture(), fetch: yahooFetch({}), now: () => NOW });
    expect(b.delisted).toBe(true);
    expect(dateOf(b.otcTailFrom)).toBe('2023-03-28');
    expect(b.warnings.join(' ')).toMatch(/halted after 2023-03-09 \(close 106\.04\); from 2023-03-28 the series is the post-delisting OTC tail/);
    expect(dateOf(b.t[b.t.length - 1])).toBe('2023-04-05');
  });

  test('findOtcTail: ignores an ordinary series and a jump UP after a gap, finds a long tail', () => {
    const d = Array.from({ length: 30 }, (_, i) => 100 + i), c = d.map((_, i) => 10 + i * 0.1);
    expect(findOtcTail({ d, o: c, h: c.map((x) => x + 1), l: c, c })).toBeNull();
    const d2 = [...d, 400, 401], c2 = [...c, 40, 41]; // reorganised company after a long gap: not a tail
    expect(findOtcTail({ d: d2, o: c2, h: c2, l: c2, c: c2 })).toBeNull();
    const n = 600, d3 = Array.from({ length: n }, (_, i) => i < 100 ? i : i + 20), c3 = d3.map((_, i) => (i < 100 ? 50 + (i % 5) : 0.5 + (i % 3) * 0.01)); // tail of 500 bars
    expect(findOtcTail({ d: d3, o: c3, h: c3.map((x) => x * 1.01), l: c3, c: c3 })).toMatchObject({ haltDay: 99, tailDay: 120, before: 54, after: 0.51 });
    const d4 = d3.map((x, i) => (i < 100 ? x : x + 300)); // a 320-day hole is missing data, not a halt
    expect(findOtcTail({ d: d4, o: c3, h: c3.map((x) => x * 1.01), l: c3, c: c3 })).toBeNull();
  });

  test('unadjusted 2011-2026 series: a split Yahoo confirms is applied, then Yahoo continues it', async () => {
    const days = weekdays('2025-05-01', '2026-02-10');
    const y = { days, c: days.map(() => 100) }; // split-adjusted
    const b = await loadBulk({ symbol: 'NEWCO', interval: '1d' }, undefined, { bulk: fixture(), fetch: yahooFetch({ NEWCO: y }), now: () => NOW });
    expect(b.c[idxOf(b, '2025-05-30')]).toBeCloseTo(100, 9); // 200 / 2
    expect(b.c[idxOf(b, '2025-06-02')]).toBeCloseTo(100, 9);
    expect(dateOf(b.t[b.t.length - 1])).toBe('2026-02-10');
    expect(b.adjusted).toBe(false); // no dividends in that set
    expect(b.bulk.splitsApplied).toEqual([{ date: '2025-06-02', factor: 0.5, by: 'yahoo' }]);
    expect(b.warnings.join(' ')).toMatch(/1 split\(s\) applied .*confirmed by yahoo/);
    expect(b.warnings.join(' ')).toMatch(/Unadjusted prices/);
  });

  test('a dead unadjusted series keeps an unconfirmed jump and says so', async () => {
    const b = await loadBulk({ symbol: 'DEADCO', interval: '1d' }, undefined, { bulk: fixture(), fetch: yahooFetch({}), now: () => NOW });
    expect(b.c[idxOf(b, '2014-01-31')]).toBe(30);
    expect(b.c[idxOf(b, '2014-02-03')]).toBe(10);
    expect(b.warnings.join(' ')).toMatch(/1 split-like jump\(s\) in the unadjusted rows NOT applied .*2014-02-03/);
    expect(b.delisted).toBe(true);
  });

  test('DoltHub\'s split table confirms a dead ticker\'s jump (within 3 days, factor within 5%); other events do not', async () => {
    const bulk = fixture();
    bulk.files.set('splits-dolthub.json', JSON.stringify([
      { s: 'DEADCO', d: '2014-02-04', f: 3, to: 3, for: 1 }, // one day off: still the same event
      { s: 'DEADCO', d: '2013-06-03', f: 2, to: 2, for: 1 }, // no jump in the data there: ignored
      { s: 'OTHER', d: '2014-02-03', f: 3, to: 3, for: 1 },
    ]));
    const b = await loadBulk({ symbol: 'DEADCO', interval: '1d' }, undefined, { bulk, fetch: yahooFetch({}), now: () => NOW });
    expect(b.c[idxOf(b, '2014-01-31')]).toBe(10);
    expect(b.c[idxOf(b, '2014-02-03')]).toBe(10);
    expect(b.bulk.splitsApplied).toEqual([{ date: '2014-02-03', factor: 1 / 3, by: 'dolthub' }]);
    expect(b.warnings.join(' ')).toMatch(/1 split\(s\) applied .*confirmed by dolthub/);
    // a factor that does not match the jump (2 vs 3) confirms nothing
    const wrong = fixture();
    wrong.files.set('splits-dolthub.json', JSON.stringify([{ s: 'DEADCO', d: '2014-02-03', f: 2, to: 2, for: 1 }]));
    const w = await loadBulk({ symbol: 'DEADCO', interval: '1d' }, undefined, { bulk: wrong, fetch: yahooFetch({}), now: () => NOW });
    expect(w.c[idxOf(w, '2014-01-31')]).toBe(30);
    expect(w.warnings.join(' ')).toMatch(/NOT applied/);
  });

  test('S&P series that stops early: the 2011-2026 set continues it, joined on the common day, flagged unadjusted', async () => {
    const b = await loadBulk({ symbol: 'EQR', interval: '1d' }, undefined, { bulk: fixture(), fetch: yahooFetch({}), now: () => NOW });
    const i = idxOf(b, '2018-03-27'), j = idxOf(b, '2018-03-28');
    const sp27 = (50 + 18 * 0.1) * 0.9; // 19th weekday of March 2018, total return
    expect(b.c[i]).toBeCloseTo(sp27, 9);
    // the continuation moves like the unadjusted series (100 -> 100.2), joined at the S&P level
    expect(b.c[j] / b.c[i]).toBeCloseTo(100.2 / 100, 9);
    expect(dateOf(b.t[b.t.length - 1])).toBe('2018-04-30');
    expect(b.adjusted).toBe(false);
    expect(b.bulk.parts.map((p) => p.what)).toEqual(['S&P 500 set', 'US stocks 2011-2026 (unadjusted)']);
    expect(b.warnings.join(' ')).toMatch(/S&P 500 set ends 2018-03-27; after that the prices come from the UNADJUSTED 2011-2026 set, joined on 2018-03-27/);
  });

  test('searchSymbols on BB lists bulk tickers, dead ones flagged', async () => {
    const res = await searchSymbols('LEH', { bulk: fixture(), fetch: async () => new Response('{}', { status: 500 }) });
    expect(res[0]).toMatchObject({ symbol: 'LEHMQ-201203', source: 'bulk', delisted: true });
    expect(res[0].name).toMatch(/LEH -> LEHMQ-201203/);
    const fut = await searchBulk(carverStore(), 'ES');
    expect(fut.some((r) => r.symbol === 'SP500' && r.source === 'futures-carver')).toBe(true);
  });
});

// ---- Carver futures ---------------------------------------------------------------------------------------------
function carverStore() {
  const days = weekdays('2024-03-01', '2024-03-28');
  const roll = dayNo('2024-03-08');
  const rows = days.map((d, i) => {
    const old = 5000 + i, neu = old + 60;
    const held = d < roll ? old : neu;
    return { d, adj: d < roll ? old + 60 : neu, price: held, contract: d < roll ? '20240300' : '20240600', fwd: neu, fwdc: '20240600' };
  });
  const shuffled = [...rows.slice(7), ...rows.slice(0, 7).reverse()]; // DuckDB's partitioned files are not in day order
  return makeStore({ futures: [{ i: 'SP500', description: 'US equity index S&P500', pointsize: 50, rows: shuffled }, { i: 'SP500_micro', pointsize: 5, rows }] });
}

describe('source futures-carver', () => {
  test('back-adjusted series with contract ids and measured roll gaps, spliced to Yahoo ES=F', async () => {
    const T = dayNo('2024-03-28');
    const ydays = weekdays('2024-03-20', '2024-04-05');
    const last = 5000 + 19 + 60; // price held on 03-28 (20th weekday)
    const yc = ydays.map((d) => (d <= T ? last + 2.5 - (T - d) : last + 2.5 + (d - T)));
    const deps = { bulk: carverStore(), fetch: yahooFetch({ 'ES=F': { days: ydays, c: yc, hourUtc: 4 } }), now: () => NOW };
    const b = await loadBars({ source: 'futures-carver', symbol: 'ES', interval: '1d' }, undefined, deps);
    expect(b.symbol).toBe('SP500');
    expect(b.multiplier).toBe(50);
    expect(b.adjusted).toBe('difference');
    expect(b.rolls).toHaveLength(1);
    expect(b.rolls[0]).toMatchObject({ from: '20240300', to: '20240600', gap: 60 });
    expect(b.contractSegments.id).toEqual(['20240300', '20240600', 'ES=F']);
    expect(b.splice).toMatchObject({ date: '2024-03-28', carverContract: '20240600', carverPrice: last, yahooClose: last + 2.5, gap: 2.5 });
    expect(b.splice.offset).toBeCloseTo(-2.5, 9);
    const i = idxOf(b, '2024-03-28');
    expect(dateOf(b.t[i + 1])).toBe('2024-03-29');
    expect(b.c[i + 1] - b.c[i]).toBeCloseTo(1, 9); // Yahoo's own daily change survives the splice
    expect(b.warnings.join(' ')).toMatch(/gap 2\.5 .*shifted by -2\.5/);
    expect(b.warnings.join(' ')).toMatch(/roll gaps are NOT removed/);
  });

  test("adjust 'none' gives the held contract's price; wrong units are refused", async () => {
    const ydays = weekdays('2024-03-25', '2024-04-05');
    const deps = { bulk: carverStore(), fetch: yahooFetch({ 'ES=F': { days: ydays, c: ydays.map(() => 507900) } }), now: () => NOW };
    const b = await loadFuturesCarver({ symbol: 'SP500', adjust: 'none' }, undefined, deps);
    expect(b.c[0]).toBe(5000);
    expect(b.adjusted).toBe('none');
    expect(dateOf(b.t[b.t.length - 1])).toBe('2024-03-28');
    expect(b.warnings.join(' ')).toMatch(/price units differ/);
    await expect(loadFuturesCarver({ symbol: 'SP500', adjust: 'ratio' }, undefined, deps)).rejects.toThrow(/adjust must be/);
  });

  test('resolution by instrument name or Yahoo root', async () => {
    const store = await openBulk(carverStore());
    expect(resolveCarver(store, 'sp500')).toBe('SP500');
    expect(resolveCarver(store, 'ES=F')).toBe('SP500');
    expect(resolveCarver(store, 'MES')).toBe('SP500_micro');
    expect(resolveCarver(store, 'ZZ')).toBeNull();
  });
});

// ---- point-in-time panel on BB --------------------------------------------------------------------------------------
describe('loadPanel: S&P 500 point in time from the bulk store', () => {
  test('membership and prices come from the store: dead members have prices, nothing is missing', async () => {
    const days = weekdays('2008-09-01', '2008-09-30');
    const bulk = makeStore({
      series: [
        { s: 'AAA', set: 'sp500', rows: rowsFrom(days, (i) => ohlc(10 + i, { a: 10 + i })) },
        { s: 'LEHMQ-201203', set: 'sp500', rows: rowsFrom(days.filter((d) => d <= dayNo('2008-09-17')), (i) => ({ c: 20 - i, a: 20 - i })) },
        { s: 'BBB', set: 'sp500', rows: rowsFrom(days, (i) => ohlc(30 + i, { a: 30 + i })) },
      ],
      membership: [
        { s: 'AAA', start: '2000-01-03', end: null },
        { s: 'LEHMQ-201203', start: '1998-01-12', end: '2008-09-17' },
        { s: 'BBB', start: '2008-09-17', end: null },
      ],
    });
    let fetched = 0;
    const p = await loadPanel({ name: 'S&P 500', members: [], pointInTime: 'sp500', from: Date.UTC(2008, 8, 1), to: Date.UTC(2008, 8, 30) }, undefined,
      { bulk, fetch: async () => { fetched++; return new Response('{}', { status: 500 }); }, now: () => NOW });
    expect(p.symbols.sort()).toEqual(['AAA', 'BBB', 'LEHMQ-201203']);
    expect(p.coverage).toMatchObject({ members: 3, withPrices: 3, missing: [], memberDaysCovered: 1 });
    expect(p.coverage.membershipSource).toMatch(/^bulk/);
    const k = p.symbols.indexOf('LEHMQ-201203');
    const i15 = Array.from(p.t).indexOf(Date.UTC(2008, 8, 15)), i17 = Array.from(p.t).indexOf(Date.UTC(2008, 8, 17));
    expect(p.member[k][i15]).toBe(1);
    expect(p.member[k][i17]).toBe(0); // end is exclusive
    expect(p.alive[k][i15]).toBe(1);
    expect(p.meta[k].delisted).toBe(true);
    expect(fetched).toBe(0);
    expect(p.warnings.join(' ')).toMatch(/Bulk store members: .*close-only/);
  });
});
