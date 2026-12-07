// Shared helpers for the data loaders: interval math and the one place where
// raw rows become a clean, sorted, de-duplicated `Bars` object (CONTRACT 1).

export const MAX_BARS = 1_000_000;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Nominal bar length per interval string (the month is approximate; only used for estimates). */
export const INTERVAL_MS = {
  '1m': MIN, '2m': 2 * MIN, '3m': 3 * MIN, '5m': 5 * MIN, '15m': 15 * MIN, '30m': 30 * MIN, '90m': 90 * MIN,
  '1h': HOUR, '2h': 2 * HOUR, '4h': 4 * HOUR, '6h': 6 * HOUR, '8h': 8 * HOUR, '12h': 12 * HOUR,
  '1d': DAY, '3d': 3 * DAY, '1w': 7 * DAY, '1M': 30 * DAY,
};

/** Pick the interval string whose nominal length is closest to a median spacing in ms. */
export function inferInterval(medianMs) {
  if (!(medianMs > 0)) return '1d';
  let best = '1d', bestErr = Infinity;
  for (const [k, ms] of Object.entries(INTERVAL_MS)) {
    const e = Math.abs(Math.log(medianMs / ms));
    if (e < bestErr) { bestErr = e; best = k; }
  }
  return best;
}

export function medianSpacing(t) {
  const n = t.length;
  if (n < 2) return 0;
  const step = Math.max(1, Math.floor((n - 1) / 2000)); // sample: enough for a median, cheap for 1M bars
  const d = [];
  for (let i = 1; i < n; i += step) d.push(t[i] - t[i - 1]);
  d.sort((a, b) => a - b);
  return d[d.length >> 1];
}

/**
 * Turn raw columns into Bars: drop rows with a non-finite time or o/h/l/c, sort by time,
 * remove duplicate times (the LAST occurrence wins, so fresher data replaces older), volume NaN -> 0.
 * @param {{t:ArrayLike<number>,o:ArrayLike<number>,h:ArrayLike<number>,l:ArrayLike<number>,c:ArrayLike<number>,v?:ArrayLike<number>}} cols
 * @param {object} meta fields copied onto the result (symbol, source, interval, assetClass, ...)
 * @returns {{bars: object, dropped: number, duplicates: number}}
 */
export function buildBars(cols, meta) {
  const { t, o, h, l, c } = cols;
  const v = cols.v;
  const n = t.length;
  // 1) keep valid rows
  const keep = [];
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(t[i]) && Number.isFinite(o[i]) && Number.isFinite(h[i]) && Number.isFinite(l[i]) && Number.isFinite(c[i])) keep.push(i);
  }
  const dropped = n - keep.length;
  // 2) sort by time (stable on original index) unless already sorted
  let sorted = true;
  for (let k = 1; k < keep.length; k++) if (t[keep[k]] < t[keep[k - 1]]) { sorted = false; break; }
  if (!sorted) keep.sort((a, b) => t[a] - t[b] || a - b);
  // 3) dedupe equal times keeping the last
  const idx = [];
  for (let k = 0; k < keep.length; k++) {
    if (k + 1 < keep.length && t[keep[k + 1]] === t[keep[k]]) continue;
    idx.push(keep[k]);
  }
  const duplicates = keep.length - idx.length;
  const m = idx.length;
  const out = { ...meta, t: new Float64Array(m), o: new Float64Array(m), h: new Float64Array(m), l: new Float64Array(m), c: new Float64Array(m), v: new Float64Array(m) };
  for (let k = 0; k < m; k++) {
    const i = idx[k];
    out.t[k] = t[i]; out.o[k] = o[i]; out.h[k] = h[i]; out.l[k] = l[i]; out.c[k] = c[i];
    const vv = v ? v[i] : 0;
    out.v[k] = Number.isFinite(vv) ? vv : 0;
  }
  return { bars: out, dropped, duplicates };
}

/** Binary search: first index with t[i] >= x. */
export function lowerBound(t, x) {
  let lo = 0, hi = t.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (t[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/** New Bars restricted to open times in [from, to] (ms, either may be null). Typed-array subarray copies. */
export function sliceRange(bars, from, to) {
  const a = from == null ? 0 : lowerBound(bars.t, from);
  const b = to == null ? bars.t.length : lowerBound(bars.t, to + 1);
  if (a === 0 && b === bars.t.length) return bars;
  const cut = (x) => x.slice(a, b);
  return { ...bars, t: cut(bars.t), o: cut(bars.o), h: cut(bars.h), l: cut(bars.l), c: cut(bars.c), v: cut(bars.v) };
}

/** Keep only the newest `max` bars. Returns the same object when under the cap. */
export function capBars(bars, max = MAX_BARS) {
  const n = bars.t.length;
  if (n <= max) return bars;
  const a = n - max;
  const cut = (x) => x.slice(a);
  return { ...bars, t: cut(bars.t), o: cut(bars.o), h: cut(bars.h), l: cut(bars.l), c: cut(bars.c), v: cut(bars.v) };
}

/** Concatenate two Bars of the same series (b's rows win on equal times) through buildBars. */
export function mergeBars(a, b) {
  const cat = (k) => { const r = new Float64Array(a[k].length + b[k].length); r.set(a[k]); r.set(b[k], a[k].length); return r; };
  const cols = { t: cat('t'), o: cat('o'), h: cat('h'), l: cat('l'), c: cat('c'), v: cat('v') };
  const { t: _t, o: _o, h: _h, l: _l, c: _c, v: _v, ...meta } = b;
  return buildBars(cols, meta).bars;
}

export const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
