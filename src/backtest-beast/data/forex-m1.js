// Source 'forex-m1' (CONTRACT 18, BB only): HistData.com 1-minute bars for 66 FX pairs, metals and index / commodity
// CFDs (EURUSD, XAUUSD, WTIUSD, SPXUSD ...), 2000 to 2026-11, from the forex store (data/minute-store.js, built by
// bb-engine/bulk/convert-forex.ps1).
// - Times: HistData says EST without daylight saving (fixed UTC-5) and the converter adds 5 hours, but its clock runs one
//   hour ahead during summer time (histDataToUtc below); the loader takes that hour off, so every time here is UTC.
// - Intervals 1m, 5m, 15m, 30m, 1h, 4h, 1d, 1w aggregated on BB, aligned to 17:00 New York (the FX day, DST-aware):
//   4h bars start 17:00, 21:00, 01:00 ... New York; a 1d bar runs 17:00 to 17:00 New York and its time is its open
//   (the evening before), so Sunday evening belongs to Monday and there are no weekend bars; a 1w bar runs Sunday 17:00
//   to Friday 17:00 New York.
// - Range, warm-up and the 1,000,000-bar cap as for the stock minute source.
import { openMinuteStore, resolveMinute, readBars, capWarning, gapsOf, isoDate, nyDstBounds, MIN_MS, DAY_MS } from './minute-store.js';
import { buildBars, MAX_BARS } from './util.js';

export const FOREX_INTERVALS = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440, '1w': 10080 };
/** New York minute of the week the FX week opens: Sunday 17:00 (1970-01-04 was a Sunday: day 3). */
const WEEK_ANCHOR = 3 * 1440 + 1020;

/**
 * HistData's clock. HistData documents its times as EST without daylight saving (fixed UTC-5) and the converter adds
 * 5 hours, but measured on the store (2026-12-09; EURUSD, GBPUSD, USDJPY, XAUUSD, SPXUSD, WTIUSD, 2000-2026) the clock
 * runs one hour ahead whenever summer time is on: the 08:30 New York releases (payrolls, CPI) land at 13:30 instead
 * of 12:30 UTC, the 10:00 ones at 15:00, the 10:30 oil inventories at 15:30, the 09:30 cash open on SPXUSD at 14:30;
 * the FX week "opens" Sunday 22:00 instead of 21:00 UTC and closes Friday 21:59 instead of 20:59. Which summer time:
 * - through 2018 the US one (HistData's clock was New York local time): also the US-only weeks in March and
 *   October/November (2016-03-13..26 releases at 13:30, opens at 22:00);
 * - from 2019 the EU one (last Sunday of March to last Sunday of October, 01:00 UTC): in the US-only weeks the releases
 *   are at 12:30 and the week opens at 21:00, i.e. the stored time is right there.
 * Winter time is the same in both (the switch was some time between 2018-11-04 and 2019-03-10). With the hour taken
 * off, the week opens Sunday 17:00 New York (metals and CFDs 18:00) and closes Friday 17:00 New York all year.
 * @param {number} m stored minute (minutes since 1970 on HistData's clock + 5 h)
 * @returns {number} minutes to subtract to get UTC: 60 or 0
 */
export function histDataShift(m) {
  const ms = m * MIN_MS;
  if (!(ms >= yLo && ms < yHi)) setYear(new Date(ms).getUTCFullYear());
  return ms >= sLo && ms < sHi ? 60 : 0;
}
let yLo = Infinity, yHi = -Infinity, sLo = 0, sHi = 0;
function setYear(y) {
  yLo = Date.UTC(y, 0, 1); yHi = Date.UTC(y + 1, 0, 1);
  if (y <= 2018) [sLo, sHi] = nyDstBounds(y);
  else { // EU summer time: last Sunday of March 01:00 UTC to last Sunday of October 01:00 UTC
    const lastSunday = (month) => { const d = Date.UTC(y, month + 1, 0) / DAY_MS; return d - new Date(d * DAY_MS).getUTCDay(); };
    sLo = lastSunday(2) * DAY_MS + 3600e3; sHi = lastSunday(9) * DAY_MS + 3600e3;
  }
}
/** Turn a file's stored minutes (HistData clock + 5 h) into UTC minutes, in place. */
export function histDataToUtc(m) {
  for (let i = 0; i < m.length; i++) m[i] -= histDataShift(m[i]);
  return m;
}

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
  const spec = { size, anchor: size === 10080 ? WEEK_ANCHOR : 1020, tz: 'ny', clock: histDataToUtc };
  const res = await readBars(ms, entry, spec, { from: q.from ?? null, to: q.to ?? null, warmupBars, cap }, (f, text) => onProgress(0.05 + 0.85 * f, text));
  if (!res.n || !res.inRange) throw new Error(`Forex 1-minute: ${entry.s} has no bars in the chosen window (its data runs ${isoDate(entry.first * MIN_MS)} to ${isoDate(entry.last * MIN_MS)})`);
  const warnings = [`HistData ${entry.s}: quote prices without traded volume (volume is 0). Times are UTC: HistData's clock (documented as EST without daylight saving) runs an hour ahead during summer time (US rules through 2018, EU rules since 2019), which the loader takes off.`];
  if (size >= 240) warnings.push(`${interval} bars are aligned to 17:00 New York (the FX day); each bar's time is its open${size === 1440 ? ', so a daily bar is stamped the evening before the day it is named for in New York (Sunday evening belongs to Monday)' : size === 10080 ? ': a week runs Sunday 17:00 to Friday 17:00 New York' : ''}.`);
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
