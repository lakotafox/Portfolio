// Source 'forex-m1' (CONTRACT 18, BB only): HistData.com 1-minute bars for 66 FX pairs, metals and index / commodity
// CFDs (EURUSD, XAUUSD, WTIUSD, SPXUSD ...), 2000 to 2026-11, from the forex store (data/minute-store.js, built by
// bb-engine/bulk/convert-forex.ps1).
// - HistData stamps bars in EST WITHOUT daylight saving (fixed UTC-5); the converter adds 5 hours, so times here are UTC.
// - Intervals 1m, 5m, 15m, 30m, 1h, 4h, 1d aggregated on BB, aligned to 17:00 New York (the FX day): 4h bars start
//   17:00, 21:00, 01:00 ... New York; a 1d bar runs 17:00 to 17:00 New York and its time is its open (the evening before).
// - Range, warm-up and the 1,000,000-bar cap as for the stock minute source.
import { openMinuteStore, resolveMinute, readBars, capWarning, gapsOf, isoDate, MIN_MS } from './minute-store.js';
import { buildBars, MAX_BARS } from './util.js';

export const FOREX_INTERVALS = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };

/** HistData's non-currency instruments (everything else is a currency pair or a metal quoted like one). */
export const HISTDATA_NAMES = {
  XAUUSD: 'Gold / US dollar', XAGUSD: 'Silver / US dollar', XAUAUD: 'Gold / Australian dollar', XAUCHF: 'Gold / Swiss franc',
  XAUEUR: 'Gold / euro', XAUGBP: 'Gold / British pound',
  WTIUSD: 'WTI crude oil (CFD, USD)', BCOUSD: 'Brent crude oil (CFD, USD)',
  SPXUSD: 'S&P 500 index (CFD, USD)', NSXUSD: 'Nasdaq 100 index (CFD, USD)', UDXUSD: 'US dollar index (CFD)',
  UKXGBP: 'FTSE 100 index (CFD, GBP)', GRXEUR: 'DAX 40 index (CFD, EUR)', FRXEUR: 'CAC 40 index (CFD, EUR)',
  ETXEUR: 'Euro Stoxx 50 index (CFD, EUR)', JPXJPY: 'Nikkei 225 index (CFD, JPY)', HKXHKD: 'Hang Seng index (CFD, HKD)',
  AUXAUD: 'ASX 200 index (CFD, AUD)',
};
const KIND = (k) => (/^X(AU|AG)/.test(k) ? 'metal' : HISTDATA_NAMES[k] ? (/^(WTI|BCO)/.test(k) ? 'commodity CFD' : 'index CFD') : 'fx');

/** 'EUR/USD', 'eurusd', 'EURUSD=X', 'EUR-USD' -> 'EURUSD'. */
export const forexKey = (s) => String(s ?? '').trim().toUpperCase().replace(/=X$/, '').replace(/[^A-Z0-9]/g, '');

/**
 * @param {{symbol:string, interval?:string, from?:number|null, to?:number|null, warmupBars?:number, maxBars?:number}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{forexM1:{readText:Function}}} deps
 */
export async function loadForexM1(q, onProgress = () => {}, deps = {}) {
  const interval = q.interval ?? '1m';
  const size = FOREX_INTERVALS[interval];
  if (!size) throw new Error(`Forex 1-minute: interval must be one of ${Object.keys(FOREX_INTERVALS).join(', ')} (got ${interval})`);
  const cap = Math.min(MAX_BARS, Number.isFinite(q.maxBars) && q.maxBars > 0 ? q.maxBars : MAX_BARS);
  const warmupBars = q.from != null && Number.isFinite(q.warmupBars) && q.warmupBars > 0 ? Math.floor(q.warmupBars) : 0;
  const ms = await openMinuteStore(deps.forexM1, 'Forex 1-minute');
  const entry = resolveMinute(ms, forexKey(q.symbol));
  if (!entry) throw new Error(`Forex 1-minute: no instrument called ${q.symbol} (try EURUSD, USDJPY, XAUUSD, WTIUSD, SPXUSD)`);
  onProgress(0.05, `${entry.s} ${interval}: reading`);
  const res = await readBars(ms, entry, { size, anchor: 1020, tz: 'ny' }, { from: q.from ?? null, to: q.to ?? null, warmupBars, cap }, (f, text) => onProgress(0.05 + 0.85 * f, text));
  if (!res.n || !res.inRange) throw new Error(`Forex 1-minute: ${entry.s} has no bars in the chosen window (its data runs ${isoDate(entry.first * MIN_MS)} to ${isoDate(entry.last * MIN_MS)})`);
  const warnings = [`HistData ${entry.s}: quote prices without traded volume (volume is 0). Times converted from EST without daylight saving (UTC-5) to UTC.`];
  if (size >= 240) warnings.push(`${interval} bars are aligned to 17:00 New York (the FX day); each bar's time is its open${size === 1440 ? ', so a daily bar is stamped the evening before the day it is named for in New York' : ''}.`);
  const cw = capWarning(entry.s, interval, res, cap);
  if (cw) warnings.push(cw);
  for (const [a, b] of gapsOf(entry, 30)) warnings.push(`${entry.s} has no bars from ${isoDate(a * MIN_MS)} to ${isoDate(b * MIN_MS)}.`);
  const kind = KIND(entry.s);
  const quote = entry.s.slice(-3);
  const meta = {
    symbol: entry.s, name: HISTDATA_NAMES[entry.s] ?? `${entry.s.slice(0, 3)}/${quote}`, source: 'forex-m1', interval, adjusted: false,
    // every HistData instrument trades on the FX clock (24 hours, Sunday evening to Friday evening), so annualization
    // uses the 'fx' calendar (engine/metrics.js: 260 weekdays of 24 h) even for the metal and CFD series; `kind` says what it is
    assetClass: 'fx', kind, currency: quote, tz: 'UTC',
    window: { from: isoDate(res.t[0]), to: isoDate(res.t[res.n - 1]), capped: !!res.capped },
  };
  const { bars } = buildBars({ t: res.t, o: res.o, h: res.h, l: res.l, c: res.c, v: res.v }, meta);
  onProgress(1, `${entry.s} ${interval}: ${bars.t.length.toLocaleString('en-US')} bars`);
  bars.warnings = warnings;
  return bars;
}

/** Search the forex store (BB only): by code (EURUSD, EUR/USD) or by name (gold, nasdaq). */
export async function searchForexM1(store, q, limit = 8) {
  const ms = await openMinuteStore(store, 'Forex 1-minute');
  const Q = forexKey(q), lo = String(q ?? '').trim().toLowerCase();
  if (!Q && !lo) return [];
  const hits = [];
  for (const e of ms.entries.values()) {
    const name = (HISTDATA_NAMES[e.s] ?? `${e.s.slice(0, 3)}/${e.s.slice(3)}`).toLowerCase();
    const rank = e.s === Q ? 0 : Q && e.s.startsWith(Q) ? 1 : Q.length >= 3 && e.s.includes(Q) ? 2 : lo.length > 2 && name.includes(lo) ? 3 : -1;
    if (rank >= 0) hits.push([rank, e]);
  }
  hits.sort((a, b) => a[0] - b[0] || a[1].s.localeCompare(b[1].s));
  return hits.slice(0, limit).map(([, e]) => ({
    symbol: e.s, name: `${HISTDATA_NAMES[e.s] ?? `${e.s.slice(0, 3)}/${e.s.slice(3)}`}: HistData 1-minute, ${isoDate(e.first * MIN_MS)} to ${isoDate(e.last * MIN_MS)}`,
    exchange: 'BB forex 1-minute', type: KIND(e.s) === 'fx' ? 'CURRENCY' : KIND(e.s).toUpperCase(), source: 'forex-m1',
  }));
}
