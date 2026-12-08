// Point-in-time S&P 500 membership (CONTRACT 15) from fja05680/sp500 (MIT; raw.githubusercontent.com, CORS *).
// The "Updated" CSV holds one row per change date with the full list of tickers in the index from that date on.
// We compact it to `{ symbols, spans }`: spans[SYM] = [[startMs, endMs], ...], end EXCLUSIVE, `null` = still a member.
import { cacheGet, cachePut } from './cache.js';

const RAW = 'https://raw.githubusercontent.com/fja05680/sp500/master/';
export const SP500_URL = `${RAW}S%26P%20500%20Historical%20Components%20%26%20Changes%20(Updated).csv`;
/** Small fallback file (ticker,start_date,end_date). */
export const SP500_SPANS_URL = `${RAW}sp500_ticker_start_end.csv`;
const CACHE_KEY = 'sp500|__members__|';
const TTL = 7 * 24 * 3600 * 1000; // BB refreshes weekly
const DAY = 86400000;

const dateMs = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s).trim()); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN; };

/**
 * Parse the "Historical Components & Changes" CSV (`date,"A,B,C"` rows) into compact spans.
 * @param {string} text
 * @returns {{symbols:string[], spans:Record<string,[number,number|null][]>, asOf:number, firstDate:number, snapshots:number}}
 */
export function parseComponents(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    const i = line.indexOf(',');
    if (i < 0) continue;
    const t = dateMs(line.slice(0, i));
    if (!Number.isFinite(t)) continue; // header
    const list = line.slice(i + 1).trim().replace(/^"/, '').replace(/"$/, '');
    rows.push([t, new Set(list.split(',').map((s) => s.trim()).filter(Boolean))]);
  }
  if (!rows.length) throw new Error('S&P 500 membership file has no rows');
  rows.sort((a, b) => a[0] - b[0]);
  const spans = {};
  const open = new Map(); // symbol -> start
  for (const [t, set] of rows) {
    for (const [sym, start] of open) {
      if (!set.has(sym)) { (spans[sym] ??= []).push([start, t]); open.delete(sym); }
    }
    for (const sym of set) if (!open.has(sym)) open.set(sym, t);
  }
  for (const [sym, start] of open) (spans[sym] ??= []).push([start, null]);
  for (const k of Object.keys(spans)) spans[k].sort((a, b) => a[0] - b[0]);
  return { symbols: Object.keys(spans).sort(), spans, asOf: rows[rows.length - 1][0], firstDate: rows[0][0], snapshots: rows.length };
}

/** Parse the small `ticker,start_date,end_date` file (empty end = still a member). */
export function parseTickerStartEnd(text) {
  const spans = {};
  let asOf = 0, firstDate = Infinity;
  for (const line of text.split('\n')) {
    const p = line.trim().split(',');
    if (p.length < 2) continue;
    const s = dateMs(p[1]);
    if (!Number.isFinite(s)) continue;
    const e = p[2] && p[2].trim() ? dateMs(p[2]) : null;
    (spans[p[0].trim()] ??= []).push([s, Number.isFinite(e) ? e : null]);
    asOf = Math.max(asOf, s, Number.isFinite(e) ? e : 0);
    firstDate = Math.min(firstDate, s);
  }
  for (const k of Object.keys(spans)) spans[k].sort((a, b) => a[0] - b[0]);
  if (!Object.keys(spans).length) throw new Error('S&P 500 span file has no rows');
  return { symbols: Object.keys(spans).sort(), spans, asOf, firstDate, snapshots: 0 };
}

/**
 * Compact S&P 500 membership, cached (IndexedDB, 7 days).
 * @param {{fetch?:Function, now?:()=>number, refresh?:boolean}} [deps]
 * @returns {Promise<{symbols:string[], spans:Record<string,[number,number|null][]>, asOf:number, firstDate:number, snapshots:number, source:string}>}
 */
export async function loadSp500(deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  if (!deps.refresh) {
    const hit = await cacheGet(CACHE_KEY);
    if (hit && now - hit.savedAt < TTL) return hit.data;
  }
  const f = deps.fetch ?? globalThis.fetch;
  let data = null, err = null;
  try {
    const res = await f(SP500_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = { ...parseComponents(await res.text()), source: 'fja05680 Historical Components & Changes (Updated)' };
  } catch (e) {
    err = e;
    try {
      const res = await f(SP500_SPANS_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = { ...parseTickerStartEnd(await res.text()), source: 'fja05680 sp500_ticker_start_end' };
    } catch (e2) {
      throw new Error(`Could not load S&P 500 membership (${err.message}; fallback: ${e2.message})`);
    }
  }
  await cachePut(CACHE_KEY, { data, savedAt: now });
  return data;
}

/** True when `t` lies in any span. */
export function inSpans(spans, t) {
  for (const [a, b] of spans) if (t >= a && (b == null || t < b)) return true;
  return false;
}

/** Symbols in the index at time t (ms). */
export function membersOn(sp500, t) {
  return sp500.symbols.filter((s) => inSpans(sp500.spans[s], t));
}

/** Symbols that were ever members between from and to (ms, either may be null). */
export function symbolsBetween(sp500, from = null, to = null) {
  return sp500.symbols.filter((s) => sp500.spans[s].some(([a, b]) => (to == null || a <= to) && (from == null || b == null || b > from)));
}

/** Ticker as Yahoo spells it: BRK.B -> BRK-B. */
export const yahooTicker = (sym) => sym.replace(/\./g, '-');

/**
 * Ticker-reuse guard: keep only the spans that can belong to the listing we got prices for. A span that ENDS before that listing
 * first traded belongs to an earlier company with the same ticker (the 2026 BBBY is not the bankrupt 2023 BBBY).
 * @param {[number, number|null][]} spans
 * @param {number|null} firstTradeMs first trade date of the current listing (use the first bar of the full history)
 * @param {number} [graceDays] tolerance for ticker changes and data starting a few days late
 * @returns {[number, number|null][]} may be empty = treat the member as missing
 */
export function guardTickerReuse(spans, firstTradeMs, graceDays = 10) {
  if (firstTradeMs == null || !Number.isFinite(firstTradeMs)) return spans;
  return spans.filter(([, end]) => end == null || end > firstTradeMs - graceDays * DAY);
}

/**
 * 0/1 mask of timeline points inside any span.
 * @param {[number, number|null][]} spans
 * @param {Float64Array} t sorted
 */
export function memberMask(spans, t) {
  const m = new Uint8Array(t.length);
  for (const [a, b] of spans) {
    // first index with t >= a
    let lo = 0, hi = t.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (t[mid] < a) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < t.length && (b == null || t[i] < b); i++) m[i] = 1;
  }
  return m;
}
