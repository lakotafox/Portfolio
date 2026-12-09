// Source 'minute' (CONTRACT 18, BB only): US stocks and ETFs in 1-minute bars, 1992-01 to 2026-01, ~8,500 to 21,000
// tickers per year INCLUDING dead companies (LEH, ENE, TWTR, SIVB, BBBY), from the minute store (data/minute-store.js).
//
// - Intervals 1m, 5m, 15m, 30m, 1h are aggregated here from the 1-minute bars (on BB); buckets are aligned to 09:30 New
//   York (1h bars: 09:30, 10:30 ...). 1d comes from the store's daily file (one row per New York date).
// - Session: 'regular' (default) keeps the bars that open 09:30 to 16:00 New York: the 16:00 bar holds the closing
//   auction print and is folded into the session's last bar at every interval (1m: the 15:59 bar; 390 bars per full
//   day, the last close = the 16:00 bar's close); 'extended' keeps every bar as it is (pre-market from 04:00,
//   after-hours to 20:00). On NYSE early-close days (data/nyse-calendar.js: the day after Thanksgiving, Christmas Eve,
//   the day before Independence Day ..., 13:00) the regular session is 09:30 to 13:00 and the 13:00 bar is the closing
//   auction bar (210 one-minute bars); the store's daily files follow the same rule (manifest.dailyEarlyCloses).
// - Range: only the year files that overlap [from, to] are read, plus older ones for `warmupBars` bars before `from`.
//   At most 1,000,000 bars (newest kept) with a warning naming the window that was loaded.
// - Prices are UNADJUSTED in the store. With `adjusted` (default) splits are applied when a source confirms them:
//   Yahoo's split-adjusted daily closes for live tickers, the bulk store's S&P 500 set (split-adjusted) for dead ones,
//   DoltHub's split table (cache\bulk\splits-dolthub.json, every US ticker 2014 on, dead ones too).
//   Unconfirmed split-like jumps stay in the prices and are listed. Dividends are never applied (adjusted: false).
import { openMinuteStore, resolveMinute, readBars, capWarning, gapsOf, nyOffsetMin, normKey, isoDate, MIN_MS, DAY_MS } from './minute-store.js';
import { fetchYahoo, confirmSplits } from './bulk.js';
import { openBulk, resolveEquity, readEquity, CURATED_ALIASES, listConfirms } from './bulk-store.js';
import { buildBars, MAX_BARS } from './util.js';
import { earlyCloseOf } from './nyse-calendar.js';

export const MINUTE_INTERVALS = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '1d': 1440 };
const SESSIONS = { regular: [570, 961], extended: [240, 1200] };
/** Local minute of the closing-auction bar (16:00 New York), folded into the regular session's last bar. */
export const CLOSE_BAR = 960;
/** A ticker counts as live when its last bar is within this many days of the store's last bar. */
const LIVE_DAYS = 10;
const fmt = (x, d = 4) => (Number.isFinite(x) ? +x.toPrecision(d) : x);
const isoDay = (d) => new Date(d * DAY_MS).toISOString().slice(0, 10);

/** Parse a daily file (d,o,h,l,c,v,n,eo,eh,el,ec,ev,en). */
export function parseDailyCsv(text) {
  const lines = text.replace(/^﻿/, '').split('\n');
  const head = lines[0].trim().split(',');
  const ix = Object.fromEntries(head.map((k, i) => [k, i]));
  const cols = { d: [], o: [], h: [], l: [], c: [], v: [], n: [], eo: [], eh: [], el: [], ec: [], ev: [], en: [] };
  const f = (s) => (s === undefined || s === '' ? NaN : +s);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line) continue;
    const p = line.split(',');
    for (const k of Object.keys(cols)) cols[k].push(ix[k] === undefined ? NaN : f(p[ix[k]]));
  }
  const idx = cols.d.map((_, i) => i).sort((a, b) => cols.d[a] - cols.d[b]);
  for (const k of Object.keys(cols)) cols[k] = Float64Array.from(idx, (i) => cols[k][i]);
  return cols;
}

/** Daily bars of one ticker from the daily file, for a session. t = the session's first minute of that date. */
function dailyBars(D, session) {
  const reg = session === 'regular';
  const shift = reg ? 570 : 240;
  const t = [], o = [], h = [], l = [], c = [], v = [];
  for (let i = 0; i < D.d.length; i++) {
    const oo = reg ? D.o[i] : D.eo[i], cc = reg ? D.c[i] : D.ec[i];
    if (!(oo > 0 && cc > 0)) continue; // no regular-session bar that day
    const localMin = D.d[i] * 1440 + shift;
    t.push((localMin - nyOffsetMin((localMin + 300) * MIN_MS)) * MIN_MS);
    o.push(oo); h.push(reg ? D.h[i] : D.eh[i]); l.push(reg ? D.l[i] : D.el[i]); c.push(cc); v.push(reg ? D.v[i] : D.ev[i]);
  }
  return { t, o, h, l, c, v };
}

/**
 * The regular-session note for the warnings. The 16:00 bar holds the closing auction, but a 1-minute bar cannot single
 * out the auction print: its close is the last trade of 16:00:00-16:00:59, usually within cents of the official close.
 * On NYSE early-close days the session ends with the 13:00 bar. Daily files of a store built before 2026-12-09 (no
 * manifest.dailyRegular) still end at the 15:59 bar; daily files without manifest.dailyEarlyCloses run to 16:00 on
 * early-close days too (their close is an after-hours trade there).
 */
export function sessionNote(size, manifest = {}) {
  const early = 'On NYSE early-close days (the day after Thanksgiving, Christmas Eve, the day before Independence Day ...) the session ends at the early close, 13:00 (a few older ones 14:00 to 15:30), and that bar holds the closing auction.';
  if (size < 1440) return `Regular session (bars opening 09:30 to 16:00 New York). The 16:00 bar, which holds the closing auction, is part of the last bar of the day: its close is the last trade of 16:00:00-16:00:59, within cents of the official close (not always equal). ${early}`;
  const stale = manifest && manifest.dailyEarlyCloses ? ` ${early}`
    : ' This store\'s daily files predate the NYSE early-close calendar: on early-close days (13:00) the daily bar also holds the after-hours bars to 16:00, so its close is an after-hours trade (rebuild them with bb-engine/bulk/rebuild-minute-daily.ps1 -EarlyCloses).';
  if (manifest && manifest.dailyRegular === '09:30-16:00') return `Daily bars from the regular-session minutes (09:30 to 16:00 New York, the 16:00 closing-auction bar included): the close is the 16:00 bar's last trade, within cents of the official close (not always equal); the volume includes the auction, not extended hours.${stale}`;
  return `Daily bars from the regular-session minutes (09:30 to 15:59 New York; this store's daily files predate the 16:00 bar): the close is the 15:59 bar's last trade, not the official closing auction price, and the volume leaves out the auction and extended hours.${stale}`;
}

/** New York date (days since 1970-01-01) of a bar open time. */
const nyDay = (t) => Math.floor((t + nyOffsetMin(t) * MIN_MS) / DAY_MS);

/** Divide prices of bars dated before each split by its factor (volume times it). splits: [{ day, f }] */
export function applySplitsToBars(cols, splits) {
  if (!splits.length) return;
  const s = [...splits].sort((a, b) => b.day - a.day);
  let j = 0, factor = 1;
  for (let i = cols.t.length - 1; i >= 0; i--) {
    const d = nyDay(cols.t[i]);
    while (j < s.length && s[j].day > d) { factor *= s[j].f; j++; }
    if (factor !== 1) { cols.o[i] /= factor; cols.h[i] /= factor; cols.l[i] /= factor; cols.c[i] /= factor; cols.v[i] *= factor; }
  }
}

/**
 * Sources that can confirm a split: Yahoo's split-adjusted daily closes (live tickers), the bulk store's S&P 500 set
 * (its closes, split-adjusted for most members, and its own split list, which also covers the dead CRSP-era names
 * whose closes are NOT adjusted: LEH, ENE ...), and DoltHub's split table (every US ticker incl. dead ones, 2014 on).
 * @returns {Promise<{ refs: {Y:{day:number[],c:number[]}, by:string}[], list: {day:number,f:number}[], listBy:string|null, dolt: {day:number,f:number}[] }>}
 */
async function splitSources(entry, live, deps, now) {
  const out = { refs: [], list: [], listBy: null, dolt: [] };
  if (live) {
    try { const Y = await fetchYahoo(normKey(entry.s), deps, now); if (Y.day.length) out.refs.push({ Y, by: 'Yahoo' }); } catch { /* below */ }
  }
  if (deps.bulk) {
    try {
      const store = await openBulk(deps.bulk);
      const alias = CURATED_ALIASES[normKey(entry.s)];
      const r = resolveEquity(store, alias ?? entry.s);
      if (r && r.entry.set === 'sp500') {
        const E = await readEquity(store, r.entry);
        out.refs.push({ Y: { day: Array.from(E.d), c: Array.from(E.c) }, by: `the S&P 500 set (${r.entry.s})` });
      }
      // split lists of the S&P series that may be this company: the resolved one and the dead copies of the same ticker
      // (BBBY 1992-2023 is BBBY-202305 there while a newer company trades as BBBY); a list entry only counts where
      // the minute data itself jumps by that factor on that date
      const names = new Set([...(r && r.entry.set === 'sp500' ? [r.entry.s] : []), ...(store.byBase.get(normKey(alias ?? entry.s)) ?? []).map((x) => x.s)]);
      const withList = [...names].filter((n) => store.spSplits?.get(n)?.length);
      out.list = withList.flatMap((n) => store.spSplits.get(n));
      out.listBy = withList.length ? `the S&P 500 set's split list (${withList.join(', ')})` : null;
      out.dolt = store.doltSplits?.get(normKey(entry.s)) ?? [];
    } catch { /* no reference */ }
  }
  return out;
}

/**
 * Split candidates (overnight jumps near a split ratio) checked against the sources: a candidate is confirmed when a
 * split-adjusted reference steps by its factor across that date (bulk.js confirmSplits: median of up to 5 days each
 * side, within 3%), or when the S&P set or DoltHub's split table lists a split within 3 days with a factor within 5%.
 */
export function checkSplits(cands, dailyRows, src) {
  const out = cands.map((c) => ({ ...c, confirmed: null }));
  for (const ref of src.refs) {
    const checked = confirmSplits(dailyRows, out.filter((c) => !c.confirmed), ref.Y);
    for (const c of checked) if (c.confirmed) out.find((x) => x.day === c.day).confirmed = ref.by;
  }
  for (const c of out) {
    if (c.confirmed) continue;
    if (listConfirms(src.list, c)) c.confirmed = src.listBy;
    else if (listConfirms(src.dolt, c)) c.confirmed = 'the DoltHub split table';
  }
  return out;
}

/**
 * @param {{symbol:string, interval?:string, from?:number|null, to?:number|null, adjusted?:boolean,
 *   session?:'regular'|'extended', warmupBars?:number, maxBars?:number}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{minute:{readText:Function}, bulk?:{readText:Function}, fetch?:Function, now?:()=>number}} deps
 */
export async function loadMinute(q, onProgress = () => {}, deps = {}) {
  const interval = q.interval ?? '1m';
  const size = MINUTE_INTERVALS[interval];
  if (!size) throw new Error(`US stocks 1-minute: interval must be one of ${Object.keys(MINUTE_INTERVALS).join(', ')} (got ${interval})`);
  const session = q.session === 'extended' ? 'extended' : 'regular';
  const cap = Math.min(MAX_BARS, Number.isFinite(q.maxBars) && q.maxBars > 0 ? q.maxBars : MAX_BARS);
  const warmupBars = q.from != null && Number.isFinite(q.warmupBars) && q.warmupBars > 0 ? Math.floor(q.warmupBars) : 0;
  const ms = await openMinuteStore(deps.minute, 'US stocks 1-minute');
  const entry = resolveMinute(ms, q.symbol);
  if (!entry) throw new Error(`US stocks 1-minute: no ticker called ${q.symbol} in the minute store (1992-2026, incl. delisted)`);
  const now = deps.now ? deps.now() : Date.now();
  const live = entry.last >= ms.endM - LIVE_DAYS * 1440;
  const warnings = [];
  onProgress(0.05, `${entry.s} ${interval}: reading`);

  let cols, res = null, daily = null;
  const readDaily = async () => (daily ??= parseDailyCsv(await ms.store.readText(`daily/k=${entry.k}/p0.csv.gz`)));
  if (size === 1440) {
    const D = await readDaily();
    const all = dailyBars(D, session);
    let a = 0, z = all.t.length;
    if (q.from != null) { a = all.t.findIndex((t) => t >= q.from); if (a < 0) a = z; a = Math.max(0, a - warmupBars); }
    if (q.to != null) { const j = all.t.findIndex((t) => t > q.to); if (j >= 0) z = j; }
    if (z - a > cap) { res = { capped: { kept: cap, wanted: z - a } }; a = z - cap; }
    cols = { t: all.t.slice(a, z), o: all.o.slice(a, z), h: all.h.slice(a, z), l: all.l.slice(a, z), c: all.c.slice(a, z), v: all.v.slice(a, z) };
    res = { ...(res ?? { capped: null }), n: cols.t.length, t: cols.t };
  } else {
    const reg = session === 'regular';
    const spec = { size, anchor: 570, tz: 'ny', session: SESSIONS[session], fold: reg ? CLOSE_BAR : null, closeOn: reg ? earlyCloseOf : null };
    res = await readBars(ms, entry, spec, { from: q.from ?? null, to: q.to ?? null, warmupBars, cap }, (f, text) => onProgress(0.05 + 0.75 * f, text));
    cols = { t: res.t, o: res.o, h: res.h, l: res.l, c: res.c, v: res.v };
  }
  const inWindow = q.from == null ? cols.t.length : cols.t.filter((t) => t >= q.from).length;
  if (!cols.t.length || !inWindow) {
    const span = `${isoDate(entry.first * MIN_MS)} to ${isoDate(entry.last * MIN_MS)}`;
    throw new Error(`US stocks 1-minute: ${entry.s} has no ${session === 'regular' ? 'regular-session ' : ''}bars in the chosen window (its data runs ${span})`);
  }

  // splits (the store is unadjusted)
  const cands = ms.splits.get(entry.k) ?? [];
  let applied = [], unconfirmed = cands;
  if (cands.length && q.adjusted !== false) {
    onProgress(0.85, `${entry.s}: checking ${cands.length} split candidate(s)`);
    const src = await splitSources(entry, live, deps, now);
    if (src.refs.length || src.list.length || src.dolt?.length) {
      const D = await readDaily();
      const rows = { d: [], c: [], u: [] };
      for (let i = 0; i < D.d.length; i++) { const c = D.c[i] > 0 ? D.c[i] : D.ec[i]; if (c > 0) { rows.d.push(D.d[i]); rows.c.push(c); rows.u.push(1); } }
      const checked = checkSplits(cands, rows, src);
      applied = checked.filter((s) => s.confirmed);
      unconfirmed = checked.filter((s) => !s.confirmed);
    }
    applySplitsToBars(cols, applied);
  }
  if (applied.length) warnings.push(`${applied.length} split(s) applied (confirmed by ${[...new Set(applied.map((s) => s.confirmed))].join(' and ')}): ${applied.map((s) => `${isoDay(s.day)} x${fmt(1 / s.f)}`).join(', ')}. Prices are split-adjusted to the last split, never dividend-adjusted.`);
  if (unconfirmed.length) warnings.push(`${unconfirmed.length} split-like jump(s) NOT applied (${q.adjusted === false ? 'adjusted prices are off' : 'no source confirms them'}): ${unconfirmed.slice(0, 6).map((s) => `${isoDay(s.day)} (prev close / open ${fmt(s.r)})`).join(', ')}${unconfirmed.length > 6 ? ', ...' : ''}.`);
  if (!cands.length) warnings.push('Unadjusted prices (no split-like jump in this ticker\'s history); dividends are not applied.');

  const cw = capWarning(entry.s, interval, res, cap);
  if (cw) warnings.push(cw);
  for (const [a, b] of gapsOf(entry)) warnings.push(`${entry.s} has no bars from ${isoDate(a * MIN_MS)} to ${isoDate(b * MIN_MS)}: possibly two different companies under the same ticker.`);
  const delisted = !live;
  if (delisted) warnings.push(`${entry.s}: the last bar is ${isoDate(entry.last * MIN_MS)} (delisted or renamed; the store runs to ${isoDate(ms.endM * MIN_MS)}).`);
  if (session === 'regular') warnings.push(sessionNote(size, ms.manifest));

  const meta = {
    symbol: entry.s, name: `${entry.s} (1-minute store${delisted ? ', delisted' : ''})`, source: 'minute', interval, adjusted: false,
    assetClass: 'equity', currency: 'USD', tz: 'America/New_York', session, delisted, lastDate: isoDate(entry.last * MIN_MS),
    splitsApplied: applied.map((s) => ({ date: isoDay(s.day), factor: 1 / s.f, by: s.confirmed })),
    window: { from: isoDate(cols.t[0]), to: isoDate(cols.t[cols.t.length - 1]), capped: !!res.capped },
  };
  const { bars } = buildBars(cols, meta);
  onProgress(1, `${entry.s} ${interval}: ${bars.t.length.toLocaleString('en-US')} bars`);
  bars.warnings = warnings;
  return bars;
}

/** Search the minute store (BB only). */
export async function searchMinute(store, q, limit = 8) {
  const ms = await openMinuteStore(store, 'US stocks 1-minute');
  const Q = normKey(q);
  if (!Q) return [];
  const hits = [];
  for (const e of ms.entries.values()) {
    const key = normKey(e.s);
    if (!key.startsWith(Q)) continue;
    hits.push([key === Q ? 0 : 1 + key.length / 100, e]);
    if (hits.length > 300) break;
  }
  hits.sort((a, b) => a[0] - b[0]);
  return hits.slice(0, limit).map(([, e]) => {
    const dead = e.last < ms.endM - LIVE_DAYS * 1440;
    return {
      symbol: e.s, name: `${e.s}: US stocks 1-minute, ${isoDate(e.first * MIN_MS)} to ${isoDate(e.last * MIN_MS)}${dead ? ' (delisted)' : ''}`,
      exchange: 'BB 1-minute', type: 'EQUITY', source: 'minute', delisted: dead,
    };
  });
}
