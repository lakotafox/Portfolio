// Shared chart helpers for Backtest Beast: scales, nice ticks, time-axis ticks, OHLC bucket aggregation,
// min/max decimation, colour ramps on the --bb-* CSS vars, and two hooks (useMeasure, useZoomPan).
// Charts use an INDEX-based x axis (bar i sits at slot i), so weekend/overnight gaps do not leave holes;
// time ticks are found by binary search on the time array.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { num } from './format.js';

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const DAY = 86_400_000;

/** Linear scale with invert. @param {number} d0 @param {number} d1 @param {number} r0 @param {number} r1 */
export function linear(d0, d1, r0, r1) {
  const k = (r1 - r0) / (d1 - d0 || 1);
  const f = (v) => r0 + (v - d0) * k;
  f.invert = (p) => d0 + (p - r0) / k;
  return f;
}

/** Log10 scale (values must be > 0). */
export function logScale(d0, d1, r0, r1) {
  const l0 = Math.log10(Math.max(d0, 1e-12)), l1 = Math.log10(Math.max(d1, 1e-12));
  const k = (r1 - r0) / (l1 - l0 || 1);
  const f = (v) => r0 + (Math.log10(Math.max(v, 1e-12)) - l0) * k;
  f.invert = (p) => 10 ** (l0 + (p - r0) / k);
  return f;
}

/** 1-2-2.5-5-10 step for a span split into about `count` parts. */
export function niceStep(span, count = 5) {
  const raw = Math.abs(span) / Math.max(count, 1) || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}

/** Nice linear ticks covering [min, max]. Returns the expanded domain too. */
export function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { lo: 0, hi: 1, step: 0.25, ticks: [0, 0.25, 0.5, 0.75, 1] };
  if (min === max) { const d = Math.abs(min) * 0.01 || 1; min -= d; max += d; }
  const step = niceStep(max - min, count);
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  const dec = Math.max(0, -Math.floor(Math.log10(step)) + 2);
  for (let v = lo; v <= hi + step * 1e-6; v += step) ticks.push(+v.toFixed(Math.min(dec, 12)));
  return { lo, hi, step, ticks };
}

/** Ticks strictly inside [min, max] (no domain expansion); for auto-fitted price panes. */
export function innerTicks(min, max, count = 5) {
  const step = niceStep(max - min, count);
  const ticks = [];
  const dec = Math.max(0, -Math.floor(Math.log10(step)) + 2);
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(+v.toFixed(Math.min(dec, 12)));
  return { step, ticks };
}

/** Axis label formatter with just enough decimals for the tick step. */
export function tickFormat(step) {
  const d = step >= 1 ? 0 : clamp(Math.ceil(-Math.log10(step) - 1e-9), 0, 8);
  return (v) => num(v, d);
}

/** Log-scale ticks: 1-2-5 per decade, thinned to about `count`. */
export function logTicks(min, max, count = 5) {
  if (!(min > 0) || !(max > 0)) return [];
  const lo = Math.floor(Math.log10(min)), hi = Math.ceil(Math.log10(max));
  const decades = hi - lo;
  const mults = decades >= count ? [1] : decades * 3 >= count * 1.5 ? [1, 3] : [1, 2, 5];
  const every = Math.max(1, Math.ceil(decades / count));
  const out = [];
  for (let e = lo; e <= hi; e++) {
    if ((e - lo) % every) continue;
    for (const m of mults) { const v = m * 10 ** e; if (v >= min * 0.999 && v <= max * 1.001) out.push(v); }
  }
  if (out.length < 2) return innerTicks(min, max, count).ticks.filter((v) => v > 0);
  return out;
}

/**
 * Price-axis ticks and their formatter. Linear: nice ticks inside [min, max], dropping 0 and negatives when the
 * prices are all positive. Log: 1-2-5 per decade (logTicks), labelled with just enough decimals per value.
 * @returns {{ ticks:number[], format:(v:number)=>string }}
 */
export function priceTicks(min, max, count = 5, { log = false, positive = false } = {}) {
  if (log && min > 0) {
    let ticks = logTicks(min, max, count);
    // a narrow log window can come back with too few ticks: fall back to nice linear ones (all > 0 here)
    if (ticks.length < 2) ticks = innerTicks(min, max, count).ticks.filter((v) => v > 0);
    const format = (v) => num(v, v >= 100 ? 0 : clamp(Math.ceil(-Math.log10(v) + 1e-9) + 1, 0, 8));
    return { ticks, format };
  }
  const { step, ticks } = innerTicks(min, max, count);
  return { ticks: positive ? ticks.filter((v) => v > 0) : ticks, format: tickFormat(step) };
}

/** First index with arr[i] >= x (arr ascending, typed or plain). */
export function lowerBound(arr, x, lo = 0, hi = arr.length) {
  while (lo < hi) { const m = (lo + hi) >>> 1; if (arr[m] < x) lo = m + 1; else hi = m; }
  return lo;
}

/** Median spacing of the first ~200 gaps (ms). */
export function barSpacing(t) {
  const n = Math.min(t.length - 1, 200);
  if (n < 1) return DAY;
  const d = [];
  for (let i = 1; i <= n; i++) d.push(t[i] - t[i - 1]);
  d.sort((a, b) => a - b);
  return d[n >> 1] || DAY;
}

// ---- time-axis ticks ---------------------------------------------------------------------------------------------
const MIN = 60_000, HOUR = 3_600_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STEPS = [
  { ms: MIN, unit: 'min', n: 1 }, { ms: 5 * MIN, unit: 'min', n: 5 }, { ms: 15 * MIN, unit: 'min', n: 15 },
  { ms: 30 * MIN, unit: 'min', n: 30 }, { ms: HOUR, unit: 'h', n: 1 }, { ms: 2 * HOUR, unit: 'h', n: 2 },
  { ms: 4 * HOUR, unit: 'h', n: 4 }, { ms: 6 * HOUR, unit: 'h', n: 6 }, { ms: 12 * HOUR, unit: 'h', n: 12 },
  { ms: DAY, unit: 'd', n: 1 }, { ms: 2 * DAY, unit: 'd', n: 2 }, { ms: 7 * DAY, unit: 'w', n: 1 },
  { ms: 14 * DAY, unit: 'w', n: 2 }, { ms: 30 * DAY, unit: 'mo', n: 1 }, { ms: 91 * DAY, unit: 'mo', n: 3 },
  { ms: 182 * DAY, unit: 'mo', n: 6 }, { ms: 365 * DAY, unit: 'y', n: 1 }, { ms: 730 * DAY, unit: 'y', n: 2 },
  { ms: 1826 * DAY, unit: 'y', n: 5 }, { ms: 3652 * DAY, unit: 'y', n: 10 },
];

/** Start of the next tick boundary at or after ms for a step (UTC). */
function ceilTo(ms, s) {
  const d = new Date(ms);
  if (s.unit === 'min' || s.unit === 'h' || s.unit === 'd') {
    const size = s.unit === 'min' ? s.n * MIN : s.unit === 'h' ? s.n * HOUR : s.n * DAY;
    return Math.ceil(ms / size) * size;
  }
  if (s.unit === 'w') { // Mondays
    const day = Math.ceil(ms / DAY) * DAY;
    const dow = (new Date(day).getUTCDay() + 6) % 7;
    return day + ((7 - dow) % 7) * DAY;
  }
  let y = d.getUTCFullYear(), m = d.getUTCMonth();
  if (s.unit === 'mo') {
    if (Date.UTC(y, m, 1) < ms) m += 1;
    m = Math.ceil(m / s.n) * s.n;
    return Date.UTC(y, m, 1);
  }
  if (Date.UTC(y, 0, 1) < ms) y += 1;
  return Date.UTC(Math.ceil(y / s.n) * s.n, 0, 1);
}
function addStep(ms, s) {
  if (s.unit === 'mo') { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + s.n, 1); }
  if (s.unit === 'y') { const d = new Date(ms); return Date.UTC(d.getUTCFullYear() + s.n, 0, 1); }
  return ms + s.ms;
}
const pad2 = (n) => String(n).padStart(2, '0');
function tickLabel(ms, s, prev) {
  const d = new Date(ms);
  const y = d.getUTCFullYear(), mo = d.getUTCMonth(), dd = d.getUTCDate();
  if (s.unit === 'y') return String(y);
  if (s.unit === 'mo') return mo === 0 || prev == null ? `${MONTHS[mo]} ${y}` : MONTHS[mo];
  if (s.unit === 'd' || s.unit === 'w') {
    const pd = prev == null ? null : new Date(prev);
    return pd == null || pd.getUTCMonth() !== mo || pd.getUTCFullYear() !== y ? (mo === 0 && dd <= 7 ? `${MONTHS[mo]} ${y}` : `${MONTHS[mo]} ${dd}`) : String(dd);
  }
  const hm = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0) return `${MONTHS[mo]} ${dd}`;
  if (prev != null && new Date(prev).getUTCDate() !== dd) return `${MONTHS[mo]} ${dd}`;
  return hm;
}

/**
 * Time ticks for an index axis. Returns [{ i, label }] where i is the first bar at/after each boundary.
 * @param {ArrayLike<number>} t times (ascending ms) @param {number} i0 first visible index @param {number} i1 last visible index
 * @param {number} maxTicks
 */
export function timeTicks(t, i0, i1, maxTicks = 8) {
  const n = t.length;
  if (n < 2) return [];
  i0 = clamp(Math.floor(i0), 0, n - 1); i1 = clamp(Math.ceil(i1), 0, n - 1);
  const t0 = t[i0], t1 = t[i1];
  const span = Math.max(t1 - t0, 1);
  // Gappy data (equities) has fewer bars than calendar time suggests: use the bar count to size steps as well.
  const s = STEPS.find((x) => span / x.ms <= maxTicks) || STEPS[STEPS.length - 1];
  const out = [];
  let prev = null, lastI = -1;
  for (let ms = ceilTo(t0, s), guard = 0; ms <= t1 && guard < 400; ms = addStep(ms, s), guard++) {
    const i = lowerBound(t, ms, i0, i1 + 1);
    if (i > i1 || i === lastI) continue;
    out.push({ i, label: tickLabel(t[i], s, prev) });
    prev = t[i]; lastI = i;
  }
  return out;
}

/** Drop ticks that would sit closer than minPx apart (x(i) is the pixel function). */
export function thinTicks(ticks, x, minPx = 64) {
  const out = [];
  let last = -Infinity;
  for (const tk of ticks) { const px = x(tk.i); if (px - last >= minPx) { out.push(tk); last = px; } }
  return out;
}

// ---- OHLC aggregation --------------------------------------------------------------------------------------------
/** Bars per bucket so that one candle takes about pxPerCandle pixels. */
export function bucketSize(visibleBars, innerWidth, pxPerCandle = 2.5) {
  return Math.max(1, Math.ceil(visibleBars / Math.max(innerWidth / pxPerCandle, 1)));
}

/**
 * Merge bars [i0, i1] into buckets of k bars aligned to multiples of k (stable while panning).
 * @returns {{ k:number, n:number, start:Int32Array, end:Int32Array, o:Float64Array, h:Float64Array, l:Float64Array, c:Float64Array, v:Float64Array }}
 */
export function aggregate(bars, i0, i1, k) {
  const last = bars.c.length - 1;
  i0 = clamp(Math.floor(i0), 0, last); i1 = clamp(Math.ceil(i1), 0, last);
  const b0 = Math.floor(i0 / k), b1 = Math.floor(i1 / k);
  const n = Math.max(0, b1 - b0 + 1);
  const start = new Int32Array(n), end = new Int32Array(n);
  const o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n), v = new Float64Array(n);
  const { o: O, h: H, l: L, c: C, v: V } = bars;
  for (let b = 0; b < n; b++) {
    const s = (b0 + b) * k, e = Math.min(s + k - 1, last);
    let hi = -Infinity, lo = Infinity, vol = 0;
    for (let i = s; i <= e; i++) { if (H[i] > hi) hi = H[i]; if (L[i] < lo) lo = L[i]; vol += V ? V[i] || 0 : 0; }
    start[b] = s; end[b] = e; o[b] = O[s]; c[b] = C[e]; h[b] = hi; l[b] = lo; v[b] = vol;
  }
  return { k, n, start, end, o, h, l, c, v };
}

/**
 * Min/max decimation of a series over index range [i0, i1] into `cols` columns.
 * Returns the ordered list of indexes to plot (first, min, max, last per column, deduped).
 */
export function decimate(values, i0, i1, cols) {
  i0 = Math.max(0, Math.floor(i0)); i1 = Math.min(values.length - 1, Math.ceil(i1));
  const span = i1 - i0 + 1;
  const out = [];
  if (span <= cols * 2) { for (let i = i0; i <= i1; i++) out.push(i); return out; }
  const per = span / cols;
  for (let c = 0; c < cols; c++) {
    const s = i0 + Math.floor(c * per), e = Math.min(i1, i0 + Math.floor((c + 1) * per) - 1);
    if (e < s) continue;
    let mi = s, ma = s;
    for (let i = s; i <= e; i++) { const y = values[i]; if (y < values[mi]) mi = i; if (y > values[ma]) ma = i; }
    const pts = [s, mi, ma, e].sort((a, b) => a - b);
    for (const p of pts) if (out[out.length - 1] !== p) out.push(p);
  }
  return out;
}

/** Min and max of finite values over [i0, i1]. */
export function extent(values, i0 = 0, i1 = values.length - 1, lo = Infinity, hi = -Infinity) {
  for (let i = Math.max(0, i0); i <= Math.min(values.length - 1, i1); i++) {
    const x = values[i];
    if (x == null || !Number.isFinite(x)) continue;
    if (x < lo) lo = x; if (x > hi) hi = x;
  }
  return [lo, hi];
}

// ---- colour ------------------------------------------------------------------------------------------------------
// Ramps are mixes of the theme vars toward the panel surface, so they follow whatever backtest.css defines.
// Midpoint = neutral surface (diverging), low end = surface (sequential).
const mixPct = (t) => Math.round(12 + 78 * Math.pow(clamp(t, 0, 1), 0.8));

/** Diverging fill around 0: green for > 0, red for < 0, neutral grey at 0. */
export function divergingFill(v, maxAbs) {
  if (v == null || !Number.isFinite(v)) return 'transparent';
  if (v === 0 || !(maxAbs > 0)) return 'var(--bb-panel-2)';
  const t = Math.abs(v) / maxAbs;
  return `color-mix(in oklab, ${v > 0 ? 'var(--bb-up)' : 'var(--bb-down)'} ${mixPct(t)}%, var(--bb-panel-2))`;
}

/** Sequential fill in the accent hue, t in 0..1. */
export function sequentialFill(t, hue = 'var(--bb-accent)') {
  if (t == null || !Number.isFinite(t)) return 'transparent';
  return `color-mix(in oklab, ${hue} ${mixPct(t)}%, var(--bb-panel-2))`;
}

// ---- hooks -------------------------------------------------------------------------------------------------------
/** Observe an element's content box. Returns [ref, { width, height }]. */
export function useMeasure() {
  const ref = useRef(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const set = (w, h) => setSize((s) => (Math.abs(s.width - w) < 0.5 && Math.abs(s.height - h) < 0.5 ? s : { width: w, height: h }));
    set(el.clientWidth, el.clientHeight); // first paint without waiting for the observer
    const view = el.ownerDocument.defaultView;
    if (!view?.ResizeObserver) return undefined;
    const ro = new view.ResizeObserver(([entry]) => set(entry.contentRect.width, entry.contentRect.height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

/**
 * Wheel zoom around the cursor, drag pan, double-click reset, arrow/+/- keys, for an index axis.
 * The view is { from, to } in fractional slot units (slot i spans [i, i+1)).
 * @param {{ ref:{current:HTMLElement|null}, count:number, initial:{from:number,to:number}, left:number, width:number,
 *   minSpan?:number, resetKey?:any, pad?:number }} o
 */
export function useZoomPan({ ref, count, initial, left, width, minSpan = 20, resetKey, pad = 0 }) {
  const [view, setView] = useState(initial);
  const viewRef = useRef(view);
  viewRef.current = view;
  const geo = useRef({ left, width, count });
  geo.current = { left, width, count };
  const init = useRef(initial);
  init.current = initial;

  useEffect(() => { setView(init.current); }, [resetKey, count]); // eslint-disable-line react-hooks/exhaustive-deps

  const constrain = useCallback((from, to) => {
    const { count: n } = geo.current;
    const maxSpan = Math.max(n + pad, minSpan);
    let span = clamp(to - from, Math.min(minSpan, maxSpan), maxSpan);
    const lo = -pad * 0.5, hi = n + pad;
    from = clamp(from, lo, Math.max(lo, hi - span));
    return { from, to: from + span };
  }, [minSpan, pad]);

  const zoomAt = useCallback((factor, px) => {
    const { left: L, width: W } = geo.current;
    const v = viewRef.current;
    const span = v.to - v.from;
    const fx = clamp((px - L) / (W || 1), 0, 1);
    const anchor = v.from + fx * span;
    const ns = span * factor;
    setView(constrain(anchor - fx * ns, anchor - fx * ns + ns));
  }, [constrain]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const { width: W } = geo.current;
      const v = viewRef.current;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { // trackpad horizontal swipe = pan
        const d = (e.deltaX / (W || 1)) * (v.to - v.from);
        setView(constrain(v.from + d, v.to + d));
        return;
      }
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(clamp(dy, -200, 200) * 0.0025), e.clientX - rect.left);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ref, constrain, zoomAt]);

  const drag = useRef(null);
  const handlers = {
    onPointerDown: (e) => {
      if (e.button !== 0) return;
      drag.current = { x: e.clientX, view: viewRef.current, moved: false };
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    onPointerUp: (e) => { drag.current = null; e.currentTarget.releasePointerCapture?.(e.pointerId); },
    onPointerCancel: () => { drag.current = null; },
    onDoubleClick: () => setView(constrain(init.current.from, init.current.to)),
    onKeyDown: (e) => {
      const v = viewRef.current, span = v.to - v.from;
      const { left: L, width: W } = geo.current;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const d = span * 0.1 * (e.key === 'ArrowLeft' ? -1 : 1);
        setView(constrain(v.from + d, v.to + d));
      } else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(0.8, L + W / 2); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(1.25, L + W / 2); }
      else if (e.key === '0' || e.key === 'Home') { e.preventDefault(); setView(constrain(init.current.from, init.current.to)); }
    },
  };
  /** Call from pointermove; returns true while dragging (caller should skip hover). */
  const dragMove = (e) => {
    const d = drag.current;
    if (!d || !(e.buttons & 1)) return false;
    const dx = e.clientX - d.x;
    if (Math.abs(dx) > 2) d.moved = true;
    const span = d.view.to - d.view.from;
    const shift = (-dx / (geo.current.width || 1)) * span;
    setView(constrain(d.view.from + shift, d.view.to + shift));
    return true;
  };
  return { view, setView, handlers, dragMove, dragging: () => !!drag.current?.moved };
}

/** Shared inline styles. */
export const axisText = { fill: 'var(--bb-muted)', fontSize: 10.5, fontVariantNumeric: 'tabular-nums' };
export const gridLine = { stroke: 'var(--bb-grid)', strokeWidth: 1, shapeRendering: 'crispEdges' };
