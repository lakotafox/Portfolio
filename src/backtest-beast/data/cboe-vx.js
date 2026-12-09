// Source 'cboe-vx' (CONTRACT 18, BB only): Cboe VIX futures, daily, 2013 to today, from the VX store built by
// bb-engine/bulk/convert-vx.ps1 (cache\vx): every contract (603: 165 standard monthlies + weeklies) and a continuous series.
//   symbols: 'VX' (= 'VX1', front month, continuous), 'VX2' (second month, continuous), 'VXF24' (a standard monthly by
//            month code), 'VX-2024-01-10' or '2024-01-10' (any contract by its expiry date, weeklies too)
// - Close = Cboe's daily SETTLEMENT price; open/high/low come from trades (flat at the settle on days without volume).
// - Continuous front month: on each date the nearest standard monthly expiring AFTER that date; it is rolled at the close
//   `rollDays` trading days before its final settlement date (default 1 = the close of the day before expiry).
//   `adjust`: 'ratio' (default: older prices scaled by new/old at each roll, so returns across rolls are real and the
//   newest prices are actual settles), 'difference' (shifted by the roll gaps; VX contango drives old prices below zero)
//   or 'none' (raw stitch: every roll is a price jump). Bars carry `rolls`, `contracts`, `contractSegments`, multiplier 1000.
import { BAR_OFFSET_MS } from './bulk-store.js';
import { buildBars, sliceRange } from './util.js';

const DAY = 86400000;
const MULTIPLIER = 1000;
const fmt = (x, d = 5) => (Number.isFinite(x) ? +x.toPrecision(d) : x);
const isoDay = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const dayOf = (iso) => Math.round(Date.parse(`${String(iso).slice(0, 10)}T00:00:00Z`) / DAY);
const parseJson = (text, name) => { try { return JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new Error(`VX store: ${name} is not valid JSON (${e.message})`); } };

const memo = new WeakMap();
/** Open (memoized) the VX store indexes. @param {{readText:(rel:string)=>Promise<string>}} store */
export function openVx(store) {
  if (!store || typeof store.readText !== 'function') throw new Error('The Cboe VIX futures store exists only on the Backtest Beast engine (BB): connect with the PIN to use it.');
  let p = memo.get(store);
  if (!p) {
    p = (async () => {
      const [man, con] = await Promise.all(['manifest.json', 'contracts.json'].map((f) => store.readText(f).catch((e) => { throw new Error(`VX store: cannot read ${f} (${e.message}); run bb-engine/bulk/convert-vx.ps1 on BB`); })));
      const t = man.replace(/^﻿/, '').trim();
      const manifest = parseJson(t.startsWith('{') && t.includes('\n{') ? t.split('\n')[0] : t, 'manifest.json');
      const contracts = parseJson(con, 'contracts.json').map((c) => ({ ...c, expiryDay: dayOf(c.expiry) }));
      const byId = new Map(contracts.map((c) => [c.id, c]));
      const bySymbol = new Map(contracts.map((c) => [c.symbol.toUpperCase(), c]));
      const missing = (manifest.missingMonthly || []).map((s) => String(s).slice(0, 7));
      return { store, manifest, contracts, byId, bySymbol, missing };
    })();
    memo.set(store, p);
    p.catch(() => memo.delete(store));
  }
  return p;
}

/** Which series a symbol means: { kind: 'continuous', nth } or { kind: 'contract', contract } or null. */
export function resolveVx(vx, symbol) {
  const s = String(symbol ?? '').trim().toUpperCase();
  if (s === 'VX' || s === 'VX1' || s === 'VX=F' || s === '/VX' || s === 'VIX FUTURES') return { kind: 'continuous', nth: 1 };
  if (s === 'VX2') return { kind: 'continuous', nth: 2 };
  if (vx.bySymbol.has(s)) return { kind: 'contract', contract: vx.bySymbol.get(s) };
  const m = /^(?:VX[-_ ]?)?(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (m && vx.byId.has(m[1])) return { kind: 'contract', contract: vx.byId.get(m[1]) };
  const y4 = /^VX([FGHJKMNQUVXZ])(\d{4})$/.exec(s); // VXF2024
  if (y4) { const c = vx.bySymbol.get(`VX${y4[1]}${y4[2].slice(2)}`); if (c) return { kind: 'contract', contract: c }; }
  return null;
}

/** Parse a CSV with a header into { col: number[] } (string columns listed in `text` stay strings). */
export function parseTable(text, textCols = []) {
  const lines = text.replace(/^﻿/, '').split('\n');
  const head = lines[0].trim().split(',');
  const out = Object.fromEntries(head.map((k) => [k, []]));
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line) continue;
    const p = line.split(',');
    for (let j = 0; j < head.length; j++) out[head[j]].push(textCols.includes(head[j]) ? p[j] ?? '' : p[j] === '' || p[j] === undefined ? NaN : +p[j]);
  }
  return out;
}

const readContract = async (vx, id) => {
  const T = parseTable(await vx.store.readText(`c/k=${id}/p0.csv`));
  const idx = T.d.map((_, i) => i).sort((a, b) => T.d[a] - T.d[b]);
  const pick = (k) => idx.map((i) => T[k][i]);
  return { d: pick('d'), o: pick('o'), h: pick('h'), l: pick('l'), c: pick('c'), v: pick('v'), oi: pick('oi') };
};

/**
 * Continuous series from continuous.csv (pure, exported for tests).
 * @param {object} C parsed continuous.csv (d, e1, o1..oi1, e2, o2..oi2)
 * @param {{ nth:1|2, rollDays:number, adjust:'ratio'|'difference'|'none', priceOn:(id:string, day:number)=>Promise<number|undefined> }} opt
 */
export async function buildContinuous(C, { nth = 1, rollDays = 1, adjust = 'ratio', priceOn }) {
  const n = C.d.length;
  const held = new Array(n), col = new Array(n); // contract id and column set (1 or 2) used on each day
  for (let i = 0; i < n; i++) {
    let use = nth;
    if (nth === 1 && rollDays > 1 && C.e2[i]) {
      const E = dayOf(C.e1[i]);
      let left = 0; // trading days after this one up to and including the front's expiry date
      for (let j = i + 1; j < n && C.d[j] <= E; j++) left++;
      if (left < rollDays) use = 2;
    }
    held[i] = use === 1 ? C.e1[i] : C.e2[i];
    col[i] = use;
  }
  const val = (k, i) => C[`${k}${col[i]}`][i];
  const rolls = [], gaps = [];
  let prev = -1; // the last day with a held contract (VX2 has none where the store has no second month)
  for (let i = 0; i < n; i++) {
    if (!held[i]) continue;
    if (prev >= 0 && held[i] !== held[prev]) {
      const old = val('c', prev);
      let neu = held[i] === C.e2[prev] ? C.c2[prev] : held[i] === C.e1[prev] ? C.c1[prev] : undefined;
      if (!Number.isFinite(neu) && priceOn) neu = await priceOn(held[i], C.d[prev]);
      const ok = Number.isFinite(neu) && neu > 0 && old > 0;
      const gap = ok ? neu - old : 0, ratio = ok ? neu / old : 1;
      gaps.push({ i, gap, ratio, ok });
      rolls.push({ time: C.d[i] * DAY + BAR_OFFSET_MS, from: held[prev], to: held[i], gap: ok ? gap : null, gapPct: ok ? ratio - 1 : null, measuredOn: isoDay(C.d[prev]) });
    }
    prev = i;
  }
  // back-adjust: segment before roll r gets the product (sum) of all later rolls
  const mult = new Float64Array(n).fill(1), add = new Float64Array(n);
  if (adjust !== 'none') {
    let m = 1, a = 0, r = gaps.length - 1;
    for (let i = n - 1; i >= 0; i--) {
      while (r >= 0 && gaps[r].i > i) { m *= gaps[r].ratio; a += gaps[r].gap; r--; }
      if (adjust === 'ratio') mult[i] = m; else add[i] = -a;
    }
  }
  const t = [], o = [], h = [], l = [], c = [], v = [];
  for (let i = 0; i < n; i++) {
    const cc = held[i] ? val('c', i) : NaN;
    if (!(cc > 0)) continue;
    t.push(C.d[i] * DAY + BAR_OFFSET_MS);
    const adj = (x) => (Number.isFinite(x) ? x * mult[i] + add[i] : cc * mult[i] + add[i]);
    o.push(adj(val('o', i))); h.push(adj(val('h', i))); l.push(adj(val('l', i))); c.push(adj(cc)); v.push(Number.isFinite(val('v', i)) ? val('v', i) : 0);
  }
  const segT = [], segId = [];
  for (let i = 0; i < n; i++) if (held[i] && held[i] !== segId[segId.length - 1]) { segT.push(C.d[i] * DAY + BAR_OFFSET_MS); segId.push(held[i]); }
  return { cols: { t, o, h, l, c, v }, rolls, unmeasured: gaps.filter((g) => !g.ok).length, contractSegments: { t: Float64Array.from(segT), id: segId } };
}

/**
 * @param {{symbol:string, interval?:string, from?:number|null, to?:number|null, adjust?:'ratio'|'difference'|'none', rollDays?:number}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{vx:{readText:Function}}} deps
 */
export async function loadCboeVx(q, onProgress = () => {}, deps = {}) {
  if ((q.interval ?? '1d') !== '1d') throw new Error('Cboe VIX futures are daily bars only (interval 1d)');
  const vx = await openVx(deps.vx);
  const r = resolveVx(vx, q.symbol);
  if (!r) throw new Error(`Cboe VIX futures: no series called ${q.symbol} (try VX for the continuous front month, VX2, VXF24 or VX-2024-01-17)`);
  const warnings = ['Close = Cboe daily settlement price; open/high/low from trades (flat at the settle on days without volume). Multiplier $1,000 per point.'];
  let cols, meta;
  if (r.kind === 'contract') {
    const k = r.contract;
    onProgress(0.2, `VX ${k.symbol}: reading`);
    const X = await readContract(vx, k.id);
    cols = { t: X.d.map((d) => d * DAY + BAR_OFFSET_MS), o: X.o, h: X.h, l: X.l, c: X.c, v: X.v.map((x) => (Number.isFinite(x) ? x : 0)) };
    warnings.push(`${k.symbol}: single ${k.monthly ? 'standard monthly' : 'weekly'} contract ${k.label}, final settlement ${k.expiry}; the row dated ${k.expiry} is its short last session (it settles to the VIX special opening quotation).`);
    meta = { symbol: k.symbol, name: `VIX futures ${k.label}${k.monthly ? '' : ' weekly'}, expires ${k.expiry}`, adjusted: 'none', expiry: k.expiry, contract: k.id };
  } else {
    const adjust = q.adjust ?? 'ratio';
    if (!['ratio', 'difference', 'none'].includes(adjust)) throw new Error(`Cboe VIX futures: adjust must be ratio, difference or none (got ${adjust})`);
    const rollDays = Math.max(1, Math.min(15, Math.floor(Number.isFinite(q.rollDays) ? q.rollDays : 1)));
    onProgress(0.2, `VX${r.nth}: reading the continuous series`);
    const C = parseTable(await vx.store.readText('continuous.csv'), ['e1', 'e2']);
    const cache = new Map();
    const priceOn = async (id, day) => {
      if (!vx.byId.has(id)) return undefined;
      if (!cache.has(id)) cache.set(id, await readContract(vx, id));
      const X = cache.get(id); const j = X.d.indexOf(day); return j >= 0 ? X.c[j] : undefined;
    };
    const built = await buildContinuous(C, { nth: r.nth, rollDays: r.nth === 1 ? rollDays : 1, adjust, priceOn });
    cols = built.cols;
    const rule = r.nth === 1
      ? `front month = the nearest standard monthly expiring after each date, rolled at the close ${rollDays === 1 ? 'of the trading day before its final settlement date' : `${rollDays} trading days before its final settlement date`}`
      : 'second month = the next standard monthly after the front month, rolled when the front month expires';
    warnings.push(`VX${r.nth === 1 ? '' : '2'} continuous: ${rule}. ${built.rolls.length} rolls; ${adjust === 'none' ? 'UNADJUSTED: every roll is a price jump (VX contango: usually up)' : adjust === 'ratio' ? 'ratio back-adjusted: older prices scaled by new/old at each roll, the newest prices are real settles' : 'difference back-adjusted: older prices shifted by the roll gaps, the newest prices are real settles'}.`);
    if (built.unmeasured) warnings.push(`${built.unmeasured} roll gap(s) could not be measured (no settle of both contracts on the roll day) and count as 0.`);
    if (adjust === 'difference' && cols.c.some((x) => x <= 0)) warnings.push('Difference adjustment pushes older VX prices to zero or below (years of contango roll costs): use ratio for percent returns.');
    const lo = cols.t.length ? isoDay(Math.floor(cols.t[0] / DAY)).slice(0, 7) : '', hi = cols.t.length ? isoDay(Math.floor(cols.t[cols.t.length - 1] / DAY)).slice(0, 7) : '';
    const gone = vx.missing.filter((m) => m >= lo && m <= hi);
    if (gone.length) warnings.push(`Standard monthly contract(s) missing from the downloaded Cboe files: ${gone.join(', ')} (holiday-shifted expiries). In those months the series holds the next monthly instead.`);
    meta = {
      symbol: `VX${r.nth === 1 ? '' : '2'}`, name: `VIX futures ${r.nth === 1 ? 'front' : 'second'} month (continuous, ${adjust})`, adjusted: adjust,
      rolls: built.rolls, rollRule: rule, rollDays: r.nth === 1 ? rollDays : null, contractSegments: built.contractSegments,
      contracts: [...new Set(built.contractSegments.id)],
    };
  }
  const { bars } = buildBars(cols, { ...meta, source: 'cboe-vx', interval: '1d', assetClass: 'future', currency: 'USD', tz: 'America/Chicago', root: 'VX', multiplier: MULTIPLIER });
  onProgress(1, `${meta.symbol}: ${bars.t.length.toLocaleString('en-US')} bars`);
  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  out.warnings = warnings;
  return out;
}

/** Search the VX store (BB only): 'VX', 'VIX', 'VXF2', 'VX-2024-01', '2024-01'. */
export async function searchCboeVx(store, q, limit = 8) {
  const s = String(q ?? '').trim().toUpperCase().replace(/^\//, '');
  const date = /^(?:VX-?)?(\d{4}-\d{2}(?:-\d{2})?)$/.exec(s);
  if (!s || !(s.startsWith('VX') || s.startsWith('VIX') || date)) return [];
  const vx = await openVx(store);
  const m = vx.manifest;
  const code = s.replace(/^VIX\s*(FUTURES?)?/, 'VX');
  const out = [];
  if (!date && /^VX[12]?$/.test(code)) {
    out.push({ symbol: 'VX', name: `VIX futures front month, continuous (Cboe settles ${m.continuousFrom ?? ''} to ${m.continuousTo ?? ''}, rolls stated)`, exchange: 'BB Cboe', type: 'FUTURE', source: 'cboe-vx' });
    out.push({ symbol: 'VX2', name: 'VIX futures second month, continuous', exchange: 'BB Cboe', type: 'FUTURE', source: 'cboe-vx' });
  }
  const hits = vx.contracts.filter((c) => (date ? c.id.startsWith(date[1]) : c.symbol.toUpperCase().startsWith(code)));
  hits.sort((a, b) => (b.monthly - a.monthly) || (b.expiryDay - a.expiryDay));
  for (const c of hits) {
    if (out.length >= limit) break;
    out.push({ symbol: c.symbol, name: `VIX futures ${c.label}${c.monthly ? '' : ' weekly'}, expires ${c.expiry} (${c.first} to ${c.last})`, exchange: 'BB Cboe', type: 'FUTURE', source: 'cboe-vx' });
  }
  return out;
}

