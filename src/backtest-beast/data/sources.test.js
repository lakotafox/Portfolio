// Binance / Coinbase / Yahoo clients and searchSymbols, all against a mock fetch.
import { beforeEach, describe, expect, test } from 'bun:test';
import { loadBars, searchSymbols } from './index.js';
import { cacheClear } from './cache.js';

const DAY = 86400000;
const NOW = Date.UTC(2025, 0, 20, 12); // fixed "now": 2025-01-20 12:00 UTC
const noSleep = { sleep: async () => {}, now: () => NOW };

const resp = (body, { status = 200, headers = {} } = {}) => ({
  ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body,
});

/** Binance-style kline rows: one per day from `start`, `count` rows. */
const kl = (start, count, step = DAY) => Array.from({ length: count }, (_, i) => {
  const t = start + i * step;
  return [t, String(100 + i), String(101 + i), String(99 + i), String(100.5 + i), '10', t + step - 1, '1', 1, '0', '0', '0'];
});

function binanceMock(firstT, total, step = DAY) {
  const calls = [];
  const all = kl(firstT, total, step);
  const fetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    expect(u.host).toBe('data-api.binance.vision'); // never api.binance.com
    const st = +u.searchParams.get('startTime'), lim = +u.searchParams.get('limit');
    expect(lim).toBeLessThanOrEqual(1000);
    const en = +u.searchParams.get('endTime');
    const rows = all.filter((r) => r[0] >= st && r[0] <= en).slice(0, lim);
    return resp(rows, { headers: { 'x-mbx-used-weight-1m': '10' } });
  };
  return { fetch, calls };
}

beforeEach(() => cacheClear());

describe('binance', () => {
  test('pages by startTime until caught up, drops the forming bar, reports progress', async () => {
    const first = Date.UTC(2022, 0, 1);
    const total = 2500; // > 2 pages; last bar index 2499 is 2028 -> beyond NOW, so it must be cut
    const m = binanceMock(first, total);
    const prog = [];
    const bars = await loadBars({ source: 'binance', symbol: 'btcusdt', interval: '1d', to: NOW }, (f, t) => prog.push([f, t]), { fetch: m.fetch, ...noSleep });
    // bars exist until the last closed day before NOW (2025-01-19)
    const expected = Math.floor((Date.UTC(2025, 0, 19) - first) / DAY) + 1;
    expect(bars.t.length).toBe(expected);
    expect(bars.t[0]).toBe(first);
    expect(bars.symbol).toBe('BTCUSDT');
    expect(bars.source).toBe('binance');
    expect(bars.assetClass).toBe('crypto');
    expect(bars.t).toBeInstanceOf(Float64Array);
    expect(m.calls.length).toBe(2); // 1000 rows, then the short last page ends the loop
    expect(bars.c[0]).toBe(100.5);
    expect(prog.at(-1)[0]).toBe(1);
    expect(prog.every(([f]) => f >= 0 && f <= 1)).toBe(true);
    expect(prog.map(([f]) => f)).toEqual([...prog.map(([f]) => f)].sort((a, b) => a - b));
  });

  test('sleeps between pages and backs off on a high weight header', async () => {
    const sleeps = [];
    const rows = kl(Date.UTC(2020, 0, 1), 1000);
    let n = 0;
    const fetch = async (url) => {
      n++;
      const st = +new URL(url).searchParams.get('startTime');
      const page = n === 1 ? rows : kl(st, 5);
      return resp(page, { headers: { 'x-mbx-used-weight-1m': n === 1 ? '3500' : '10' } });
    };
    await loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '1d', to: NOW }, undefined, { fetch, sleep: async (ms) => { sleeps.push(ms); }, now: () => NOW });
    expect(n).toBe(2);
    expect(sleeps).toEqual([2000]); // weight >= soft limit -> long pause before the next page
  });

  test('retries once after HTTP 429 using Retry-After', async () => {
    const sleeps = [];
    let n = 0;
    const fetch = async () => (++n === 1 ? resp({}, { status: 429, headers: { 'retry-after': '7' } }) : resp(kl(Date.UTC(2024, 0, 1), 3)));
    const bars = await loadBars({ source: 'binance', symbol: 'ETHUSDT', interval: '1d', to: NOW }, undefined, { fetch, sleep: async (ms) => sleeps.push(ms), now: () => NOW });
    expect(sleeps).toEqual([7000]);
    expect(bars.t.length).toBe(3);
  });

  test('second call only fetches the missing tail', async () => {
    const first = Date.UTC(2024, 0, 1);
    const m = binanceMock(first, 600);
    const b1 = await loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '1d', to: Date.UTC(2024, 5, 1) }, undefined, { fetch: m.fetch, ...noSleep });
    const n1 = b1.t.length;
    m.calls.length = 0;
    const b2 = await loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '1d', to: Date.UTC(2024, 8, 1) }, undefined, { fetch: m.fetch, ...noSleep });
    expect(b2.t.length).toBeGreaterThan(n1);
    expect(m.calls.length).toBe(1);
    // the single request starts at the last cached bar, not at the beginning
    const st = +new URL(m.calls[0]).searchParams.get('startTime');
    expect(st).toBe(b1.t[b1.t.length - 1]);
    for (let i = 1; i < b2.t.length; i++) expect(b2.t[i]).toBe(b2.t[i - 1] + DAY);
  });

  test('from/to slice the result; an earlier from refetches', async () => {
    const m = binanceMock(Date.UTC(2024, 0, 1), 100);
    const a = await loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '1d', from: Date.UTC(2024, 1, 1), to: Date.UTC(2024, 1, 10) }, undefined, { fetch: m.fetch, ...noSleep });
    expect(a.t.length).toBe(10);
    expect(a.t[0]).toBe(Date.UTC(2024, 1, 1));
    const calls = m.calls.length;
    await loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '1d', from: Date.UTC(2024, 0, 1), to: Date.UTC(2024, 1, 10) }, undefined, { fetch: m.fetch, ...noSleep });
    expect(m.calls.length).toBeGreaterThan(calls); // cache started later than requested -> refetch
  });

  test('rejects bad interval and surfaces API errors', async () => {
    await expect(loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '7m' }, undefined, { fetch: async () => resp([]) })).rejects.toThrow(/interval/);
    await expect(loadBars({ source: 'binance', symbol: 'NOPE', interval: '1d' }, undefined, { fetch: async () => resp({ msg: 'Invalid symbol.' }, { status: 400 }), ...noSleep })).rejects.toThrow(/Invalid symbol/);
    await expect(loadBars({ source: 'binance', symbol: 'NOPE', interval: '1d' }, undefined, { fetch: async () => resp([]), ...noSleep })).rejects.toThrow(/no data/);
  });

  test('1,000,000-bar cap: without from, start is moved to now - 1M bars and a warning is set', async () => {
    let firstStart = null;
    const fetch = async (url) => {
      const st = +new URL(url).searchParams.get('startTime');
      if (firstStart === null) firstStart = st;
      return resp(kl(st, 3, 60000));
    };
    const bars = await loadBars({ source: 'binance', symbol: 'BTCUSDT', interval: '1m' }, undefined, { fetch, ...noSleep });
    expect(firstStart).toBe(NOW - 1_000_000 * 60000);
    expect(bars.warnings.some((w) => /1,000,000/.test(w))).toBe(true);
  });
});

describe('coinbase', () => {
  /** rows [time(s), low, high, open, close, volume], newest first, within [start,end] */
  function mock(firstSec, count, step = 86400) {
    const calls = [];
    const all = Array.from({ length: count }, (_, i) => [firstSec + i * step, 9 + i, 11 + i, 10 + i, 10.5 + i, 5]);
    const fetch = async (url) => {
      calls.push(url);
      const u = new URL(url);
      const s = Date.parse(u.searchParams.get('start')) / 1000, e = Date.parse(u.searchParams.get('end')) / 1000;
      const rows = all.filter((r) => r[0] >= s && r[0] <= e).sort((a, b) => b[0] - a[0]);
      expect(rows.length).toBeLessThanOrEqual(300);
      return resp(rows);
    };
    return { fetch, calls };
  }
  test('walks backward in windows of at most 300 candles and maps columns', async () => {
    const firstSec = Date.UTC(2023, 0, 1) / 1000;
    const m = mock(firstSec, 1500);
    const prog = [];
    const bars = await loadBars({ source: 'coinbase', symbol: 'btc-usd', interval: '1d', to: NOW }, (f, t) => prog.push(f), { fetch: m.fetch, ...noSleep });
    expect(bars.symbol).toBe('BTC-USD');
    expect(bars.t[0]).toBe(firstSec * 1000);
    const lastDay = Date.UTC(2025, 0, 19);
    expect(bars.t.at(-1)).toBe(lastDay); // 2025-01-20 12:00 is inside the forming daily candle... the candle at 01-20 00:00 is cut
    expect(bars.o[0]).toBe(10);
    expect(bars.h[0]).toBe(11);
    expect(bars.l[0]).toBe(9);
    expect(bars.c[0]).toBe(10.5);
    expect(m.calls.length).toBeGreaterThanOrEqual(3);
    expect(prog.at(-1)).toBe(1);
    for (let i = 1; i < bars.t.length; i++) expect(bars.t[i]).toBeGreaterThan(bars.t[i - 1]);
  });
  test('tail-only on reuse; bad interval rejected', async () => {
    const firstSec = Date.UTC(2024, 0, 1) / 1000;
    const m = mock(firstSec, 400);
    await loadBars({ source: 'coinbase', symbol: 'ETH-USD', interval: '1d', to: Date.UTC(2024, 5, 1) }, undefined, { fetch: m.fetch, ...noSleep });
    m.calls.length = 0;
    const b = await loadBars({ source: 'coinbase', symbol: 'ETH-USD', interval: '1d', to: Date.UTC(2024, 7, 1) }, undefined, { fetch: m.fetch, ...noSleep });
    expect(m.calls.length).toBe(1);
    expect(b.t.at(-1)).toBe(Date.UTC(2024, 7, 1));
    await expect(loadBars({ source: 'coinbase', symbol: 'ETH-USD', interval: '4h' }, undefined, { fetch: m.fetch })).rejects.toThrow(/interval/);
  });
});

describe('yahoo (proxy client)', () => {
  const body = {
    symbol: 'SPY', name: 'SPDR S&P 500', currency: 'USD', exchange: 'NYSE Arca', tz: 'America/New_York', type: 'ETF',
    t: [1000, 2000, 3000], o: [100, 100, 50], h: [110, 110, 55], l: [90, 90, 45], c: [100, 100, 50], v: [5, 6, 7], adjc: [50, 100, 50],
  };
  test('applies adjclose ratio, maps type, requests the proxy', async () => {
    const urls = [];
    const fetch = async (u) => { urls.push(u); return resp(body); };
    const b = await loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d' }, undefined, { fetch });
    expect(urls[0]).toBe('/api/bars?symbol=SPY&interval=1d');
    expect(b.adjusted).toBe(true);
    expect(Array.from(b.c)).toEqual([50, 100, 50]);
    expect(b.h[0]).toBe(55);
    expect(Array.from(b.v)).toEqual([5, 6, 7]);
    expect(b.assetClass).toBe('etf');
    expect(b.currency).toBe('USD');
    const raw = await loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d', adjusted: false }, undefined, { fetch });
    expect(raw.adjusted).toBe(false);
    expect(raw.c[0]).toBe(100);
    const part = await loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d', from: 2000 }, undefined, { fetch });
    expect(part.t.length).toBe(2);
  });
  test('errors from the proxy', async () => {
    await expect(loadBars({ source: 'yahoo', symbol: 'ZZZZ', interval: '1d' }, undefined, { fetch: async () => resp({ error: 'symbol not found' }, { status: 404 }) })).rejects.toThrow(/symbol not found/);
    await expect(loadBars({ source: 'yahoo', symbol: 'SPY', interval: '4h' }, undefined, { fetch: async () => resp(body) })).rejects.toThrow(/interval/);
    await expect(loadBars({ source: 'nope', symbol: 'X', interval: '1d' })).rejects.toThrow(/unknown source/);
  });
});

describe('searchSymbols', () => {
  test('merges presets, Yahoo and Binance; a failing provider is skipped', async () => {
    const fetch = async (url) => {
      if (url.includes('/api/search')) return resp({ results: [{ symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', type: 'equity' }] });
      if (url.includes('exchangeInfo')) return resp({ symbols: [{ symbol: 'APTUSDT', baseAsset: 'APT', quoteAsset: 'USDT', status: 'TRADING' }, { symbol: 'XAPUSDT', baseAsset: 'XAP', quoteAsset: 'USDT', status: 'BREAK' }] });
      throw new Error('unexpected ' + url);
    };
    const r = await searchSymbols('ap', { fetch, ...noSleep });
    const syms = r.map((x) => `${x.source}:${x.symbol}`);
    expect(syms).toContain('yahoo:AAPL');
    expect(syms).toContain('binance:APTUSDT');
    expect(syms).not.toContain('binance:XAPUSDT');
    const r2 = await searchSymbols('apple', { fetch: async (u) => { if (u.includes('/api/search')) throw new Error('down'); return resp({ symbols: [] }); }, ...noSleep });
    expect(r2.map((x) => x.symbol)).toContain('AAPL'); // still found via presets
    expect(await searchSymbols('')).toEqual([]);
  });
});
