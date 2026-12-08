import { beforeEach, describe, expect, test } from 'bun:test';
import { cacheClear } from './cache.js';
import { guardTickerReuse, inSpans, loadSp500, memberMask, membersOn, parseComponents, parseTickerStartEnd, SP500_SPANS_URL, SP500_URL, symbolsBetween, yahooTicker } from './sp500.js';

const D = (y, m, d) => Date.UTC(y, m - 1, d);
const CSV = `date,tickers
2000-01-03,"AAA,BBB,CCC"
2001-01-02,"AAA,BBB,DDD"
2002-01-02,"AAA,CCC,DDD,BRK.B"
`;
const resp = (text, status = 200) => ({ ok: status < 300, status, text: async () => text });

beforeEach(() => cacheClear());

describe('parseComponents', () => {
  const sp = parseComponents(CSV);
  test('compacts snapshots to spans (end exclusive, null = still a member)', () => {
    expect(sp.symbols).toEqual(['AAA', 'BBB', 'BRK.B', 'CCC', 'DDD']);
    expect(sp.spans.AAA).toEqual([[D(2000, 1, 3), null]]);
    expect(sp.spans.BBB).toEqual([[D(2000, 1, 3), D(2002, 1, 2)]]);
    expect(sp.spans.CCC).toEqual([[D(2000, 1, 3), D(2001, 1, 2)], [D(2002, 1, 2), null]]); // left and came back
    expect(sp.spans.DDD).toEqual([[D(2001, 1, 2), null]]);
    expect(sp.asOf).toBe(D(2002, 1, 2));
    expect(sp.snapshots).toBe(3);
  });
  test('members on a date', () => {
    expect(membersOn(sp, D(2000, 6, 1))).toEqual(['AAA', 'BBB', 'CCC']);
    expect(membersOn(sp, D(2001, 1, 2))).toEqual(['AAA', 'BBB', 'DDD']); // CCC left that very day
    expect(membersOn(sp, D(2001, 12, 31))).toEqual(['AAA', 'BBB', 'DDD']);
    expect(membersOn(sp, D(2030, 1, 1))).toEqual(['AAA', 'BRK.B', 'CCC', 'DDD']);
    expect(membersOn(sp, D(1990, 1, 1))).toEqual([]);
  });
  test('symbolsBetween picks anyone ever in the window', () => {
    expect(symbolsBetween(sp, D(2001, 6, 1), D(2001, 7, 1))).toEqual(['AAA', 'BBB', 'DDD']);
    expect(symbolsBetween(sp, null, null).length).toBe(5);
    expect(symbolsBetween(sp, D(2003, 1, 1), null)).toEqual(['AAA', 'BRK.B', 'CCC', 'DDD']);
  });
  test('CRLF, quoted and unquoted lists, empty file', () => {
    expect(parseComponents('date,tickers\r\n2000-01-03,"A,B"\r\n2000-02-01,A\r\n').spans.B).toEqual([[D(2000, 1, 3), D(2000, 2, 1)]]);
    expect(() => parseComponents('date,tickers\n')).toThrow(/no rows/);
  });
  test('yahoo ticker spelling', () => { expect(yahooTicker('BRK.B')).toBe('BRK-B'); expect(yahooTicker('AAPL')).toBe('AAPL'); });
});

describe('ticker reuse guard', () => {
  const spans = [[D(1996, 1, 2), D(1997, 1, 15)], [D(2015, 3, 23), D(2024, 9, 23)]]; // AAL: two different companies
  test('drops spans that ended before the current listing began', () => {
    expect(guardTickerReuse(spans, D(2005, 9, 27))).toEqual([spans[1]]);
    expect(guardTickerReuse(spans, D(1990, 1, 1))).toEqual(spans);
  });
  test('BBBY: a 2026 listing cannot stand in for the bankrupt 2023 name', () => {
    expect(guardTickerReuse([[D(2000, 1, 1), D(2023, 5, 1)]], D(2026, 3, 1))).toEqual([]);
  });
  test('grace period and open spans', () => {
    expect(guardTickerReuse([[D(2000, 1, 1), D(2010, 1, 5)]], D(2010, 1, 10))).toEqual([[D(2000, 1, 1), D(2010, 1, 5)]]); // 5 days: ticker change
    expect(guardTickerReuse([[D(2000, 1, 1), null]], D(2026, 1, 1))).toEqual([[D(2000, 1, 1), null]]);
    expect(guardTickerReuse(spans, null)).toEqual(spans);
  });
});

describe('memberMask', () => {
  test('marks timeline points inside any span', () => {
    const t = Float64Array.from([D(2000, 1, 3), D(2001, 1, 1), D(2001, 1, 2), D(2001, 6, 1), D(2002, 1, 2), D(2003, 1, 1)]);
    const m = memberMask([[D(2000, 1, 3), D(2001, 1, 2)], [D(2002, 1, 2), null]], t);
    expect(Array.from(m)).toEqual([1, 1, 0, 0, 1, 1]);
    expect(inSpans([[1, 5]], 5)).toBe(false);
    expect(inSpans([[1, null]], 5)).toBe(true);
  });
});

describe('loadSp500', () => {
  test('fetches, compacts, caches', async () => {
    const calls = [];
    const fetch = async (u) => { calls.push(u); return resp(CSV); };
    const a = await loadSp500({ fetch, now: () => D(2026, 1, 1) });
    expect(a.symbols.length).toBe(5);
    expect(calls).toEqual([SP500_URL]);
    expect(new URL(SP500_URL).host).toBe('raw.githubusercontent.com');
    const b = await loadSp500({ fetch, now: () => D(2026, 1, 3) });
    expect(calls.length).toBe(1); // cache hit
    expect(b.spans.BBB).toEqual(a.spans.BBB);
    await loadSp500({ fetch, now: () => D(2026, 1, 20) }); // older than 7 days
    expect(calls.length).toBe(2);
    await loadSp500({ fetch, now: () => D(2026, 1, 20), refresh: true });
    expect(calls.length).toBe(3);
  });
  test('falls back to the small start/end file, and reports a double failure', async () => {
    const small = 'ticker,start_date,end_date\nA,2000-06-05,\nAABA,1999-12-08,2017-06-19\nAAL,1996-01-02,1997-01-15\nAAL,2015-03-23,2024-09-23\n';
    const fetch = async (u) => (u === SP500_URL ? resp('', 500) : resp(small));
    const sp = await loadSp500({ fetch, now: () => 1 });
    expect(sp.spans.A).toEqual([[D(2000, 6, 5), null]]);
    expect(sp.spans.AAL.length).toBe(2);
    expect(sp.source).toMatch(/start_end/);
    expect(parseTickerStartEnd(small).symbols).toEqual(['A', 'AABA', 'AAL']);
    expect(SP500_SPANS_URL).toMatch(/sp500_ticker_start_end/);
    cacheClear();
    await expect(loadSp500({ fetch: async () => resp('', 500), now: () => 1 })).rejects.toThrow(/Could not load S&P 500 membership/);
  });
});
