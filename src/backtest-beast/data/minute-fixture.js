// Test fixtures: tiny in-memory minute / forex / VX stores in the exact file formats bb-engine/bulk/minute-year.sql,
// minute-final.sql, forex.sql and vx.sql write (the .gz files are served as plain text, as data-service.js does).
import { nyOffsetMin } from './minute-store.js';
import { earlyCloseOf, EARLY_CLOSE_CALENDAR } from './nyse-calendar.js';

const DAY = 86400000;
export const dayNo = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);
export const isoOf = (d) => new Date(d * DAY).toISOString().slice(0, 10);
/** UTC minute of a New York wall-clock time on a date (not for 01:00-03:00 on a switch day). */
export const nyMinute = (iso, hh, mm = 0) => { const L = dayNo(iso) * 1440 + hh * 60 + mm; return L - nyOffsetMin((L + 300) * 60000); };
export const weekdays = (from, to) => { const out = []; for (let d = dayNo(from); d <= dayNo(to); d++) { const w = new Date(d * DAY).getUTCDay(); if (w && w !== 6) out.push(isoOf(d)); } return out; };

/** Minute bars for each date from New York hh:mm to hh:mm (end exclusive); price(i, m) -> close. */
export function sessionBars(dates, [h0, m0], [h1, m1], price) {
  const out = [];
  let i = 0;
  for (const iso of dates) {
    for (let x = h0 * 60 + m0; x < h1 * 60 + m1; x++) {
      const m = nyMinute(iso, Math.floor(x / 60), x % 60);
      const c = price(i, m);
      out.push({ m, o: c, h: c + 0.05, l: c - 0.05, c, v: 100 });
      i++;
    }
  }
  return out;
}

const minuteCsv = (rows) => ['m,o,h,l,c,v', ...rows.map((r) => [r.m, r.o, r.h, r.l, r.c, r.v].join(','))].join('\n') + '\n';

/**
 * Daily rows exactly as minute-year.sql computes them (New York date; regular session = bars opening 09:30 to 16:00,
 * the 16:00 closing-auction bar included, 09:30 to 13:00 on NYSE early-close days; rthEnd 960 = a store built before
 * 2026-12-09, 09:30 to 15:59; early = false: daily files built before the early-close calendar).
 */
export function dailyOf(rows, rthEnd = 961, early = true) {
  const by = new Map();
  for (const r of [...rows].sort((a, b) => a.m - b.m)) {
    const L = r.m + nyOffsetMin(r.m * 60000);
    const d = Math.floor(L / 1440), mod = L - d * 1440;
    const ec = early ? earlyCloseOf(d) : null;
    const rth = mod >= 570 && mod < (ec == null ? rthEnd : ec + 1);
    if (!by.has(d)) by.set(d, { d, o: null, h: -Infinity, l: Infinity, c: null, v: 0, n: 0, eo: r.o, eh: -Infinity, el: Infinity, ec: null, ev: 0, en: 0 });
    const x = by.get(d);
    x.eh = Math.max(x.eh, r.h); x.el = Math.min(x.el, r.l); x.ec = r.c; x.ev += r.v; x.en++;
    if (rth) { if (x.o == null) x.o = r.o; x.h = Math.max(x.h, r.h); x.l = Math.min(x.l, r.l); x.c = r.c; x.v += r.v; x.n++; }
  }
  const cell = (v) => (v == null || !Number.isFinite(v) ? '' : v);
  return ['d,o,h,l,c,v,n,eo,eh,el,ec,ev,en', ...[...by.values()].map((x) => [x.d, x.o, x.n ? x.h : null, x.n ? x.l : null, x.c, x.v, x.n, x.eo, x.eh, x.el, x.ec, x.ev, x.en].map(cell).join(','))].join('\n') + '\n';
}

/**
 * series: [{ s, k?, rows:[{m,o,h,l,c,v}] }]; files are split by New York year (stocks) or UTC year (yearOf: 'utc').
 * splits: [{ k, d (day number), f, r }]. oldDaily: daily files of a store built before 2026-12-09 (regular session
 * 09:30-15:59, no manifest.dailyRegular); earlyDaily = false: daily files built before the NYSE early-close calendar
 * (no manifest.dailyEarlyCloses). Returns { readText, files, reads }.
 */
export function makeMinuteStore({ series = [], splits = [], manifest = {}, yearOf = 'ny', daily = true, oldDaily = false, earlyDaily = true } = {}) {
  const files = new Map(), reads = [], index = [];
  for (const x of series) {
    const k = x.k ?? x.s;
    const byYear = new Map();
    for (const r of x.rows) {
      const y = new Date((yearOf === 'utc' ? r.m : r.m + nyOffsetMin(r.m * 60000)) * 60000).getUTCFullYear();
      if (!byYear.has(y)) byYear.set(y, []);
      byYear.get(y).push(r);
    }
    const list = [...byYear.entries()].sort((a, b) => a[0] - b[0]).map(([y, rows]) => {
      files.set(`y=${y}/k=${k}/p0.csv.gz`, minuteCsv(rows));
      const ms = rows.map((r) => r.m);
      return [y, rows.length, Math.min(...ms), Math.max(...ms)];
    });
    if (daily) files.set(`daily/k=${k}/p0.csv.gz`, dailyOf(x.rows, oldDaily ? 960 : 961, earlyDaily && !oldDaily));
    index.push({ k, s: x.s, first_m: Math.min(...list.map((f) => f[2])), last_m: Math.max(...list.map((f) => f[3])), n: x.rows.length, files: list });
  }
  const stocks = daily && yearOf === 'ny' && !oldDaily;
  files.set('manifest.json', JSON.stringify({ version: 1, ...(stocks ? { dailyRegular: '09:30-16:00' } : {}), ...(stocks && earlyDaily ? { dailyEarlyCloses: EARLY_CLOSE_CALENDAR } : {}), ...manifest }));
  files.set('index.json', JSON.stringify(index));
  files.set('splits.json', JSON.stringify(splits));
  return { files, reads, async readText(rel) { reads.push(rel); if (!files.has(rel)) throw new Error(`ENOENT ${rel}`); return files.get(rel); } };
}

/**
 * VX store: contracts [{ id, symbol, label, monthly, rows:[{ d (iso), c, o?, h?, l?, v?, oi? }] }]; the continuous file
 * is built with vx.sql's rule (front = nearest monthly expiring after the date that has a row on it).
 */
export function makeVxStore({ contracts = [], missingMonthly = [] } = {}) {
  const files = new Map(), reads = [];
  const cs = contracts.map((c) => ({ ...c, e: dayNo(c.id), rows: c.rows.map((r) => ({ o: r.c, h: r.c, l: r.c, v: 10, oi: 100, ...r, d: dayNo(r.d) })) }));
  for (const c of cs) files.set(`c/k=${c.id}/p0.csv`, ['d,o,h,l,c,v,oi,tc', ...c.rows.map((r) => [r.d, r.o, r.h, r.l, r.c, r.v, r.oi, r.c].join(','))].join('\n') + '\n');
  const dates = [...new Set(cs.flatMap((c) => c.rows.map((r) => r.d)))].sort((a, b) => a - b);
  const lines = ['d,e1,o1,h1,l1,c1,v1,oi1,e2,o2,h2,l2,c2,v2,oi2'];
  for (const d of dates) {
    const on = cs.filter((c) => c.monthly && c.e > d).map((c) => [c, c.rows.find((r) => r.d === d)]).filter(([, r]) => r).sort((a, b) => a[0].e - b[0].e).slice(0, 2);
    if (!on.length) continue;
    const part = ([c, r]) => [c.id, r.o, r.h, r.l, r.c, r.v, r.oi];
    lines.push([d, ...part(on[0]), ...(on[1] ? part(on[1]) : ['', '', '', '', '', '', ''])].join(','));
  }
  files.set('continuous.csv', lines.join('\n') + '\n');
  files.set('contracts.json', JSON.stringify(cs.map((c) => ({ id: c.id, symbol: c.symbol, label: c.label, expiry: c.id, monthly: c.monthly, first: isoOf(c.rows[0].d), last: isoOf(c.rows[c.rows.length - 1].d), n: c.rows.length }))));
  files.set('manifest.json', JSON.stringify({ version: 1, continuousFrom: isoOf(dates[0]), continuousTo: isoOf(dates[dates.length - 1]), missingMonthly }));
  return { files, reads, async readText(rel) { reads.push(rel); if (!files.has(rel)) throw new Error(`ENOENT ${rel}`); return files.get(rel); } };
}
