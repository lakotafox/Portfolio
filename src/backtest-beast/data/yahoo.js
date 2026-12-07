// Yahoo Finance through OUR proxy (netlify/functions/bars.mjs): stocks, ETFs, indices (^GSPC),
// fx (EURUSD=X), futures (GC=F) and BTC-USD. The browser never talks to Yahoo directly (no CORS).
import { buildBars, sliceRange } from './util.js';

export const PROXY_BARS = '/api/bars';
export const PROXY_SEARCH = '/api/search';
/** Our interval names Yahoo can serve (the proxy maps them to Yahoo's). 4h does not exist at Yahoo. */
export const INTERVALS = ['1m', '2m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'];

const CLASS_BY_TYPE = {
  EQUITY: 'equity', ETF: 'etf', INDEX: 'index', CURRENCY: 'fx', FUTURE: 'future', CRYPTOCURRENCY: 'crypto',
  MUTUALFUND: 'other', OPTION: 'other',
};
const INTERVAL_MS = { '1m': 60e3, '2m': 120e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '1d': 86400e3, '1w': 7 * 86400e3 };
/** Exclusive end of the bar that opens at t (calendar-exact for months). */
function barEnd(t, interval) {
  if (interval !== '1M') return t + INTERVAL_MS[interval];
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
const assetClassOf = (type) => CLASS_BY_TYPE[String(type ?? '').toUpperCase()] ?? 'other';

/**
 * @param {{symbol:string, interval:string, from?:number|null, to?:number|null, adjusted?:boolean}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, now?:()=>number}} [deps]
 */
export async function loadYahoo(q, onProgress = () => {}, deps = {}) {
  const { symbol, interval } = q;
  const adjusted = q.adjusted !== false;
  if (!INTERVALS.includes(interval)) throw new Error(`Yahoo does not offer interval ${interval}`);
  const f = deps.fetch ?? globalThis.fetch;
  onProgress(0, `Yahoo ${symbol} ${interval}: requesting`);
  const res = await f(`${PROXY_BARS}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`);
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(body?.error ? `Yahoo: ${body.error}` : `Yahoo proxy error ${res.status}`);
  if (!body || !Array.isArray(body.t)) throw new Error('Yahoo: unexpected response');
  onProgress(0.7, `Yahoo ${symbol} ${interval}: ${body.t.length.toLocaleString()} bars`);

  const warnings = [];
  const o = body.o.slice(), h = body.h.slice(), l = body.l.slice(), c = body.c.slice();
  let applied = false;
  if (adjusted && Array.isArray(body.adjc)) {
    // Scale the whole candle by adjclose/close so split and dividend gaps vanish (the volume stays raw).
    for (let i = 0; i < c.length; i++) {
      const k = body.adjc[i] / body.c[i];
      if (Number.isFinite(k) && k > 0) { o[i] *= k; h[i] *= k; l[i] *= k; c[i] = body.adjc[i]; if (k !== 1) applied = true; }
    }
  }
  const meta = {
    symbol: body.symbol ?? symbol, name: body.name, source: 'yahoo', interval, adjusted: adjusted && applied,
    assetClass: assetClassOf(body.type), currency: body.currency ?? undefined, tz: body.tz ?? undefined,
  };
  const { bars, dropped } = buildBars({ t: body.t, o, h, l, c, v: body.v }, meta);
  if (dropped) warnings.push(`${dropped} unusable bar(s) dropped.`);
  // Drop the still-forming last bar (open time + interval > now) so the series only holds closed bars.
  const now = deps.now ? deps.now() : Date.now();
  let keep = bars.t.length;
  while (keep > 0 && barEnd(bars.t[keep - 1], interval) > now) keep--;
  if (keep < bars.t.length) for (const k of ['t', 'o', 'h', 'l', 'c', 'v']) bars[k] = bars[k].slice(0, keep);
  if (bars.t.length === 0) throw new Error(`Yahoo returned no bars for ${symbol}`);
  if (interval === '1m') warnings.push('Yahoo serves only the last 7 days of 1-minute bars.');
  else if (['2m', '5m', '15m', '30m'].includes(interval)) warnings.push('Yahoo serves only the last 60 days of intraday bars.');
  else if (interval === '1h') warnings.push('Yahoo serves only the last 730 days of hourly bars.');
  onProgress(1, `Yahoo ${symbol} ${interval}: ${bars.t.length.toLocaleString()} bars`);
  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  out.warnings = warnings;
  return out;
}

/** @returns {Promise<{symbol:string,name:string,exchange:string,type:string,source:'yahoo'}[]>} */
export async function searchYahoo(q, deps = {}) {
  const f = deps.fetch ?? globalThis.fetch;
  const res = await f(`${PROXY_SEARCH}?q=${encodeURIComponent(q)}`);
  if (!res.ok) throw new Error(`Yahoo search error ${res.status}`);
  const body = await res.json();
  return (body.results ?? []).map((r) => ({ symbol: r.symbol, name: r.name, exchange: r.exchange, type: r.type, source: 'yahoo' }));
}
