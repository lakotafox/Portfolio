// Source 'futures-carver' (CONTRACT 17, BB only): Rob Carver's pysystemtrade futures data from the bulk store.
// Back-adjusted continuous series per instrument (Panama / difference method) with the contract held on each day,
// 1982 to 2024-03, spliced to Yahoo's continuous front month (ES=F ...) after that. The splice gap is measured on the
// last Carver day and stated in warnings and `splice`.
import { openBulk, parseFuturesCsv, isoDay, DAY, BAR_OFFSET_MS, CARVER_YAHOO } from './bulk-store.js';
import { buildBars, sliceRange } from './util.js';

const fmt = (x, d = 6) => (Number.isFinite(x) ? +x.toPrecision(d) : x);
const REVERSE = new Map();
for (const [i, y] of Object.entries(CARVER_YAHOO)) {
  if (!REVERSE.has(y)) REVERSE.set(y, i);
  const root = y.replace(/=F$/, '');
  if (!REVERSE.has(root)) REVERSE.set(root, i);
}

/** 'SP500', 'sp500', 'ES', 'ES=F' -> 'SP500' (or null). */
export function resolveCarver(store, symbol) {
  const s = String(symbol ?? '').trim();
  if (!s) return null;
  if (store.futures.has(s)) return s;
  for (const k of store.futures.keys()) if (k.toLowerCase() === s.toLowerCase()) return k;
  const viaYahoo = REVERSE.get(s.toUpperCase());
  return viaYahoo && store.futures.has(viaYahoo) ? viaYahoo : null;
}

/** Roll events where the contract held changes. gap = next contract - old contract on the day before the roll. */
export function carverRolls(F) {
  const rolls = [];
  for (let k = 1; k < F.d.length; k++) {
    const a = F.contract[k - 1], b = F.contract[k];
    if (!a || !b || a === b) continue;
    const gap = (F.price[k] - F.adj[k]) - (F.price[k - 1] - F.adj[k - 1]);
    rolls.push({ time: F.d[k] * DAY + BAR_OFFSET_MS, from: a, to: b, gap: Number.isFinite(gap) ? gap : null, gapPct: Number.isFinite(gap) && F.price[k - 1] ? gap / F.price[k - 1] : null });
  }
  return rolls;
}

/**
 * @param {{symbol:string, interval?:string, from?:number|null, to?:number|null, adjust?:'difference'|'none'}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{bulk:{readText:Function}, fetch?:Function, now?:()=>number}} deps
 */
export async function loadFuturesCarver(q, onProgress = () => {}, deps = {}) {
  if ((q.interval ?? '1d') !== '1d') throw new Error('Carver futures are daily bars only (interval 1d)');
  const adjust = q.adjust ?? 'difference';
  if (adjust !== 'difference' && adjust !== 'none') throw new Error("Carver futures: adjust must be 'difference' (Carver's back-adjusted series) or 'none' (the contract held, unadjusted)");
  const store = await openBulk(deps.bulk);
  const inst = resolveCarver(store, q.symbol);
  if (!inst) throw new Error(`Carver futures: no instrument called ${q.symbol} (try SP500, US10, GOLD, CRUDE_W, or a Yahoo root such as ES)`);
  const info = store.futures.get(inst);
  const now = deps.now ? deps.now() : Date.now();
  onProgress(0.1, `Carver ${inst}: reading`);
  const F = parseFuturesCsv(await store.bulk.readText(`fut/k=fut_${inst}/p0.csv`));
  if (!F.d.length) throw new Error(`Carver futures: ${inst} has no bars`);
  const warnings = [];
  const day = [], c = [], o = [], h = [], l = [], v = [], contractOf = [];
  for (let k = 0; k < F.d.length; k++) {
    const x = adjust === 'none' ? F.price[k] : F.adj[k];
    if (!Number.isFinite(x)) continue;
    day.push(F.d[k]); o.push(x); h.push(x); l.push(x); c.push(x); v.push(0); contractOf.push(F.contract[k]);
  }
  const rolls = carverRolls(F);
  const T = F.d[F.d.length - 1];
  const kT = F.d.length - 1;
  warnings.push(`Carver ${inst} (${info.description ?? inst}): ${adjust === 'none' ? 'UNADJUSTED price of the contract held' : 'back-adjusted (difference) continuous series'} from ${isoDay(F.d[0])} to ${isoDay(T)}, ${rolls.length} rolls. Close only: open/high/low equal the close until ${isoDay(T)}.`);

  // Yahoo continuous front month after the Carver end
  const ySym = CARVER_YAHOO[inst];
  let splice = null;
  const wantsTail = q.to == null || q.to > T * DAY + BAR_OFFSET_MS;
  if (ySym && wantsTail) {
    onProgress(0.4, `Carver ${inst}: Yahoo ${ySym} after ${isoDay(T)}`);
    try {
      const f = deps.fetch ?? globalThis.fetch;
      const res = await f(`/api/bars?symbol=${encodeURIComponent(ySym)}&interval=1d`);
      let body = null;
      try { body = await res.json(); } catch { /* below */ }
      if (!res.ok || !body || !Array.isArray(body.t)) throw new Error(body?.error || `HTTP ${res.status}`);
      const Yd = body.t.map((t) => Math.floor(t / DAY)); // Yahoo stamps futures daily bars at 00:00 New York = the session date
      let jT = -1;
      for (let j = 0; j < Yd.length; j++) if (Yd[j] <= T && Yd[j] >= T - 5 && Number.isFinite(body.c[j])) jT = j;
      if (jT < 0) throw new Error(`no ${ySym} bar within 5 days before ${isoDay(T)}`);
      const yC = body.c[jT];
      const cP = F.price[kT], cA = F.adj[kT];
      const basis = Number.isFinite(cP) ? cP : cA;
      if (!(Math.abs(yC / basis - 1) <= 0.1)) throw new Error(`price units differ (Carver ${fmt(basis)} vs Yahoo ${fmt(yC)} on ${isoDay(Yd[jT])})`);
      const gap = yC - basis;
      const offset = adjust === 'difference' ? cA - yC : 0;
      let added = 0;
      for (let j = jT + 1; j < Yd.length; j++) {
        if (Yd[j] <= T || !(body.t[j] + DAY <= now)) continue;
        const vals = [body.o[j], body.h[j], body.l[j], body.c[j]];
        if (!vals.every(Number.isFinite)) continue;
        day.push(Yd[j]); o.push(body.o[j] + offset); h.push(body.h[j] + offset); l.push(body.l[j] + offset); c.push(body.c[j] + offset);
        v.push(Number.isFinite(body.v?.[j]) ? body.v[j] : 0); contractOf.push(ySym);
        added++;
      }
      splice = { date: isoDay(Yd[jT]), carverContract: F.contract[kT], carverPrice: cP, carverAdjusted: cA, yahoo: ySym, yahooClose: yC, gap, gapPct: gap / basis, offset, bars: added };
      warnings.push(`After ${isoDay(T)}: Yahoo ${ySym} (${added} bars), Yahoo's UNADJUSTED front-month stitch, so its own roll gaps are NOT removed. Splice on ${splice.date}: Carver held ${F.contract[kT]} at ${fmt(cP)}, Yahoo ${ySym} closed ${fmt(yC)}: gap ${fmt(gap)} (${fmt(gap / basis * 100, 3)}%)${adjust === 'difference' ? `; Yahoo prices shifted by ${fmt(offset)} to continue the back-adjusted series` : '; the unadjusted series jumps by that gap'}.`);
    } catch (err) {
      warnings.push(`No Yahoo ${ySym} continuation after ${isoDay(T)}: ${err.message}.`);
    }
  } else if (!ySym) warnings.push(`No Yahoo continuous contract is mapped for ${inst}: the series ends ${isoDay(T)}.`);
  if (adjust === 'difference' && c.some((x) => x <= 0)) warnings.push('Difference adjustment leaves some old prices at zero or below: use returns in points, not percent, for those years.');

  const t = day.map((d) => d * DAY + BAR_OFFSET_MS);
  const contracts = [];
  const segT = [], segId = [];
  for (let k = 0; k < contractOf.length; k++) {
    if (k === 0 || contractOf[k] !== contractOf[k - 1]) { segT.push(t[k]); segId.push(contractOf[k]); if (!contracts.includes(contractOf[k])) contracts.push(contractOf[k]); }
  }
  const meta = {
    symbol: inst, name: info.description ?? inst, source: 'futures-carver', interval: '1d', adjusted: adjust, assetClass: 'future',
    currency: info.currency ?? 'USD', tz: 'America/New_York', root: inst, multiplier: Number.isFinite(info.pointsize) ? info.pointsize : null,
    rolls, contracts, contractSegments: { t: Float64Array.from(segT), id: segId }, carverEnd: isoDay(T), splice,
  };
  const { bars } = buildBars({ t, o, h, l, c, v }, meta);
  onProgress(1, `Carver ${inst}: ${bars.t.length.toLocaleString()} bars`);
  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  out.warnings = warnings;
  return out;
}
