// loadPanel (CONTRACT 12): many symbols on one aligned timeline, with alive masks, point-in-time membership masks and a
// coverage report. Never forward-fills o/h/l/c: a bar that does not exist is NaN and alive = 0.
import { loadBars } from './index.js';
import { loadSp500, symbolsBetween, yahooTicker, guardTickerReuse, memberMask } from './sp500.js';
import { loadTiingo } from './tiingo.js';
import { bulkSp500 } from './bulk-store.js';
import { sliceRange } from './util.js';

const DAY = 86400000;
const LONG_INTERVALS = new Set(['1d', '3d', '1w', '1M']);
const errText = (e) => String(e?.message ?? e);

// ---- calendar day of a bar in its exchange time zone ------------------------------------------------------------
const tzFormatters = new Map();
function tzOffsetMs(tz, instant) {
  let fmt = tzFormatters.get(tz);
  if (fmt === undefined) {
    try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); } catch { fmt = null; }
    tzFormatters.set(tz, fmt);
  }
  if (!fmt) return 0;
  const p = {};
  for (const x of fmt.formatToParts(new Date(instant))) p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
}

/**
 * Daily (and longer) bars from different markets open at different clock times (14:30 UTC New York, 00:00 UTC crypto).
 * Align them by the CALENDAR DAY in the bar's own time zone, as UTC midnight. Intraday bars keep their exact time.
 * @returns {Float64Array} same length as t; non-decreasing
 */
export function normalizeTimes(t, tz, cache = new Map()) {
  const out = new Float64Array(t.length);
  const zone = tz || 'UTC';
  let offs = cache.get(zone);
  if (!offs) { offs = new Map(); cache.set(zone, offs); }
  for (let i = 0; i < t.length; i++) {
    const d = Math.floor(t[i] / DAY);
    let off = offs.get(d);
    if (off === undefined) { off = zone === 'UTC' ? 0 : tzOffsetMs(zone, d * DAY + 12 * 3600e3); offs.set(d, off); }
    out[i] = Math.floor((t[i] + off) / DAY) * DAY;
  }
  return out;
}

/** Collapse equal normalized times (the last bar wins). Returns the same Bars when there is nothing to collapse. */
function dedupe(b, t) {
  let dup = 0;
  for (let i = 1; i < t.length; i++) if (t[i] === t[i - 1]) dup++;
  if (!dup) return { ...b, t };
  const keep = [];
  for (let i = 0; i < t.length; i++) if (!(i + 1 < t.length && t[i + 1] === t[i])) keep.push(i);
  const pick = (a) => Float64Array.from(keep, (i) => a[i]);
  return { ...b, t: pick(t), o: pick(b.o), h: pick(b.h), l: pick(b.l), c: pick(b.c), v: pick(b.v) };
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

function intersectSorted(a, b) {
  const out = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) { if (a[i] === b[j]) { out.push(a[i]); i++; j++; } else if (a[i] < b[j]) i++; else j++; }
  return Float64Array.from(out);
}

/**
 * @typedef {{source:string, symbol:string, interval:string}} Member
 * @param {{name?:string, members:Member[], align?:'union'|'intersection', pointInTime?:'sp500', from?:number|null, to?:number|null}} universe
 *   from/to (ms) restrict the panel (and, for point-in-time universes, which symbols are loaded).
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{loadBars?:Function, loadSp500?:Function, loadTiingo?:Function, tiingoKey?:string, concurrency?:number, fetch?:Function, sleep?:Function, now?:()=>number}} [deps]
 *   tiingoKey: server side only (BB). When present, point-in-time members that Yahoo does not know are fetched from Tiingo.
 * @returns {Promise<object>} Panel (see CONTRACT 12) plus `coverage` (point-in-time universes) and `align`
 */
export async function loadPanel(universe, onProgress = () => {}, deps = {}) {
  const load = deps.loadBars ?? loadBars;
  const align = universe.align === 'intersection' ? 'intersection' : 'union';
  const warnings = [];
  const pit = universe.pointInTime === 'sp500';
  const from = universe.from ?? null, to = universe.to ?? null;

  // 1) who is in the universe
  let sp = null;
  /** @type {{label:string, source:string, symbol:string, interval:string, spans?:[number,number|null][]}[]} */
  let entries;
  // On BB (deps.bulk) daily S&P 500 panels use the bulk store: its own membership intervals and price files, which
  // include the dead members (LEHMQ-201203 ...), so the coverage report shows (near) nothing missing.
  const interval0 = universe.members?.[0]?.interval ?? '1d';
  const useBulk = pit && !!deps.bulk && interval0 === '1d';
  if (pit) {
    onProgress(0, 'S&P 500 membership');
    sp = useBulk ? await bulkSp500(deps.bulk) : await (deps.loadSp500 ?? loadSp500)(deps);
    const only = universe.members?.length ? new Set(universe.members.map((m) => m.symbol)) : null;
    const interval = interval0;
    entries = symbolsBetween(sp, from, to).filter((s) => !only || only.has(s)).map((s) => (useBulk
      ? { label: s, source: 'bulk', symbol: s, interval, spans: sp.spans[s] }
      : { label: s, source: 'yahoo', symbol: yahooTicker(s), interval, spans: sp.spans[s] }));
    if (sp.asOf && (to ?? (deps.now ? deps.now() : Date.now())) - sp.asOf > 45 * DAY) warnings.push(`The membership list ends ${new Date(sp.asOf).toISOString().slice(0, 10)}; index changes after that date are not reflected.`);
  } else {
    entries = (universe.members ?? []).map((m) => ({ label: m.symbol, source: m.source, symbol: m.symbol, interval: m.interval }));
  }
  if (!entries.length) throw new Error('The universe has no members');
  const dup = entries.map((e) => e.label).filter((x, i, a) => a.indexOf(x) !== i);
  if (dup.length) throw new Error(`Duplicate symbol in universe: ${[...new Set(dup)].join(', ')}`);
  const interval = entries[0].interval;
  if (entries.some((e) => e.interval !== interval)) throw new Error('All members of a universe must use the same interval');
  const longBars = LONG_INTERVALS.has(interval);

  // 2) load every member (full history: the ticker-reuse guard needs the first trade date)
  let done = 0;
  const failReasons = new Map();
  const bulkNotes = new Map();
  const tzCache = new Map(); // one per-day time zone offset table for all members (Intl lookups are slow)
  const loaded = await pool(entries, deps.concurrency ?? 6, async (e) => {
    const fromTiingo = async (why) => {
      if (!(pit && deps.tiingoKey)) return { reason: why };
      try { return { bars: await (deps.loadTiingo ?? loadTiingo)({ symbol: e.label, key: deps.tiingoKey }, undefined, deps) }; }
      catch (err2) { return { reason: `${why}; Tiingo: ${errText(err2)}` }; }
    };
    /** Align a loaded series and apply the ticker-reuse guard. */
    const accept = (bars) => {
      if (bars.warnings?.length) {
        for (const w of bars.warnings) {
          if (/Yahoo serves only/.test(w)) continue;
          // bulk members: routine notes are counted once for the panel, the rest is kept per member
          if (e.source === 'bulk') {
            const kind = /only a close/.test(w) ? 'close-only bars (open/high/low = close)' : /is delisted/.test(w) ? 'delisted' : /continues the series/.test(w) ? 'continued with Yahoo'
              : /UNADJUSTED 2011-2026|Unadjusted prices|Not fully adjusted/.test(w) ? 'partly unadjusted (2011-2026 set)' : /split-like jump/.test(w) ? 'unconfirmed split-like jumps left as is'
                : /gap\(s\) of more than 30 days/.test(w) ? 'data gaps over 30 days' : null;
            if (kind) { bulkNotes.set(kind, (bulkNotes.get(kind) ?? 0) + 1); continue; }
          }
          warnings.push(`${e.label}: ${w}`);
        }
      }
      const t = longBars ? normalizeTimes(bars.t, bars.tz, tzCache) : bars.t;
      const norm = dedupe(bars, t);
      const firstTime = norm.t[0];
      let spans = e.spans;
      if (pit) {
        spans = guardTickerReuse(e.spans, firstTime);
        if (!spans.length) return { reason: `ticker reuse: every index span ended before this listing began (${new Date(firstTime).toISOString().slice(0, 10)})`, reused: true };
      }
      const cut = sliceRange(norm, from, to);
      if (!cut.t.length) return { reason: 'no bars inside the requested range' };
      return { bars: cut, spans, firstTime, lastTime: cut.t[cut.t.length - 1], meta: { name: bars.name ?? e.label, source: bars.source ?? e.source, assetClass: bars.assetClass ?? 'other', currency: bars.currency } };
    };
    let res = null;
    try {
      // bulk: `to` lets the loader skip the Yahoo continuation when the panel ends before the bulk data does
      const bars = await load({ source: e.source, symbol: e.symbol, interval: e.interval, ...(e.source === 'bulk' && to != null ? { to } : {}) }, undefined, deps);
      if (bars?.t?.length) res = accept(bars); else res = { reason: 'no bars' };
    } catch (err) { res = { reason: errText(err) }; }
    if (!res.bars && pit && deps.tiingoKey) {
      const t = await fromTiingo(res.reason);
      if (t.bars?.t?.length) { const again = accept(t.bars); res = again.bars ? again : { ...again, reason: `${res.reason}; Tiingo: ${again.reason}` }; }
      else res = { ...res, reason: t.reason };
    }
    onProgress(Math.min(0.95, 0.95 * ++done / entries.length), `Loaded ${done}/${entries.length} (${e.label})`);
    return { e, ...res };
  });
  onProgress(0.96, 'Aligning');

  // 3) timeline
  const ok = loaded.filter((x) => x.bars);
  if (!ok.length) throw new Error(`None of the ${entries.length} symbols could be loaded (${[...new Set(loaded.map((x) => x.reason))].slice(0, 3).join(' | ')})`);
  let timeline;
  if (align === 'intersection') {
    timeline = ok[0].bars.t;
    for (let k = 1; k < ok.length; k++) timeline = intersectSorted(timeline, ok[k].bars.t);
    if (!timeline.length) throw new Error('The symbols have no common bar times (intersection is empty)');
  } else {
    const total = ok.reduce((s, x) => s + x.bars.t.length, 0);
    const all = new Float64Array(total);
    let p = 0;
    for (const x of ok) { all.set(x.bars.t, p); p += x.bars.t.length; }
    all.sort();
    let m = 0;
    for (let i = 0; i < all.length; i++) if (i === 0 || all[i] !== all[i - 1]) all[m++] = all[i];
    timeline = all.slice(0, m);
  }
  const n = timeline.length;
  const tEnd = timeline[n - 1];

  // 4) fill columns. Missing symbols share one read-only NaN column and one all-zero mask.
  const nanCol = new Float64Array(n).fill(NaN);
  const zeroMask = new Uint8Array(n);
  const symbols = [], meta = [];
  const O = [], H = [], L = [], C = [], V = [], alive = [], member = pit ? [] : null;
  const missingSymbols = [];
  let memberDays = 0, memberDaysWithPrice = 0;
  for (const x of loaded) {
    symbols.push(x.e.label);
    if (!x.bars) {
      missingSymbols.push(x.e.label);
      meta.push({ symbol: x.e.label, name: x.e.label, source: x.e.source, assetClass: 'equity', currency: undefined, firstTime: NaN, lastTime: NaN, missing: true, reason: x.reason });
      O.push(nanCol); H.push(nanCol); L.push(nanCol); C.push(nanCol); V.push(nanCol); alive.push(zeroMask);
      if (pit) {
        const mm = memberMask(x.e.spans, timeline); // member-days without prices count against coverage
        member.push(mm);
        for (let i = 0; i < n; i++) memberDays += mm[i];
      }
      continue;
    }
    const b = x.bars;
    const o = new Float64Array(n).fill(NaN), h = new Float64Array(n).fill(NaN), l = new Float64Array(n).fill(NaN), c = new Float64Array(n).fill(NaN), v = new Float64Array(n).fill(NaN);
    const a = new Uint8Array(n);
    let k = 0;
    for (let j = 0; j < b.t.length; j++) {
      while (k < n && timeline[k] < b.t[j]) k++;
      if (k >= n) break;
      if (timeline[k] === b.t[j]) { o[k] = b.o[j]; h[k] = b.h[j]; l[k] = b.l[j]; c[k] = b.c[j]; v[k] = b.v[j]; a[k] = 1; k++; }
    }
    O.push(o); H.push(h); L.push(l); C.push(c); V.push(v); alive.push(a);
    if (pit) {
      const mm = memberMask(x.spans, timeline);
      member.push(mm);
      for (let i = 0; i < n; i++) { memberDays += mm[i]; memberDaysWithPrice += mm[i] & a[i]; }
    }
    meta.push({ symbol: x.e.label, name: x.meta.name, source: x.meta.source, assetClass: x.meta.assetClass, currency: x.meta.currency, firstTime: x.firstTime, lastTime: x.lastTime, ...(x.lastTime < tEnd - 10 * DAY ? { delisted: true } : {}) });
  }

  // 5) warnings and coverage
  if (bulkNotes.size) warnings.push(`Bulk store members: ${[...bulkNotes.entries()].map(([k, c]) => `${c} ${k}`).join('; ')}.`);
  for (const x of loaded) if (!x.bars) failReasons.set(x.reason, (failReasons.get(x.reason) ?? 0) + 1);
  if (missingSymbols.length) {
    const top = [...failReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r, c]) => `${c} x ${r}`).join('; ');
    warnings.push(`${missingSymbols.length} of ${entries.length} symbols have no price data: ${missingSymbols.slice(0, 12).join(', ')}${missingSymbols.length > 12 ? ', ...' : ''}. Reasons: ${top}`);
  }
  const panel = { symbols, t: timeline, o: O, h: H, l: L, c: C, v: V, alive, member, meta, warnings, align, interval };
  if (pit) {
    const covered = memberDays ? memberDaysWithPrice / memberDays : 1;
    panel.coverage = {
      members: entries.length,
      withPrices: entries.length - missingSymbols.length,
      missing: missingSymbols,
      memberDaysCovered: covered,
      asOf: sp.asOf,
      biasNote: missingSymbols.length
        ? `${missingSymbols.length} of ${entries.length} companies that were in the S&P 500 in this window have no price history (${useBulk ? 'not in the bulk store' : 'delisted, acquired or renamed names that Yahoo no longer serves'}); they cover ${((1 - covered) * 100).toFixed(1)}% of member-days. Results are biased upward because failed companies are missing.`
        : 'Every company that was in the S&P 500 in this window has prices.',
      membershipSource: sp.source ?? null,
    };
  } else panel.coverage = null;
  onProgress(1, `Panel: ${symbols.length} symbols, ${n.toLocaleString()} bars`);
  return panel;
}
