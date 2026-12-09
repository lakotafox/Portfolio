// Market data on BB (CONTRACT.md section 16): the SAME loaders the website uses (src/backtest-beast/data), run in
// the server's main thread with network access and a disk cache.
//
// How the browser code is adapted without changing it:
// - globalThis.indexedDB = a disk-backed stand-in (disk-idb.js) under <cache>/idb, so data/cache.js (and every loader
//   built on it: Binance and Coinbase incremental tails, Binance perp zips, futures, S&P 500 membership) persists to disk.
// - globalThis.fetch is wrapped: the site-relative proxy URLs the browser code calls (/api/bars, /api/search) are
//   answered here. /api/bars talks to Yahoo DIRECTLY (User-Agent "Mozilla/5.0", never range=max), with its own disk
//   cache (<cache>/yahoo) and incremental tails: only the last bars are re-fetched, and the whole history is refreshed
//   when the overlap shows a new split or dividend (Yahoo rewrites adjusted history then). Intraday history older than
//   Yahoo's window is kept, so BB accumulates it over time. /api/search goes through netlify/functions/bars.mjs itself.
// - Tiingo: <config>/tiingo.key, when present, is handed to the loaders as deps.tiingoKey (and globalThis.BB_TIINGO_KEY).
// - Bulk store: <cache>/bulk (built by bulk/convert.ps1), when present, is handed to the loaders as deps.bulk
//   (sources 'bulk' and 'futures-carver', S&P 500 point-in-time panels, bulk tickers in searchSymbols).
// - Minute stores (CONTRACT 18): <cache>/minute (US stocks 1-minute, bulk/convert-minute.ps1) -> deps.minute,
//   <cache>/forex-m1 (HistData, bulk/convert-forex.ps1) -> deps.forexM1, <cache>/vx (Cboe VIX futures,
//   bulk/convert-vx.ps1) -> deps.vx. Their *.gz files are decompressed here, so the loaders always get text.

import { join } from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { createDiskIndexedDB, createFileStore } from './disk-idb.js';

export const YAHOO_UA = 'Mozilla/5.0';
const CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const MAX_BARS = 1_000_000;
const DAY = 86400;
/** contract interval -> Yahoo interval (same table as netlify/functions/bars.mjs) */
export const YAHOO_INTERVALS = {
  '1m': '1m', '2m': '2m', '5m': '5m', '15m': '15m', '30m': '30m', '60m': '60m', '90m': '90m', '1h': '60m',
  '1d': '1d', '5d': '5d', '1wk': '1wk', '1w': '1wk', '1mo': '1mo', '1M': '1mo',
};
/** Max look-back in seconds per Yahoo interval (inside the real limit). */
const LIMIT = { '1m': 6.9 * DAY, '2m': 59 * DAY, '5m': 59 * DAY, '15m': 59 * DAY, '30m': 59 * DAY, '90m': 59 * DAY, '60m': 729 * DAY };
const STEP_S = { '1m': 60, '2m': 120, '5m': 300, '15m': 900, '30m': 1800, '60m': 3600, '90m': 5400, '1d': DAY, '5d': 5 * DAY, '1wk': 7 * DAY, '1mo': 31 * DAY };
const SYMBOL_RE = /^[A-Za-z0-9.^=\-]{1,24}$/;

const COLS = ['t', 'o', 'h', 'l', 'c', 'v', 'adjc'];
/** columns as Float64Array on disk (raw bytes, fast for 1M-bar intraday series), plain arrays in memory */
const toDisk = (e) => ({ ...e, body: { ...e.body, ...Object.fromEntries(COLS.map((k) => [k, Float64Array.from(e.body[k])])) } });
const fromDisk = (e) => (e && e.body ? { ...e, body: { ...e.body, ...Object.fromEntries(COLS.map((k) => [k, Array.from(e.body[k] || [])])) } } : e);

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** Parse a Yahoo chart response into the bars.mjs body shape ({ symbol, name, currency, exchange, tz, type, t, o, h, l, c, v, adjc }). */
export function parseChart(data, symbol) {
  const r = data?.chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  if (!r || !q || !Array.isArray(r.timestamp)) return null;
  const adj = r.indicators.adjclose?.[0]?.adjclose;
  const out = { t: [], o: [], h: [], l: [], c: [], v: [], adjc: [] };
  for (let i = 0; i < r.timestamp.length; i++) {
    const o = num(q.open?.[i]), h = num(q.high?.[i]), l = num(q.low?.[i]), c = num(q.close?.[i]);
    if (o === null || h === null || l === null || c === null || !Number.isFinite(r.timestamp[i])) continue;
    out.t.push(r.timestamp[i] * 1000);
    out.o.push(o); out.h.push(h); out.l.push(l); out.c.push(c);
    out.v.push(num(q.volume?.[i]) ?? 0);
    out.adjc.push(num(adj?.[i]) ?? c);
  }
  const m = r.meta ?? {};
  return {
    symbol: m.symbol ?? symbol, name: m.longName ?? m.shortName ?? symbol, currency: m.currency ?? null,
    exchange: m.fullExchangeName ?? m.exchangeName ?? null, tz: m.exchangeTimezoneName ?? null, type: m.instrumentType ?? null,
    firstTradeDate: Number.isFinite(m.firstTradeDate) ? m.firstTradeDate * 1000 : null,
    ...out,
  };
}

/**
 * Merge a fresh tail into a cached body. Returns null when the overlap disagrees (new split / dividend: the caller
 * then reloads the whole history).
 */
export function mergeTail(cached, tail, tol = 1e-6) {
  if (!tail.t.length) return cached;
  const idx = new Map();
  for (let i = Math.max(0, cached.t.length - 5000); i < cached.t.length; i++) idx.set(cached.t[i], i);
  const close = (a, b) => Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b), 1e-12);
  let overlap = 0;
  // compare every overlapping bar except the last cached one (it may have been a still-forming bar)
  for (let j = 0; j < tail.t.length; j++) {
    const i = idx.get(tail.t[j]);
    if (i === undefined || i === cached.t.length - 1) continue;
    overlap++;
    if (!close(cached.c[i], tail.c[j]) || !close(cached.adjc[i], tail.adjc[j])) return null;
  }
  if (overlap === 0 && tail.t[0] > cached.t[cached.t.length - 1]) {
    // no common bar to compare with: only safe for series without adjustments (intraday: adjc == c)
    if (cached.adjc.some((x, i) => x !== cached.c[i])) return null;
  }
  const cut = cached.t.findIndex((x) => x >= tail.t[0]);
  const keep = cut < 0 ? cached.t.length : cut;
  const out = { ...cached, ...tail };
  for (const k of ['t', 'o', 'h', 'l', 'c', 'v', 'adjc']) out[k] = cached[k].slice(0, keep).concat(tail[k]);
  if (out.t.length > MAX_BARS) for (const k of ['t', 'o', 'h', 'l', 'c', 'v', 'adjc']) out[k] = out[k].slice(out[k].length - MAX_BARS);
  return out;
}

/**
 * @param {{ cacheDir:string, configDir:string, fetch?:Function, now?:()=>number, log?:(msg:string)=>void,
 *           yahooFreshMs?:{intraday:number, daily:number}, install?:boolean }} opts
 */
const gunzipAsync = promisify(gunzip);

/**
 * Read-only access to a store folder for the shared loaders (data/bulk-store.js, data/minute-store.js, data/cboe-vx.js).
 * Paths come from the stores' own indexes; anything that tries to leave the folder is refused. `*.gz` files are
 * decompressed (the minute stores keep one gzip CSV per symbol and year).
 * @returns {Promise<{dir:string, readText:(rel:string)=>Promise<string>}|null>} null when the store is not built
 */
export async function openStoreDir(dir, label = 'store') {
  try { await stat(join(dir, 'manifest.json')); } catch { return null; }
  return {
    dir,
    async readText(rel) {
      const parts = String(rel).split('/');
      if (!rel || parts.some((p) => !p || p === '.' || p === '..' || /[\\:]/.test(p))) throw new Error(`bad ${label} path ${rel}`);
      const path = join(dir, ...parts);
      if (!rel.endsWith('.gz')) return readFile(path, 'utf8');
      return (await gunzipAsync(await readFile(path))).toString('utf8');
    },
  };
}

/** The bulk store folder (CONTRACT 17). */
export const openBulkDir = (dir) => openStoreDir(dir, 'bulk');

export async function createDataService({ cacheDir, configDir, bulkDir = join(cacheDir, 'bulk'), minuteDir = join(cacheDir, 'minute'), forexDir = join(cacheDir, 'forex-m1'), vxDir = join(cacheDir, 'vx'), fetch: baseFetch = globalThis.fetch.bind(globalThis), now = () => Date.now(), log = () => {}, yahooFreshMs = { intraday: 5 * 60e3, daily: 30 * 60e3 }, install = true } = {}) {
  const idb = createDiskIndexedDB(join(cacheDir, 'idb'));
  const yahooStore = createFileStore(join(cacheDir, 'yahoo'));
  const inflight = new Map();

  let tiingoKey = null;
  try { tiingoKey = (await readFile(join(configDir, 'tiingo.key'), 'utf8')).trim() || null; } catch { /* no key: delisted names stay missing */ }

  async function chart(symbol, yi, period1) {
    const p2 = Math.floor(now() / 1000);
    const url = `${CHART}${encodeURIComponent(symbol)}?period1=${Math.floor(period1)}&period2=${p2}&interval=${yi}&events=div%2Csplits&includeAdjustedClose=true`;
    let res;
    try { res = await baseFetch(url, { headers: { 'User-Agent': YAHOO_UA, Accept: 'application/json' } }); }
    catch { return { status: 502, error: 'upstream unreachable' }; }
    let data = null;
    try { data = await res.json(); } catch { /* below */ }
    const chartErr = data?.chart?.error;
    if (!res.ok || chartErr) {
      if (res.status === 404 || chartErr?.code === 'Not Found') return { status: 404, error: chartErr?.description || 'symbol not found' };
      if (res.status === 429) return { status: 429, error: 'upstream rate limited, try again shortly' };
      return { status: 502, error: chartErr?.description || `upstream ${res.status}` };
    }
    const body = parseChart(data, symbol);
    if (!body) return { status: 404, error: 'no data for symbol' };
    return { status: 200, body };
  }

  /** Yahoo bars in the bars.mjs body shape, from the disk cache plus an incremental tail. */
  async function yahooBars(symbol, interval) {
    const yi = YAHOO_INTERVALS[interval ?? '1d'];
    if (!SYMBOL_RE.test(symbol)) return { status: 400, error: 'invalid symbol' };
    if (!yi) return { status: 400, error: 'invalid interval' };
    const key = `yahoo|${symbol}|${yi}`;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const t = now();
      const intraday = !!LIMIT[yi];
      let cached;
      try { cached = fromDisk(await yahooStore.get(key)); } catch { cached = undefined; }
      const fresh = intraday ? yahooFreshMs.intraday : yahooFreshMs.daily;
      if (cached && t - cached.savedAt < fresh) return { status: 200, body: cached.body, cache: 'hit' };
      const floor = LIMIT[yi] ? t / 1000 - LIMIT[yi] : 0;
      let body = null, how = 'full';
      if (cached && cached.body.t.length) {
        const lastS = cached.body.t[cached.body.t.length - 1] / 1000;
        const back = Math.max(5 * STEP_S[yi], intraday ? 0 : 10 * DAY);
        const r = await chart(symbol, yi, Math.max(floor, lastS - back));
        if (r.status === 200) { body = mergeTail(cached.body, r.body); how = body ? 'tail' : 'full'; }
        else if (r.status !== 404) return { status: 200, body: cached.body, cache: 'stale', warning: r.error };
      }
      if (!body) {
        const r = await chart(symbol, yi, floor);
        if (r.status !== 200) return cached ? { status: 200, body: cached.body, cache: 'stale', warning: r.error } : r;
        body = r.body;
        // a full intraday reload must not throw away older bars Yahoo no longer serves
        if (cached && intraday) body = mergeTail(cached.body, body) || body;
      }
      if (!body.t.length) return { status: 404, error: 'no bars returned' };
      try { await yahooStore.put(key, toDisk({ body, savedAt: t })); } catch (e) { log(`yahoo cache write failed: ${e.message}`); }
      return { status: 200, body, cache: how };
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  let barsMjs = null;
  async function yahooSearch(q) {
    barsMjs ||= await import('../netlify/functions/bars.mjs');
    const r = await barsMjs.handler({ httpMethod: 'GET', path: '/api/search', queryStringParameters: { q } });
    return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
  }

  const jsonResponse = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

  /** fetch() for the shared loaders: site-relative proxy URLs are served here, everything else goes out. */
  async function bbFetch(input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (typeof url === 'string' && url.startsWith('/')) {
      const u = new URL(url, 'http://bb.local');
      if (u.pathname === '/api/bars') {
        const r = await yahooBars(u.searchParams.get('symbol') || '', u.searchParams.get('interval') || '1d');
        return r.status === 200 ? jsonResponse(200, r.body) : jsonResponse(r.status, { error: r.error });
      }
      if (u.pathname === '/api/search') return yahooSearch(u.searchParams.get('q') || '');
      return jsonResponse(404, { error: `no local route for ${u.pathname}` });
    }
    return baseFetch(input, init);
  }

  if (install) {
    if (!globalThis.indexedDB) globalThis.indexedDB = idb;
    globalThis.fetch = bbFetch;
    if (tiingoKey) globalThis.BB_TIINGO_KEY = tiingoKey;
  }

  const bulk = await openBulkDir(bulkDir);
  if (bulk) log(`bulk store: ${bulkDir}`);
  const [minute, forexM1, vx] = await Promise.all([openStoreDir(minuteDir, 'minute'), openStoreDir(forexDir, 'forex'), openStoreDir(vxDir, 'vx')]);
  for (const [name, st] of [['minute', minute], ['forex-m1', forexM1], ['vx', vx]]) if (st) log(`${name} store: ${st.dir}`);

  let dataMod = null, panelMod = null, storeBytes = null;
  const data = async () => (dataMod ||= await import('../src/backtest-beast/data/index.js'));
  const deps = () => ({ fetch: bbFetch, ...(tiingoKey ? { tiingoKey } : {}), ...(bulk ? { bulk } : {}), ...(minute ? { minute } : {}), ...(forexM1 ? { forexM1 } : {}), ...(vx ? { vx } : {}) });

  return {
    fetch: bbFetch,
    yahooBars,
    tiingo: !!tiingoKey,
    bulk: !!bulk,
    minute: !!minute,
    forexM1: !!forexM1,
    vx: !!vx,
    deps,
    async loadBars(q, onProgress = () => {}) {
      if (!q || typeof q !== 'object') throw new Error('loadBars needs a query');
      if (q.source === 'csv') throw new Error('CSV files are read in the browser');
      return (await data()).loadBars(q, onProgress, deps());
    },
    async loadPanel(universe, onProgress = () => {}) {
      if (!panelMod) {
        try { panelMod = await import('../src/backtest-beast/data/panel.js'); }
        catch (e) { throw new Error(`loadPanel is not available on this BB build (${e.message})`); }
      }
      return panelMod.loadPanel(universe, onProgress, deps());
    },
    async searchSymbols(q) {
      return (await data()).searchSymbols(q, deps());
    },
    /** bytes on disk under the cache folder (the big read-only stores are measured once, from their manifests) */
    async cacheBytes() {
      storeBytes ??= storeSizes([bulkDir, minuteDir, forexDir, vxDir]);
      return (await dirBytes(cacheDir, 0, new Set([bulkDir, minuteDir, forexDir, vxDir].map((d) => join(d))))) + (await storeBytes);
    },
  };
}

/**
 * Sizes of the read-only stores: `bytes` from a store's manifest.json when the converter wrote it (the minute store has
 * ~400,000 files: never walk it every minute), else one walk of the folder.
 */
export async function storeSizes(dirs) {
  let total = 0;
  for (const d of dirs) {
    let m = null;
    try {
      const t = (await readFile(join(d, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, '').trim();
      m = JSON.parse(t.startsWith('{') && t.includes('\n{') ? t.split('\n')[0] : t); // pretty JSON (PowerShell) or JSON lines (DuckDB)
    } catch { /* not built */ }
    if (!m) continue;
    total += Number.isFinite(m.bytes) ? m.bytes : await dirBytes(d);
  }
  return total;
}

/** Total size of the files under a directory (recursive; missing directory = 0; `skip` = folders left out). */
export async function dirBytes(dir, depth = 0, skip = null) {
  if (depth > 6) return 0;
  let total = 0, entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (skip && skip.has(p)) continue;
    if (e.isDirectory()) total += await dirBytes(p, depth + 1);
    else { try { total += (await stat(p)).size; } catch { /* raced with a rename */ } }
  }
  return total;
}
