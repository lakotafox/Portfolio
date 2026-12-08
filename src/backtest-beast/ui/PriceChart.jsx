// PriceChart: candles + volume for Backtest Beast. Reworked from PUDDL3 analytics-13 (candles, volume, nice scale, OHLC readout).
// Fast with 100k+ bars: only the visible window is drawn, and bars are merged (OHLC) into buckets of k bars so one candle
// takes about 2.5 px when zoomed out. Candles, wicks and volume are a handful of <path> elements, not one node per bar.
// Interaction: wheel zooms around the cursor, drag pans, double-click (or 0/Home) resets, arrows pan, +/- zoom.
import { useEffect, useId, useMemo, useState } from 'react';
import { compact, date, dateTime, pct, price } from './format.js';
import {
  aggregate, axisText, barSpacing, bucketSize, clamp, DAY, gridLine, linear, logScale as logS, priceTicks, thinTicks, timeTicks, useMeasure, useZoomPan,
} from './chart-utils.js';

const AXIS_W = 64;      // right price axis
const X_AXIS_H = 20;
const TOP = 30;         // room for the readout line
const FALLBACK = ['#3987e5', '#d95926', '#9085e9', '#d55181', '#c98500', '#199e70'];

/**
 * @param {{ bars: import('../CONTRACT').Bars, startIndex?: number, endIndex?: number,
 *   trades?: { id:number, side:1|-1, entryIndex:number, exitIndex:number, entryPrice:number, exitPrice:number, pnl:number, pnlPct:number, exitReason?:string }[],
 *   overlays?: { name:string, values:ArrayLike<number>, color?:string }[], height?: number,
 *   focus?: { from:number, to:number, key?:any } | null, logScale?: boolean, unadjustedBefore?: number|null }} props
 *   focus: bar index window to scroll/zoom to (e.g. a trade picked in the trades table); a new object re-applies it.
 *   logScale: log price axis (falls back to linear when a visible price is <= 0, e.g. difference-adjusted futures).
 *   unadjustedBefore: bar index where roll-adjusted history starts; bars before it are labelled UNADJUSTED.
 */
export default function PriceChart({ bars, startIndex, endIndex, trades = [], overlays = [], height = 440, focus = null, logScale = false, unadjustedBefore = null }) {
  const n = bars?.c?.length ?? 0;
  const [boxRef, size] = useMeasure();
  const clipId = `bb-pc-${useId().replace(/:/g, '')}`;
  const W = size.width;
  const innerW = Math.max(W - AXIS_W, 1);
  const s0 = clamp(startIndex ?? 0, 0, Math.max(n - 1, 0));
  const s1 = clamp(endIndex ?? n - 1, s0, Math.max(n - 1, 0));
  const initial = useMemo(() => ({ from: s0 - 0.5, to: s1 + 1 + Math.max(2, (s1 - s0) * 0.02) }), [s0, s1]);
  const { view, setView, handlers, dragMove, dragging } = useZoomPan({
    ref: boxRef, count: n, initial, left: 0, width: innerW, minSpan: 20, pad: 12, resetKey: bars,
  });
  useEffect(() => {
    if (!focus || !n) return;
    const from = clamp(focus.from, -6, n - 1), to = clamp(Math.max(focus.to, from + 20), from + 1, n + 12);
    setView({ from, to });
  }, [focus, n, setView]);
  const [hover, setHover] = useState(null); // { px, py }

  const H = height;
  const volH = Math.round((H - X_AXIS_H) * 0.16);
  const priceBottom = H - X_AXIS_H - volH - 6;
  const volTop = priceBottom + 6;
  const volBottom = H - X_AXIS_H;
  const span = view.to - view.from;
  const slotX = (s) => ((s - view.from) / span) * innerW; // s = slot coordinate (bar i centre is i + 0.5)
  const intraday = useMemo(() => (n > 1 ? barSpacing(bars.t) < DAY : false), [bars, n]);
  const fmtTime = intraday ? dateTime : date;

  const i0 = clamp(Math.floor(view.from), 0, Math.max(n - 1, 0));
  const i1 = clamp(Math.ceil(view.to) - 1, 0, Math.max(n - 1, 0));
  const k = bucketSize(Math.max(span, 1), innerW, 2.5);

  // Aggregated buckets for the visible window.
  const agg = useMemo(() => (n ? aggregate(bars, i0, i1, k) : null), [bars, n, i0, i1, k]);

  // Price domain: candle extremes plus finite overlay values in view.
  const yDom = useMemo(() => {
    if (!agg || !agg.n) return { lo: 0, hi: 1 };
    let lo = Infinity, hi = -Infinity;
    for (let b = 0; b < agg.n; b++) { if (agg.l[b] < lo) lo = agg.l[b]; if (agg.h[b] > hi) hi = agg.h[b]; }
    for (const ov of overlays) {
      const vals = ov.values;
      if (!vals) continue;
      for (let b = 0; b < agg.n; b++) {
        const x = vals[agg.end[b]];
        if (x != null && Number.isFinite(x)) { if (x < lo) lo = x; if (x > hi) hi = x; }
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: 0, hi: 1, rawLo: 0, log: false };
    if (logScale && lo > 0) {
      const f = Math.pow(hi / lo, 0.06) || 1.01;
      return { lo: lo / f, hi: hi * f, rawLo: lo, log: true };
    }
    const padY = (hi - lo) * 0.06 || Math.abs(hi) * 0.01 || 1;
    // never pad an all-positive series below zero (that put a stray "0" tick at the bottom)
    return { lo: lo > 0 ? Math.max(lo - padY, lo * 0.02) : lo - padY, hi: hi + padY, rawLo: lo, log: false };
  }, [agg, overlays, logScale]);
  const yP = yDom.log ? logS(yDom.lo, yDom.hi, priceBottom, TOP) : linear(yDom.lo, yDom.hi, priceBottom, TOP);
  const vMax = useMemo(() => {
    if (!agg) return 1;
    let m = 0;
    for (let b = 0; b < agg.n; b++) if (agg.v[b] > m) m = agg.v[b];
    return m || 1;
  }, [agg]);
  const yV = (v) => volBottom - (v / vMax) * (volH - 2);

  // Candle + volume paths (one per colour).
  const paths = useMemo(() => {
    if (!agg || !W) return null;
    const slotPx = (innerW / span) * k;
    const bw = clamp(slotPx * 0.68, 1, 15);
    const thin = bw < 2.2;
    let upW = '', dnW = '', upB = '', dnB = '', upV = '', dnV = '';
    for (let b = 0; b < agg.n; b++) {
      const cx = Math.round(slotX((agg.start[b] + agg.end[b] + 1) / 2)) + 0.5;
      if (cx < -bw || cx > innerW + bw) continue;
      const up = agg.c[b] >= agg.o[b];
      const yh = yP(agg.h[b]), yl = yP(agg.l[b]);
      const wick = `M${cx} ${yh.toFixed(1)}V${Math.max(yl, yh + 1).toFixed(1)}`;
      let body = '';
      if (!thin) {
        const yo = yP(agg.o[b]), yc = yP(agg.c[b]);
        const top = Math.min(yo, yc), hgt = Math.max(Math.abs(yc - yo), 1);
        const x0 = cx - bw / 2;
        body = `M${x0.toFixed(1)} ${top.toFixed(1)}h${bw.toFixed(1)}v${hgt.toFixed(1)}h${(-bw).toFixed(1)}Z`;
      }
      const vy = yV(agg.v[b]);
      const vw = Math.max(bw, 1);
      const vol = agg.v[b] > 0 ? `M${(cx - vw / 2).toFixed(1)} ${vy.toFixed(1)}h${vw.toFixed(1)}V${volBottom}h${(-vw).toFixed(1)}Z` : '';
      if (up) { upW += wick; upB += body; upV += vol; } else { dnW += wick; dnB += body; dnV += vol; }
    }
    return { upW, dnW, upB, dnB, upV, dnV, bw };
  }, [agg, W, innerW, span, k, view.from, yDom, vMax, priceBottom, volBottom]); // eslint-disable-line react-hooks/exhaustive-deps

  // Overlay polylines: value at each bucket's last bar, broken at NaN.
  const overlayPaths = useMemo(() => {
    if (!agg || !W) return [];
    return overlays.map((ov, j) => {
      let d = '', pen = false;
      for (let b = 0; b < agg.n; b++) {
        const x = ov.values?.[agg.end[b]];
        if (x == null || !Number.isFinite(x)) { pen = false; continue; }
        const px = slotX((agg.start[b] + agg.end[b] + 1) / 2), py = yP(x);
        d += `${pen ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`;
        pen = true;
      }
      return { d, color: ov.color || FALLBACK[j % FALLBACK.length], name: ov.name };
    });
  }, [agg, overlays, W, innerW, span, view.from, yDom, priceBottom]); // eslint-disable-line react-hooks/exhaustive-deps

  // Trade markers in view.
  const tradeMarks = useMemo(() => {
    if (!agg || !W || !trades?.length) return null;
    const b0 = Math.floor(agg.start[0] / k);
    const inView = trades.filter((t) => t.exitIndex >= i0 && t.entryIndex <= i1);
    if (!inView.length) return null;
    const slotPx = (innerW / span) * k;
    const s = clamp(slotPx * 0.45, 4, 6);
    const bucketAt = (idx) => clamp(Math.floor(idx / k) - b0, 0, agg.n - 1);
    let winE = '', lossE = '', winX = '', lossX = '', winL = '', lossL = '';
    const drawLinks = inView.length <= 250;
    for (const t of inView) {
      const win = t.pnl > 0;
      let ex = null, ey = null, xx = null, xy = null;
      if (t.entryIndex >= i0 && t.entryIndex <= i1) {
        const b = bucketAt(t.entryIndex);
        ex = slotX((agg.start[b] + agg.end[b] + 1) / 2);
        if (t.side > 0) { // long entry: up triangle under the low
          const y = yP(agg.l[b]) + 3;
          const tri = `M${ex.toFixed(1)} ${y.toFixed(1)}l${s} ${(s * 1.5).toFixed(1)}h${-2 * s}Z`;
          if (win) winE += tri; else lossE += tri;
        } else { // short entry: down triangle over the high
          const y = yP(agg.h[b]) - 3;
          const tri = `M${ex.toFixed(1)} ${y.toFixed(1)}l${s} ${(-s * 1.5).toFixed(1)}h${-2 * s}Z`;
          if (win) winE += tri; else lossE += tri;
        }
        ey = yP(t.entryPrice);
      }
      if (t.exitIndex >= i0 && t.exitIndex <= i1) {
        const b = bucketAt(t.exitIndex);
        xx = slotX((agg.start[b] + agg.end[b] + 1) / 2);
        const yc = t.side > 0 ? yP(agg.h[b]) - 3 - s : yP(agg.l[b]) + 3 + s;
        const dia = `M${xx.toFixed(1)} ${(yc - s).toFixed(1)}l${s} ${s}l${-s} ${s}l${-s} ${-s}Z`;
        if (win) winX += dia; else lossX += dia;
        xy = yP(t.exitPrice);
      }
      if (drawLinks && ex != null && xx != null && xx - ex > 4) {
        const seg = `M${ex.toFixed(1)} ${ey.toFixed(1)}L${xx.toFixed(1)} ${xy.toFixed(1)}`;
        if (win) winL += seg; else lossL += seg;
      }
    }
    return { winE, lossE, winX, lossX, winL, lossL, count: inView.length };
  }, [agg, trades, W, innerW, span, k, i0, i1, view.from, yDom, priceBottom]); // eslint-disable-line react-hooks/exhaustive-deps

  const yAxis = useMemo(() => priceTicks(yDom.lo, yDom.hi, Math.max(2, Math.floor((priceBottom - TOP) / 48)), { log: yDom.log, positive: yDom.rawLo > 0 }), [yDom, priceBottom]);
  const yTicks = yAxis.ticks;
  const fmtTick = yAxis.format;
  const xTicks = useMemo(() => {
    if (!n || !W) return [];
    return thinTicks(timeTicks(bars.t, Math.max(view.from, 0), Math.min(view.to, n - 1), Math.max(2, Math.floor(innerW / 90))), (i) => slotX(i + 0.5), 70);
  }, [bars, n, W, innerW, view.from, view.to]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!n) {
    return <div ref={boxRef} style={{ height, display: 'grid', placeItems: 'center', color: 'var(--bb-muted)', fontSize: 12 }}>No price data</div>;
  }

  // Hovered bucket (or last visible when idle).
  let hb = agg && agg.n ? agg.n - 1 : -1;
  const hovering = hover && hover.px >= 0 && hover.px <= innerW;
  if (hovering && agg) {
    const slot = view.from + (hover.px / innerW) * span;
    const idx = clamp(Math.floor(slot), agg.start[0], agg.end[agg.n - 1]);
    hb = clamp(Math.floor(idx / k) - Math.floor(agg.start[0] / k), 0, agg.n - 1);
  }
  const ro = hb >= 0 ? { o: agg.o[hb], h: agg.h[hb], l: agg.l[hb], c: agg.c[hb], v: agg.v[hb], s: agg.start[hb], e: agg.end[hb] } : null;
  const prevClose = ro && ro.s > 0 ? bars.c[ro.s - 1] : ro?.o;
  const chg = ro && prevClose ? ro.c / prevClose - 1 : null;
  const hoverTrades = ro && trades?.length
    ? trades.filter((t) => (t.entryIndex >= ro.s && t.entryIndex <= ro.e) || (t.exitIndex >= ro.s && t.exitIndex <= ro.e)).slice(0, 2)
    : [];
  const cxHover = ro ? slotX((ro.s + ro.e + 1) / 2) : 0;
  const hoverPrice = hovering && hover.py >= TOP && hover.py <= priceBottom ? yP.invert(hover.py) : null;

  const shadeL = s0 > view.from ? clamp(slotX(s0), 0, innerW) : 0;
  const unadjX = Number.isFinite(unadjustedBefore) && unadjustedBefore > 0 && unadjustedBefore > view.from ? clamp(slotX(unadjustedBefore), 0, innerW) : null;
  const shadeR = s1 + 1 < view.to ? clamp(slotX(s1 + 1), 0, innerW) : innerW;

  const onMove = (e) => {
    if (dragMove(e)) { setHover(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    setHover({ px: e.clientX - r.left, py: e.clientY - r.top });
  };

  return (
    <div
      ref={boxRef}
      tabIndex={0}
      role="img"
      aria-label={n ? `Price chart, ${n.toLocaleString('en-US')} bars, showing ${fmtTime(bars.t[i0])} to ${fmtTime(bars.t[i1])}. Wheel to zoom, drag to pan, double-click to reset.` : 'No data'}
      {...handlers}
      onPointerMove={onMove}
      onPointerLeave={() => setHover(null)}
      style={{ position: 'relative', width: '100%', height, userSelect: 'none', cursor: dragging() ? 'grabbing' : 'crosshair', touchAction: 'none', outline: 'none' }}
    >
      {W > 0 && (
        <>
          <svg width={W} height={H} style={{ display: 'block', position: 'absolute', inset: 0 }} aria-hidden="true">
            <defs>
              <clipPath id={clipId}><rect x={0} y={0} width={innerW} height={H} /></clipPath>
            </defs>
            {/* grid */}
            {yTicks.map((v) => (
              <line key={`gy${v}`} x1={0} x2={innerW} y1={Math.round(yP(v)) + 0.5} y2={Math.round(yP(v)) + 0.5} style={gridLine} />
            ))}
            {xTicks.map((tk) => (
              <line key={`gx${tk.i}`} x1={Math.round(slotX(tk.i + 0.5)) + 0.5} x2={Math.round(slotX(tk.i + 0.5)) + 0.5} y1={TOP - 8} y2={volBottom} style={gridLine} />
            ))}
            <line x1={0} x2={innerW} y1={volTop - 3.5} y2={volTop - 3.5} style={gridLine} />
            <g clipPath={`url(#${clipId})`}>
              {/* warm-up / out-of-range shading */}
              {shadeL > 0 && <rect x={0} y={0} width={shadeL} height={volBottom} style={{ fill: 'var(--bb-bg)', opacity: 0.55 }} />}
              {shadeR < innerW && <rect x={shadeR} y={0} width={innerW - shadeR} height={volBottom} style={{ fill: 'var(--bb-bg)', opacity: 0.55 }} />}
              {shadeL > 0 && <line x1={shadeL} x2={shadeL} y1={0} y2={volBottom} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3', opacity: 0.6 }} />}
              {shadeR < innerW && <line x1={shadeR} x2={shadeR} y1={0} y2={volBottom} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3', opacity: 0.6 }} />}
              {unadjX != null && unadjX > 0 && (
                <g>
                  <rect x={0} y={TOP - 8} width={unadjX} height={priceBottom - TOP + 8} style={{ fill: 'var(--bb-warn)', opacity: 0.05 }} />
                  <line x1={unadjX} x2={unadjX} y1={TOP - 8} y2={volBottom} style={{ stroke: 'var(--bb-warn)', strokeDasharray: '4 3', opacity: 0.8 }} />
                  {unadjX > 90 && <text x={unadjX - 6} y={priceBottom - 6} textAnchor="end" style={{ ...axisText, fill: 'var(--bb-warn)', fontWeight: 600, letterSpacing: '0.06em' }}>UNADJUSTED</text>}
                </g>
              )}
              {paths && (
                <>
                  <path d={paths.upV} style={{ fill: 'var(--bb-up)', opacity: 0.32 }} />
                  <path d={paths.dnV} style={{ fill: 'var(--bb-down)', opacity: 0.32 }} />
                  <path d={paths.upW} style={{ stroke: 'var(--bb-up)', strokeWidth: 1, fill: 'none' }} />
                  <path d={paths.dnW} style={{ stroke: 'var(--bb-down)', strokeWidth: 1, fill: 'none' }} />
                  <path d={paths.upB} style={{ fill: 'var(--bb-up)' }} />
                  <path d={paths.dnB} style={{ fill: 'var(--bb-down)' }} />
                </>
              )}
              {overlayPaths.map((o, j) => (
                <path key={j} d={o.d} style={{ stroke: o.color, strokeWidth: 1.5, fill: 'none', strokeLinejoin: 'round', opacity: 0.95 }} />
              ))}
              {tradeMarks && (
                <>
                  <path d={tradeMarks.winL} style={{ stroke: 'var(--bb-up)', strokeWidth: 1, strokeDasharray: '3 3', fill: 'none', opacity: 0.7 }} />
                  <path d={tradeMarks.lossL} style={{ stroke: 'var(--bb-down)', strokeWidth: 1, strokeDasharray: '3 3', fill: 'none', opacity: 0.7 }} />
                  <path d={tradeMarks.winE} style={{ fill: 'var(--bb-up)', stroke: 'var(--bb-panel)', strokeWidth: 1 }} />
                  <path d={tradeMarks.lossE} style={{ fill: 'var(--bb-down)', stroke: 'var(--bb-panel)', strokeWidth: 1 }} />
                  <path d={tradeMarks.winX} style={{ fill: 'var(--bb-panel)', stroke: 'var(--bb-up)', strokeWidth: 1.5 }} />
                  <path d={tradeMarks.lossX} style={{ fill: 'var(--bb-panel)', stroke: 'var(--bb-down)', strokeWidth: 1.5 }} />
                </>
              )}
              {/* crosshair */}
              {hovering && ro && (
                <g style={{ pointerEvents: 'none' }}>
                  <line x1={Math.round(cxHover) + 0.5} x2={Math.round(cxHover) + 0.5} y1={0} y2={volBottom} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3', strokeWidth: 1 }} />
                  {hoverPrice != null && <line x1={0} x2={innerW} y1={Math.round(hover.py) + 0.5} y2={Math.round(hover.py) + 0.5} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3', strokeWidth: 1 }} />}
                </g>
              )}
            </g>
            {/* right price axis */}
            <line x1={innerW + 0.5} x2={innerW + 0.5} y1={0} y2={volBottom} style={gridLine} />
            {yTicks.map((v) => (Math.abs(yP(v) - yP(bars.c[n - 1])) < 14 || (hoverPrice != null && Math.abs(yP(v) - hover.py) < 14) ? null : (
              <text key={`ty${v}`} x={innerW + 6} y={yP(v)} dy="0.35em" style={axisText}>{fmtTick(v)}</text>
            )))}
            {/* last close tag */}
            {agg && agg.n > 0 && (() => {
              const c = bars.c[n - 1];
              const y = yP(c);
              if (y < TOP - 4 || y > priceBottom + 4) return null;
              const up = n < 2 || c >= bars.c[n - 2];
              return (
                <g>
                  <line x1={0} x2={innerW} y1={Math.round(y) + 0.5} y2={Math.round(y) + 0.5} style={{ stroke: up ? 'var(--bb-up)' : 'var(--bb-down)', strokeDasharray: '1 3', opacity: 0.7 }} />
                  <rect x={innerW + 1} y={y - 8} width={AXIS_W - 1} height={16} style={{ fill: up ? 'var(--bb-up)' : 'var(--bb-down)' }} />
                  <text x={innerW + 6} y={y} dy="0.35em" style={{ ...axisText, fill: 'var(--bb-bg)', fontWeight: 600 }}>{price(c)}</text>
                </g>
              );
            })()}
            <text x={innerW + 6} y={volTop + 8} style={axisText}>{compact(vMax)}</text>
            {/* time axis */}
            {xTicks.map((tk) => (
              <text key={`tx${tk.i}`} x={slotX(tk.i + 0.5)} y={H - 6} textAnchor="middle" style={axisText}>{tk.label}</text>
            ))}
            {hovering && ro && (
              <g style={{ pointerEvents: 'none' }}>
                {hoverPrice != null && (
                  <>
                    <rect x={innerW + 1} y={hover.py - 8} width={AXIS_W - 1} height={16} style={{ fill: 'var(--bb-text)' }} />
                    <text x={innerW + 6} y={hover.py} dy="0.35em" style={{ ...axisText, fill: 'var(--bb-bg)', fontWeight: 600 }}>{price(hoverPrice)}</text>
                  </>
                )}
                {(() => {
                  const label = fmtTime(bars.t[ro.s]);
                  const w = label.length * 6.4 + 12;
                  const x = clamp(cxHover - w / 2, 0, innerW - w);
                  return (
                    <>
                      <rect x={x} y={H - X_AXIS_H + 1} width={w} height={X_AXIS_H - 2} rx={2} style={{ fill: 'var(--bb-text)' }} />
                      <text x={x + w / 2} y={H - 6} textAnchor="middle" style={{ ...axisText, fill: 'var(--bb-bg)', fontWeight: 600 }}>{label}</text>
                    </>
                  );
                })()}
              </g>
            )}
          </svg>
          {/* readout */}
          {ro && (
            <div style={{
              position: 'absolute', left: 8, top: 5, right: AXIS_W + 8, pointerEvents: 'none', fontSize: 11, lineHeight: '16px',
              fontVariantNumeric: 'tabular-nums', color: 'var(--bb-muted)', display: 'flex', flexWrap: 'wrap', columnGap: 12, rowGap: 0,
            }}>
              <span style={{ color: 'var(--bb-text)' }}>
                {fmtTime(bars.t[ro.s])}{k > 1 ? ` · ${k} bars` : ''}
              </span>
              <span>O <b style={rv}>{price(ro.o)}</b></span>
              <span>H <b style={rv}>{price(ro.h)}</b></span>
              <span>L <b style={rv}>{price(ro.l)}</b></span>
              <span>C <b style={rv}>{price(ro.c)}</b></span>
              <span style={{ color: chg > 0 ? 'var(--bb-up)' : chg < 0 ? 'var(--bb-down)' : 'var(--bb-muted)' }}>{pct(chg, 2, true)}</span>
              <span>Vol <b style={rv}>{compact(ro.v)}</b></span>
              {overlays.map((ov, j) => (
                <span key={j} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <svg width="12" height="4" aria-hidden="true"><line x1="0" x2="12" y1="2" y2="2" style={{ stroke: ov.color || FALLBACK[j % FALLBACK.length], strokeWidth: 2 }} /></svg>
                  {ov.name} <b style={rv}>{price(ov.values?.[ro.e])}</b>
                </span>
              ))}
              {hoverTrades.map((t) => {
                const isEntry = t.entryIndex >= ro.s && t.entryIndex <= ro.e;
                return (
                  <span key={t.id} style={{ color: t.pnl > 0 ? 'var(--bb-up)' : 'var(--bb-down)' }}>
                    #{t.id} {t.side > 0 ? 'Long' : 'Short'} {isEntry ? `entry ${price(t.entryPrice)}` : `exit ${price(t.exitPrice)}${t.exitReason && t.exitReason !== 'signal' ? ` (${t.exitReason})` : ''}`} {pct(t.pnlPct, 2, true)}
                  </span>
                );
              })}
            </div>
          )}
          {/* hit layer */}
        </>
      )}
    </div>
  );
}

const rv = { color: 'var(--bb-text)', fontWeight: 500 };
