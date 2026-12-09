// Minute stores (BB only, CONTRACT 18): New York time, resampling, range reads, the bar cap, splits, daily bars,
// forex alignment, Cboe VIX futures rolls. In-memory fixtures in the converters' file formats; no network, no disk.
import { describe, expect, test } from 'bun:test';
import { makeMinuteStore, makeVxStore, sessionBars, weekdays, nyMinute, dayNo } from './minute-fixture.js';
import { nyOffsetMin, resampleMinutes, parseMinuteCsv, openMinuteStore, joinChunks } from './minute-store.js';
import { loadMinute, searchMinute, sessionNote } from './minute.js';
import { loadForexM1, searchForexM1, forexKey, histDataShift, histDataToUtc } from './forex-m1.js';
import { earlyCloseOf } from './nyse-calendar.js';
import { loadCboeVx, searchCboeVx, openVx, resolveVx } from './cboe-vx.js';
import { loadBars, searchSymbols, SOURCES } from './index.js';
import { periodsPerYear } from '../engine/metrics.js';
import { yahooFetch, makeStore } from './bulk-fixture.js';

const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const NOW = Date.UTC(2026, 11, 8, 20);

describe('New York time', () => {
  test('nyOffsetMin agrees with Intl for 1990-2027 (both DST rule eras)', () => {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' });
    let bad = 0, n = 0;
    for (let t = Date.UTC(1990, 0, 1); t < Date.UTC(2027, 0, 1); t += 7 * 3600e3 + 13 * 60e3) {
      const name = fmt.formatToParts(t).find((p) => p.type === 'timeZoneName').value; // GMT-4 / GMT-5
      if (nyOffsetMin(t) !== (name === 'GMT-4' ? -240 : -300)) bad++;
      n++;
    }
    expect(n).toBeGreaterThan(40000);
    expect(bad).toBe(0);
    // the switch instants themselves: 2024-03-10 07:00 UTC and 2024-11-03 06:00 UTC, 2006-04-02 and 2006-10-29
    expect([nyOffsetMin(Date.UTC(2024, 2, 10, 6, 59)), nyOffsetMin(Date.UTC(2024, 2, 10, 7))]).toEqual([-300, -240]);
    expect([nyOffsetMin(Date.UTC(2024, 10, 3, 5, 59)), nyOffsetMin(Date.UTC(2024, 10, 3, 6))]).toEqual([-240, -300]);
    expect([nyOffsetMin(Date.UTC(2006, 3, 2, 6, 59)), nyOffsetMin(Date.UTC(2006, 3, 2, 7))]).toEqual([-300, -240]);
    expect([nyOffsetMin(Date.UTC(2006, 9, 29, 5, 59)), nyOffsetMin(Date.UTC(2006, 9, 29, 6))]).toEqual([-240, -300]);
  });
});

describe('resampling', () => {
  const day = (isoDate) => {
    const rows = sessionBars([isoDate], [4, 0], [20, 0], (i) => 100 + i * 0.01);
    return { m: rows.map((r) => r.m), o: rows.map((r) => r.o), h: rows.map((r) => r.h), l: rows.map((r) => r.l), c: rows.map((r) => r.c), v: rows.map((r) => r.v) };
  };
  test('regular-session 1h bars start 09:30 New York (14:30 UTC in winter, 13:30 in summer)', () => {
    for (const [d, first] of [['2024-01-02', '2024-01-02 14:30'], ['2024-07-02', '2024-07-02 13:30']]) {
      const cols = day(d);
      const r = resampleMinutes(cols, { size: 60, anchor: 570, tz: 'ny', session: [570, 960] });
      expect(r.n).toBe(7); // 09:30 ... 15:30 (the last one is half an hour)
      expect(iso(r.t[0])).toBe(first);
      const i0 = cols.m.indexOf(nyMinute(d, 9, 30));
      expect(r.o[0]).toBe(cols.o[i0]);
      expect(r.c[0]).toBe(cols.c[i0 + 59]);
      expect(r.h[0]).toBeCloseTo(cols.h[i0 + 59], 10);
      expect(r.v[0]).toBe(6000);
      expect(r.v[6]).toBe(3000);
      expect(resampleMinutes(cols, { size: 5, anchor: 570, tz: 'ny', session: [570, 960] }).n).toBe(78);
      expect(resampleMinutes(cols, { size: 1, anchor: 570, tz: 'ny', session: [570, 960] }).n).toBe(390);
      expect(resampleMinutes(cols, { size: 1, tz: 'ny', session: null }).n).toBe(960);
    }
  });
  test('regular session 09:30-16:00: the 16:00 closing-auction bar is folded into the last bar (DST-aware)', () => {
    for (const [d, lastUtc] of [['2024-01-02', '2024-01-02 20:59'], ['2024-07-02', '2024-07-02 19:59']]) {
      const cols = day(d);
      const i16 = cols.m.indexOf(nyMinute(d, 16, 0));
      expect(i16).toBeGreaterThan(0);
      cols.c[i16] = 555; cols.h[i16] = 556; cols.v[i16] = 7777; // the auction print
      const opt = { anchor: 570, tz: 'ny', session: [570, 961], fold: 960 };
      const m1 = resampleMinutes(cols, { ...opt, size: 1 });
      expect(m1.n).toBe(390);
      expect(iso(m1.t[389])).toBe(lastUtc); // the 15:59 bar (20:59 UTC in winter, 19:59 in summer) ...
      expect([m1.o[389], m1.c[389], m1.h[389], m1.v[389]]).toEqual([cols.o[i16 - 1], 555, 556, 100 + 7777]); // ... closes at 16:00
      for (const [size, n] of [[5, 78], [15, 26], [30, 13], [60, 7]]) {
        const r = resampleMinutes(cols, { ...opt, size });
        expect(r.n).toBe(n);
        expect(r.c[n - 1]).toBe(555);
        expect(r.h[n - 1]).toBe(556);
      }
      // extended session: the 16:00 bar stays its own bar
      const ext = resampleMinutes(cols, { size: 1, anchor: 570, tz: 'ny', session: [240, 1200] });
      expect(ext.n).toBe(960);
      expect(ext.c[ext.t.indexOf(nyMinute(d, 16, 0) * 60000)]).toBe(555);
    }
    // no 15:59 trade: the 16:00 bar alone becomes the day's last bar, stamped 15:59
    const cols = day('2024-01-02');
    const i59 = cols.m.indexOf(nyMinute('2024-01-02', 15, 59));
    for (const key of Object.keys(cols)) cols[key].splice(i59, 1);
    const r = resampleMinutes(cols, { size: 1, anchor: 570, tz: 'ny', session: [570, 961], fold: 960 });
    expect(r.n).toBe(390);
    expect(iso(r.t[389])).toBe('2024-01-02 20:59');
  });

  test('NYSE early-close days: the session ends 13:00 and the 13:00 bar (closing auction) is folded into the last bar', () => {
    for (const [d, lastUtc] of [['2023-11-24', '2023-11-24 17:59'], ['2024-07-03', '2024-07-03 16:59'], ['2024-12-24', '2024-12-24 17:59']]) {
      const cols = day(d);
      const i13 = cols.m.indexOf(nyMinute(d, 13, 0));
      cols.c[i13] = 555; cols.h[i13] = 556; cols.v[i13] = 7777; // the 13:00 auction print
      const i16 = cols.m.indexOf(nyMinute(d, 16, 0));
      cols.c[i16] = 999; cols.h[i16] = 1000; // an after-hours trade at 16:00: not part of that day's session
      const opt = { anchor: 570, tz: 'ny', session: [570, 961], fold: 960, closeOn: earlyCloseOf };
      const m1 = resampleMinutes(cols, { ...opt, size: 1 });
      expect(m1.n).toBe(210);
      expect(iso(m1.t[209])).toBe(lastUtc); // the 12:59 bar ...
      expect([m1.o[209], m1.c[209], m1.h[209], m1.v[209]]).toEqual([cols.o[i13 - 1], 555, 556, 100 + 7777]); // ... closes at 13:00
      expect(Math.max(...m1.h)).toBe(556);
      for (const [size, n] of [[5, 42], [30, 7], [60, 4]]) {
        const r = resampleMinutes(cols, { ...opt, size });
        expect([size, r.n, r.c[n - 1]]).toEqual([size, n, 555]);
      }
      // without the calendar the after-hours bars to 16:00 would count (the old behaviour)
      expect(resampleMinutes(cols, { ...opt, size: 1, closeOn: null }).n).toBe(390);
      // extended session (the loader passes no calendar there): every bar as it is
      expect(resampleMinutes(cols, { size: 1, anchor: 570, tz: 'ny', session: [240, 1200] }).n).toBe(960);
    }
    // a normal day next to an early close keeps 09:30-16:00
    const both = day('2023-11-24'), next = day('2023-11-27');
    for (const k of Object.keys(both)) both[k] = [...both[k], ...next[k]];
    const r = resampleMinutes(both, { size: 1, anchor: 570, tz: 'ny', session: [570, 961], fold: 960, closeOn: earlyCloseOf });
    expect(r.n).toBe(210 + 390);
  });

  test('a bucket split across two files is joined into one bar', () => {
    const a = { t: Float64Array.of(1, 2), o: Float64Array.of(1, 2), h: Float64Array.of(1, 5), l: Float64Array.of(1, 2), c: Float64Array.of(1, 3), v: Float64Array.of(1, 1), b: Float64Array.of(10, 11), n: 2 };
    const b = { t: Float64Array.of(2, 3), o: Float64Array.of(4, 6), h: Float64Array.of(9, 6), l: Float64Array.of(0.5, 6), c: Float64Array.of(7, 6), v: Float64Array.of(2, 1), b: Float64Array.of(11, 12), n: 2 };
    const j = joinChunks([a, b]);
    expect(j.n).toBe(3);
    expect([j.o[1], j.h[1], j.l[1], j.c[1], j.v[1]]).toEqual([2, 9, 0.5, 7, 3]);
  });
  test('parseMinuteCsv sorts and keeps the last of a repeated minute', () => {
    const p = parseMinuteCsv('m,o,h,l,c,v\n3,1,1,1,1,1\n1,2,2,2,2,2\n3,5,5,5,5,5\n2,0,0,0,0,0\n');
    expect(Array.from(p.m)).toEqual([1, 3]);
    expect(p.c[1]).toBe(5);
  });
});

// ACME: 2023-12-27 .. 2024-01-05, every bar 04:00-20:00, a 2:1 split on 2024-01-03 (raw prices halve). DEAD ends 2008.
// GAP trades in 2010 and in 2015 only. Store end = ACME's last bar.
function stockFixture() {
  const dates = weekdays('2023-12-27', '2024-01-05').filter((d) => d !== '2024-01-01');
  const split = nyMinute('2024-01-03', 0, 0);
  const acme = sessionBars(dates, [4, 0], [20, 0], (i, m) => (m < split ? 200 : 100) + (i % 50) * 0.02);
  const dead = sessionBars(weekdays('2008-09-10', '2008-09-12'), [9, 30], [16, 0], () => 3.65);
  const gap = [...sessionBars(['2010-06-01'], [9, 30], [16, 0], () => 10), ...sessionBars(['2015-06-01'], [9, 30], [16, 0], () => 50)];
  return makeMinuteStore({
    series: [{ s: 'ACME', rows: acme }, { s: 'DEAD', rows: dead }, { s: 'GAP', rows: gap }, { s: 'BRK.B', k: 'BRK.B', rows: dead }],
    splits: [{ k: 'ACME', d: dayNo('2024-01-03'), f: 2, r: 2.0 }],
  });
}
const yahooAcme = () => {
  const days = weekdays('2023-12-27', '2024-01-05').filter((d) => d !== '2024-01-01').map(dayNo);
  return yahooFetch({ ACME: { days, c: days.map(() => 100) } });
};

describe("source 'minute' (US stocks 1-minute)", () => {
  test('a one-day window reads only the year files it needs, plus warm-up bars', async () => {
    const minute = stockFixture();
    const from = Date.UTC(2024, 0, 4), to = Date.UTC(2024, 0, 4, 23, 59);
    const b = await loadBars({ source: 'minute', symbol: 'ACME', interval: '1m', from, to, warmupBars: 10 }, undefined, { minute, fetch: yahooAcme(), now: () => NOW });
    expect(b.t.length).toBe(400);
    expect(iso(b.t[10])).toBe('2024-01-04 14:30');
    expect(iso(b.t[0])).toBe('2024-01-03 20:50'); // 15:50 New York the day before
    expect(minute.reads.filter((r) => r.startsWith('y='))).toEqual(['y=2024/k=ACME/p0.csv.gz']);
    expect(b.source).toBe('minute');
    expect(b.session).toBe('regular');
    // more warm-up than 2024 holds: the 2023 file is read too
    minute.reads.length = 0;
    const w = await loadMinute({ symbol: 'ACME', interval: '1m', from, to, warmupBars: 1500 }, undefined, { minute, fetch: yahooAcme(), now: () => NOW });
    expect(w.t.length).toBe(1890);
    expect(minute.reads.filter((r) => r.startsWith('y='))).toEqual(['y=2024/k=ACME/p0.csv.gz', 'y=2023/k=ACME/p0.csv.gz']);
  });

  test('splits are applied only when Yahoo confirms them; otherwise listed', async () => {
    const q = { symbol: 'ACME', interval: '1d' };
    const adj = await loadMinute(q, undefined, { minute: stockFixture(), fetch: yahooAcme(), now: () => NOW });
    expect(Array.from(adj.c).every((c) => c > 99 && c < 102)).toBe(true);
    expect(adj.splitsApplied).toEqual([{ date: '2024-01-03', factor: 0.5, by: 'Yahoo' }]);
    expect(adj.warnings.join(' ')).toMatch(/1 split\(s\) applied \(confirmed by Yahoo\): 2024-01-03 x0\.5/);
    const raw = await loadMinute({ ...q, adjusted: false }, undefined, { minute: stockFixture(), fetch: yahooAcme(), now: () => NOW });
    expect(raw.c[0]).toBeGreaterThan(199);
    expect(raw.warnings.join(' ')).toMatch(/NOT applied \(adjusted prices are off\)/);
    const none = await loadMinute(q, undefined, { minute: stockFixture(), fetch: yahooFetch({}), now: () => NOW });
    expect(none.c[0]).toBeGreaterThan(199);
    expect(none.warnings.join(' ')).toMatch(/NOT applied \(no source confirms them\): 2024-01-03/);
  });

  test('dead S&P names: splits confirmed by the S&P set\'s split list (its old closes are unadjusted)', async () => {
    const dates = weekdays('2006-04-24', '2006-05-05');
    const split = nyMinute('2006-05-01', 0, 0);
    const minute = makeMinuteStore({ series: [{ s: 'LEH', rows: sessionBars(dates, [9, 30], [16, 0], (i, m) => (m < split ? 150 : 75)) }, { s: 'ZZZ', rows: sessionBars(['2026-01-30'], [9, 30], [10, 0], () => 1) }], splits: [{ k: 'LEH', d: dayNo('2006-05-01'), f: 2, r: 2 }] });
    const bulk = makeStore({ series: [{ s: 'LEHMQ-201203', set: 'sp500', rows: dates.map((d) => ({ d: dayNo(d), c: d < '2006-05-01' ? 150 : 75, a: 1 })) }] });
    bulk.files.set('sp500-splits.json', JSON.stringify([{ s: 'LEHMQ-201203', d: '2006-05-01', f: 2 }]));
    const b = await loadMinute({ symbol: 'LEH', interval: '1d' }, undefined, { minute, bulk, fetch: yahooFetch({}), now: () => NOW });
    expect(Array.from(b.c)).toEqual(dates.map(() => 75));
    expect(b.splitsApplied).toEqual([{ date: '2006-05-01', factor: 0.5, by: "the S&P 500 set's split list (LEHMQ-201203)" }]);
    bulk.files.set('sp500-splits.json', '[]');
    const none = await loadMinute({ symbol: 'LEH', interval: '1d' }, undefined, { minute, bulk: makeStore({ series: [{ s: 'LEHMQ-201203', set: 'sp500', rows: dates.map((d) => ({ d: dayNo(d), c: d < '2006-05-01' ? 150 : 75, a: 1 })) }] }), fetch: yahooFetch({}), now: () => NOW });
    expect(none.c[0]).toBe(150);
  });

  test('DoltHub\'s split table confirms a dead ticker\'s split in the minute store', async () => {
    const dates = weekdays('2019-04-22', '2019-05-03');
    const split = nyMinute('2019-04-29', 0, 0);
    const minute = makeMinuteStore({ series: [{ s: 'GONE.A', rows: sessionBars(dates, [9, 30], [16, 0], (i, m) => (m < split ? 2 : 16)) }, { s: 'ZZZ', rows: sessionBars(['2026-01-30'], [9, 30], [10, 0], () => 1) }], splits: [{ k: 'GONE.A', d: dayNo('2019-04-29'), f: 0.125, r: 0.125 }] });
    const bulk = makeStore({ series: [] });
    bulk.files.set('splits-dolthub.json', JSON.stringify([{ s: 'GONE.A', d: '2019-04-29', f: 0.125, to: 1, for: 8 }]));
    const b = await loadMinute({ symbol: 'GONE.A', interval: '1d' }, undefined, { minute, bulk, fetch: yahooFetch({}), now: () => NOW });
    expect(Array.from(b.c)).toEqual(dates.map(() => 16));
    expect(b.splitsApplied).toEqual([{ date: '2019-04-29', factor: 8, by: 'the DoltHub split table' }]);
    const none = await loadMinute({ symbol: 'GONE.A', interval: '1d' }, undefined, { minute, bulk: makeStore({ series: [] }), fetch: yahooFetch({}), now: () => NOW });
    expect(none.c[0]).toBe(2);
    expect(none.warnings.join(' ')).toMatch(/NOT applied \(no source confirms them\)/);
  });

  test('1d comes from the daily file: regular session, stamped 09:30 New York; matches resampled minutes', async () => {
    const minute = stockFixture();
    const d = await loadMinute({ symbol: 'ACME', interval: '1d', adjusted: false }, undefined, { minute, fetch: yahooAcme(), now: () => NOW });
    expect(d.t.length).toBe(7);
    expect(iso(d.t[0])).toBe('2023-12-27 14:30');
    const m = await loadMinute({ symbol: 'ACME', interval: '1m', adjusted: false, from: Date.UTC(2023, 11, 27), to: Date.UTC(2023, 11, 27, 23) }, undefined, { minute, fetch: yahooAcme(), now: () => NOW });
    expect(m.t.length).toBe(390);
    // the 16:00 closing-auction bar is part of the regular session: daily close = the 16:00 bar's close = the last 1m close
    const raw = minute.files.get('y=2023/k=ACME/p0.csv.gz').split('\n').map((l) => l.split(','));
    const auction = raw.find((r) => +r[0] === nyMinute('2023-12-27', 16, 0));
    expect([d.o[0], d.c[0], d.v[0]]).toEqual([m.o[0], m.c[389], 391 * 100]);
    expect(d.c[0]).toBe(+auction[4]);
    expect(m.v.reduce((a, x) => a + x, 0)).toBe(391 * 100);
    expect(d.h[0]).toBe(Math.max(...m.h));
    expect(d.warnings.join(' ')).toMatch(/09:30 to 16:00 New York, the 16:00 closing-auction bar included/);
    // annualization follows the session the bars carry: regular 390 one-minute bars a day, extended = measured
    expect([m.assetClass, m.session, periodsPerYear(m), periodsPerYear(d)]).toEqual(['equity', 'regular', 252 * 390, 252]);
    const x = await loadMinute({ symbol: 'ACME', interval: '1m', adjusted: false, session: 'extended' }, undefined, { minute, fetch: yahooAcme(), now: () => NOW });
    expect([x.session, periodsPerYear(x)]).toEqual(['extended', 252 * 960]);
    const ext = await loadMinute({ symbol: 'ACME', interval: '1d', adjusted: false, session: 'extended' }, undefined, { minute, fetch: yahooAcme(), now: () => NOW });
    expect(iso(ext.t[0])).toBe('2023-12-27 09:00');
    expect(ext.v[0]).toBe(960 * 100);
  });

  test('NYSE early-close days in 1m and 1d: session 09:30-13:00, close = the 13:00 auction bar; older daily files say so', async () => {
    const dates = ['2023-11-22', '2023-11-24', '2023-11-27'];
    const rows = sessionBars(dates, [4, 0], [20, 0], (i) => 50 + (i % 400) * 0.01);
    const auction = rows.find((r) => r.m === nyMinute('2023-11-24', 13, 0));
    auction.c = 42.42; auction.h = Math.max(auction.h, 42.42); auction.v = 5000;
    const late = rows.find((r) => r.m === nyMinute('2023-11-24', 15, 30));
    late.h = 99; late.c = 98.5; // an after-hours spike that must not count as the regular session
    const minute = makeMinuteStore({ series: [{ s: 'ACME', rows }] });
    const deps = { minute, fetch: yahooFetch({}), now: () => NOW };
    const d = await loadMinute({ symbol: 'ACME', interval: '1d', adjusted: false }, undefined, deps);
    expect(Array.from(d.t, iso)).toEqual(['2023-11-22 14:30', '2023-11-24 14:30', '2023-11-27 14:30']);
    const m = await loadMinute({ symbol: 'ACME', interval: '1m', adjusted: false, from: Date.UTC(2023, 10, 24), to: Date.UTC(2023, 10, 24, 23) }, undefined, deps);
    expect(m.t.length).toBe(210);
    expect([d.o[1], d.c[1], d.h[1], d.v[1]]).toEqual([m.o[0], 42.42, Math.max(...m.h), 211 * 100 - 100 + 5000]);
    expect(m.c[209]).toBe(42.42);
    expect(Math.max(...m.h)).toBeLessThan(99);
    expect([d.v[0], d.v[2]]).toEqual([391 * 100, 391 * 100]); // full days around it
    expect(d.warnings.join(' ')).toMatch(/On NYSE early-close days .* the session ends at the early close, 13:00 .*, and that bar holds the closing auction/);
    // daily files built before the calendar: the after-hours bars to 16:00 are in, and the warning says so
    const old = makeMinuteStore({ series: [{ s: 'ACME', rows }], earlyDaily: false });
    const o = await loadMinute({ symbol: 'ACME', interval: '1d', adjusted: false }, undefined, { ...deps, minute: old });
    expect([o.h[1], o.v[1]]).toEqual([99, 391 * 100 - 100 + 5000]);
    expect(o.warnings.join(' ')).toMatch(/predate the NYSE early-close calendar/);
    expect(JSON.parse(old.files.get('manifest.json')).dailyEarlyCloses).toBeUndefined();
  });

  test('daily files of a store built before the 16:00 bar was included say so', async () => {
    const minute = makeMinuteStore({ series: [{ s: 'ACME', rows: sessionBars(['2024-01-02'], [9, 30], [16, 30], () => 10) }], oldDaily: true });
    const d = await loadMinute({ symbol: 'ACME', interval: '1d' }, undefined, { minute, fetch: yahooFetch({}), now: () => NOW });
    expect(d.v[0]).toBe(390 * 100);
    expect(d.warnings.join(' ')).toMatch(/09:30 to 15:59 New York; this store's daily files predate the 16:00 bar/);
    expect(sessionNote(5, {})).toMatch(/09:30 to 16:00 New York/);
  });

  test('the 1,000,000-bar cap keeps the newest bars and says how to pick a window', async () => {
    const b = await loadMinute({ symbol: 'ACME', interval: '1m', session: 'extended', adjusted: false, maxBars: 500 }, undefined, { minute: stockFixture(), now: () => NOW });
    expect(b.t.length).toBe(500);
    expect(iso(b.t[499])).toBe('2024-01-06 00:59'); // 19:59 New York on 2024-01-05
    expect(b.window.capped).toBe(true);
    expect(b.warnings.join(' ')).toMatch(/capped at 500 bars \(newest kept\).*From and To in the Market section/);
  });

  test('5m / 1h aggregation, delisted and reused tickers, BRK.B = BRK-B', async () => {
    const deps = { minute: stockFixture(), fetch: yahooFetch({}), now: () => NOW };
    const h = await loadMinute({ symbol: 'DEAD', interval: '1h' }, undefined, deps);
    expect(h.t.length).toBe(21);
    expect(iso(h.t[0])).toBe('2008-09-10 13:30');
    expect(h.delisted).toBe(true);
    expect(h.warnings.join(' ')).toMatch(/DEAD: the last bar is 2008-09-12/);
    expect((await loadMinute({ symbol: 'DEAD', interval: '5m' }, undefined, deps)).t.length).toBe(78 * 3);
    const g = await loadMinute({ symbol: 'GAP', interval: '1m' }, undefined, deps);
    expect(g.warnings.join(' ')).toMatch(/no bars from 2010-06-01 to 2015-06-01: possibly two different companies/);
    expect((await loadMinute({ symbol: 'brk-b', interval: '1h' }, undefined, deps)).symbol).toBe('BRK.B');
    await expect(loadMinute({ symbol: 'NOPE', interval: '1m' }, undefined, deps)).rejects.toThrow(/no ticker called NOPE/);
    await expect(loadMinute({ symbol: 'DEAD', interval: '1m', from: Date.UTC(2009, 0, 1), warmupBars: 100 }, undefined, deps)).rejects.toThrow(/no regular-session bars in the chosen window \(its data runs 2008-09-10 to 2008-09-12\)/);
    await expect(loadMinute({ symbol: 'ACME', interval: '4h' }, undefined, deps)).rejects.toThrow(/interval must be one of/);
    await expect(loadMinute({ symbol: 'ACME' }, undefined, {})).rejects.toThrow(/only on the Backtest Beast engine/);
  });

  test('search lists store tickers (dead ones flagged) and searchSymbols includes them on BB only', async () => {
    const minute = stockFixture();
    const r = await searchMinute(minute, 'de');
    expect(r[0]).toMatchObject({ symbol: 'DEAD', source: 'minute', delisted: true });
    const all = await searchSymbols('ACME', { minute, fetch: async () => new Response('{}', { status: 500 }) });
    expect(all.some((x) => x.source === 'minute' && x.symbol === 'ACME')).toBe(true);
    expect(SOURCES.minute).toMatchObject({ bbOnly: true, rangeLoad: true });
    expect(SOURCES['forex-m1'].bbOnly && SOURCES['cboe-vx'].bbOnly).toBe(true);
  });
});

describe("source 'forex-m1' (HistData)", () => {
  // Rows as HistData's clock + 5 h stores them (forex.sql): the clock is an hour ahead during summer time (US rules
  // through 2018, EU rules since 2019), so the stored FX week runs Sunday 22:00 to Friday 21:59 except in the US-only
  // summer weeks since 2019 (stored = UTC there: 21:00 to 20:59).
  const U = (...a) => Date.UTC(...a);
  function fxFixture() {
    const rows = [];
    let i = 0;
    const add = (fromMs, toMs) => { for (let m = fromMs / 60000; m < toMs / 60000; m++) { const c = 1.1 + (i++ % 100) * 1e-4; rows.push({ m, o: c, h: c + 1e-4, l: c - 1e-4, c, v: 0 }); } };
    add(U(2016, 2, 20, 22), U(2016, 2, 25, 22)); // 2016 US-only summer week (US rules then): stored 22:00, true 21:00
    add(U(2023, 11, 28, 22), U(2023, 11, 29, 22)); // winter: Friday's FX day
    add(U(2023, 11, 31, 22), U(2024, 0, 2, 22)); // Sunday 17:00 New York .. Tuesday 17:00, split across two year files
    add(U(2024, 2, 17, 21), U(2024, 2, 22, 21)); // 2024 US-only summer week (EU rules): stored = UTC, 21:00
    add(U(2024, 6, 7, 22), U(2024, 6, 12, 22)); // 2024 summer week: stored 22:00, true 21:00 (17:00 EDT)
    return makeMinuteStore({ series: [{ s: 'EURUSD', rows }], yearOf: 'utc', daily: false });
  }
  const stamps = (b) => Array.from(b.t, iso);
  const fxDays = (iso0, n, hh) => Array.from({ length: n }, (_, k) => iso(Date.parse(`${iso0}T${hh}:00Z`) + k * DAY));

  test("HistData's clock: an hour ahead during summer time (US rules through 2018, EU rules since 2019)", () => {
    const sh = (...a) => histDataShift(U(...a) / 60000);
    expect(sh(2024, 6, 5, 13, 30)).toBe(60);  // payrolls 2024-07-05 08:30 EDT = 12:30 UTC, stored 13:30
    expect(sh(2024, 2, 15, 12, 30)).toBe(0);  // 2024-03-15: US summer time, EU winter time -> stored = UTC
    expect(sh(2024, 9, 31, 12, 30)).toBe(0);  // 2024-10-31: EU back on winter time, US not yet
    expect(sh(2024, 0, 5, 13, 30)).toBe(0);   // winter
    expect(sh(2016, 2, 18, 13, 30)).toBe(60); // 2016-03-18: US-only week, US rules then
    expect(sh(2016, 10, 4, 13, 30)).toBe(60); // 2016-11-04: US summer time until 11-06
    expect(sh(2005, 3, 1, 13, 30)).toBe(0);   // 2005-04-01: EU summer time but US winter time (US rules then)
    expect(sh(2005, 3, 4, 13, 30)).toBe(60);  // 2005-04-04: US summer time from 04-03
    expect(sh(2019, 2, 29, 12, 30)).toBe(0);  // 2019-03-29: EU rules (summer from 03-31)
    expect(sh(2019, 3, 5, 13, 30)).toBe(60);
    expect(Array.from(histDataToUtc(Float64Array.of(U(2024, 6, 7, 22) / 60000, U(2024, 0, 7, 22) / 60000)), (m) => iso(m * 60000))).toEqual(['2024-07-07 21:00', '2024-01-07 22:00']);
  });

  test('1d bars run 17:00 to 17:00 New York (Sunday evening = Monday, no weekend bars); 1w Sunday 17:00 to Friday 17:00', async () => {
    const forexM1 = fxFixture();
    const d = await loadBars({ source: 'forex-m1', symbol: 'EUR/USD', interval: '1d' }, undefined, { forexM1 });
    expect(stamps(d)).toEqual([
      ...fxDays('2016-03-20', 5, '21:00'), // 17:00 EDT: Monday 03-21 .. Friday 03-25
      '2023-12-28 22:00', '2023-12-31 22:00', '2024-01-01 22:00', // 17:00 EST: Friday 12-29, Monday 01-01, Tuesday 01-02
      ...fxDays('2024-03-17', 5, '21:00'),
      ...fxDays('2024-07-07', 5, '21:00'),
    ]);
    // every bar opens 17:00 New York on Sunday to Thursday, i.e. its FX day (the New York date it ends on) is Mon-Fri
    for (const t of d.t) {
      const ny = new Date(t + nyOffsetMin(t) * 60000);
      expect([ny.getUTCHours(), ny.getUTCMinutes(), ny.getUTCDay() <= 4]).toEqual([17, 0, true]);
    }
    // OHLC of one FX day = its 1-minute bars: Tuesday 2024-07-09 = Monday 21:00 UTC (stored 22:00) .. Tuesday 20:59 UTC
    const m = await loadBars({ source: 'forex-m1', symbol: 'EURUSD', interval: '1m', from: U(2024, 6, 8, 21), to: U(2024, 6, 9, 20, 59) }, undefined, { forexM1 });
    expect([m.t.length, iso(m.t[0]), iso(m.t[m.t.length - 1])]).toEqual([1440, '2024-07-08 21:00', '2024-07-09 20:59']);
    const k = stamps(d).indexOf('2024-07-08 21:00');
    expect([d.o[k], d.h[k], d.l[k], d.c[k]]).toEqual([m.o[0], Math.max(...m.h), Math.min(...m.l), m.c[m.t.length - 1]]);
    const raw = parseMinuteCsv(forexM1.files.get('y=2024/k=EURUSD/p0.csv.gz'));
    expect(m.o[0]).toBe(raw.o[raw.m.indexOf(U(2024, 6, 8, 22) / 60000)]); // the stored 22:00 row is the 17:00 EDT open
    // the day split across two year files is one bar
    const rows = parseMinuteCsv(forexM1.files.get('y=2023/k=EURUSD/p0.csv.gz'));
    expect(d.o[6]).toBe(rows.o[rows.m.indexOf(U(2023, 11, 31, 22) / 60000)]);
    expect(d.c[6]).toBe(raw.c[raw.m.indexOf(U(2024, 0, 1, 21, 59) / 60000)]);
    expect(d.assetClass).toBe('fx');
    expect(periodsPerYear(d)).toBe(260); // fx calendar: 260 weekdays
    expect(periodsPerYear(await loadBars({ source: 'forex-m1', symbol: 'EURUSD', interval: '1h' }, undefined, { forexM1 }))).toBe(260 * 24);
    expect(d.warnings.join(' ')).toMatch(/runs an hour ahead during summer time \(US rules through 2018, EU rules since 2019\), which the loader takes off/);
    expect(d.warnings.join(' ')).toMatch(/Sunday evening belongs to Monday/);
    const w = await loadBars({ source: 'forex-m1', symbol: 'EURUSD', interval: '1w' }, undefined, { forexM1 });
    expect(stamps(w)).toEqual(['2016-03-20 21:00', '2023-12-24 22:00', '2023-12-31 22:00', '2024-03-17 21:00', '2024-07-07 21:00']);
    const j = stamps(w).indexOf('2024-07-07 21:00'), z = stamps(d).indexOf('2024-07-11 21:00');
    expect([w.o[j], w.c[j], w.h[j]]).toEqual([d.o[z - 4], d.c[z], Math.max(...d.h.slice(z - 4, z + 1))]);
    expect([periodsPerYear(w), w.warnings.join(' ').includes('a week runs Sunday 17:00 to Friday 17:00 New York')]).toEqual([52, true]);
    const h4 = await loadForexM1({ symbol: 'eurusd=x', interval: '4h', from: U(2024, 0, 1), to: U(2024, 0, 1, 23, 59) }, undefined, { forexM1 });
    expect(stamps(h4)).toEqual(['2024-01-01 02:00', '2024-01-01 06:00', '2024-01-01 10:00', '2024-01-01 14:00', '2024-01-01 18:00', '2024-01-01 22:00']);
    const h4s = await loadForexM1({ symbol: 'EURUSD', interval: '4h', from: U(2024, 6, 8), to: U(2024, 6, 8, 23, 59) }, undefined, { forexM1 });
    expect(stamps(h4s)).toEqual(['2024-07-08 01:00', '2024-07-08 05:00', '2024-07-08 09:00', '2024-07-08 13:00', '2024-07-08 17:00', '2024-07-08 21:00']);
    expect(forexKey(' gbp-jpy ')).toBe('GBPJPY');
    expect((await searchForexM1(forexM1, 'eur'))[0]).toMatchObject({ symbol: 'EURUSD', source: 'forex-m1' });
    expect(SOURCES['forex-m1'].intervals).toContain('1w');
  });
});

describe("source 'cboe-vx' (VIX futures)", () => {
  const settle = (base) => (i) => +(base + i * 0.1).toFixed(2);
  function vxFixture(missingMonthly = []) {
    const mk = (id, symbol, label, from, to, f) => ({ id, symbol, label, monthly: true, rows: weekdays(from, to).map((d, i) => ({ d, c: f(i) })) });
    return makeVxStore({
      contracts: [
        mk('2024-01-17', 'VXF24', 'F (Jan 2024)', '2024-01-08', '2024-01-17', settle(13)),
        mk('2024-02-14', 'VXG24', 'G (Feb 2024)', '2024-01-08', '2024-02-14', settle(14)),
        mk('2024-03-20', 'VXH24', 'H (Mar 2024)', '2024-01-08', '2024-02-20', settle(15)),
        { id: '2024-01-24', symbol: 'VX-2024-01-24', label: 'F (Jan 2024)', monthly: false, rows: [{ d: '2024-01-18', c: 13.5 }, { d: '2024-01-24', c: 13.6 }] },
      ],
      missingMonthly,
    });
  }
  const close = (b, d) => b.c[Array.from(b.t).findIndex((t) => new Date(t).toISOString().startsWith(d))];

  test('front month rolls at the close of the day before expiry; ratio / difference / none', async () => {
    const vx = vxFixture();
    const none = await loadBars({ source: 'cboe-vx', symbol: 'VX', interval: '1d', adjust: 'none' }, undefined, { vx });
    expect(none.rolls.map((r) => [r.from, r.to, r.measuredOn])).toEqual([['2024-01-17', '2024-02-14', '2024-01-16'], ['2024-02-14', '2024-03-20', '2024-02-13']]);
    expect(close(none, '2024-01-16')).toBe(13.6); // the January contract on its last full day
    expect(close(none, '2024-01-17')).toBe(14.7); // February from the expiry date on
    const g1 = 14.6 - 13.6;
    expect(none.rolls[0].gap).toBeCloseTo(g1, 10);
    const ratio = await loadCboeVx({ symbol: 'VX', adjust: 'ratio' }, undefined, { vx });
    const r1 = 14.6 / 13.6, r2 = close(none, '2024-02-14') === undefined ? 0 : (15 + 26 * 0.1) / (14 + 26 * 0.1);
    expect(close(ratio, '2024-02-20')).toBe(close(none, '2024-02-20')); // newest prices are real
    expect(close(ratio, '2024-01-08')).toBeCloseTo(13 * r1 * r2, 8);
    const diff = await loadCboeVx({ symbol: 'VX', adjust: 'difference' }, undefined, { vx });
    expect(close(diff, '2024-01-08')).toBeCloseTo(13 - g1 - ((15 + 2.6) - (14 + 2.6)), 8);
    expect(ratio.multiplier).toBe(1000);
    expect(ratio.warnings.join(' ')).toMatch(/rolled at the close of the trading day before its final settlement date\. 2 rolls; ratio/);
  });

  test('rollDays, the second month, single contracts, missing monthlies, search', async () => {
    const vx = vxFixture(['2024-02 (expiry 2024-02-13 or the day before)']);
    const early = await loadCboeVx({ symbol: 'VX1', rollDays: 3, adjust: 'none' }, undefined, { vx });
    expect(early.rolls[0].measuredOn).toBe('2024-01-12'); // 3 trading days left (01-15 is a weekday here, 01-16, 01-17)
    const second = await loadCboeVx({ symbol: 'VX2', adjust: 'none' }, undefined, { vx });
    expect(second.rolls.map((r) => r.to)).toEqual(['2024-03-20']);
    const one = await loadBars({ source: 'cboe-vx', symbol: 'VXF24', interval: '1d' }, undefined, { vx });
    expect([one.t.length, one.contract, one.adjusted, one.rolls]).toEqual([8, '2024-01-17', 'none', undefined]);
    expect((await loadCboeVx({ symbol: 'vx-2024-01-24' }, undefined, { vx })).name).toMatch(/weekly/);
    expect(early.warnings.join(' ')).toMatch(/missing from the downloaded Cboe files: 2024-02/);
    const store = await openVx(vx);
    expect(resolveVx(store, 'VXF2024')).toMatchObject({ kind: 'contract' });
    const s = await searchCboeVx(vx, 'vx');
    expect(s.slice(0, 2).map((x) => x.symbol)).toEqual(['VX', 'VX2']);
    expect((await searchCboeVx(vx, 'VXG')).map((x) => x.symbol)).toEqual(['VXG24']);
    expect(await searchCboeVx(vx, 'AAPL')).toEqual([]);
    await expect(loadCboeVx({ symbol: 'VX', interval: '1h' }, undefined, { vx })).rejects.toThrow(/daily bars only/);
  });
});

test('store indexes are memoized per store object', async () => {
  const minute = makeMinuteStore({ series: [{ s: 'X', rows: [{ m: 1, o: 1, h: 1, l: 1, c: 1, v: 1 }] }] });
  const a = await openMinuteStore(minute), b = await openMinuteStore(minute);
  expect(a).toBe(b);
  expect(minute.reads.filter((r) => r === 'index.json').length).toBe(1);
});
