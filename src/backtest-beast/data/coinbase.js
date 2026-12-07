// Coinbase Exchange public candles (CORS *): second crypto source.
// 300 candles per request, rows come back newest first as [time(s), low, high, open, close, volume].
import { cacheGet, cachePut, cacheKey } from './cache.js';
import { buildBars, capBars, defaultSleep, MAX_BARS, mergeBars, sliceRange } from './util.js';

export const HOST = 'https://api.exchange.coinbase.com';
/** interval -> granularity in seconds (the only ones Coinbase offers) */
export const GRANULARITY = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '1d': 86400 };
export const INTERVALS = Object.keys(GRANULARITY);
const PER_REQUEST = 300;
const PAGE_DELAY_MS = 150;      // public limit is about 10 req/s; stay well under
const EMPTY_STOP = 2;           // consecutive empty windows before we conclude we passed the listing date
const SYMBOLS_TTL = 24 * 3600 * 1000;

async function getJson(url, deps, tries = 4) {
  const f = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    const res = await f(url);
    if (res.status === 429) {
      if (attempt >= tries) throw new Error('Coinbase rate limit (HTTP 429); try again shortly');
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json())?.message ?? ''; } catch { /* ignore */ }
      throw new Error(`Coinbase ${res.status}${msg ? ': ' + msg : ''}`);
    }
    return res.json();
  }
}

/**
 * Load Coinbase candles. Walks BACKWARD from the end in 300-candle windows until it
 * reaches `from`, the product's first candle (empty windows) or the 1,000,000-bar cap.
 * On reuse only the tail after the cached series is fetched.
 * @param {{symbol:string, interval:string, from?:number|null, to?:number|null}} q
 */
export async function loadCoinbase(q, onProgress = () => {}, deps = {}) {
  const { interval } = q;
  const symbol = q.symbol.toUpperCase();
  const gran = GRANULARITY[interval];
  if (!gran) throw new Error(`Coinbase does not offer interval ${interval} (use ${INTERVALS.join(', ')})`);
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ? deps.now() : Date.now();
  const gMs = gran * 1000;
  const span = (PER_REQUEST - 1) * gMs; // 299 candles per window: stays under the 300 cap with room for edge rounding
  const warnings = [];
  const key = cacheKey('coinbase', symbol, interval);
  const end = Math.min(q.to ?? now, now);

  let cached = await cacheGet(key);
  if (cached && !(cached.capped ? q.from == null : cached.coverFrom <= (q.from ?? 0))) cached = undefined;

  // Lower bound of the walk: explicit from, else just after the cache's last bar, else "as far as there is data".
  const floor = q.from ?? 0;
  const stopAt = cached ? cached.t[cached.t.length - 1] : floor;
  const rows = { t: [], o: [], h: [], l: [], c: [], v: [] };
  let wEnd = end, empty = 0, pages = 0, capHit = false;
  const total = Math.max(1, end - (stopAt || end - 365 * 86400000 * 5)); // rough, only drives the progress bar
  while (wEnd > stopAt) {
    const wStart = Math.max(stopAt, wEnd - span);
    const url = `${HOST}/products/${encodeURIComponent(symbol)}/candles?granularity=${gran}&start=${new Date(wStart).toISOString()}&end=${new Date(wEnd).toISOString()}`;
    const data = await getJson(url, deps);
    pages++;
    if (!Array.isArray(data)) throw new Error('Coinbase: unexpected response');
    for (const r of data) {
      rows.t.push(r[0] * 1000); rows.l.push(r[1]); rows.h.push(r[2]); rows.o.push(r[3]); rows.c.push(r[4]); rows.v.push(r[5]);
    }
    empty = data.length ? 0 : empty + 1;
    onProgress(Math.min(0.99, (end - wStart) / total), `Coinbase ${symbol} ${interval}: ${rows.t.length.toLocaleString()} candles`);
    if (empty >= EMPTY_STOP) break;   // before the listing date
    if (rows.t.length > MAX_BARS) { capHit = true; break; }
    if (wStart <= stopAt) break;
    wEnd = wStart - gMs;                          // windows must not overlap by a whole candle
    await sleep(PAGE_DELAY_MS);
  }

  // Drop the still-forming candle.
  for (let i = rows.t.length - 1; i >= 0; i--) {
    if (rows.t[i] + gMs > now) for (const k of Object.keys(rows)) rows[k].splice(i, 1);
  }

  const meta = { symbol, name: symbol, source: 'coinbase', interval, adjusted: false, assetClass: 'crypto', tz: 'UTC' };
  let bars = buildBars(rows, meta).bars;
  if (cached) bars = mergeBars({ ...meta, t: cached.t, o: cached.o, h: cached.h, l: cached.l, c: cached.c, v: cached.v }, bars);
  if (bars.t.length === 0) throw new Error(`Coinbase returned no data for ${symbol} ${interval}`);

  let capped = capHit || !!cached?.capped;
  if (bars.t.length > MAX_BARS) { bars = capBars(bars, MAX_BARS); capped = true; }
  if (capped) warnings.push(`History capped at ${MAX_BARS.toLocaleString()} bars; only the newest ${bars.t.length.toLocaleString()} bars are kept. Use a coarser interval or set a start date for older data.`);

  await cachePut(key, { t: bars.t, o: bars.o, h: bars.h, l: bars.l, c: bars.c, v: bars.v, coverFrom: cached ? cached.coverFrom : floor, capped, savedAt: now });
  onProgress(1, `Coinbase ${symbol} ${interval}: ${bars.t.length.toLocaleString()} candles (${pages} request${pages === 1 ? '' : 's'})`);
  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  out.warnings = warnings;
  return out;
}

/** Online products quoted in USD/USDT/USDC (cached 24 h). */
export async function listCoinbaseProducts(deps = {}) {
  const key = 'coinbase|__symbols__|';
  const now = deps.now ? deps.now() : Date.now();
  const hit = await cacheGet(key);
  if (hit && now - hit.savedAt < SYMBOLS_TTL) return hit.list;
  const data = await getJson(`${HOST}/products`, deps);
  const list = data
    .filter((p) => p.status === 'online' && !p.trading_disabled && ['USD', 'USDT', 'USDC'].includes(p.quote_currency))
    .map((p) => ({ symbol: p.id, name: `${p.base_currency}/${p.quote_currency}`, exchange: 'Coinbase', type: 'crypto', source: 'coinbase' }));
  await cachePut(key, { list, savedAt: now });
  return list;
}
