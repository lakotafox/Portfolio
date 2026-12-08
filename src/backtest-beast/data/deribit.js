// Deribit public funding history (CONTRACT 14): fallback / tail fill for perp funding. No key, CORS allowed.
// get_funding_rate_history returns HOURLY rows (interest_1h = the rate for that hour) and serves at most ~30 days
// per request, so we page in 30-day windows. BTC from 2019-05, ETH from 2021.
import { defaultSleep } from './util.js';

export const DERIBIT_HOST = 'https://www.deribit.com/api/v2/public/get_funding_rate_history';
const DAY = 86400000;
export const PAGE_MS = 30 * DAY;

/** Binance USD-M symbol -> Deribit perpetual instrument (only BTC and ETH exist there), or null. */
export function deribitInstrument(symbol) {
  const s = String(symbol).toUpperCase();
  if (/^(BTC|XBT)(USDT?|USDC|USD|-PERPETUAL)?$/.test(s)) return 'BTC-PERPETUAL';
  if (/^ETH(USDT?|USDC|USD|-PERPETUAL)?$/.test(s)) return 'ETH-PERPETUAL';
  return null;
}

/**
 * Funding events (hourly) between two times.
 * @param {{symbol?:string, instrument?:string, from:number, to:number}} q ms since epoch
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{fetch?:Function, sleep?:Function}} [deps]
 * @returns {Promise<{t:Float64Array, rate:Float64Array, instrument:string}>} rate = per event (per hour)
 */
export async function loadDeribitFunding(q, onProgress = () => {}, deps = {}) {
  const instrument = q.instrument ?? deribitInstrument(q.symbol);
  if (!instrument) throw new Error(`Deribit has no perpetual for ${q.symbol}`);
  const f = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const from = Math.floor(q.from), to = Math.floor(q.to);
  const t = [], rate = [];
  let cursor = from, page = 0;
  const pages = Math.max(1, Math.ceil((to - from) / PAGE_MS));
  while (cursor <= to) {
    const end = Math.min(to, cursor + PAGE_MS - 1);
    onProgress(Math.min(0.99, page / pages), `Deribit ${instrument} funding: page ${page + 1}/${pages}`);
    const url = `${DERIBIT_HOST}?instrument_name=${encodeURIComponent(instrument)}&start_timestamp=${cursor}&end_timestamp=${end}`;
    let body = null;
    for (let attempt = 0; ; attempt++) {
      const res = await f(url);
      if (res.status === 429 || res.status === 503) {
        if (attempt >= 3) throw new Error(`Deribit rate limit (HTTP ${res.status}); try again in a minute`);
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new Error(`Deribit HTTP ${res.status}`);
      body = await res.json();
      break;
    }
    if (body?.error) throw new Error(`Deribit: ${body.error.message ?? 'error'}`);
    const rows = body?.result;
    if (!Array.isArray(rows)) throw new Error('Deribit: unexpected response');
    for (const r of rows) {
      const ts = Number(r.timestamp), x = Number(r.interest_1h);
      if (Number.isFinite(ts) && Number.isFinite(x) && ts >= from && ts <= to) { t.push(ts); rate.push(x); }
    }
    cursor = end + 1;
    page++;
    if (cursor <= to) await sleep(deps.pageDelayMs ?? 100);
  }
  // sort + dedupe on time (pages can overlap on the edge)
  const order = t.map((_, i) => i).sort((a, b) => t[a] - t[b]);
  const T = [], R = [];
  for (const i of order) { if (T.length && T[T.length - 1] === t[i]) { R[R.length - 1] = rate[i]; continue; } T.push(t[i]); R.push(rate[i]); }
  onProgress(1, `Deribit ${instrument} funding: ${T.length.toLocaleString()} events`);
  return { t: Float64Array.from(T), rate: Float64Array.from(R), instrument };
}
