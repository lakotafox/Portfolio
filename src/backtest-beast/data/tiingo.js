// Tiingo end-of-day prices, INCLUDING delisted tickers (CONTRACT 15). Server-side only: used by BB when the owner has put a
// Tiingo key on BB. The browser must never call this (the key would leak, and Tiingo sends no CORS headers for it anyway).
// The key travels in the Authorization header, never in the URL, so it cannot end up in logs or error messages.
import { buildBars, defaultSleep, sliceRange } from './util.js';

export const TIINGO_DAILY = 'https://api.tiingo.com/tiingo/daily';

const isBrowser = () => typeof globalThis.window !== 'undefined' && typeof globalThis.window.document !== 'undefined';
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * @param {{symbol:string, from?:number|null, to?:number|null, key:string, adjusted?:boolean}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, sleep?:Function}} [deps]
 */
export async function loadTiingo(q, onProgress = () => {}, deps = {}) {
  if (isBrowser() && !deps.allowBrowser) throw new Error('Tiingo is server-side only: it must run on BB, never in the browser');
  if (!q.key || typeof q.key !== 'string') throw new Error('Tiingo needs an API key (configured on BB)');
  const f = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const adjusted = q.adjusted !== false;
  const symbol = q.symbol.toUpperCase();
  const ticker = symbol.replace(/\./g, '-').toLowerCase(); // Tiingo spells BRK.B as brk-b
  const params = new URLSearchParams({ format: 'json', resampleFreq: 'daily', startDate: q.from != null ? ymd(q.from) : '1962-01-01' });
  if (q.to != null) params.set('endDate', ymd(q.to));
  const url = `${TIINGO_DAILY}/${encodeURIComponent(ticker)}/prices?${params}`;
  onProgress(0, `Tiingo ${symbol}: requesting`);
  let body;
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await f(url, { headers: { Authorization: `Token ${q.key}`, 'Content-Type': 'application/json' } }); }
    catch (e) { throw new Error(`Tiingo unreachable: ${e.message}`); }
    if (res.status === 429 && attempt < 2) { await sleep(5000 * (attempt + 1)); continue; }
    if (res.status === 404) throw new Error(`Tiingo: no data for ${symbol}`);
    if (res.status === 401 || res.status === 403) throw new Error('Tiingo: the API key was rejected');
    if (res.status === 429) throw new Error('Tiingo: rate limit reached (free keys allow about 50 symbols per hour)');
    if (!res.ok) throw new Error(`Tiingo HTTP ${res.status}`);
    body = await res.json();
    break;
  }
  if (!Array.isArray(body)) throw new Error(`Tiingo: ${body?.detail ?? 'unexpected response'}`);
  const n = body.length;
  const t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n), v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const r = body[i];
    t[i] = Date.parse(r.date);
    o[i] = adjusted ? r.adjOpen : r.open; h[i] = adjusted ? r.adjHigh : r.high; l[i] = adjusted ? r.adjLow : r.low; c[i] = adjusted ? r.adjClose : r.close;
    v[i] = adjusted ? (r.adjVolume ?? r.volume) : r.volume;
  }
  const meta = { symbol, name: symbol, source: 'tiingo', interval: '1d', adjusted, assetClass: 'equity', currency: 'USD', tz: 'America/New_York' };
  const { bars, dropped } = buildBars({ t, o, h, l, c, v }, meta);
  if (!bars.t.length) throw new Error(`Tiingo returned no usable bars for ${symbol}`);
  bars.warnings = dropped ? [`${dropped} unusable bar(s) dropped.`] : [];
  onProgress(1, `Tiingo ${symbol}: ${bars.t.length.toLocaleString()} bars`);
  return sliceRange(bars, q.from ?? null, q.to ?? null);
}
