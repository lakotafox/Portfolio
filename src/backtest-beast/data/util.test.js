import { describe, expect, test } from 'bun:test';
import { buildBars, capBars, inferInterval, mergeBars, sliceRange } from './util.js';
import { cacheClear, cacheDelete, cacheGet, cacheKey, cacheKeys, cachePut } from './cache.js';
import { POPULAR, SOURCES, guessAssetClass, searchPresets } from './symbols.js';

const mk = (ts) => ({ t: ts, o: ts.map((x) => x), h: ts.map((x) => x + 1), l: ts.map((x) => x - 1), c: ts.map((x) => x), v: ts.map(() => 1) });

describe('buildBars', () => {
  test('sorts, dedupes (last wins) and drops NaN', () => {
    const cols = { t: [3, 1, 2, 2, 4], o: [3, 1, 2, 20, NaN], h: [3, 1, 2, 20, 4], l: [3, 1, 2, 20, 4], c: [3, 1, 2, 20, 4], v: [1, 1, 1, 1, 1] };
    const { bars, dropped, duplicates } = buildBars(cols, { symbol: 'X' });
    expect(Array.from(bars.t)).toEqual([1, 2, 3]);
    expect(bars.c[1]).toBe(20);
    expect(dropped).toBe(1);
    expect(duplicates).toBe(1);
    expect(bars.symbol).toBe('X');
  });
  test('slice, cap, merge', () => {
    const { bars } = buildBars(mk([1, 2, 3, 4, 5]), { symbol: 'S' });
    expect(Array.from(sliceRange(bars, 2, 4).t)).toEqual([2, 3, 4]);
    expect(Array.from(sliceRange(bars, null, null).t).length).toBe(5);
    expect(Array.from(capBars(bars, 2).t)).toEqual([4, 5]);
    const a = buildBars(mk([1, 2, 3]), { symbol: 'S' }).bars;
    const b = buildBars({ ...mk([3, 4]), c: [99, 4] }, { symbol: 'S' }).bars;
    const m = mergeBars(a, b);
    expect(Array.from(m.t)).toEqual([1, 2, 3, 4]);
    expect(m.c[2]).toBe(99);
    expect(m.symbol).toBe('S');
  });
  test('inferInterval', () => {
    expect(inferInterval(86400000)).toBe('1d');
    expect(inferInterval(3600000)).toBe('1h');
    expect(inferInterval(60000)).toBe('1m');
  });
});

describe('cache (in-memory fallback under bun)', () => {
  test('roundtrip, keys, delete', async () => {
    await cacheClear();
    const k = cacheKey('binance', 'BTCUSDT', '1d');
    expect(k).toBe('binance|BTCUSDT|1d');
    expect(await cacheGet(k)).toBeUndefined();
    await cachePut(k, { t: new Float64Array([1, 2]), savedAt: 5 });
    expect((await cacheGet(k)).t[1]).toBe(2);
    expect(await cacheKeys()).toContain(k);
    await cacheDelete(k);
    expect(await cacheGet(k)).toBeUndefined();
  });
});

describe('symbols', () => {
  test('POPULAR sizes and shape', () => {
    expect(POPULAR.crypto.length).toBe(12);
    expect(POPULAR.stocks.length).toBe(15);
    expect(POPULAR.indices.length).toBe(6);
    expect(POPULAR.fx.length).toBe(6);
    expect(POPULAR.futures.length).toBe(6);
    for (const list of Object.values(POPULAR)) for (const p of list) { expect(p.symbol).toBeTruthy(); expect(p.name).toBeTruthy(); expect(SOURCES[p.source]).toBeTruthy(); }
  });
  test('search and guess', () => {
    expect(searchPresets('bitc')[0].symbol).toBe('BTCUSDT');
    expect(searchPresets('^gspc')[0].symbol).toBe('^GSPC');
    expect(searchPresets('')).toEqual([]);
    expect(guessAssetClass('EURUSD=X', 'yahoo')).toBe('fx');
    expect(guessAssetClass('GC=F', 'yahoo')).toBe('future');
    expect(guessAssetClass('BTC-USD', 'yahoo')).toBe('crypto');
  });
});
