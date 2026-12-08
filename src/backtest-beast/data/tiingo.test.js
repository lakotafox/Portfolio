import { afterEach, describe, expect, test } from 'bun:test';
import { loadTiingo, TIINGO_DAILY } from './tiingo.js';

const row = (date, c) => ({ date: `${date}T00:00:00.000Z`, open: c, high: c + 1, low: c - 1, close: c, volume: 100, adjOpen: c / 2, adjHigh: (c + 1) / 2, adjLow: (c - 1) / 2, adjClose: c / 2, adjVolume: 200, divCash: 0, splitFactor: 1 });
const resp = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const KEY = 'SECRET-KEY-123';

afterEach(() => { delete globalThis.window; });

describe('tiingo', () => {
  test('daily prices with adjusted columns by default; key only in the Authorization header', async () => {
    const seen = [];
    const fetch = async (url, init) => { seen.push({ url, init }); return resp([row('2008-09-12', 40), row('2008-09-15', 36), row('2008-09-15', 36)]); };
    const bars = await loadTiingo({ symbol: 'LEHMQ', key: KEY }, undefined, { fetch });
    expect(bars.source).toBe('tiingo');
    expect(bars.t.length).toBe(2); // duplicate day removed
    expect(bars.t[0]).toBe(Date.UTC(2008, 8, 12));
    expect(bars.c[0]).toBe(20); // adjClose
    expect(bars.adjusted).toBe(true);
    expect(bars.assetClass).toBe('equity');
    expect(seen[0].url.startsWith(`${TIINGO_DAILY}/lehmq/prices?`)).toBe(true);
    expect(seen[0].url).not.toContain(KEY);
    expect(seen[0].init.headers.Authorization).toBe(`Token ${KEY}`);
    const raw = await loadTiingo({ symbol: 'LEHMQ', key: KEY, adjusted: false }, undefined, { fetch });
    expect(raw.c[0]).toBe(40);
  });
  test('BRK.B is asked for as brk-b; from/to become dates', async () => {
    let url = '';
    await loadTiingo({ symbol: 'BRK.B', key: KEY, from: Date.UTC(2020, 0, 5), to: Date.UTC(2020, 5, 30) }, undefined, { fetch: async (u) => { url = u; return resp([row('2020-01-06', 10)]); } });
    expect(url).toContain('/brk-b/prices');
    expect(url).toContain('startDate=2020-01-05');
    expect(url).toContain('endDate=2020-06-30');
  });
  test('errors never include the key', async () => {
    for (const [status, re] of [[404, /no data for XYZ/], [401, /key was rejected/], [429, /rate limit/], [500, /HTTP 500/]]) {
      const err = await loadTiingo({ symbol: 'XYZ', key: KEY }, undefined, { fetch: async () => resp({}, status), sleep: async () => {} }).catch((e) => e);
      expect(err.message).toMatch(re);
      expect(err.message).not.toContain(KEY);
    }
  });
  test('a 429 is retried once after a pause', async () => {
    let n = 0;
    const bars = await loadTiingo({ symbol: 'AAA', key: KEY }, undefined, { fetch: async () => (++n === 1 ? resp({}, 429) : resp([row('2020-01-06', 10)])), sleep: async () => {} });
    expect(n).toBe(2);
    expect(bars.t.length).toBe(1);
  });
  test('needs a key, and refuses to run in a browser', async () => {
    await expect(loadTiingo({ symbol: 'AAA' }, undefined, { fetch: async () => resp([]) })).rejects.toThrow(/needs an API key/);
    globalThis.window = { document: {} };
    let called = false;
    await expect(loadTiingo({ symbol: 'AAA', key: KEY }, undefined, { fetch: async () => { called = true; return resp([]); } })).rejects.toThrow(/server-side only/);
    expect(called).toBe(false);
  });
  test('non-array body is an error', async () => {
    await expect(loadTiingo({ symbol: 'AAA', key: KEY }, undefined, { fetch: async () => resp({ detail: 'Not found.' }) })).rejects.toThrow(/Not found/);
  });
});
