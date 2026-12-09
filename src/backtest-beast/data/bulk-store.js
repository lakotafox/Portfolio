// The bulk store on BB (CONTRACT 17): free bulk datasets converted by bb-engine/bulk/convert.ps1 into
// <cache>/bulk: one small CSV per series plus JSON indexes. Pure code: the files are read through an injected
// `deps.bulk = { readText(relPath) -> Promise<string> }` (bb-engine/data-service.js), so this module runs in the
// browser bundle too, where it is simply never given a store.
//
//   manifest.json      build info, dataset end dates
//   equities.json      [{ s, set:'sp500'|'us', k, first, last, n, ohlc_from, cont }]
//   splits.json        [{ s, d, f, r, conf }] split-like jumps found in the UNADJUSTED 2011-2026 set (candidates)
//   membership.json    [{ s, start, end }] S&P 500 membership intervals, end exclusive (null = member today)
//   futures.json       [{ i, description, pointsize, currency, assetClass, region, first, last, n }]
//   sp500-splits.json  [{ s, d, f }] the S&P set's split events (f = 2 for 2:1); optional (stores built before 2026-12-09 lack it)
//   splits-dolthub.json [{ s, d, f, to, for }] DoltHub post-no-preference/stocks split table (f = to / for: 2 for 2:1, 0.125
//                      for 1:8), 2014 on, every US ticker incl. dead ones; fetched by fetch-splits-dolthub.ps1; optional
//   eq/k=<k>/p0.csv    d,o,h,l,c,v[,a]  d = days since 1970-01-01; empty o/h/l = close-only bar; a = total-return close
//   fut/k=fut_<i>/p0.csv  d,adj,price,contract,fwd,fwdc

export const DAY = 86400000;
/** Daily bars are stamped 14:30 UTC on their trading date (09:30 or 10:30 New York): the New York date never shifts. */
export const BAR_OFFSET_MS = 14.5 * 3600e3;
/** A series counts as live when it reaches its dataset's end within this many days. */
export const LIVE_DAYS = 7;

/**
 * Famous delisted names under the ticker people remember. The S&P set files dead companies under their final
 * (often OTC, Q-suffixed) ticker plus the month they died: LEH traded as LEHMQ after the bankruptcy.
 * Targets that do not exist in the store are ignored.
 */
export const CURATED_ALIASES = {
  LEH: 'LEHMQ-201203', ENE: 'ENRNQ-200411', WCOM: 'WCOEQ-200404', WM: 'WAMUQ-201203', BSC: 'BSC-200805',
  CFC: 'CFC-200806', MER: 'MER-200812', WB: 'WB-200812', ABK: 'ABKFQ-201304', FNM: 'FNMA', FRE: 'FMCC',
  AMR: 'AAMRQ-201312', CIT: 'CITGQ-200912',
};

const dayOf = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? '')); return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY) : NaN; };
export const isoDay = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const parseJson = (text, name) => { try { return JSON.parse(text); } catch (e) { throw new Error(`bulk store: ${name} is not valid JSON (${e.message})`); } };
/** DuckDB writes one JSON object per line when ARRAY is off; accept both. */
const parseJsonObject = (text, name) => { const t = text.replace(/^﻿/, '').trim(); return parseJson(t.startsWith('{') && t.includes('\n{') ? t.split('\n')[0] : t, name); };

/** Ticker as the store spells it: upper case, BRK.B -> BRK-B. */
export const normSymbol = (s) => String(s ?? '').trim().toUpperCase().replace(/\./g, '-');
const DEAD_SUFFIX = /-(\d{6})$/;
/** 'LEHMQ-201203' -> 'LEHMQ' (dead-ticker month suffix removed), others unchanged. */
export const baseSymbol = (s) => s.replace(DEAD_SUFFIX, '');

/**
 * Does a split list (DoltHub, the S&P set's own list) confirm a measured split-like jump? Same rule everywhere: an
 * event within 3 days whose factor is within 5% of the jump's.
 * @param {{day:number,f:number}[]|undefined} list  @param {{day:number,f:number}} c
 */
export const listConfirms = (list, c) => !!list && list.some((x) => Math.abs(x.day - c.day) <= 3 && Math.abs(Math.log(c.f / x.f)) < 0.05);

const memo = new WeakMap();

/**
 * Open (and memoize per store object) the bulk store indexes.
 * @param {{readText:(rel:string)=>Promise<string>}} bulk
 */
export function openBulk(bulk) {
  if (!bulk || typeof bulk.readText !== 'function') throw new Error('The bulk store exists only on the Backtest Beast engine (BB): connect with the PIN to use it.');
  let p = memo.get(bulk);
  if (!p) {
    p = buildIndex(bulk);
    memo.set(bulk, p);
    p.catch(() => memo.delete(bulk));
  }
  return p;
}

async function buildIndex(bulk) {
  const [manifestText, eqText, splitText, memText, futText, spSplitText, doltText] = await Promise.all(
    ['manifest.json', 'equities.json', 'splits.json', 'membership.json', 'futures.json', 'sp500-splits.json', 'splits-dolthub.json'].map((f) => bulk.readText(f).catch((e) => {
      if (f === 'manifest.json' || f === 'equities.json') throw new Error(`bulk store: cannot read ${f} (${e.message}); run bb-engine/bulk/convert.ps1 on BB`);
      return '[]';
    })),
  );
  const manifest = parseJsonObject(manifestText, 'manifest.json');
  const ends = { sp500: dayOf(manifest.sp500End), us: dayOf(manifest.usEnd) };
  const sp = new Map(), us = new Map(), cont = new Map();
  for (const e of parseJson(eqText, 'equities.json')) {
    const x = { s: e.s, set: e.set, k: e.k, first: dayOf(e.first), last: dayOf(e.last), n: e.n, ohlcFrom: dayOf(e.ohlc_from), cont: !!e.cont };
    x.live = x.last >= ends[x.set] - LIVE_DAYS;
    if (x.set === 'sp500') sp.set(x.s, x);
    else if (x.cont) cont.set(x.s, x);
    else us.set(x.s, x);
  }
  const splits = new Map();
  for (const r of parseJson(splitText, 'splits.json')) {
    if (!splits.has(r.s)) splits.set(r.s, []);
    splits.get(r.s).push({ day: dayOf(r.d), f: r.f, r: r.r, conf: r.conf ?? null });
  }
  const membership = parseJson(memText, 'membership.json').map((r) => ({ s: r.s, start: dayOf(r.start), end: r.end ? dayOf(r.end) : null }));
  const futures = new Map(parseJson(futText, 'futures.json').map((f) => [f.i, { ...f, firstDay: dayOf(f.first), lastDay: dayOf(f.last) }]));
  const spSplits = new Map();
  for (const r of parseJson(spSplitText, 'sp500-splits.json')) {
    if (!(r.f > 0)) continue;
    if (!spSplits.has(r.s)) spSplits.set(r.s, []);
    spSplits.get(r.s).push({ day: dayOf(r.d), f: +r.f });
  }
  // DoltHub's split table (post-no-preference/stocks, 2014 on) by ticker as it traded then (BRK.B -> BRK-B); optional
  const doltSplits = new Map();
  for (const r of parseJson(doltText, 'splits-dolthub.json')) {
    if (!(r.f > 0) || r.f === 1) continue;
    const k = normSymbol(r.s);
    if (!doltSplits.has(k)) doltSplits.set(k, []);
    doltSplits.get(k).push({ day: dayOf(r.d), f: +r.f });
  }
  // dead S&P tickers by their base symbol (XLNX -> XLNX-202202), newest last
  const byBase = new Map();
  for (const x of sp.values()) {
    if (!DEAD_SUFFIX.test(x.s)) continue;
    const b = baseSymbol(x.s);
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(x);
  }
  for (const l of byBase.values()) l.sort((a, b) => a.last - b.last);
  const aliases = new Map(Object.entries(CURATED_ALIASES).filter(([, t]) => sp.has(t)));
  const aliasesOf = new Map();
  for (const [a, t] of aliases) { if (!aliasesOf.has(t)) aliasesOf.set(t, []); aliasesOf.get(t).push(a); }
  return { bulk, manifest, ends, sp, us, cont, splits, spSplits, doltSplits, membership, futures, byBase, aliases, aliasesOf };
}

/**
 * Which stored series a ticker means. Order: an S&P ticker as stored (bare or SYMBOL-YYYYMM); a curated alias
 * (LEH, ENE ...); a 2011-2026 ticker, unless it is a dead series that ends with a dead S&P ticker of the same base
 * (same company, the S&P copy is adjusted and longer); else the newest dead S&P ticker with that base.
 * @returns {null | { entry:object, via?:string }}
 */
export function resolveEquity(store, symbol) {
  const q = normSymbol(symbol);
  if (!q) return null;
  if (store.sp.has(q)) return { entry: store.sp.get(q) };
  if (store.aliases.has(q)) return { entry: store.sp.get(store.aliases.get(q)), via: `alias ${q}` };
  const dead = store.byBase.get(q);
  const u = store.us.get(q);
  if (u) {
    if (dead && !u.live) {
      const same = dead.find((x) => Math.abs(x.last - u.last) <= 10);
      if (same) return { entry: same, via: `${q} = ${same.s}` };
    }
    return { entry: u };
  }
  if (dead) { const x = dead[dead.length - 1]; return { entry: x, via: `${q} = ${x.s}` }; }
  return null;
}

/** Parse one equity CSV (d,o,h,l,c,v[,a]) into columns sorted by day. Empty cells become NaN. */
export function parseEquityCsv(text) {
  const lines = text.split('\n');
  const head = lines[0].trim().split(',');
  const col = (name) => head.indexOf(name);
  const iD = col('d'), iO = col('o'), iH = col('h'), iL = col('l'), iC = col('c'), iV = col('v'), iA = col('a');
  if (iD < 0 || iC < 0) throw new Error('bulk store: equity file without d/c columns');
  const n = lines.length - 1;
  const d = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n), v = new Float64Array(n);
  const a = iA >= 0 ? new Float64Array(n) : null;
  const f = (s) => (s === undefined || s === '' ? NaN : +s);
  let m = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line === '\r') continue;
    const p = line.replace(/\r$/, '').split(',');
    const cc = f(p[iC]);
    if (!(cc > 0)) continue;
    d[m] = +p[iD]; o[m] = f(p[iO]); h[m] = f(p[iH]); l[m] = f(p[iL]); c[m] = cc;
    const vv = f(p[iV]); v[m] = Number.isFinite(vv) ? vv : 0;
    if (a) { const aa = f(p[iA]); a[m] = aa > 0 ? aa : cc; }
    m++;
  }
  const out = { d: d.slice(0, m), o: o.slice(0, m), h: h.slice(0, m), l: l.slice(0, m), c: c.slice(0, m), v: v.slice(0, m), a: a ? a.slice(0, m) : null };
  let sorted = true;
  for (let i = 1; i < m; i++) if (out.d[i] <= out.d[i - 1]) { sorted = false; break; }
  if (!sorted) {
    const idx = Array.from({ length: m }, (_, i) => i).sort((x, y) => out.d[x] - out.d[y]);
    const keep = idx.filter((x, j) => j + 1 >= idx.length || out.d[idx[j + 1]] !== out.d[x]); // last of equal days wins
    for (const k of Object.keys(out)) if (out[k]) out[k] = Float64Array.from(keep, (i) => out[k][i]);
  }
  return out;
}

/** Read one stored equity series. */
export async function readEquity(store, entry) {
  return parseEquityCsv(await store.bulk.readText(`eq/k=${entry.k}/p0.csv`));
}

/** Parse a futures CSV (d,adj,price,contract,fwd,fwdc). */
export function parseFuturesCsv(text) {
  const lines = text.split('\n');
  const head = lines[0].trim().split(',');
  const ix = (n) => head.indexOf(n);
  const iD = ix('d'), iA = ix('adj'), iP = ix('price'), iC = ix('contract'), iF = ix('fwd'), iFC = ix('fwdc');
  const d = [], adj = [], price = [], contract = [], fwd = [], fwdc = [];
  const f = (s) => (s === undefined || s === '' ? NaN : +s);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line) continue;
    const p = line.split(',');
    const aa = f(p[iA]);
    if (!Number.isFinite(aa)) continue;
    d.push(+p[iD]); adj.push(aa); price.push(f(p[iP])); contract.push(p[iC] || ''); fwd.push(f(p[iF])); fwdc.push(p[iFC] || '');
  }
  // DuckDB's partitioned write does not keep row order: sort by day (the last of equal days wins)
  const idx = d.map((_, i) => i).sort((x, y) => d[x] - d[y] || x - y).filter((x, j, a) => j + 1 >= a.length || d[a[j + 1]] !== d[x]);
  const pick = (arr) => idx.map((i) => arr[i]);
  return { d: Float64Array.from(pick(d)), adj: Float64Array.from(pick(adj)), price: Float64Array.from(pick(price)), contract: pick(contract), fwd: Float64Array.from(pick(fwd)), fwdc: pick(fwdc) };
}

/** Bulk results for searchSymbols: equities (incl. dead names and aliases) and Carver futures. */
export async function searchBulk(bulk, q, limit = 12) {
  const store = await openBulk(bulk);
  const Q = normSymbol(q);
  if (!Q) return [];
  const out = [], seen = new Set();
  const push = (x, rank, via) => {
    if (seen.has(x.set + x.s)) return;
    seen.add(x.set + x.s);
    out.push({ rank, x, via });
  };
  const r = resolveEquity(store, Q);
  if (r) push(r.entry, 0, r.via);
  for (const map of [store.sp, store.us]) {
    for (const x of map.values()) {
      if (x.s.startsWith(Q)) push(x, x.s === Q ? 0 : 1 + (x.live ? 0 : 1) + x.s.length / 100);
      if (out.length > 400) break;
    }
  }
  out.sort((a, b) => a.rank - b.rank);
  const eq = out.slice(0, limit).map(({ x, via }) => {
    const dead = !x.live;
    const aka = store.aliasesOf.get(x.s);
    const what = x.set === 'sp500' ? 'S&P 500 member set' : 'US stocks 2011-2026, unadjusted';
    return {
      symbol: x.s,
      name: `${aka ? `${aka.join(', ')} -> ` : ''}${x.s}: ${what}, ${isoDay(x.first)} to ${dead ? `${isoDay(x.last)} (delisted)` : 'today'}${via && !aka ? ` (${via})` : ''}`,
      exchange: 'BB bulk', type: 'EQUITY', source: 'bulk', delisted: dead,
    };
  });
  const lo = String(q).trim().toLowerCase();
  const fut = [];
  for (const f of store.futures.values()) {
    const yahoo = CARVER_YAHOO[f.i];
    const hit = f.i.toLowerCase().startsWith(lo) || (yahoo && (yahoo.toLowerCase() === lo || yahoo.toLowerCase().replace('=f', '') === lo)) || (lo.length > 2 && String(f.description ?? '').toLowerCase().includes(lo));
    if (hit) fut.push({ symbol: f.i, name: `${f.description ?? f.i} (Carver back-adjusted ${f.first} to ${f.last}${yahoo ? `, then Yahoo ${yahoo}` : ''})`, exchange: 'Carver', type: 'FUTURE', source: 'futures-carver' });
    if (fut.length >= 6) break;
  }
  return [...eq, ...fut];
}

/**
 * Carver instrument -> Yahoo continuous front month with the same price units (contract size may differ:
 * DOW/RUSSELL/BITCOIN are micro contracts in Carver's set, the price is the same).
 */
export const CARVER_YAHOO = {
  SP500: 'ES=F', SP500_micro: 'MES=F', NASDAQ: 'NQ=F', NASDAQ_micro: 'MNQ=F', DOW: 'YM=F', RUSSELL: 'RTY=F',
  US2: 'ZT=F', US5: 'ZF=F', US10: 'ZN=F', US20: 'ZB=F', US30: 'UB=F',
  GOLD: 'GC=F', GOLD_micro: 'MGC=F', SILVER: 'SI=F', COPPER: 'HG=F', PLAT: 'PL=F', PALLAD: 'PA=F',
  CRUDE_W: 'CL=F', CRUDE_W_mini: 'QM=F', GAS_US: 'NG=F', GASOILINE: 'RB=F', HEATOIL: 'HO=F',
  CORN: 'ZC=F', WHEAT: 'ZW=F', REDWHEAT: 'KE=F', SOYBEAN: 'ZS=F', SOYOIL: 'ZL=F', SOYMEAL: 'ZM=F', OATIES: 'ZO=F', RICE: 'ZR=F',
  LIVECOW: 'LE=F', FEEDCOW: 'GF=F', LEANHOG: 'HE=F', COFFEE: 'KC=F', SUGAR11: 'SB=F', COTTON2: 'CT=F', COCOA: 'CC=F',
  EUR: '6E=F', JPY: '6J=F', GBP: '6B=F', AUD: '6A=F', CAD: '6C=F', CHF: '6S=F', NZD: '6N=F', MXP: '6M=F', BITCOIN: 'BTC=F',
};

/**
 * S&P 500 point-in-time membership from the bulk store, in data/sp500.js's shape (spans in ms, end exclusive,
 * null = still a member). Tickers are the store's own (dead ones as SYMBOL-YYYYMM), so every member has a price file.
 */
export async function bulkSp500(bulk) {
  const store = await openBulk(bulk);
  const spans = {};
  let first = Infinity;
  for (const r of store.membership) {
    (spans[r.s] ??= []).push([r.start * DAY, r.end == null ? null : r.end * DAY]);
    first = Math.min(first, r.start);
  }
  for (const k of Object.keys(spans)) spans[k].sort((a, b) => a[0] - b[0]);
  const asOf = Number.isFinite(Date.parse(store.manifest.membershipAsOf)) ? Date.parse(store.manifest.membershipAsOf) : null;
  return { symbols: Object.keys(spans).sort(), spans, asOf, firstDate: first * DAY, snapshots: 0, source: 'bulk: Johnbrick123/sp500-data membership intervals' };
}
