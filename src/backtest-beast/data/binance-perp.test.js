// Binance USD-M perp loader against a mock archive: real zips (built with CompressionStream), checksums, S3 listing, Deribit tail.
import { beforeEach, describe, expect, test } from 'bun:test';
import { cacheClear } from './cache.js';
import { discoverFiles, fileUrl, listPerpMonths, loadBinancePerp, parseFundingCsv, parseKlinesCsv, LISTING } from './binance-perp.js';
import { loadBars } from './index.js';
import { sha256Hex } from './zip.js';
import { makeZip } from './zip-fixture.js';

const DAY = 86400000;
const NOW = Date.UTC(2024, 2, 6, 12); // 2024-03-06 12:00 UTC -> newest daily file is 2024-03-05
const noSleep = { sleep: async () => {}, now: () => NOW };
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const bytesResp = (u8) => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength), text: async () => new TextDecoder().decode(u8), json: async () => JSON.parse(new TextDecoder().decode(u8)) });
const nf = (status = 404) => ({ ok: false, status, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0), text: async () => '<Error/>', json: async () => ({}) });

const klineRow = (t, i) => `${t},${100 + i},${101 + i},${99 + i},${100.5 + i},10,${t + DAY - 1},1,1,1,1,0`;
const klineCsv = (days, header = true) => (header ? 'open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore\n' : '') + days.map((t) => klineRow(t, Math.round((t - Date.UTC(2024, 0, 1)) / DAY))).join('\n') + '\n';
const fundCsv = (days) => 'calc_time,funding_interval_hours,last_funding_rate\n' + days.flatMap((t) => [0, 8, 16].map((h, k) => `${t + h * 3600e3},8,${(0.0001 * (k + 1)).toFixed(8)}`)).join('\n') + '\n';
const range = (from, to) => { const o = []; for (let t = from; t <= to; t += DAY) o.push(t); return o; };

/** Archive with monthly files 2024-01, 2024-02 and daily files 2024-03-01..05 (klines); funding monthly only. */
async function archive({ listing = true, badChecksum = null, noChecksum = false } = {}) {
  const files = new Map(); // url -> Uint8Array
  const add = async (url, csv, name) => {
    const z = await makeZip({ [name]: csv });
    files.set(url, z);
    if (!noChecksum) files.set(`${url}.CHECKSUM`, new TextEncoder().encode(`${url === badChecksum ? 'f'.repeat(64) : await sha256Hex(z)}  ${url.slice(url.lastIndexOf('/') + 1)}\n`));
  };
  const jan = range(Date.UTC(2024, 0, 1), Date.UTC(2024, 0, 31)), feb = range(Date.UTC(2024, 1, 1), Date.UTC(2024, 1, 29));
  await add(fileUrl('monthly', 'klines', 'BTCUSDT', '1d', '2024-01'), klineCsv(jan), 'BTCUSDT-1d-2024-01.csv');
  await add(fileUrl('monthly', 'klines', 'BTCUSDT', '1d', '2024-02'), klineCsv(feb, false), 'BTCUSDT-1d-2024-02.csv'); // older files have no header
  for (const t of range(Date.UTC(2024, 2, 1), Date.UTC(2024, 2, 5))) await add(fileUrl('daily', 'klines', 'BTCUSDT', '1d', ymd(t)), klineCsv([t]), `BTCUSDT-1d-${ymd(t)}.csv`);
  await add(fileUrl('monthly', 'fundingRate', 'BTCUSDT', '1d', '2024-01'), fundCsv(jan), 'BTCUSDT-fundingRate-2024-01.csv');
  await add(fileUrl('monthly', 'fundingRate', 'BTCUSDT', '1d', '2024-02'), fundCsv(feb), 'BTCUSDT-fundingRate-2024-02.csv');
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (url.startsWith(LISTING)) {
      if (!listing) return nf(403);
      const prefix = u.searchParams.get('prefix'), marker = u.searchParams.get('marker') ?? '';
      const keys = [...files.keys()].map((k) => k.slice('https://data.binance.vision/'.length)).filter((k) => k.startsWith(prefix) && k > marker).sort();
      const page = keys.slice(0, 1000);
      return bytesResp(new TextEncoder().encode(`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${keys.length > 1000}</IsTruncated>${page.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`));
    }
    if (u.host === 'www.deribit.com') {
      const a = +u.searchParams.get('start_timestamp'), b = +u.searchParams.get('end_timestamp');
      const rows = [];
      for (let t = Math.ceil(a / 3600e3) * 3600e3; t <= b && t <= NOW; t += 3600e3) rows.push({ timestamp: t, interest_1h: 0.00001, interest_8h: 0.00008 });
      return bytesResp(new TextEncoder().encode(JSON.stringify({ result: rows })));
    }
    const f = files.get(url);
    return f ? bytesResp(f) : nf(404);
  };
  return { fetch, calls, files };
}

beforeEach(() => cacheClear());

describe('parsers', () => {
  test('klines: header, no header, microsecond times', () => {
    const a = parseKlinesCsv('open_time,open,high,low,close,volume\n1704067200000,1,2,0.5,1.5,10\n');
    expect(a.t).toEqual([1704067200000]);
    expect(a.h).toEqual([2]);
    expect(parseKlinesCsv('1704067200000000,1,2,0.5,1.5,10\n').t).toEqual([1704067200000]);
    expect(parseKlinesCsv('').t).toEqual([]);
  });
  test('funding rows', () => {
    const f = parseFundingCsv('calc_time,funding_interval_hours,last_funding_rate\n1704067200000,8,0.00037409\n1704096000000,8,-0.0001\n');
    expect(f.t).toEqual([1704067200000, 1704096000000]);
    expect(f.rate).toEqual([0.00037409, -0.0001]);
  });
});

describe('discovery', () => {
  test('listing mode finds months and the daily tail with few requests', async () => {
    const a = await archive();
    const r = await discoverFiles({ symbol: 'BTCUSDT', dataset: 'klines', interval: '1d' }, { fetch: a.fetch, ...noSleep });
    expect(r.via).toBe('listing');
    expect(r.months).toEqual(['2024-01', '2024-02']);
    expect(r.days).toEqual(['2024-03-01', '2024-03-02', '2024-03-03', '2024-03-04', '2024-03-05']);
    expect(a.calls.length).toBe(2);
  });
  test('probe mode (listing blocked) walks back from the newest month and stops at the first missing one', async () => {
    const a = await archive({ listing: false });
    const r = await discoverFiles({ symbol: 'BTCUSDT', dataset: 'klines', interval: '1d' }, { fetch: a.fetch, ...noSleep });
    expect(r.via).toBe('probe');
    expect(r.months).toEqual(['2024-01', '2024-02']);
    expect(r.days).toBeNull();
  });
  test('listPerpMonths reports funding months', async () => {
    const a = await archive();
    const r = await listPerpMonths('btcusdt', '1d', { fetch: a.fetch, ...noSleep });
    expect(r.fundingRate).toEqual(['2024-01', '2024-02']);
    expect(r.klines.length).toBe(2);
  });
});

describe('loadBinancePerp', () => {
  test('monthly + daily klines, verified, funding attached, Deribit fills the tail', async () => {
    const a = await archive();
    const prog = [];
    const bars = await loadBinancePerp({ symbol: 'btcusdt', interval: '1d' }, (f, t) => prog.push(f), { fetch: a.fetch, ...noSleep });
    // 31 + 29 + 5 days, first 2024-01-01, last 2024-03-05
    expect(bars.t.length).toBe(65);
    expect(bars.t[0]).toBe(Date.UTC(2024, 0, 1));
    expect(bars.t[64]).toBe(Date.UTC(2024, 2, 5));
    expect(bars.source).toBe('binance-perp');
    expect(bars.symbol).toBe('BTCUSDT');
    expect(bars.assetClass).toBe('crypto');
    expect(bars.o[0]).toBe(100);
    // funding: 60 days x 3 Binance events, then hourly Deribit rows after 2024-02-29 16:00
    const f = bars.funding;
    expect(f.t).toBeInstanceOf(Float64Array);
    expect(f.rate).toBeInstanceOf(Float64Array);
    expect(f.t.length).toBeGreaterThan(180);
    expect(f.t[0]).toBe(Date.UTC(2024, 0, 1));
    expect(f.rate[0]).toBeCloseTo(0.0001, 10);
    expect([...f.t]).toEqual([...f.t].sort((x, y) => x - y));
    expect(new Set(f.t).size).toBe(f.t.length);
    expect(bars.warnings.some((w) => /Deribit BTC-PERPETUAL/.test(w))).toBe(true);
    expect(prog.at(-1)).toBe(1);
    // no host other than the archive, the bucket listing and Deribit
    const hosts = new Set(a.calls.map((u) => new URL(u).host));
    expect([...hosts].sort()).toEqual(['data.binance.vision', 's3-ap-northeast-1.amazonaws.com', 'www.deribit.com']);
    // every zip was checked: a .CHECKSUM was fetched for each
    const zips = a.calls.filter((u) => u.endsWith('.zip'));
    for (const z of zips) expect(a.calls).toContain(`${z}.CHECKSUM`);
  });
  test('works without the listing (probe mode)', async () => {
    const a = await archive({ listing: false });
    const bars = await loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...noSleep });
    expect(bars.t.length).toBe(65);
    expect(bars.funding.t[0]).toBe(Date.UTC(2024, 0, 1));
  });
  test('from/to slice bars and funding', async () => {
    const a = await archive();
    const from = Date.UTC(2024, 1, 10), to = Date.UTC(2024, 1, 12);
    const bars = await loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d', from, to }, undefined, { fetch: a.fetch, ...noSleep });
    expect(bars.t.length).toBe(3);
    expect(bars.funding.t[0]).toBeGreaterThanOrEqual(from);
    expect(bars.funding.t.at(-1)).toBeLessThan(to + DAY);
    expect(bars.funding.t.length).toBe(9);
  });
  test('a checksum mismatch is an error', async () => {
    const bad = fileUrl('monthly', 'klines', 'BTCUSDT', '1d', '2024-02');
    const a = await archive({ badChecksum: bad });
    await expect(loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...noSleep })).rejects.toThrow(/Checksum mismatch/);
  });
  test('missing checksum files: loads, but warns that files were not verified', async () => {
    const a = await archive({ noChecksum: true });
    const bars = await loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...noSleep });
    expect(bars.t.length).toBe(65);
    expect(bars.warnings.some((w) => /not verified/.test(w))).toBe(true);
  });
  test('unknown symbol -> clear error', async () => {
    const a = await archive();
    await expect(loadBinancePerp({ symbol: 'NOPEUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...noSleep })).rejects.toThrow(/no 1d data for NOPEUSDT/);
  });
  test('second load fetches only the new tail (cache)', async () => {
    const a = await archive();
    await loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...noSleep });
    // a new daily file appears for 2024-03-06 and time moves on
    const t6 = Date.UTC(2024, 2, 6);
    const z = await makeZip({ x: klineCsv([t6]) });
    const url = fileUrl('daily', 'klines', 'BTCUSDT', '1d', '2024-03-06');
    a.files.set(url, z);
    a.files.set(`${url}.CHECKSUM`, new TextEncoder().encode(`${await sha256Hex(z)}  x.zip`));
    a.calls.length = 0;
    const later = { sleep: async () => {}, now: () => NOW + DAY };
    const bars = await loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...later });
    expect(bars.t.length).toBe(66);
    expect(bars.t.at(-1)).toBe(t6);
    const zipCalls = a.calls.filter((u) => /\.zip$/.test(u) && /klines/.test(u));
    expect(zipCalls).toEqual([url]);
    expect(bars.funding.t[0]).toBe(Date.UTC(2024, 0, 1)); // funding history survives the cache round trip
  });
  test('non-BTC/ETH symbol without a funding tail: warns instead of calling Deribit', async () => {
    const a = await archive();
    const fetch = (u) => a.fetch(u.replace(/SOLUSDT/g, 'BTCUSDT')); // the mock archive only holds BTCUSDT files
    const bars = await loadBinancePerp({ symbol: 'SOLUSDT', interval: '1d' }, undefined, { fetch, ...noSleep });
    expect(bars.warnings.some((w) => /not published yet/.test(w))).toBe(true);
    expect(a.calls.some((u) => u.includes('deribit'))).toBe(false);
  });
  test('rejects an interval the archive does not have', async () => {
    await expect(loadBinancePerp({ symbol: 'BTCUSDT', interval: '7m' })).rejects.toThrow(/interval/);
  });
  test('loadBars routes source binance-perp', async () => {
    const a = await archive();
    const bars = await loadBars({ source: 'binance-perp', symbol: 'BTCUSDT', interval: '1d' }, undefined, { fetch: a.fetch, ...noSleep });
    expect(bars.source).toBe('binance-perp');
    expect(bars.funding.t.length).toBeGreaterThan(0);
  });
});
