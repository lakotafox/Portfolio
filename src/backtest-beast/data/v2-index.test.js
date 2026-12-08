// The v2 additions to the public data API: exports, SOURCES entries, source routing.
import { describe, expect, test } from 'bun:test';
import * as data from './index.js';

describe('data/index.js v2', () => {
  test('exports', () => {
    for (const k of ['loadBars', 'searchSymbols', 'SOURCES', 'POPULAR', 'parseCsv', 'loadPanel', 'UNIVERSES', 'getUniverse', 'loadBinancePerp', 'listPerpMonths', 'loadFutures', 'FUTURES_ROOTS', 'loadSp500', 'membersOn']) expect(data[k]).toBeDefined();
    expect(Object.keys(data)).not.toContain('loadTiingo'); // server side only: BB imports data/tiingo.js directly
  });
  test('SOURCES keeps v1 sources and adds binance-perp and futures', () => {
    expect(Object.keys(data.SOURCES)).toEqual(expect.arrayContaining(['binance', 'coinbase', 'yahoo', 'csv', 'binance-perp', 'futures']));
    for (const k of ['binance-perp', 'futures']) {
      const s = data.SOURCES[k];
      expect(typeof s.label).toBe('string');
      expect(Array.isArray(s.intervals)).toBe(true);
      expect(typeof s.history).toBe('string');
      expect(Array.isArray(s.assetClasses)).toBe(true);
      expect(typeof s.example).toBe('string');
    }
    expect(data.SOURCES['binance-perp'].intervals).toContain('1d');
    expect(data.SOURCES.futures.adjustModes).toEqual(['difference', 'ratio', 'none']);
  });
  test('unknown sources still fail clearly', async () => {
    await expect(data.loadBars({ source: 'nope', symbol: 'X', interval: '1d' })).rejects.toThrow(/unknown source/);
  });
});
