// Tests the Netlify Yahoo proxy handler (netlify/functions/bars.mjs) with a mocked global fetch.
import { afterEach, describe, expect, test } from 'bun:test';
import { handler } from '../../../netlify/functions/bars.mjs';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const yahooChart = (over = {}) => ({
  chart: {
    error: null,
    result: [{
      meta: { symbol: 'SPY', currency: 'USD', longName: 'SPDR S&P 500 ETF Trust', fullExchangeName: 'NYSE Arca', exchangeTimezoneName: 'America/New_York', instrumentType: 'ETF' },
      timestamp: [1, 2, 3, 4],
      indicators: {
        quote: [{ open: [10, null, 12, 13], high: [11, null, 13, 14], low: [9, null, 11, 12], close: [10.5, null, 12.5, 13.5], volume: [100, null, 300, null] }],
        adjclose: [{ adjclose: [5, null, 6, 6.5] }],
      },
    }],
    ...over,
  },
});
const ok = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const get = (path, qs) => handler({ httpMethod: 'GET', path, queryStringParameters: qs });

describe('GET /api/bars', () => {
  test('compact columnar JSON, null rows removed, headers and upstream URL', async () => {
    let seen;
    globalThis.fetch = async (url, init) => { seen = { url, init }; return ok(yahooChart()); };
    const r = await get('/api/bars', { symbol: 'SPY', interval: '1d' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['Cache-Control']).toBe('public, max-age=3600, s-maxage=3600');
    expect(r.headers['Content-Type']).toMatch(/json/);
    const b = JSON.parse(r.body);
    expect(b).toEqual({
      symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', currency: 'USD', exchange: 'NYSE Arca', tz: 'America/New_York', type: 'ETF',
      t: [1000, 3000, 4000], o: [10, 12, 13], h: [11, 13, 14], l: [9, 11, 12], c: [10.5, 12.5, 13.5], v: [100, 300, 0], adjc: [5, 6, 6.5],
    });
    const u = new URL(seen.url);
    expect(u.host).toBe('query1.finance.yahoo.com');
    expect(u.pathname).toBe('/v8/finance/chart/SPY');
    expect(u.searchParams.get('period1')).toBe('0');
    expect(+u.searchParams.get('period2')).toBeGreaterThan(1.7e9);
    expect(u.searchParams.get('interval')).toBe('1d');
    expect(u.searchParams.get('events')).toBe('div,splits');
    expect(u.searchParams.get('includeAdjustedClose')).toBe('true');
    expect(u.searchParams.has('range')).toBe(false);
    // plain "Mozilla/5.0": Yahoo answers 429 to a full Chrome User-Agent string (seen 2026-12-07)
    expect(seen.init.headers['User-Agent']).toMatch(/^Mozilla\/5\.0/);
  });

  test('intraday clamps period1; aliases 1w/1M/1h', async () => {
    const seen = [];
    globalThis.fetch = async (url) => { seen.push(new URL(url)); return ok(yahooChart()); };
    await get('/api/bars', { symbol: 'SPY', interval: '1m' });
    await get('/api/bars', { symbol: 'SPY', interval: '1h' });
    await get('/api/bars', { symbol: 'SPY', interval: '1w' });
    await get('/api/bars', { symbol: 'SPY', interval: '1M' });
    const now = Date.now() / 1000;
    expect(now - +seen[0].searchParams.get('period1')).toBeLessThan(7 * 86400);
    expect(seen[1].searchParams.get('interval')).toBe('60m');
    expect(now - +seen[1].searchParams.get('period1')).toBeLessThan(730 * 86400);
    expect(seen[2].searchParams.get('interval')).toBe('1wk');
    expect(seen[3].searchParams.get('interval')).toBe('1mo');
    expect(seen[3].searchParams.get('period1')).toBe('0');
  });

  test('validation errors never reach upstream', async () => {
    let called = false;
    globalThis.fetch = async () => { called = true; return ok({}); };
    for (const symbol of ['', 'a b', 'x'.repeat(25), 'SPY/../x', 'A;B', undefined]) {
      const r = await get('/api/bars', { symbol, interval: '1d' });
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.body).error).toMatch(/symbol/);
    }
    const r = await get('/api/bars', { symbol: 'SPY', interval: 'max' });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toMatch(/interval/);
    expect((await handler({ httpMethod: 'POST', queryStringParameters: {} })).statusCode).toBe(405);
    expect((await handler({ httpMethod: 'OPTIONS' })).statusCode).toBe(204);
    expect(called).toBe(false);
    for (const s of ['^GSPC', 'EURUSD=X', 'GC=F', 'BRK-B', 'BRK.B']) {
      globalThis.fetch = async () => ok(yahooChart());
      expect((await get('/api/bars', { symbol: s, interval: '1d' })).statusCode).toBe(200);
    }
  });

  test('upstream errors map to clear statuses', async () => {
    globalThis.fetch = async () => ok({ chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }, 404);
    let r = await get('/api/bars', { symbol: 'ZZZZ', interval: '1d' });
    expect(r.statusCode).toBe(404);
    expect(JSON.parse(r.body).error).toMatch(/No data found/);
    expect(r.headers['Cache-Control']).toBeUndefined(); // errors are not cached
    globalThis.fetch = async () => ok({}, 429);
    expect((await get('/api/bars', { symbol: 'SPY', interval: '1d' })).statusCode).toBe(429);
    globalThis.fetch = async () => ok({}, 500);
    expect((await get('/api/bars', { symbol: 'SPY', interval: '1d' })).statusCode).toBe(502);
    globalThis.fetch = async () => { throw new Error('boom'); };
    expect((await get('/api/bars', { symbol: 'SPY', interval: '1d' })).statusCode).toBe(502);
    globalThis.fetch = async () => ok({ chart: { error: null, result: [{ meta: {}, timestamp: [1], indicators: { quote: [{ open: [null], high: [null], low: [null], close: [null], volume: [null] }] } }] } });
    r = await get('/api/bars', { symbol: 'SPY', interval: '1d' });
    expect(r.statusCode).toBe(404);
  });

  test('no adjclose (index/intraday) falls back to close', async () => {
    const c = yahooChart();
    delete c.chart.result[0].indicators.adjclose;
    globalThis.fetch = async () => ok(c);
    const b = JSON.parse((await get('/api/bars', { symbol: '^GSPC', interval: '1d' })).body);
    expect(b.adjc).toEqual(b.c);
  });
});

describe('GET /api/search', () => {
  test('maps quotes and routes by path', async () => {
    let seen;
    globalThis.fetch = async (url) => {
      seen = new URL(url);
      return ok({ quotes: [{ symbol: 'AAPL', longname: 'Apple Inc.', shortname: 'Apple', exchDisp: 'NASDAQ', quoteType: 'EQUITY' }, { shortname: 'no symbol' }] });
    };
    const r = await get('/api/search', { q: 'apple' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['Cache-Control']).toContain('max-age=3600');
    expect(JSON.parse(r.body)).toEqual({ results: [{ symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', type: 'equity' }] });
    expect(seen.searchParams.get('q')).toBe('apple');
    expect(seen.searchParams.get('newsCount')).toBe('0');
    // route also works when only the query params identify it
    const r2 = await handler({ httpMethod: 'GET', queryStringParameters: { q: 'apple' } });
    expect(JSON.parse(r2.body).results.length).toBe(1);
    const bad = await get('/api/search', { q: '  ' });
    expect(bad.statusCode).toBe(400);
  });
});
