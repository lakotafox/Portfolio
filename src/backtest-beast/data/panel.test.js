// loadPanel: alignment, alive masks, point-in-time membership, ticker reuse, Tiingo fallback, coverage. No network.
import { describe, expect, test } from 'bun:test';
import { loadPanel, normalizeTimes } from './panel.js';
import { UNIVERSES, getUniverse } from './universes.js';
import { loadBars } from './index.js';

const DAY = 86400000;
const D = (y, m, d, h = 0) => Date.UTC(y, m - 1, d, h);
const wd = (from, to) => { const o = []; for (let t = from; t <= to; t += DAY) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) o.push(t); } return o; };
const all = (from, to) => { const o = []; for (let t = from; t <= to; t += DAY) o.push(t); return o; };

/** Bars with the clock time of the market (equities open 14:30 UTC, crypto 00:00 UTC). */
const mk = (symbol, days, { hour = 0, tz = 'UTC', source = 'yahoo', price = (i) => 100 + i, name } = {}) => {
  const t = Float64Array.from(days, (d) => d + hour * 3600e3);
  const c = Float64Array.from(days, (_, i) => price(i));
  return { symbol, name: name ?? symbol, source, interval: '1d', adjusted: true, assetClass: 'equity', currency: 'USD', tz, t, o: c.map((x) => x - 0.5), h: c.map((x) => x + 1), l: c.map((x) => x - 1), c, v: c.map(() => 10) };
};
const mkLoader = (table) => async (q) => {
  const b = table[q.symbol];
  if (!b) throw new Error('Yahoo: symbol not found');
  if (b instanceof Error) throw b;
  return b;
};

describe('normalizeTimes', () => {
  test('daily bars map to the calendar day of their own time zone', () => {
    const t = Float64Array.from([D(2024, 1, 5, 14) + 30 * 60e3, D(2024, 7, 5, 13) + 30 * 60e3, D(2024, 1, 4, 23), D(2024, 1, 5, 0)]);
    expect(Array.from(normalizeTimes(t.subarray(0, 2), 'America/New_York'))).toEqual([D(2024, 1, 5), D(2024, 7, 5)]);
    expect(Array.from(normalizeTimes(t.subarray(2, 3), 'Australia/Sydney'))).toEqual([D(2024, 1, 5)]); // 23:00 UTC = next morning in Sydney
    expect(Array.from(normalizeTimes(t.subarray(3, 4), 'UTC'))).toEqual([D(2024, 1, 5)]);
    expect(Array.from(normalizeTimes(t.subarray(3, 4), 'Not/AZone'))).toEqual([D(2024, 1, 5)]); // unknown zone: UTC
  });
});

describe('loadPanel: alignment', () => {
  const days = wd(D(2024, 1, 1), D(2024, 1, 19)); // 15 weekdays
  const table = {
    SPY: mk('SPY', days, { hour: 14.5, tz: 'America/New_York' }),
    BTCUSDT: mk('BTCUSDT', all(D(2024, 1, 1), D(2024, 1, 19)), { source: 'binance', price: (i) => 40000 + i }),
    LATE: mk('LATE', days.slice(5), { tz: 'America/New_York', hour: 14.5 }),
  };
  const members = [{ source: 'yahoo', symbol: 'SPY', interval: '1d' }, { source: 'binance', symbol: 'BTCUSDT', interval: '1d' }, { source: 'yahoo', symbol: 'LATE', interval: '1d' }];

  test('union: one row per calendar day, NaN and alive 0 where a market is closed, no forward fill', async () => {
    const prog = [];
    const p = await loadPanel({ name: 'x', members, align: 'union' }, (f) => prog.push(f), { loadBars: mkLoader(table) });
    expect(p.symbols).toEqual(['SPY', 'BTCUSDT', 'LATE']);
    expect(p.t.length).toBe(19); // 19 calendar days: SPY and BTC share the weekday rows
    expect(p.t[0]).toBe(D(2024, 1, 1));
    expect(p.t).toBeInstanceOf(Float64Array);
    expect(p.c.length).toBe(3);
    // Saturday 2024-01-06 is index 5: only crypto trades
    expect(p.alive[0][5]).toBe(0);
    expect(Number.isNaN(p.c[0][5])).toBe(true);
    expect(Number.isNaN(p.o[0][5]) && Number.isNaN(p.h[0][5]) && Number.isNaN(p.l[0][5]) && Number.isNaN(p.v[0][5])).toBe(true);
    expect(p.alive[1][5]).toBe(1);
    expect(p.c[1][5]).toBe(40005);
    expect(p.c[0][0]).toBe(100);
    expect(p.c[0][1]).toBe(101);
    // LATE starts on the 6th weekday
    const first = Array.from(p.alive[2]).indexOf(1);
    expect(p.t[first]).toBe(days[5]);
    expect(Array.from(p.alive[2]).slice(0, first).every((x) => x === 0)).toBe(true);
    expect(p.alive[0]).toBeInstanceOf(Uint8Array);
    expect(p.member).toBeNull();
    expect(p.coverage).toBeNull();
    expect(p.meta.map((m) => m.symbol)).toEqual(p.symbols);
    expect(p.meta[0]).toMatchObject({ source: 'yahoo', assetClass: 'equity', currency: 'USD', firstTime: D(2024, 1, 1), lastTime: D(2024, 1, 19) });
    expect(p.meta[2].firstTime).toBe(days[5]);
    expect(prog.at(-1)).toBe(1);
    expect(prog.every((f) => f >= 0 && f <= 1)).toBe(true);
  });
  test('intersection keeps only times every symbol has', async () => {
    const p = await loadPanel({ members, align: 'intersection' }, undefined, { loadBars: mkLoader(table) });
    expect(p.t.length).toBe(10); // LATE has 10 weekdays
    expect(Array.from(p.t)).toEqual(days.slice(5));
    for (const a of p.alive) expect(Array.from(a).every((x) => x === 1)).toBe(true);
  });
  test('from/to restrict the timeline', async () => {
    const p = await loadPanel({ members, from: D(2024, 1, 8), to: D(2024, 1, 10) }, undefined, { loadBars: mkLoader(table) });
    expect(Array.from(p.t)).toEqual([D(2024, 1, 8), D(2024, 1, 9), D(2024, 1, 10)]);
  });
  test('a failing member is reported as missing; all failing is an error; mixed intervals and duplicates are errors', async () => {
    const p = await loadPanel({ members: [...members, { source: 'yahoo', symbol: 'NOPE', interval: '1d' }] }, undefined, { loadBars: mkLoader(table) });
    const k = p.symbols.indexOf('NOPE');
    expect(p.meta[k].missing).toBe(true);
    expect(Array.from(p.alive[k]).every((x) => x === 0)).toBe(true);
    expect(p.c[k].length).toBe(p.t.length);
    expect(p.warnings.join(' ')).toMatch(/1 of 4 symbols have no price data: NOPE/);
    await expect(loadPanel({ members: [{ source: 'yahoo', symbol: 'NOPE', interval: '1d' }] }, undefined, { loadBars: mkLoader(table) })).rejects.toThrow(/None of the 1 symbols/);
    await expect(loadPanel({ members: [{ source: 'yahoo', symbol: 'SPY', interval: '1d' }, { source: 'yahoo', symbol: 'LATE', interval: '1h' }] }, undefined, { loadBars: mkLoader(table) })).rejects.toThrow(/same interval/);
    await expect(loadPanel({ members: [members[0], members[0]] }, undefined, { loadBars: mkLoader(table) })).rejects.toThrow(/Duplicate/);
    await expect(loadPanel({ members: [] })).rejects.toThrow(/no members/);
  });
  test('a symbol whose bars stop early is flagged delisted', async () => {
    const t2 = { SPY: table.SPY, DEAD: mk('DEAD', days.slice(0, 3), { tz: 'America/New_York', hour: 14.5 }) };
    const p = await loadPanel({ members: [{ source: 'yahoo', symbol: 'SPY', interval: '1d' }, { source: 'yahoo', symbol: 'DEAD', interval: '1d' }] }, undefined, { loadBars: mkLoader(t2) });
    expect(p.meta[1].delisted).toBe(true);
    expect(p.meta[0].delisted).toBeUndefined();
  });
  test('loadBars from index is the default loader (csv source works offline)', async () => {
    const csv = 'date,open,high,low,close,volume\n2024-01-02,1,2,0.5,1.5,10\n2024-01-03,1,2,0.5,1.6,10\n';
    const spy = async (q, p, d) => loadBars({ ...q, file: csv, source: 'csv' }, p, d);
    const p = await loadPanel({ members: [{ source: 'csv', symbol: 'X', interval: '1d' }] }, undefined, { loadBars: spy });
    expect(p.t.length).toBe(2);
  });
});

describe('loadPanel: S&P 500 point-in-time', () => {
  const days = wd(D(2000, 1, 3), D(2003, 12, 31));
  const sp = {
    symbols: ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'],
    spans: {
      AAA: [[D(2000, 1, 3), null]],
      BBB: [[D(2000, 1, 3), D(2002, 1, 2)]], // leaves the index and delists early
      CCC: [[D(2000, 1, 3), D(2001, 1, 2)]], // bankrupt: Yahoo has nothing
      DDD: [[D(2000, 1, 3), D(2001, 6, 1)]], // old DDD; today's DDD listed in 2003
      EEE: [[D(2001, 1, 2), null]],
    },
    asOf: D(2003, 12, 31),
  };
  const table = {
    AAA: mk('AAA', days, { tz: 'America/New_York', hour: 14.5 }),
    BBB: mk('BBB', days.filter((d) => d < D(2002, 3, 1)), { tz: 'America/New_York', hour: 14.5 }),
    DDD: mk('DDD', days.filter((d) => d >= D(2003, 6, 2)), { tz: 'America/New_York', hour: 14.5 }),
    EEE: mk('EEE', days.filter((d) => d >= D(2001, 1, 2)), { tz: 'America/New_York', hour: 14.5 }),
  };
  const deps = (extra = {}) => ({ loadBars: mkLoader(table), loadSp500: async () => sp, ...extra });
  const u = { name: 'S&P 500 point-in-time', members: [], align: 'union', pointInTime: 'sp500' };

  test('member masks follow the spans; missing and reused tickers are reported', async () => {
    const p = await loadPanel(u, undefined, deps());
    expect(p.symbols).toEqual(['AAA', 'BBB', 'CCC', 'DDD', 'EEE']);
    const at = (d) => Array.from(p.t).indexOf(d);
    const i0 = at(D(2000, 1, 3)), i1 = at(D(2001, 6, 1)), i2 = at(D(2002, 1, 2)), i3 = at(D(2003, 12, 31));
    expect(p.member).not.toBeNull();
    expect(p.member.map((m) => m[i0])).toEqual([1, 1, 1, 1, 0]);
    expect(p.member.map((m) => m[i1])).toEqual([1, 1, 0, 0, 1]); // DDD span ends 2001-06-01 (exclusive)
    expect(p.member.map((m) => m[i2])).toEqual([1, 0, 0, 0, 1]);
    expect(p.member.map((m) => m[i3])).toEqual([1, 0, 0, 0, 1]);
    // CCC: no data. DDD: the 2003 listing is not the member that left in 2001 (ticker reuse).
    expect(p.meta[2].missing).toBe(true);
    expect(p.meta[3].missing).toBe(true);
    expect(p.meta[3].reason).toMatch(/ticker reuse/);
    expect(p.meta[1].delisted).toBe(true);
    expect(Array.from(p.alive[3]).every((x) => x === 0)).toBe(true);
    const cov = p.coverage;
    expect(cov.members).toBe(5);
    expect(cov.withPrices).toBe(3);
    expect(cov.missing).toEqual(['CCC', 'DDD']);
    expect(cov.memberDaysCovered).toBeGreaterThan(0.6);
    expect(cov.memberDaysCovered).toBeLessThan(0.95);
    expect(cov.biasNote).toMatch(/2 of 5 companies/);
    expect(cov.biasNote).toMatch(/biased upward/);
  });
  test('a Tiingo key (server side) rescues delisted names', async () => {
    const calls = [];
    const loadTiingo = async (q) => { calls.push([q.symbol, q.key]); return q.symbol === 'CCC' ? mk('CCC', days.filter((d) => d < D(2001, 1, 2)), { tz: 'America/New_York', hour: 0 }) : (() => { throw new Error('Tiingo: no data'); })(); };
    const p = await loadPanel(u, undefined, deps({ tiingoKey: 'KEY', loadTiingo }));
    expect(calls.map((c) => c[0]).sort()).toEqual(['CCC', 'DDD']);
    expect(p.meta[2].missing).toBeUndefined();
    expect(p.meta[2].delisted).toBe(true);
    expect(p.coverage.missing).toEqual(['DDD']);
    expect(p.coverage.withPrices).toBe(4);
  });
  test('without a key Tiingo is never called', async () => {
    let called = false;
    await loadPanel(u, undefined, deps({ loadTiingo: async () => { called = true; } }));
    expect(called).toBe(false);
  });
  test('range restricts which symbols are loaded', async () => {
    const asked = [];
    const p = await loadPanel({ ...u, from: D(2002, 6, 1), to: D(2003, 12, 31) }, undefined, deps({ loadBars: async (q) => { asked.push(q.symbol); return mkLoader(table)(q); } }));
    expect(asked.sort()).toEqual(['AAA', 'EEE']); // BBB left 2002-01-02, CCC and DDD earlier
    expect(p.symbols).toEqual(['AAA', 'EEE']);
    expect(p.t[0]).toBeGreaterThanOrEqual(D(2002, 6, 1));
  });
  test('Yahoo spelling for dotted tickers, label stays the index spelling', async () => {
    const asked = [];
    const sp2 = { symbols: ['BRK.B'], spans: { 'BRK.B': [[D(2000, 1, 3), null]] }, asOf: D(2003, 12, 31) };
    const p = await loadPanel(u, undefined, { loadSp500: async () => sp2, loadBars: async (q) => { asked.push(q.symbol); return mk('BRK-B', days, { tz: 'America/New_York', hour: 14.5 }); } });
    expect(asked).toEqual(['BRK-B']);
    expect(p.symbols).toEqual(['BRK.B']);
  });
  test('stale membership list is flagged', async () => {
    const p = await loadPanel(u, undefined, deps({ loadSp500: async () => ({ ...sp, asOf: D(2003, 1, 1) }), now: () => D(2003, 12, 31) }));
    expect(p.warnings.join(' ')).toMatch(/membership list ends 2003-01-01/);
  });
});

describe('universes', () => {
  test('the five presets exist with the right members', () => {
    expect(Object.keys(UNIVERSES)).toEqual([
      'S&P 500 point-in-time', 'US sector ETFs (XLB..XLY)', 'Crypto majors (BTC ETH SOL BNB XRP ADA DOGE AVAX LINK DOT)',
      'Global asset classes (SPY EFA EEM AGG TLT GLD DBC VNQ)', 'Pairs: KO/PEP, XOM/CVX, GLD/GDX, BTC/ETH',
    ]);
    expect(UNIVERSES['S&P 500 point-in-time']).toMatchObject({ pointInTime: 'sp500', align: 'union', members: [] });
    expect(UNIVERSES['US sector ETFs (XLB..XLY)'].members.map((m) => m.symbol)).toEqual(['XLB', 'XLC', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLRE', 'XLU', 'XLV', 'XLY']);
    expect(getUniverse('Crypto majors').members.map((m) => m.symbol)).toEqual(['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK', 'DOT'].map((c) => `${c}USDT`));
    expect(getUniverse('Global asset classes').members.map((m) => m.symbol)).toEqual(['SPY', 'EFA', 'EEM', 'AGG', 'TLT', 'GLD', 'DBC', 'VNQ']);
    const pairs = getUniverse('Pairs');
    expect(pairs.members.map((m) => m.symbol)).toEqual(['KO', 'PEP', 'XOM', 'CVX', 'GLD', 'GDX', 'BTCUSDT', 'ETHUSDT']);
    expect(pairs.pairs).toEqual([['KO', 'PEP'], ['XOM', 'CVX'], ['GLD', 'GDX'], ['BTCUSDT', 'ETHUSDT']]);
    for (const m of pairs.members) expect(m.interval).toBe('1d');
    expect(getUniverse('nope')).toBeNull();
  });
  test('getUniverse returns an editable copy', () => {
    const a = getUniverse('Global asset classes'); a.members.pop();
    expect(UNIVERSES['Global asset classes (SPY EFA EEM AGG TLT GLD DBC VNQ)'].members.length).toBe(8);
  });
  test('every non-PIT preset has only known sources and one interval', () => {
    for (const u of Object.values(UNIVERSES)) {
      expect(new Set(u.members.map((m) => m.interval)).size).toBeLessThanOrEqual(1);
      for (const m of u.members) expect(['yahoo', 'binance']).toContain(m.source);
    }
  });
});
