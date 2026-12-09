// Source 'bulk' (CONTRACT 17, BB only): US stocks including dead ones, from the bulk store (data/bulk-store.js).
//
// Merge rules, per ticker:
//   1. The S&P 500 set owns its tickers on every date it covers (split-adjusted close + total-return adj_close).
//   2. Where an S&P series stops early (EQR, RAD ... end 2018-03-27 there) the 2011-2026 set continues it, joined by the
//      price ratio on the common day. Those rows are UNADJUSTED: dividends after the join are not included, splits only
//      where Yahoo confirms them. The result is then flagged adjusted = false and says so in warnings.
//   3. Tickers the S&P set does not have come from the 2011-2026 set: unadjusted (adjusted = false). Split-like jumps
//      are applied only when Yahoo (live tickers), the S&P set's split column or DoltHub's split table (any ticker,
//      dead ones too, 2014 on: cache\bulk\splits-dolthub.json) confirms them; the others are listed.
//   4. Live tickers continue with Yahoo after the bulk end date. The join is checked on up to 20 common days (the price
//      ratio must be stable within 1.5%; otherwise it is another listing under the same ticker and nothing is joined),
//      and the whole history is rescaled by that ratio, so prices line up with Yahoo's today (adjusted and unadjusted).
//   5. Dead series are flagged `delisted`; a trading halt followed by a collapse (SIVB 2023-03) marks the post-halt
//      OTC tail in warnings and `otcTailFrom`.
import { openBulk, resolveEquity, readEquity, isoDay, DAY, BAR_OFFSET_MS, LIVE_DAYS, listConfirms, normSymbol, baseSymbol } from './bulk-store.js';
import { buildBars, sliceRange } from './util.js';

const DEAD_SUFFIX = /-\d{6}$/;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
const fmt = (x, d = 4) => (Number.isFinite(x) ? +x.toPrecision(d) : x);

/** Working rows (days) with the total-return factor f = adj_close / close (NaN = unknown) and an unadjusted flag. */
function rowsOf(raw, unadjusted) {
  const n = raw.d.length;
  const f = new Float64Array(n);
  for (let i = 0; i < n; i++) f[i] = raw.a ? raw.a[i] / raw.c[i] : NaN;
  return { d: Array.from(raw.d), o: Array.from(raw.o), h: Array.from(raw.h), l: Array.from(raw.l), c: Array.from(raw.c), v: Array.from(raw.v), f: Array.from(f), u: new Array(n).fill(unadjusted ? 1 : 0) };
}

/** Yahoo daily bars (raw proxy body) as days. Drops the still-forming bar. */
export async function fetchYahoo(symbol, deps, now) {
  const f = deps.fetch ?? globalThis.fetch;
  const res = await f(`/api/bars?symbol=${encodeURIComponent(symbol)}&interval=1d`);
  let body = null;
  try { body = await res.json(); } catch { /* below */ }
  if (!res.ok || !body || !Array.isArray(body.t)) throw new Error(body?.error || `HTTP ${res.status}`);
  const out = { day: [], o: [], h: [], l: [], c: [], v: [], adjc: [] };
  for (let i = 0; i < body.t.length; i++) {
    if (!(body.t[i] + DAY <= now)) continue; // still forming
    if (![body.o[i], body.h[i], body.l[i], body.c[i]].every((x) => Number.isFinite(x) && x > 0)) continue;
    out.day.push(Math.floor(body.t[i] / DAY)); // Yahoo stamps US daily bars on the New York date (13:30/14:30 UTC)
    out.o.push(body.o[i]); out.h.push(body.h[i]); out.l.push(body.l[i]); out.c.push(body.c[i]); out.v.push(body.v?.[i] ?? 0);
    out.adjc.push(Number.isFinite(body.adjc?.[i]) && body.adjc[i] > 0 ? body.adjc[i] : body.c[i]);
  }
  return out;
}

/**
 * Split candidates confirmed by Yahoo: the ratio bulk close / Yahoo close (Yahoo is split-adjusted) must step by the
 * candidate factor across its date (median of up to 5 common days on each side, within 3%).
 */
export function confirmSplits(rows, cands, Y) {
  const yi = new Map(Y.day.map((d, j) => [d, j]));
  const out = [];
  for (const s of cands) {
    const before = [], after = [];
    for (let i = 0; i < rows.d.length; i++) {
      if (!rows.u[i]) continue;
      const j = yi.get(rows.d[i]);
      if (j === undefined) continue;
      const r = rows.c[i] / Y.c[j];
      if (rows.d[i] < s.day && rows.d[i] >= s.day - 20) before.push(r);
      else if (rows.d[i] >= s.day && rows.d[i] < s.day + 20 && after.length < 5) after.push(r);
    }
    const b = median(before.slice(-5)), a = median(after);
    const ok = Number.isFinite(b) && Number.isFinite(a) && Math.abs(Math.log(b / a / s.f)) < 0.03;
    out.push({ ...s, confirmed: ok ? 'yahoo' : s.conf, measured: b / a });
  }
  return out;
}

/** Divide unadjusted rows before each applied split by its factor (volume times it). */
function applySplits(rows, splits) {
  for (const s of splits) {
    for (let i = 0; i < rows.d.length && rows.d[i] < s.day; i++) {
      if (!rows.u[i]) continue;
      rows.o[i] /= s.f; rows.h[i] /= s.f; rows.l[i] /= s.f; rows.c[i] /= s.f; rows.v[i] *= s.f;
    }
  }
}

/**
 * Find a trading halt followed by a collapse in the last ~6 years of a dead series: two or more flat bars
 * (o = h = l = c = previous close) or a gap of 7 to 45 days, then a close below half the pre-halt close.
 * (A jump UP after a gap is a reorganised or different company, not an OTC tail.)
 * @returns {null | { haltDay:number, tailDay:number, before:number, after:number }}
 */
export function findOtcTail(rows) {
  const n = rows.d.length;
  for (let i = Math.max(1, n - 1500); i < n; i++) {
    let j = i, flat = 0;
    while (j < n && rows.o[j] === rows.c[j] && rows.h[j] === rows.c[j] && rows.l[j] === rows.c[j] && rows.c[j] === rows.c[i - 1]) { j++; flat++; }
    const gap = j < n ? rows.d[j] - rows.d[j - 1] : 0;
    if ((flat >= 2 || (gap >= 7 && gap <= 45)) && j < n) { // halts are short; longer holes are missing data
      const before = rows.c[i - 1], after = rows.c[j];
      if (after < before / 2) return { haltDay: rows.d[i - 1], tailDay: rows.d[j], before, after };
    }
    if (flat) i = j - 1;
  }
  return null;
}

/**
 * @param {{symbol:string, interval?:string, from?:number|null, to?:number|null, adjusted?:boolean}} q
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{bulk:{readText:Function}, fetch?:Function, now?:()=>number}} deps
 */
export async function loadBulk(q, onProgress = () => {}, deps = {}) {
  if ((q.interval ?? '1d') !== '1d') throw new Error('The bulk source has daily bars only (interval 1d)');
  const store = await openBulk(deps.bulk);
  const res = resolveEquity(store, q.symbol);
  if (!res) throw new Error(`Bulk store: no US stock or S&P 500 member called ${q.symbol}`);
  const e = res.entry;
  const adjustedWanted = q.adjusted !== false;
  const now = deps.now ? deps.now() : Date.now();
  const warnings = [];
  const parts = [];
  onProgress(0.1, `Bulk ${e.s}: reading`);

  let rows = rowsOf(await readEquity(store, e), e.set === 'us');
  if (!rows.d.length) throw new Error(`Bulk store: ${e.s} has no bars`);
  parts.push({ from: rows.d[0], to: rows.d[rows.d.length - 1], what: e.set === 'sp500' ? 'S&P 500 set' : 'US stocks 2011-2026 (unadjusted)' });
  let liveSet = e;
  let usedUnadjusted = e.set === 'us';

  // 2) the 2011-2026 set continues an S&P series that stops early
  const ce = e.set === 'sp500' && !e.live ? store.cont.get(e.s) : null;
  if (ce) {
    const C = await readEquity(store, ce);
    const T = rows.d[rows.d.length - 1];
    const k = C.d.indexOf(T);
    const extra = [];
    for (let i = 0; i < C.d.length; i++) if (C.d[i] > T) extra.push(i);
    if (extra.length) {
      const j = k >= 0 ? rows.c[rows.c.length - 1] / C.c[k] : 1;
      const fLast = rows.f[rows.f.length - 1];
      for (const i of extra) {
        rows.d.push(C.d[i]); rows.o.push(C.o[i] * j); rows.h.push(C.h[i] * j); rows.l.push(C.l[i] * j); rows.c.push(C.c[i] * j); rows.v.push(C.v[i] / j);
        rows.f.push(fLast); rows.u.push(1);
      }
      parts.push({ from: C.d[extra[0]], to: C.d[extra[extra.length - 1]], what: 'US stocks 2011-2026 (unadjusted)' });
      warnings.push(`${e.s}: the S&P 500 set ends ${isoDay(T)}; after that the prices come from the UNADJUSTED 2011-2026 set, joined ${k >= 0 ? `on ${isoDay(T)} at ratio ${fmt(j, 6)}` : 'without a common day (ratio 1)'}. Dividends after the join are not included; splits only where Yahoo confirms them.`);
      liveSet = ce;
      usedUnadjusted = true;
    }
  }

  // 3) split candidates in unadjusted rows
  const candNames = [...new Set([e.set === 'us' ? e.s : null, ce ? ce.s : null].filter(Boolean))];
  let cands = candNames.flatMap((s) => (store.splits.get(s) ?? []).map((x) => ({ ...x, name: s }))).filter((s) => rows.u[rows.d.findIndex((d) => d >= s.day)] === 1);

  // 4) Yahoo after the bulk end, for live tickers when the requested range goes past it
  let lastDay = rows.d[rows.d.length - 1];
  let live = liveSet.live;
  let Y = null, yahooNote = null;
  const wantsTail = q.to == null || q.to > lastDay * DAY + BAR_OFFSET_MS;
  if (live && wantsTail && !DEAD_SUFFIX.test(e.s)) {
    onProgress(0.4, `Bulk ${e.s}: Yahoo after ${isoDay(lastDay)}`);
    try { Y = await fetchYahoo(e.s, deps, now); } catch (err) { yahooNote = `no Yahoo data after ${isoDay(lastDay)} (${err.message})`; }
  }
  if (Y && cands.length) cands = confirmSplits(rows, cands, Y);
  // what Yahoo did not confirm (dead tickers have no Yahoo): the S&P set's stock_splits (conf), then DoltHub's split table
  cands = cands.map((s) => (s.confirmed ? s
    : s.conf ? { ...s, confirmed: s.conf }
      : listConfirms(store.doltSplits?.get(normSymbol(baseSymbol(s.name))), s) ? { ...s, confirmed: 'dolthub' } : s));
  const applied = cands.filter((s) => s.confirmed);
  applySplits(rows, applied);
  const unconfirmed = cands.filter((s) => !s.confirmed);
  if (applied.length) warnings.push(`${applied.length} split(s) applied to the unadjusted rows (confirmed by ${[...new Set(applied.map((s) => s.confirmed))].join(' and ')}): ${applied.map((s) => `${isoDay(s.day)} x${fmt(1 / s.f)}`).join(', ')}.`);
  if (unconfirmed.length) warnings.push(`${unconfirmed.length} split-like jump(s) in the unadjusted rows NOT applied (no source confirms them): ${unconfirmed.slice(0, 6).map((s) => `${isoDay(s.day)} (prev close / open ${fmt(s.r)})`).join(', ')}${unconfirmed.length > 6 ? ', ...' : ''}.`);

  // output basis: total return where every row has a factor, else price only
  const totalReturn = adjustedWanted && rows.f.every((x) => Number.isFinite(x));
  const n0 = rows.d.length;
  const P = { o: new Array(n0), h: new Array(n0), l: new Array(n0), c: new Array(n0) };
  for (let i = 0; i < n0; i++) {
    const k = totalReturn ? rows.f[i] : 1;
    const c = rows.c[i];
    const hasOhlc = Number.isFinite(rows.o[i]) && Number.isFinite(rows.h[i]) && Number.isFinite(rows.l[i]);
    const o = hasOhlc ? rows.o[i] : c, h = hasOhlc ? Math.max(rows.h[i], rows.o[i], c) : c, l = hasOhlc ? Math.min(rows.l[i], rows.o[i], c) : c;
    P.o[i] = o * k; P.h[i] = h * k; P.l[i] = l * k; P.c[i] = c * k;
  }
  let closeOnly = 0, closeOnlyLast = null;
  for (let i = 0; i < n0; i++) if (!(Number.isFinite(rows.o[i]) && Number.isFinite(rows.h[i]) && Number.isFinite(rows.l[i]))) { closeOnly++; closeOnlyLast = rows.d[i]; }

  let yahooJoined = false;
  if (Y) {
    const yi = new Map(Y.day.map((d, j) => [d, j]));
    const common = [];
    for (let i = n0 - 1; i >= 0 && common.length < 20; i--) { const j = yi.get(rows.d[i]); if (j !== undefined) common.push([i, j]); }
    const yv = (j) => (totalReturn ? Y.adjc[j] : Y.c[j]);
    const ratios = common.map(([i, j]) => yv(j) / P.c[i]);
    const k = median(ratios);
    const dev = Math.max(...ratios.map((r) => Math.abs(r / k - 1)));
    if (common.length < 3 || rows.d[common[0][0]] < lastDay - 10) yahooNote = `Yahoo ${e.s} does not overlap the bulk data near ${isoDay(lastDay)}; nothing joined`;
    else if (!(dev <= 0.015)) yahooNote = `Yahoo ${e.s} disagrees with the bulk data before ${isoDay(lastDay)} (price ratio varies by ${fmt(dev * 100, 3)}% over ${common.length} days): another listing under the same ticker? Nothing joined`;
    else {
      const volK = Math.abs(Math.log(k)) > 0.15 ? k : 1;
      for (let i = 0; i < n0; i++) { P.o[i] *= k; P.h[i] *= k; P.l[i] *= k; P.c[i] *= k; rows.v[i] /= volK; }
      let added = 0;
      for (let j = 0; j < Y.day.length; j++) {
        if (Y.day[j] <= lastDay) continue;
        const s = totalReturn ? Y.adjc[j] / Y.c[j] : 1;
        rows.d.push(Y.day[j]); P.o.push(Y.o[j] * s); P.h.push(Y.h[j] * s); P.l.push(Y.l[j] * s); P.c.push(Y.c[j] * s); rows.v.push(Y.v[j]);
        added++;
      }
      yahooJoined = true;
      if (added) parts.push({ from: Y.day.find((d) => d > lastDay), to: Y.day[Y.day.length - 1], what: 'Yahoo' });
      warnings.push(`Yahoo ${e.s} continues the series after ${isoDay(lastDay)} (${added} bars). Join checked on ${common.length} common days (max deviation ${fmt(dev * 100, 2)}%); the bulk history is scaled by ${fmt(k, 6)} to Yahoo's ${totalReturn ? 'adjusted' : 'split-adjusted'} prices.`);
      lastDay = rows.d[rows.d.length - 1];
    }
  }
  if (yahooNote) warnings.push(yahooNote + '.');

  if (closeOnly) warnings.push(`${closeOnly.toLocaleString()} bar(s) up to ${isoDay(closeOnlyLast)} have only a close (open/high/low set to the close): fills at the next open happen at that close.`);

  // 5) dead series
  const ends = store.ends;
  const delisted = !yahooJoined && !(live && lastDay >= ends[liveSet.set] - LIVE_DAYS);
  let otc = null;
  if (delisted) {
    otc = findOtcTail({ d: rows.d, o: P.o, h: P.h, l: P.l, c: P.c });
    warnings.push(`${e.s} is delisted: the last bar is ${isoDay(lastDay)}.`);
    if (otc) warnings.push(`Trading was halted after ${isoDay(otc.haltDay)} (close ${fmt(otc.before, 6)}); from ${isoDay(otc.tailDay)} the series is the post-delisting OTC tail (close ${fmt(otc.after, 6)}). It is kept: a holder was stuck with those prices.`);
  } else if (live && !yahooJoined && wantsTail && DEAD_SUFFIX.test(e.s) === false && !yahooNote) {
    // live but no tail was needed
  }
  // data holes after 1996 (pre-1996 rows are sparse in some sources)
  const holes = [];
  for (let i = 1; i < rows.d.length; i++) if (rows.d[i] - rows.d[i - 1] > 30 && rows.d[i] > 9496 && !(otc && rows.d[i] === otc.tailDay)) holes.push([rows.d[i - 1], rows.d[i]]);
  if (holes.length) warnings.push(`${holes.length} gap(s) of more than 30 days in the data: ${holes.slice(0, 3).map(([a, b]) => `${isoDay(a)} to ${isoDay(b)}`).join(', ')}${holes.length > 3 ? ', ...' : ''}.`);

  const adjusted = totalReturn && !usedUnadjusted;
  if (adjustedWanted && !adjusted) warnings.push(usedUnadjusted && !totalReturn
    ? 'Unadjusted prices: the 2011-2026 set has no dividends and only confirmed splits are applied.'
    : 'Not fully adjusted: dividends are missing for the unadjusted part (see above).');

  const t = rows.d.map((d) => d * DAY + BAR_OFFSET_MS);
  const label = res.via?.startsWith('alias') ? `${q.symbol.toUpperCase()} (${e.s})` : e.s;
  const meta = {
    symbol: e.s, name: label, source: 'bulk', interval: '1d', adjusted, assetClass: 'equity', currency: 'USD', tz: 'America/New_York',
    delisted, lastDate: isoDay(lastDay),
    bulk: { set: e.set, via: res.via ?? null, parts: parts.map((p) => ({ from: isoDay(p.from), to: isoDay(p.to), what: p.what })), splitsApplied: applied.map((s) => ({ date: isoDay(s.day), factor: 1 / s.f, by: s.confirmed })) },
    ...(otc ? { otcTailFrom: otc.tailDay * DAY + BAR_OFFSET_MS } : {}),
  };
  const { bars, dropped } = buildBars({ t, o: P.o, h: P.h, l: P.l, c: P.c, v: rows.v }, meta);
  if (dropped) warnings.push(`${dropped} unusable bar(s) dropped.`);
  onProgress(1, `Bulk ${e.s}: ${bars.t.length.toLocaleString()} bars`);
  const out = sliceRange(bars, q.from ?? null, q.to ?? null);
  out.warnings = warnings;
  return out;
}
