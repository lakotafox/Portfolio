import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDataService, mergeTail, parseChart, YAHOO_UA, openBulkDir, openStoreDir } from './data-service.js';
import { gzipSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';

const DAY = 86400;
const T0 = Date.UTC(2026, 0, 5) / 1000;

/** Yahoo chart JSON for daily bars [from, to) with close = 100 + i and adjclose = close * k */
function chartJson(from, to, k = 1) {
  const ts = [], o = [], h = [], l = [], c = [], v = [], adj = [];
  for (let i = from; i < to; i++) { ts.push(T0 + i * DAY); o.push(100 + i); h.push(101 + i); l.push(99 + i); c.push(100 + i); v.push(1000); adj.push((100 + i) * k); }
  return { chart: { result: [{ meta: { symbol: 'SPY', longName: 'SPDR S&P 500', currency: 'USD', exchangeTimezoneName: 'America/New_York', instrumentType: 'ETF', firstTradeDate: 728317800 }, timestamp: ts, indicators: { quote: [{ open: o, high: h, low: l, close: c, volume: v }], adjclose: [{ adjclose: adj }] } }], error: null } };
}

/** mock upstream: serves bars 0..n from period1, records the calls */
function upstream(state) {
  return async (url, init) => {
    const u = new URL(url);
    state.calls.push({ url, ua: init?.headers?.['User-Agent'] });
    if (u.hostname !== 'query1.finance.yahoo.com') throw new Error('unexpected host ' + u.hostname);
    const p1 = Number(u.searchParams.get('period1'));
    const from = Math.max(0, Math.ceil((p1 - T0) / DAY));
    return new Response(JSON.stringify(chartJson(from, state.n, state.k)), { status: 200 });
  };
}

describe('Yahoo helpers', () => {
  test('parseChart keeps the bars.mjs body shape and drops null rows', () => {
    const j = chartJson(0, 3);
    j.chart.result[0].indicators.quote[0].close[1] = null;
    const b = parseChart(j, 'SPY');
    expect(b.t).toEqual([T0 * 1000, (T0 + 2 * DAY) * 1000]);
    expect(b.name).toBe('SPDR S&P 500');
    expect(b.firstTradeDate).toBe(728317800000);
  });
  test('mergeTail appends, replaces the overlap, and refuses when history was re-adjusted', () => {
    const a = parseChart(chartJson(0, 10), 'SPY');
    const tail = parseChart(chartJson(7, 12), 'SPY');
    const m = mergeTail(a, tail);
    expect(m.t.length).toBe(12);
    expect(m.c[11]).toBe(111);
    expect(mergeTail(a, parseChart(chartJson(7, 12, 0.98), 'SPY'))).toBe(null); // new dividend: adjclose moved
  });
});

describe('data service (mock Yahoo, temp cache folder)', () => {
  test('Yahoo direct with UA Mozilla/5.0, disk cache, incremental tail, through the shared loadBars', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bbds-'));
    try {
      const state = { calls: [], n: 300, k: 1 };
      let now = (T0 + 310 * DAY) * 1000;
      const ds = await createDataService({ cacheDir: join(dir, 'cache'), configDir: join(dir, 'config'), fetch: upstream(state), now: () => now, install: false });
      expect(ds.tiingo).toBe(false);
      const bars = await ds.loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d' });
      expect(bars.t.length).toBe(300);
      expect(bars.c[299]).toBe(399);
      expect(state.calls).toHaveLength(1);
      expect(state.calls[0].ua).toBe(YAHOO_UA);
      expect(state.calls[0].url).toContain('period1=0&');
      expect(state.calls[0].url).not.toContain('range=');
      // fresh cache: no upstream call
      await ds.loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d' });
      expect(state.calls).toHaveLength(1);
      // later: 5 new bars -> only a tail request
      now += 3600e3; state.n = 305;
      const ds2 = await createDataService({ cacheDir: join(dir, 'cache'), configDir: join(dir, 'config'), fetch: upstream(state), now: () => now, install: false });
      const b2 = await ds2.loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d' });
      expect(b2.t.length).toBe(305);
      expect(state.calls).toHaveLength(2);
      expect(state.calls[1].url).not.toContain('period1=0&');
      // a dividend re-adjusts history -> tail refused -> full reload
      now += 3600e3; state.k = 0.99;
      const r = await ds2.yahooBars('SPY', '1d');
      expect(r.cache).toBe('full');
      expect(state.calls).toHaveLength(4);
      expect(state.calls[3].url).toContain('period1=0&');
      expect(await ds2.cacheBytes()).toBeGreaterThan(300 * 7 * 8);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('site-relative routes are local, others pass through; bad symbols refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bbds-'));
    try {
      const passed = [];
      const ds = await createDataService({ cacheDir: dir, configDir: dir, fetch: async (u) => { passed.push(String(u)); return new Response('{}'); }, install: false });
      expect((await ds.fetch('/api/bars?symbol=..%2F..&interval=1d')).status).toBe(400);
      expect((await ds.fetch('/api/nope')).status).toBe(404);
      await ds.fetch('https://data-api.binance.vision/api/v3/klines?x');
      expect(passed).toEqual(['https://data-api.binance.vision/api/v3/klines?x']);
      await expect(ds.loadBars({ source: 'csv', file: 'a' })).rejects.toThrow(/browser/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('bulk store folder', () => {
  test('readText serves files inside the store only; the loaders get it as deps.bulk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bb-bulk-'));
    try {
      expect(await openBulkDir(join(dir, 'bulk'))).toBeNull(); // not built yet
      await mkdir(join(dir, 'bulk', 'eq', 'k=sp_AAPL'), { recursive: true });
      await writeFile(join(dir, 'bulk', 'manifest.json'), '{"version":1}');
      await writeFile(join(dir, 'bulk', 'eq', 'k=sp_AAPL', 'p0.csv'), 'd,o,h,l,c,v,a\n1,1,1,1,1,1,1\n');
      await writeFile(join(dir, 'secret.txt'), 'no');
      const b = await openBulkDir(join(dir, 'bulk'));
      expect(await b.readText('eq/k=sp_AAPL/p0.csv')).toMatch(/^d,o/);
      for (const bad of ['../secret.txt', 'eq/../../secret.txt', '', 'eq//p0.csv', 'C:\\x', 'eq\\..\\x']) await expect(b.readText(bad)).rejects.toThrow(/bad bulk path/);
      const svc = await createDataService({ cacheDir: dir, configDir: join(dir, 'config'), install: false, fetch: async () => { throw new Error('offline'); } });
      expect(svc.bulk).toBe(true);
      expect(typeof svc.deps().bulk.readText).toBe('function');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('minute, forex and VX store folders (CONTRACT 18)', () => {
  test('*.gz files are decompressed (also multi-member gzip), paths stay inside, the loaders get deps.minute / forexM1 / vx', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bb-minute-'));
    try {
      expect(await openStoreDir(join(dir, 'minute'), 'minute')).toBeNull();
      const k = join(dir, 'minute', 'y=2024', 'k=AAPL');
      await mkdir(k, { recursive: true });
      await writeFile(join(dir, 'minute', 'manifest.json'), '\uFEFF{\r\n    "version":  1,\r\n    "bytes":  123\r\n}\r\n'); // as PowerShell writes it
      await writeFile(join(k, 'p0.csv.gz'), Buffer.concat([gzipSync('m,o,h,l,c,v\n'), gzipSync('1,2,3,1,2,10\n')]));
      const st = await openStoreDir(join(dir, 'minute'), 'minute');
      expect(await st.readText('y=2024/k=AAPL/p0.csv.gz')).toBe('m,o,h,l,c,v\n1,2,3,1,2,10\n');
      expect(await st.readText('manifest.json')).toMatch(/version/);
      for (const bad of ['../x', 'y=2024/../../x', 'C:\\x', '']) await expect(st.readText(bad)).rejects.toThrow(/bad minute path/);
      await mkdir(join(dir, 'vx'), { recursive: true });
      await writeFile(join(dir, 'vx', 'manifest.json'), '{}');
      const svc = await createDataService({ cacheDir: dir, configDir: join(dir, 'config'), install: false, fetch: async () => { throw new Error('offline'); } });
      expect([svc.minute, svc.forexM1, svc.vx]).toEqual([true, false, true]);
      const deps = svc.deps();
      expect(typeof deps.minute.readText).toBe('function');
      expect(deps.forexM1).toBeUndefined();
      // the big stores are measured from their manifests, never walked every minute
      expect(await svc.cacheBytes()).toBe(123 + 2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
