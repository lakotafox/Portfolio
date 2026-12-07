// Binance spot klines via data-api.binance.vision (CORS *, works from the US).
// NEVER use api.binance.com here: it is geo-blocked for US visitors.
import { cacheGet, cachePut, cacheKey } from './cache.js';
import { buildBars, capBars, defaultSleep, INTERVAL_MS, MAX_BARS, mergeBars, sliceRange } from './util.js';

export const HOST = 'https://data-api.binance.vision';
export const INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'];
const PAGE = 1000;
const PAGE_DELAY_MS = 120;         // courtesy gap between pages
const SOFT_WEIGHT = 3000;          // x-mbx-used-weight-1m (limit 6000/min): slow down above this
const HARD_WEIGHT = 5000;          // ... and wait out the minute above this
const SYMBOLS_TTL = 24 * 3600 * 1000;

/** Exclusive end of the bar that opens at t (calendar-exact for months). */
function barEnd(t, interval) {
  if (interval !== '1M') return t + INTERVAL_MS[interval];
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

async function getJson(url, deps, tries = 4) {
  const f = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    const res = await f(url);
    if (res.status === 429 || res.status === 418) {
      if (attempt >= tries) throw new Error(`Binance rate limit (HTTP ${res.status}); try again in a minute`);
      const ra = Number(res.headers?.get?.('retry-after'));
      await sleep((Number.isFinite(ra) && ra > 0 ? ra : 5 * (attempt + 1)) * 1000);
      continue;
    }
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json())?.msg ?? ''; } catch { /* ignore */ }
      throw new Error(`Binance ${res.status}${msg ? ': ' + msg : ''}`);
    }
    return { json: await res.json(), weight: Number(res.headers?.get?.('x-mbx-used-weight-1m')) || 0 };
  }
}

/**
 * Load Binance klines. Fetches only what the cache lacks (the tail).
 * @param {{symbol:string, interval:string, from?:number|null, to?:number|null}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, sleep?:Function, now?:()=>number}} [deps] injection points for tests
 */
export async function loadBinance(q, onProgress = () => {}, deps = {}) {
  const { interval } = q;
  const symbol = q.symbol.toUpperCase();
  if (!INTERVALS.includes(interval)) throw new Error(`Binance does not offer interval ${interval}`);
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ? deps.now() : Date.now();
  const imsNominal = INTERVAL_MS[interval];
  const warnings = [];
  const key = cacheKey('binance', symbol, interval);
  const end = q.to ?? now;

  // Cached series usable? (it must start no later than what is asked for)
  let cached = await cacheGet(key);
  if (cached) {
    const ok = cached.capped ? q.from == null : cached.coverFrom <= (q.from ?? 0);
    if (!ok) cached = undefined;
  }

  // Cap: without an explicit start, never fetch more than MAX_BARS worth of history.
  let startReq = q.from ?? 0;
  let cappedStart = false;
  if (q.from == null && !cached) {
    const floor = now - MAX_BARS * imsNominal;
    if (floor > 0) { startReq = floor; cappedStart = true; }
  }
  const fetchFrom = cached ? cached.t[cached.t.length - 1] : startReq; // re-fetch the last cached bar so it is replaced
  const fresh = { t: [], o: [], h: [], l: [], c: [], v: [] };
  let cursor = fetchFrom, firstT = null, pages = 0;
  const wantTo = Math.max(end, cursor);

  if (!cached || cursor < Math.min(end, now)) {
    for (;;) {
      onProgress(firstT == null ? 0 : Math.min(0.99, (cursor - firstT) / Math.max(1, wantTo - firstT)), `Binance ${symbol} ${interval}: ${fresh.t.length.toLocaleString()} bars`);
      const url = `${HOST}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&startTime=${Math.floor(cursor)}&endTime=${Math.floor(wantTo)}&limit=${PAGE}`;
      const { json, weight } = await getJson(url, deps);
      pages++;
      if (!Array.isArray(json)) throw new Error('Binance: unexpected response');
      for (const k of json) {
        fresh.t.push(k[0]); fresh.o.push(+k[1]); fresh.h.push(+k[2]); fresh.l.push(+k[3]); fresh.c.push(+k[4]); fresh.v.push(+k[5]);
      }
      if (json.length) { if (firstT == null) firstT = json[0][0]; cursor = json[json.length - 1][0] + 1; }
      if (json.length < PAGE || cursor > wantTo) break;
      // pace: small gap always, longer when the weight meter climbs
      if (weight >= HARD_WEIGHT) await sleep(30_000);
      else if (weight >= SOFT_WEIGHT) await sleep(2_000);
      else await sleep(PAGE_DELAY_MS);
    }
  }

  // Drop the still-forming last bar so the series only holds closed bars.
  while (fresh.t.length && barEnd(fresh.t[fresh.t.length - 1], interval) > now) for (const k of Object.keys(fresh)) fresh[k].pop();

  const meta = { symbol, name: `${symbol}`, source: 'binance', interval, adjusted: false, assetClass: 'crypto', currency: undefined, tz: 'UTC' };
  let bars = buildBars(fresh, meta).bars;
  if (cached) {
    const old = { ...meta, t: cached.t, o: cached.o, h: cached.h, l: cached.l, c: cached.c, v: cached.v };
    bars = fresh.t.length ? mergeBars(old, bars) : old;
  }
  if (bars.t.length === 0) throw new Error(`Binance returned no data for ${symbol} ${interval}`);

  if (bars.t.length > MAX_BARS) {
    bars = capBars(bars, MAX_BARS);
    cappedStart = true;
  }
  if (cappedStart) warnings.push(`History capped at ${MAX_BARS.toLocaleString()} bars; only the newest ${bars.t.length.toLocaleString()} bars are kept (from ${new Date(bars.t[0]).toISOString().slice(0, 10)}). Use a coarser interval or set a start date for older data.`);

  await cachePut(key, {
    t: bars.t, o: bars.o, h: bars.h, l: bars.l, c: bars.c, v: bars.v,
    coverFrom: cached ? cached.coverFrom : startReq, capped: cappedStart || !!cached?.capped, savedAt: now,
  });
  onProgress(1, `Binance ${symbol} ${interval}: ${bars.t.length.toLocaleString()} bars (${pages} request${pages === 1 ? '' : 's'})`);
  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  out.warnings = warnings;
  return out;
}

/** Spot symbols that are trading, from exchangeInfo (cached 24 h). */
export async function listBinanceSymbols(deps = {}) {
  const key = 'binance|__symbols__|';
  const now = deps.now ? deps.now() : Date.now();
  const hit = await cacheGet(key);
  if (hit && now - hit.savedAt < SYMBOLS_TTL) return hit.list;
  const { json } = await getJson(`${HOST}/api/v3/exchangeInfo`, deps);
  const list = (json.symbols ?? [])
    .filter((s) => s.status === 'TRADING')
    .map((s) => ({ symbol: s.symbol, name: `${s.baseAsset}/${s.quoteAsset}`, exchange: 'Binance', type: 'crypto', source: 'binance' }));
  await cachePut(key, { list, savedAt: now });
  return list;
}
