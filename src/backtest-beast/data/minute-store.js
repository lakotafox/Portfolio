// Minute stores on BB (CONTRACT 18): 1-minute bars per symbol and year, built by bb-engine/bulk/convert-minute.ps1
// (US stocks) and bb-engine/bulk/convert-forex.ps1 (HistData forex). Pure code: the files come through an injected
// `{ readText(relPath) -> Promise<string> }` (bb-engine/data-service.js; it decompresses .gz), so this module runs in
// the browser bundle too, where it is simply never given a store.
//
//   manifest.json                 build info (counts, dates, seconds)
//   index.json                    [{ k, s, first_m, last_m, n, files: [[y, n, first_m, last_m], ...] }]  one row per symbol
//   y=<YYYY>/k=<key>/p0.csv.gz    m,o,h,l,c,v   m = minutes since 1970-01-01 UTC = the bar's OPEN time (forex: HistData's
//                                 clock + 5 h, which the loader turns into UTC: forex-m1.js histDataToUtc)
//   daily/k=<key>/p0.csv.gz       (stocks) d,o,h,l,c,v,n,eo,eh,el,ec,ev,en: one row per New York date; o..n = regular
//                                 session (bars opening 09:30 to 16:00: the 16:00 bar holds the closing auction; on NYSE
//                                 early-close days 09:30 to 13:00 with the 13:00 auction bar, manifest.dailyEarlyCloses;
//                                 stores built before 2026-12-09 without manifest.dailyRegular stop at 15:59), eo..en =
//                                 every bar of that date (04:00 to 20:00)
//   splits.json                   (stocks) [{ k, d, f, r }] split-like overnight jumps (candidates, never applied unconfirmed)
//
// Loading a date range reads only the year files that overlap it (plus enough older ones for the warm-up bars), so a
// month of 1-minute bars costs one or two small files, not the 34-year history.
import { MAX_BARS } from './util.js';

export const MIN_MS = 60_000;
export const DAY_MS = 86_400_000;

const parseJson = (text, name) => { try { return JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new Error(`minute store: ${name} is not valid JSON (${e.message})`); } };
/** DuckDB writes one JSON object per line when ARRAY is off; accept both. */
const parseJsonObject = (text, name) => { const t = text.replace(/^﻿/, '').trim(); return parseJson(t.startsWith('{') && t.includes('\n{') ? t.split('\n')[0] : t, name); };
const dayOf = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? '')); return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY_MS) : NaN; };
export const isoMinute = (m) => new Date(m * MIN_MS).toISOString().slice(0, 16).replace('T', ' ');
export const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);

// ---- New York time (US Eastern rules, no Intl: fast enough for millions of bars) -----------------------------------

const nthSunday = (y, month, n) => { // UTC day number of the n-th Sunday of month (0-based month); n = -1: last
  if (n > 0) { const first = Date.UTC(y, month, 1) / DAY_MS; const w = new Date(first * DAY_MS).getUTCDay(); return first + ((7 - w) % 7) + 7 * (n - 1); }
  const last = Date.UTC(y, month + 1, 0) / DAY_MS; const w = new Date(last * DAY_MS).getUTCDay(); return last - w;
};
/** [start, end) of daylight saving time in New York for year y, as UTC ms (02:00 local on both switch days). */
export function nyDstBounds(y) {
  let s, e;
  if (y >= 2007) { s = nthSunday(y, 2, 2); e = nthSunday(y, 10, 1); }        // 2nd Sunday of March .. 1st Sunday of November
  else if (y >= 1987) { s = nthSunday(y, 3, 1); e = nthSunday(y, 9, -1); }   // 1st Sunday of April .. last Sunday of October
  else { s = nthSunday(y, 3, -1); e = nthSunday(y, 9, -1); }                 // last Sunday of April .. last Sunday of October
  return [s * DAY_MS + 7 * 3600e3, e * DAY_MS + 6 * 3600e3];
}
let yLo = Infinity, yHi = -Infinity, dLo = 0, dHi = 0;
/** New York's UTC offset in minutes at a UTC instant: -240 (EDT) or -300 (EST). */
export function nyOffsetMin(ms) {
  if (!(ms >= yLo && ms < yHi)) {
    const y = new Date(ms).getUTCFullYear();
    yLo = Date.UTC(y, 0, 1); yHi = Date.UTC(y + 1, 0, 1);
    [dLo, dHi] = nyDstBounds(y);
  }
  return ms >= dLo && ms < dHi ? -240 : -300;
}

// ---- opening a store -------------------------------------------------------------------------------------------------

const memo = new WeakMap();

/** Upper case, BRK.B / BRK/B -> BRK-B: the spelling searches and Yahoo use. */
export const normKey = (s) => String(s ?? '').trim().toUpperCase().replace(/[./]/g, '-');

/**
 * Open (and memoize per store object) a minute store's indexes.
 * @param {{readText:(rel:string)=>Promise<string>}} store
 * @param {string} what  name for messages ('US stocks 1-minute', 'Forex 1-minute')
 */
export function openMinuteStore(store, what = 'minute') {
  if (!store || typeof store.readText !== 'function') throw new Error(`The ${what} store exists only on the Backtest Beast engine (BB): connect with the PIN to use it.`);
  let p = memo.get(store);
  if (!p) {
    p = buildIndex(store, what);
    memo.set(store, p);
    p.catch(() => memo.delete(store));
  }
  return p;
}

async function buildIndex(store, what) {
  const [manText, idxText, splitText] = await Promise.all(['manifest.json', 'index.json', 'splits.json'].map((f) => store.readText(f).catch((e) => {
    if (f === 'splits.json') return '[]';
    throw new Error(`${what} store: cannot read ${f} (${e.message}); build it with bb-engine/bulk on BB`);
  })));
  const manifest = parseJsonObject(manText, 'manifest.json');
  const entries = new Map(), bySym = new Map();
  let endM = -Infinity, startM = Infinity;
  for (const r of parseJson(idxText, 'index.json')) {
    const files = (r.files || []).map((f) => f.map(Number)).sort((a, b) => a[0] - b[0]);
    const e = { k: r.k, s: r.s ?? r.k, first: Number(r.first_m), last: Number(r.last_m), n: Number(r.n), files };
    entries.set(e.k, e);
    for (const key of [e.s, e.s.toUpperCase(), normKey(e.s)]) if (!bySym.has(key)) bySym.set(key, e);
    if (e.last > endM) endM = e.last;
    if (e.first < startM) startM = e.first;
  }
  const splits = new Map();
  for (const r of parseJson(splitText, 'splits.json')) {
    if (!splits.has(r.k)) splits.set(r.k, []);
    splits.get(r.k).push({ day: Number.isFinite(+r.d) ? +r.d : dayOf(r.d), f: +r.f, r: +r.r });
  }
  for (const l of splits.values()) l.sort((a, b) => a.day - b.day);
  return { store, what, manifest, entries, bySym, splits, endM, startM };
}

/** The stored series for a symbol: exact spelling first, then upper case, then BRK.B = BRK-B. */
export function resolveMinute(ms, symbol) {
  const s = String(symbol ?? '').trim();
  if (!s) return null;
  return ms.bySym.get(s) ?? ms.bySym.get(s.toUpperCase()) ?? ms.bySym.get(normKey(s)) ?? null;
}

// ---- files -----------------------------------------------------------------------------------------------------------

/**
 * Parse a minute file (m,o,h,l,c[,v]) into columns sorted by minute; equal minutes: the last row wins.
 * Rows with a non-positive price are skipped.
 */
export function parseMinuteCsv(text) {
  let pos = text.indexOf('\n');
  if (pos < 0) pos = text.length;
  const head = text.slice(0, pos).replace(/\r$/, '').replace(/^﻿/, '').split(',');
  const iM = head.indexOf('m'), iO = head.indexOf('o'), iH = head.indexOf('h'), iL = head.indexOf('l'), iC = head.indexOf('c'), iV = head.indexOf('v');
  if (iM < 0 || iC < 0) throw new Error('minute store: file without m/c columns');
  let cap = 1024;
  for (let i = text.indexOf('\n', pos + 1); i >= 0 && cap < 1e8; i = text.indexOf('\n', i + 1)) cap++;
  const m = new Float64Array(cap), o = new Float64Array(cap), h = new Float64Array(cap), l = new Float64Array(cap), c = new Float64Array(cap), v = new Float64Array(cap);
  let n = 0, sorted = true;
  const fast = iM === 0 && iO === 1 && iH === 2 && iL === 3 && iC === 4 && (iV === 5 || iV < 0);
  const L = text.length;
  while (pos < L) {
    let end = text.indexOf('\n', pos + 1);
    if (end < 0) end = L;
    let mm, oo, hh, ll, cc, vv = 0;
    if (fast) { // the converters' own layout: m,o,h,l,c[,v] -> no per-line arrays
      let a = pos + 1, b = text.indexOf(',', a);
      if (b < 0 || b > end) { pos = end; continue; }
      mm = +text.slice(a, b); a = b + 1; b = text.indexOf(',', a);
      oo = text.slice(a, b) === '' ? NaN : +text.slice(a, b); a = b + 1; b = text.indexOf(',', a);
      hh = text.slice(a, b) === '' ? NaN : +text.slice(a, b); a = b + 1; b = text.indexOf(',', a);
      ll = text.slice(a, b) === '' ? NaN : +text.slice(a, b); a = b + 1; b = text.indexOf(',', a);
      if (b < 0 || b > end) b = end;
      cc = +text.slice(a, b).trim();
      if (iV === 5 && b < end) vv = +text.slice(b + 1, end).trim();
    } else {
      const line = text.slice(pos + 1, end);
      if (line.length < 3) { pos = end; continue; }
      const p = line.replace(/\r$/, '').split(',');
      mm = +p[iM]; cc = +p[iC];
      oo = iO >= 0 && p[iO] !== '' ? +p[iO] : NaN; hh = iH >= 0 && p[iH] !== '' ? +p[iH] : NaN; ll = iL >= 0 && p[iL] !== '' ? +p[iL] : NaN;
      vv = iV >= 0 ? +p[iV] : 0;
    }
    pos = end;
    if (!(cc > 0) || !Number.isFinite(mm)) continue;
    m[n] = mm; o[n] = oo > 0 ? oo : cc; h[n] = Math.max(hh > 0 ? hh : cc, o[n], cc); l[n] = Math.min(ll > 0 ? ll : cc, o[n], cc); c[n] = cc;
    v[n] = Number.isFinite(vv) ? vv : 0;
    if (n && mm <= m[n - 1]) sorted = false;
    n++;
  }
  const out = { m: m.slice(0, n), o: o.slice(0, n), h: h.slice(0, n), l: l.slice(0, n), c: c.slice(0, n), v: v.slice(0, n) };
  return sorted ? out : sortMinutes(out);
}

/** Sort minute columns by m (stable); of equal minutes the last row wins. Returns new columns. */
export function sortMinutes(cols) {
  const n = cols.m.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => cols.m[a] - cols.m[b] || a - b);
  const keep = idx.filter((x, j) => j + 1 >= idx.length || cols.m[idx[j + 1]] !== cols.m[x]);
  const out = {};
  for (const key of Object.keys(cols)) out[key] = Float64Array.from(keep, (i) => cols[key][i]);
  return out;
}

/** Year files of a symbol that may hold minutes in [fromM, toM], oldest first. */
export function filesFor(entry, fromM = -Infinity, toM = Infinity) {
  return entry.files.filter((f) => f[3] >= fromM && f[2] <= toM);
}

// ---- resampling ------------------------------------------------------------------------------------------------------

/**
 * Aggregate 1-minute columns into bars.
 * @param {{m:ArrayLike<number>,o:ArrayLike<number>,h:ArrayLike<number>,l:ArrayLike<number>,c:ArrayLike<number>,v:ArrayLike<number>}} cols
 * @param {{ size:number,           // minutes per bar (1 = no aggregation, 1440 = one bar per day)
 *           anchor?:number,        // local minute of day the buckets are aligned to (stocks 570 = 09:30, forex 1020 = 17:00)
 *           tz?:'ny'|'utc',        // clock the anchor and the session refer to
 *           session?:[number,number]|null, // keep only minutes whose local minute of day is in [from, to)
 *           fold?:number|null,     // local minute of day whose bar joins the bucket before it (stocks: 960, the 16:00
 *                                  // closing-auction bar, becomes part of the session's last bar at every interval)
 *           closeOn?:((day:number)=>number|null)|null, // per local date (days since 1970): the minute the session closes
 *                                  // early (stocks: NYSE 13:00 days, data/nyse-calendar.js); that day the session ends
 *                                  // with that bar and it is the one folded (the closing auction), null = the usual
 *           stampShift?:number }} opt  // minutes added to the bucket start for the bar time (daily stock bars: session open)
 * @returns {{ t:Float64Array, o:Float64Array, h:Float64Array, l:Float64Array, c:Float64Array, v:Float64Array, b:Float64Array, n:number }}
 *   t = bar OPEN time (ms UTC) = start of the bucket (+ stampShift), b = bucket id (to join chunks)
 */
export function resampleMinutes(cols, { size, anchor = 0, tz = 'ny', session = null, fold = null, closeOn = null, stampShift = 0 }) {
  const N = cols.m.length;
  const t = new Float64Array(N), o = new Float64Array(N), h = new Float64Array(N), l = new Float64Array(N), c = new Float64Array(N), v = new Float64Array(N), b = new Float64Array(N);
  let k = -1, cur = NaN;
  const ny = tz === 'ny';
  const early = session && typeof closeOn === 'function';
  let eDay = NaN, sEnd = session ? session[1] : 0, fMin = fold;
  for (let i = 0; i < N; i++) {
    const m = cols.m[i];
    const off = ny ? nyOffsetMin(m * MIN_MS) : 0;
    let L = m + off;
    if (session || fold != null) {
      const day = Math.floor(L / 1440), mod = L - day * 1440;
      if (early && day !== eDay) {
        eDay = day;
        const x = closeOn(day);
        sEnd = x == null ? session[1] : Math.min(session[1], x + 1);
        fMin = x == null || fold == null ? fold : x;
      }
      if (session && (mod < session[0] || mod >= sEnd)) continue;
      if (mod === fMin) L -= 1; // bucket it with the minute before (same bar when that minute traded)
    }
    const id = size === 1 ? L : Math.floor((L - anchor) / size);
    if (id !== cur) {
      cur = id; k++;
      const startL = size === 1 ? L : id * size + anchor;
      t[k] = (startL + stampShift - off) * MIN_MS; b[k] = id;
      o[k] = cols.o[i]; h[k] = cols.h[i]; l[k] = cols.l[i]; c[k] = cols.c[i]; v[k] = cols.v[i];
    } else {
      if (cols.h[i] > h[k]) h[k] = cols.h[i];
      if (cols.l[i] < l[k]) l[k] = cols.l[i];
      c[k] = cols.c[i]; v[k] += cols.v[i];
    }
  }
  const n = k + 1;
  return { t: t.slice(0, n), o: o.slice(0, n), h: h.slice(0, n), l: l.slice(0, n), c: c.slice(0, n), v: v.slice(0, n), b: b.slice(0, n), n };
}

/** Join resampled chunks (oldest first); a bucket split across two files is merged into one bar. */
export function joinChunks(chunks) {
  let total = 0;
  for (const x of chunks) total += x.n;
  const out = { t: new Float64Array(total), o: new Float64Array(total), h: new Float64Array(total), l: new Float64Array(total), c: new Float64Array(total), v: new Float64Array(total), b: new Float64Array(total) };
  let k = 0;
  for (const x of chunks) {
    for (let i = 0; i < x.n; i++) {
      if (k > 0 && x.b[i] === out.b[k - 1] && x.t[i] >= out.t[k - 1]) { // same bucket continued
        const j = k - 1;
        if (x.h[i] > out.h[j]) out.h[j] = x.h[i];
        if (x.l[i] < out.l[j]) out.l[j] = x.l[i];
        out.c[j] = x.c[i]; out.v[j] += x.v[i];
        continue;
      }
      if (k > 0 && x.t[i] <= out.t[k - 1]) continue; // overlapping files: keep the first occurrence
      out.t[k] = x.t[i]; out.o[k] = x.o[i]; out.h[k] = x.h[i]; out.l[k] = x.l[i]; out.c[k] = x.c[i]; out.v[k] = x.v[i]; out.b[k] = x.b[i];
      k++;
    }
  }
  const cut = (a) => a.slice(0, k);
  return { t: cut(out.t), o: cut(out.o), h: cut(out.h), l: cut(out.l), c: cut(out.c), v: cut(out.v), n: k };
}

const lowerBound = (t, x) => { let lo = 0, hi = t.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (t[mid] < x) lo = mid + 1; else hi = mid; } return lo; };

/**
 * Read a symbol's bars for [from, to] (bar open times, ms; null = open end) at a resampling spec, reading only the
 * year files needed: newest first, until the range plus `warmupBars` bars before `from` are covered, or until more
 * than `cap` bars are in hand (older ones would be cut anyway). `spec` = resampleMinutes options plus
 * `clock?: (m: Float64Array) => void`, which turns a file's stored minutes into UTC minutes in place (forex-m1.js).
 * @returns {Promise<{ t, o, h, l, c, v, n, inRange:number, capped:null|{ kept:number, wanted:number }, filesRead:number }>}
 *   n = bars returned (warm-up included), inRange = bars in [from, to]
 */
export async function readBars(ms, entry, spec, { from = null, to = null, warmupBars = 0, cap = MAX_BARS } = {}, onProgress = () => {}) {
  const pad = (spec.size + 1440) * 2; // minutes: a bucket (or a New York day) can start before its file's first minute
  const fromM = from == null ? -Infinity : Math.floor(from / MIN_MS);
  const toM = to == null ? Infinity : Math.floor(to / MIN_MS);
  const files = entry.files.filter((f) => f[2] <= toM + pad).sort((a, b) => b[0] - a[0]); // newest first
  const chunks = [];
  let inRange = 0, before = 0, read = 0;
  for (const f of files) {
    if (from != null && f[3] < fromM - pad && before > warmupBars) break;
    onProgress(read / Math.max(1, files.length), `${entry.s}: reading ${f[0]}`);
    let cols = parseMinuteCsv(await ms.store.readText(`y=${f[0]}/k=${entry.k}/p0.csv.gz`));
    if (spec.clock) { // the stored minutes are not UTC yet (forex: HistData's clock), fix them before bucketing
      spec.clock(cols.m);
      for (let i = 1; i < cols.m.length; i++) if (cols.m[i] <= cols.m[i - 1]) { cols = sortMinutes(cols); break; }
    }
    read++;
    const r = resampleMinutes(cols, spec);
    chunks.unshift(r);
    for (let i = 0; i < r.n; i++) {
      const t = r.t[i];
      if (to != null && t > to) continue;
      if (from != null && t < from) before++; else inRange++;
    }
    if (inRange > cap) break;
    if (from != null && before > warmupBars) break;
  }
  const all = joinChunks(chunks);
  const first = from == null ? 0 : lowerBound(all.t, from);
  const z = to == null ? all.n : lowerBound(all.t, to + 1);
  let a = Math.max(0, first - warmupBars);
  let capped = null;
  if (z - a > cap) {
    capped = { kept: cap, wanted: z - a };
    a = z - cap;
  }
  const cut = (x) => x.slice(a, Math.max(a, z));
  return { t: cut(all.t), o: cut(all.o), h: cut(all.h), l: cut(all.l), c: cut(all.c), v: cut(all.v), n: Math.max(0, z - a), inRange: Math.max(0, z - Math.max(a, first)), capped, filesRead: read };
}

/** Holes of more than `days` days between a symbol's year files or inside its range (ticker reused by another company?). */
export function gapsOf(entry, days = 365) {
  const out = [];
  for (let i = 1; i < entry.files.length; i++) {
    const a = entry.files[i - 1][3], b = entry.files[i][2];
    if ((b - a) * MIN_MS > days * DAY_MS) out.push([a, b]);
  }
  return out;
}

/** Bar-cap warning in one place (the same words for every minute source). */
export function capWarning(label, interval, res, cap = MAX_BARS) {
  if (!res.capped || !res.n) return null;
  return `${label} ${interval}: capped at ${cap.toLocaleString('en-US')} bars (newest kept): loaded ${isoMinute(res.t[0] / MIN_MS)} to ${isoMinute(res.t[res.n - 1] / MIN_MS)} UTC. `
    + 'Pick a shorter window with From and To in the Market section (only that window plus warm-up bars is loaded), or a coarser interval.';
}
