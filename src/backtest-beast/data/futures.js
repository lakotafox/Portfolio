// Futures (CONTRACT 14): roll-adjusted continuous series built from individual Yahoo contract months
// (ESZ26.CME, CLF27.NYM, GCG27.CMX ...). Yahoo serves only LIVE contract months, so the adjusted part covers the
// recent past only; older history is Yahoo's unadjusted front-month stitch (XX=F) shifted to join, and labelled.
// Business days here are Monday-Friday: exchange holidays are ignored, so roll dates can be a day off (documented, harmless).
import { loadYahoo } from './yahoo.js';
import { buildBars, sliceRange } from './util.js';

const DAY = 86400000;
export const MONTH_CODES = 'FGHJKMNQUVXZ';

// ---- calendar helpers (UTC midnight, month0 = 0..11) ------------------------------------------------------------
const isBd = (ms) => { const d = new Date(ms).getUTCDay(); return d !== 0 && d !== 6; };
/** Move n business days (negative = back). A weekend start counts as the nearest business day in the direction of travel. */
function addBd(ms, n) {
  let d = ms, step = n < 0 ? -1 : 1, left = Math.abs(n);
  while (left > 0) { d += step * DAY; if (isBd(d)) left--; }
  return d;
}
const lastBd = (y, m0) => { let d = Date.UTC(y, m0 + 1, 0); while (!isBd(d)) d -= DAY; return d; };
const nthWeekday = (y, m0, dow, n) => {
  const first = Date.UTC(y, m0, 1);
  const shift = (dow - new Date(first).getUTCDay() + 7) % 7;
  return first + (shift + 7 * (n - 1)) * DAY;
};
const prevMonthEndBd = (y, m0) => lastBd(m0 === 0 ? y - 1 : y, (m0 + 11) % 12);

const expiryThirdFriday = (y, m0) => nthWeekday(y, m0, 5, 3);
const expirySixE = (y, m0) => addBd(nthWeekday(y, m0, 3, 3), -2);
const expiryCL = (y, m0) => { let ref = Date.UTC(m0 === 0 ? y - 1 : y, (m0 + 11) % 12, 25); if (!isBd(ref)) ref = addBd(ref, -1); return addBd(ref, -3); };
const expiryNG = (y, m0) => addBd(Date.UTC(y, m0, 1), -3);
const expiryMetal = (y, m0) => addBd(lastBd(y, m0), -2);
const expiryTreasury = (y, m0) => addBd(lastBd(y, m0), -7);
const expiryCorn = (y, m0) => addBd(Date.UTC(y, m0, 15), -1);

const R_QUARTERLY = { rule: 'daysBeforeExpiry', days: 8 };

/**
 * One row per root. months = delivery months that are traded and rolled through ("active months").
 * expiry(year, month0) = last trading day, firstNotice(year, month0) = first notice day (where it matters),
 * roll = when the continuous series moves to the next contract.
 */
export const FUTURES_ROOTS = {
  ES: { name: 'E-mini S&P 500', exchange: 'CME', suffix: '.CME', multiplier: 50, tick: 0.25, months: 'HMUZ', expiry: expiryThirdFriday, roll: R_QUARTERLY, front: 'ES=F' },
  NQ: { name: 'E-mini Nasdaq 100', exchange: 'CME', suffix: '.CME', multiplier: 20, tick: 0.25, months: 'HMUZ', expiry: expiryThirdFriday, roll: R_QUARTERLY, front: 'NQ=F' },
  CL: { name: 'Crude Oil WTI', exchange: 'NYMEX', suffix: '.NYM', multiplier: 1000, tick: 0.01, months: 'FGHJKMNQUVXZ', expiry: expiryCL, roll: { rule: 'bdBeforeExpiry', days: 3 }, front: 'CL=F' },
  GC: { name: 'Gold', exchange: 'COMEX', suffix: '.CMX', multiplier: 100, tick: 0.1, months: 'GJMQVZ', expiry: expiryMetal, firstNotice: prevMonthEndBd, roll: { rule: 'bdBeforeFirstNotice', days: 3 }, front: 'GC=F' },
  SI: { name: 'Silver', exchange: 'COMEX', suffix: '.CMX', multiplier: 5000, tick: 0.005, months: 'HKNUZ', expiry: expiryMetal, firstNotice: prevMonthEndBd, roll: { rule: 'bdBeforeFirstNotice', days: 3 }, front: 'SI=F' },
  NG: { name: 'Natural Gas', exchange: 'NYMEX', suffix: '.NYM', multiplier: 10000, tick: 0.001, months: 'FGHJKMNQUVXZ', expiry: expiryNG, roll: { rule: 'bdBeforeExpiry', days: 3 }, front: 'NG=F' },
  ZN: { name: '10-Year T-Note', exchange: 'CBOT', suffix: '.CBT', multiplier: 1000, tick: 1 / 64, months: 'HMUZ', expiry: expiryTreasury, firstNotice: prevMonthEndBd, roll: { rule: 'bdBeforeFirstNotice', days: 5 }, front: 'ZN=F' },
  ZB: { name: '30-Year T-Bond', exchange: 'CBOT', suffix: '.CBT', multiplier: 1000, tick: 1 / 32, months: 'HMUZ', expiry: expiryTreasury, firstNotice: prevMonthEndBd, roll: { rule: 'bdBeforeFirstNotice', days: 5 }, front: 'ZB=F' },
  ZC: { name: 'Corn', exchange: 'CBOT', suffix: '.CBT', multiplier: 50, tick: 0.25, months: 'HKNUZ', expiry: expiryCorn, firstNotice: prevMonthEndBd, roll: { rule: 'bdBeforeFirstNotice', days: 5 }, front: 'ZC=F' },
  '6E': { name: 'Euro FX', exchange: 'CME', suffix: '.CME', multiplier: 125000, tick: 0.00005, months: 'HMUZ', expiry: expirySixE, roll: R_QUARTERLY, front: '6E=F' },
};
export const FUTURES_ROOT_LIST = Object.keys(FUTURES_ROOTS);

/** Root from 'ES', 'ES=F', 'esz26.cme' ... or null. */
export function rootOf(symbol) {
  const s = String(symbol ?? '').toUpperCase().trim();
  if (FUTURES_ROOTS[s]) return s;
  const front = /^([A-Z0-9]{2})=F$/.exec(s);
  if (front && FUTURES_ROOTS[front[1]]) return front[1];
  const c = parseContractSymbol(s);
  return c ? c.root : null;
}

const CONTRACT_RE = new RegExp(`^(${FUTURES_ROOT_LIST.join('|')})([${MONTH_CODES}])(\\d{2})(?:\\.([A-Z]+))?$`);
/** 'ESZ26.CME' -> { root, monthCode, month0, year, suffix } or null. */
export function parseContractSymbol(sym) {
  const m = CONTRACT_RE.exec(String(sym ?? '').toUpperCase());
  if (!m) return null;
  return { root: m[1], monthCode: m[2], month0: MONTH_CODES.indexOf(m[2]), year: 2000 + +m[3], suffix: m[4] ?? FUTURES_ROOTS[m[1]].suffix.slice(1) };
}

/** Yahoo symbol of a contract month: contractSymbol('ES', 2026, 11) = 'ESZ26.CME'. */
export function contractSymbol(root, year, month0) {
  const spec = FUTURES_ROOTS[root];
  return `${root}${MONTH_CODES[month0]}${String(year % 100).padStart(2, '0')}${spec.suffix}`;
}

/** Last trading day (UTC midnight ms) of a contract month. */
export const contractExpiry = (root, year, month0) => FUTURES_ROOTS[root].expiry(year, month0);

/** Day the continuous series leaves this contract (UTC midnight ms). */
export function contractRoll(root, year, month0) {
  const spec = FUTURES_ROOTS[root];
  const r = spec.roll;
  let d;
  if (r.rule === 'daysBeforeExpiry') { d = spec.expiry(year, month0) - r.days * DAY; while (!isBd(d)) d -= DAY; }
  else if (r.rule === 'bdBeforeExpiry') d = addBd(spec.expiry(year, month0), -r.days);
  else d = addBd(spec.firstNotice(year, month0), -r.days);
  return d;
}

/** Contract multiplier (currency per index point / unit) for a root, front symbol or contract symbol. */
export function multiplierOf(symbol) {
  const r = rootOf(symbol);
  return r ? FUTURES_ROOTS[r].multiplier : null;
}

/** Contract months of a root, sorted by expiry, with expiry in [fromMs, toMs]. */
export function listContracts(root, fromMs, toMs) {
  const spec = FUTURES_ROOTS[root];
  const y0 = new Date(fromMs).getUTCFullYear() - 1, y1 = new Date(toMs).getUTCFullYear() + 1;
  const out = [];
  for (let y = y0; y <= y1; y++) {
    for (const code of spec.months) {
      const month0 = MONTH_CODES.indexOf(code);
      const expiry = spec.expiry(y, month0);
      if (expiry >= fromMs && expiry <= toMs) out.push({ root, year: y, month0, symbol: contractSymbol(root, y, month0), expiry, roll: contractRoll(root, y, month0) });
    }
  }
  return out.sort((a, b) => a.expiry - b.expiry);
}

/** The contract before this one in the root's cycle. */
export function previousContract(root, year, month0) {
  const spec = FUTURES_ROOTS[root];
  const codes = spec.months;
  const i = codes.indexOf(MONTH_CODES[month0]);
  if (i < 0) throw new Error(`${root} has no ${MONTH_CODES[month0]} contract`);
  if (i > 0) return { year, month0: MONTH_CODES.indexOf(codes[i - 1]) };
  return { year: year - 1, month0: MONTH_CODES.indexOf(codes[codes.length - 1]) };
}

/** First day (UTC midnight ms) the continuous series may use this contract: the previous contract's roll day. */
export function contractStart(root, year, month0) {
  const p = previousContract(root, year, month0);
  return contractRoll(root, p.year, p.month0);
}

// ---- building the continuous series --------------------------------------------------------------------------

const dayNo = (t) => Math.floor(t / DAY);

/** Close prices by UTC day number. */
function closeByDay(bars) {
  const m = new Map();
  for (let i = 0; i < bars.t.length; i++) m.set(dayNo(bars.t[i]), bars.c[i]);
  return m;
}

/**
 * Price gap between the contract we leave and the one we enter, measured on the last day before the roll on which both
 * traded (else the first day on or after it). gap = new - old, ratio = new / old.
 * @returns {{day:number, gap:number, ratio:number}|null}
 */
function measureGap(oldClose, newClose, rollDay) {
  for (let d = rollDay - 1; d >= rollDay - 12; d--) if (oldClose.has(d) && newClose.has(d)) return pair(d);
  for (let d = rollDay; d <= rollDay + 6; d++) if (oldClose.has(d) && newClose.has(d)) return pair(d);
  return null;
  function pair(d) { const a = oldClose.get(d), b = newClose.get(d); return { day: d, gap: b - a, ratio: a !== 0 ? b / a : NaN }; }
}

/**
 * Pure builder: contract-month bars (+ optional front-month series) -> one adjusted continuous series.
 * Contract k is used from the roll day of its predecessor in the cycle until its own roll day; the newest contract keeps
 * its true prices and older segments are shifted ('difference': + sum of later gaps) or scaled ('ratio').
 * @param {{ root:string, contracts:{symbol:string, year:number, month0:number, bars:object}[], front?:object|null,
 *   adjust?:'difference'|'ratio', now?:number }} a
 * @returns {object|null} Bars (see loadFutures) or null when no contract has usable data
 */
export function buildContinuous({ root, contracts, front = null, adjust = 'difference', now = Date.now() }) {
  const spec = FUTURES_ROOTS[root];
  if (!spec) throw new Error(`Unknown futures root ${root}`);
  if (adjust !== 'difference' && adjust !== 'ratio') throw new Error(`adjust must be 'difference' or 'ratio' (got ${adjust})`);
  const warnings = [];
  const list = contracts
    .filter((c) => c.bars && c.bars.t.length >= 2)
    .map((c) => ({ ...c, expiry: contractExpiry(root, c.year, c.month0), startDay: dayNo(contractStart(root, c.year, c.month0)), close: closeByDay(c.bars) }))
    .sort((a, b) => a.expiry - b.expiry);
  if (!list.length) return null;

  // Segments: the bars of contract k whose day lies in [startDay_k, startDay_(k+1)).
  const segs = [];
  for (let k = 0; k < list.length; k++) {
    const c = list[k];
    const endDay = k + 1 < list.length ? list[k + 1].startDay : Infinity;
    const idx = [];
    for (let i = 0; i < c.bars.t.length; i++) { const d = dayNo(c.bars.t[i]); if (d >= c.startDay && d < endDay) idx.push(i); }
    if (idx.length) segs.push({ symbol: c.symbol, bars: c.bars, idx, startDay: c.startDay, close: c.close, contract: c });
    else if (c.startDay <= dayNo(now)) warnings.push(`${c.symbol}: no bars inside its front window; skipped.`);
  }
  if (!segs.length) return null;

  // Older history: Yahoo's unadjusted front-month series before the first contract segment.
  let frontSeg = null;
  if (front && front.t.length) {
    const cut = segs[0].startDay;
    const idx = [];
    for (let i = 0; i < front.t.length; i++) if (dayNo(front.t[i]) < cut) idx.push(i);
    if (idx.length) frontSeg = { symbol: front.symbol ?? spec.front, bars: front, idx, startDay: -Infinity, close: closeByDay(front), isFront: true };
  }
  const chain = frontSeg ? [frontSeg, ...segs] : segs;

  // Rolls and gaps between neighbours in the chain.
  const rolls = [];
  const gaps = [null];
  for (let j = 1; j < chain.length; j++) {
    const a = chain[j - 1], b = chain[j];
    const boundary = b.startDay === -Infinity ? dayNo(b.bars.t[b.idx[0]]) : b.startDay;
    const rollDay = Math.max(boundary, dayNo(b.bars.t[b.idx[0]]));
    const m = measureGap(a.close, b.close, rollDay);
    if (!m) {
      warnings.push(`No overlapping day to measure the roll ${a.symbol} -> ${b.symbol}; gap treated as 0.`);
      gaps.push({ gap: 0, ratio: 1 });
      rolls.push({ time: b.bars.t[b.idx[0]], from: a.symbol, to: b.symbol, gap: 0, gapPct: 0 });
      continue;
    }
    const ratio = Number.isFinite(m.ratio) && m.ratio > 0 ? m.ratio : 1;
    if (!(m.ratio > 0) && adjust === 'ratio') warnings.push(`Roll ${a.symbol} -> ${b.symbol}: a price was not positive; ratio gap treated as 1.`);
    gaps.push({ gap: m.gap, ratio });
    rolls.push({ time: b.bars.t[b.idx[0]], from: a.symbol, to: b.symbol, gap: adjust === 'ratio' ? ratio : m.gap, gapPct: ratio - 1 });
  }

  // Adjust from the newest segment backwards: the newest keeps its true prices.
  const n = chain.length;
  const factor = new Array(n);
  factor[n - 1] = adjust === 'ratio' ? 1 : 0;
  for (let j = n - 1; j >= 1; j--) factor[j - 1] = adjust === 'ratio' ? factor[j] * gaps[j].ratio : factor[j] + gaps[j].gap;

  const cols = { t: [], o: [], h: [], l: [], c: [], v: [] };
  for (let j = 0; j < n; j++) {
    const s = chain[j], f = factor[j];
    for (const i of s.idx) {
      cols.t.push(s.bars.t[i]);
      if (adjust === 'ratio') { cols.o.push(s.bars.o[i] * f); cols.h.push(s.bars.h[i] * f); cols.l.push(s.bars.l[i] * f); cols.c.push(s.bars.c[i] * f); }
      else { cols.o.push(s.bars.o[i] + f); cols.h.push(s.bars.h[i] + f); cols.l.push(s.bars.l[i] + f); cols.c.push(s.bars.c[i] + f); }
      cols.v.push(s.bars.v[i]);
    }
  }
  const firstContract = segs[0];
  const adjustedFrom = firstContract.bars.t[firstContract.idx[0]];
  const meta = {
    symbol: spec.front, name: `${spec.name} continuous (${adjust}-adjusted)`, source: 'futures', interval: '1d',
    adjusted: adjust, adjustedFrom, rolls, assetClass: 'future', currency: 'USD', tz: 'America/New_York',
    root, multiplier: spec.multiplier, contracts: segs.map((s) => s.symbol),
  };
  const { bars } = buildBars(cols, meta);
  const minPrice = Math.min(...bars.l);
  if (minPrice <= 0 && adjust === 'difference') warnings.push('Difference adjustment pushed some old prices to zero or below; use ratio adjustment for percent-based analysis.');
  warnings.push(frontSeg
    ? `Roll-adjusted (${adjust}) from ${new Date(adjustedFrom).toISOString().slice(0, 10)} using ${segs.length} contract month(s). Older history is Yahoo's unadjusted front-month series (${frontSeg.symbol}), shifted to join; it still contains its own roll jumps.`
    : `Roll-adjusted (${adjust}) from ${new Date(adjustedFrom).toISOString().slice(0, 10)} using ${segs.length} contract month(s).`);

  // The roll that has not happened yet (next contract exists, its start day lies ahead).
  const last = list.find((c) => c.symbol === chain[n - 1].symbol);
  const next = list[list.indexOf(last) + 1];
  if (next && next.startDay > dayNo(bars.t[bars.t.length - 1])) {
    // measured on the newest day both contracts traded
    const lastDay = dayNo(bars.t[bars.t.length - 1]);
    const m = measureGap(last.close, next.close, lastDay + 1);
    if (m) {
      const ratio = Number.isFinite(m.ratio) && m.ratio > 0 ? m.ratio : 1;
      bars.pendingRoll = { time: next.startDay * DAY, from: last.symbol, to: next.symbol, gap: adjust === 'ratio' ? ratio : m.gap, gapPct: ratio - 1 };
    }
  }
  bars.warnings = warnings;
  return bars;
}

const errText = (e) => String(e?.message ?? e);

/**
 * Futures bars for a root ('ES', 'ES=F', 'CL' ...).
 * @param {{symbol:string, interval:string, from?:number|null, to?:number|null, adjust?:'none'|'difference'|'ratio'}} q
 *   adjust default 'difference'. Only '1d' can be roll-adjusted; other intervals return the unadjusted front month.
 * @param {(fraction:number, text:string)=>void} [onProgress]
 * @param {{loadYahoo?:(symbol:string, interval:string)=>Promise<object>, fetch?:Function, now?:()=>number}} [deps]
 *   deps.loadYahoo replaces the Yahoo loader (BB loads Yahoo directly). Bars gain `rolls`, `adjusted` ('none'|'difference'|'ratio'),
 *   `adjustedFrom`, `multiplier`, `root`, `contracts`, `pendingRoll`.
 */
export async function loadFutures(q, onProgress = () => {}, deps = {}) {
  const root = rootOf(q.symbol);
  if (!root) throw new Error(`Unknown futures root "${q.symbol}". Supported: ${FUTURES_ROOT_LIST.join(', ')}`);
  const spec = FUTURES_ROOTS[root];
  const adjust = q.adjust ?? 'difference';
  if (!['none', 'difference', 'ratio'].includes(adjust)) throw new Error(`adjust must be none, difference or ratio (got ${adjust})`);
  const now = deps.now ? deps.now() : Date.now();
  const fetchYahoo = deps.loadYahoo ?? ((symbol, interval) => loadYahoo({ symbol, interval, adjusted: false }, undefined, { ...deps, now: () => now }));

  onProgress(0, `Futures ${root}: front month ${spec.front}`);
  const front = await fetchYahoo(spec.front, q.interval);
  const tag = (b, extra) => ({ ...b, source: 'futures', assetClass: 'future', root, multiplier: spec.multiplier, adjusted: 'none', rolls: [], ...extra });
  if (adjust === 'none') {
    const out = tag(front, { name: `${spec.name} front month (unadjusted)`, warnings: [...(front.warnings ?? []), `Unadjusted Yahoo front-month series ${spec.front}: prices jump at every roll.`] });
    return sliceRange(out, q.from ?? null, q.to ?? null);
  }
  if (q.interval !== '1d') {
    const out = tag(front, { warnings: [...(front.warnings ?? []), `Roll adjustment needs daily bars; returning the unadjusted ${spec.front} series for ${q.interval}.`] });
    return sliceRange(out, q.from ?? null, q.to ?? null);
  }

  // Live contract months, from the oldest still trading through the first one that starts after today.
  const all = listContracts(root, now - 3 * DAY, now + 4 * 365 * DAY);
  const wanted = [];
  for (const c of all) { wanted.push(c); if (contractStart(root, c.year, c.month0) > now) break; }
  const warnings = [...(front.warnings ?? [])];
  let done = 0;
  const loaded = await Promise.all(wanted.map(async (c) => {
    try {
      const bars = await fetchYahoo(c.symbol, '1d');
      onProgress(Math.min(0.9, 0.1 + (0.8 * ++done) / wanted.length), `Futures ${root}: ${c.symbol}`);
      // an expired month can come back as a stray single bar: ignore anything that stopped trading
      if (bars.t.length < 2 || bars.t[bars.t.length - 1] < now - 10 * DAY) return null;
      return { ...c, bars };
    } catch (e) {
      done++;
      if (!/404|not found|no data|no bars/i.test(errText(e))) warnings.push(`${c.symbol}: ${errText(e)}`);
      return null;
    }
  }));
  const contracts = loaded.filter(Boolean);
  let out = contracts.length ? buildContinuous({ root, contracts, front, adjust, now }) : null;
  if (!out) {
    out = tag(front, { warnings: [...warnings, `No live contract months were available from Yahoo for ${root}; returning the unadjusted ${spec.front} series.`] });
  } else out.warnings = [...warnings, ...out.warnings];
  onProgress(1, `Futures ${root}: ${out.t.length.toLocaleString()} bars, ${out.rolls.length} roll(s)`);
  return sliceRange(out, q.from ?? null, q.to ?? null);
}
