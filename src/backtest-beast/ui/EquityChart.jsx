// EquityChart: strategy equity vs buy & hold, with an underwater drawdown pane. Reworked from PUDDL3 analytics-2
// (d3-shape line/area). Long curves are min/max-decimated per pixel column, so 100k+ points stay smooth.
// Same zoom/pan as PriceChart: wheel zooms around the cursor, drag pans, double-click resets.
import { useId, useMemo, useState } from 'react';
import { area, line } from 'd3-shape';
import { date, dateTime, num, compact, pct } from './format.js';
import {
  axisText, barSpacing, clamp, DAY, decimate, extent, gridLine, innerTicks, linear, logScale as logS, logTicks, thinTicks, tickFormat, timeTicks,
  useMeasure, useZoomPan,
} from './chart-utils.js';

const AXIS_W = 64;
const X_AXIS_H = 20;
const TOP = 26;
const GAP = 10;

/**
 * @param {{ times: ArrayLike<number>, equity: ArrayLike<number>, benchmark?: ArrayLike<number>|null,
 *   drawdown?: ArrayLike<number>|null, logScale?: boolean, height?: number, benchmarkLabel?: string }} props
 *   drawdown is a fraction <= 0 per point (equity / running peak - 1), as engine/backtest.js produces.
 */
export default function EquityChart({ times, equity, benchmark = null, drawdown = null, logScale = false, height = 380, benchmarkLabel = 'Buy & hold' }) {
  const n = equity?.length ?? 0;
  const [boxRef, size] = useMeasure();
  const uid = useId().replace(/:/g, '');
  const W = size.width;
  const innerW = Math.max(W - AXIS_W, 1);
  const initial = useMemo(() => ({ from: 0, to: Math.max(n, 1) }), [n]);
  const { view, handlers, dragMove, dragging } = useZoomPan({ ref: boxRef, count: n, initial, left: 0, width: innerW, minSpan: 10, resetKey: equity });
  const [hover, setHover] = useState(null);

  const H = height;
  const ddH = Math.round((H - X_AXIS_H - TOP) * 0.28);
  const eqBottom = H - X_AXIS_H - ddH - GAP;
  const ddTop = eqBottom + GAP;
  const ddBottom = H - X_AXIS_H;
  const span = view.to - view.from;
  const slotX = (s) => ((s - view.from) / span) * innerW;
  const intraday = useMemo(() => (times && times.length > 1 ? barSpacing(times) < DAY : false), [times]);
  const fmtTime = intraday ? dateTime : date;

  const i0 = clamp(Math.floor(view.from), 0, Math.max(n - 1, 0));
  const i1 = clamp(Math.ceil(view.to), 0, Math.max(n - 1, 0));
  const hasBench = !!benchmark && benchmark.length === n;

  // Benchmark drawdown (not passed in; derived from the benchmark curve).
  const benchDD = useMemo(() => {
    if (!hasBench) return null;
    const out = new Float64Array(n);
    let peak = -Infinity;
    for (let i = 0; i < n; i++) { if (benchmark[i] > peak) peak = benchmark[i]; out[i] = peak > 0 ? benchmark[i] / peak - 1 : 0; }
    return out;
  }, [benchmark, hasBench, n]);
  const dd = useMemo(() => {
    if (drawdown && drawdown.length === n) return drawdown;
    const out = new Float64Array(n);
    let peak = -Infinity;
    for (let i = 0; i < n; i++) { if (equity[i] > peak) peak = equity[i]; out[i] = peak > 0 ? equity[i] / peak - 1 : 0; }
    return out;
  }, [drawdown, equity, n]);

  const useLog = logScale;
  const dom = useMemo(() => {
    let [lo, hi] = extent(equity, i0, i1);
    if (hasBench) [lo, hi] = extent(benchmark, i0, i1, lo, hi);
    if (!Number.isFinite(lo)) return { lo: 0, hi: 1 };
    if (useLog) {
      lo = Math.max(lo, 1e-9);
      const f = (hi / lo) ** 0.04;
      return { lo: lo / f, hi: hi * f };
    }
    const p = (hi - lo) * 0.06 || Math.abs(hi) * 0.02 || 1;
    return { lo: lo - p, hi: hi + p };
  }, [equity, benchmark, hasBench, i0, i1, useLog]);
  const yE = useLog ? logS(dom.lo, dom.hi, eqBottom, TOP) : linear(dom.lo, dom.hi, eqBottom, TOP);
  const ddMin = useMemo(() => {
    let [lo] = extent(dd, i0, i1, 0, 0);
    if (benchDD) [lo] = extent(benchDD, i0, i1, lo, 0);
    return Math.min(lo * 1.08, -0.01);
  }, [dd, benchDD, i0, i1]);
  const yD = linear(ddMin, 0, ddBottom, ddTop);

  const cols = Math.max(1, Math.floor(innerW));
  const geom = useMemo(() => {
    if (!W || !n) return null;
    const mk = (vals, y) => {
      const idx = decimate(vals, i0, i1, cols);
      return line().x((i) => slotX(i + 0.5)).y((i) => y(vals[i]))(idx) ?? '';
    };
    const eqIdx = decimate(equity, i0, i1, cols);
    const eqLine = line().x((i) => slotX(i + 0.5)).y((i) => yE(equity[i]))(eqIdx) ?? '';
    const eqArea = area().x((i) => slotX(i + 0.5)).y0(eqBottom).y1((i) => yE(equity[i]))(eqIdx) ?? '';
    const ddIdx = decimate(dd, i0, i1, cols);
    const ddArea = area().x((i) => slotX(i + 0.5)).y0(ddTop).y1((i) => yD(dd[i]))(ddIdx) ?? '';
    const ddLine = line().x((i) => slotX(i + 0.5)).y((i) => yD(dd[i]))(ddIdx) ?? '';
    return {
      eqLine, eqArea, ddArea, ddLine,
      bLine: hasBench ? mk(benchmark, yE) : '',
      bdd: benchDD ? mk(benchDD, yD) : '',
    };
  }, [W, n, equity, benchmark, hasBench, dd, benchDD, i0, i1, cols, view.from, span, dom, ddMin, eqBottom, ddTop, useLog]); // eslint-disable-line react-hooks/exhaustive-deps

  const yAxis = useMemo(() => {
    const count = Math.max(2, Math.floor((eqBottom - TOP) / 46));
    if (useLog) return { ticks: logTicks(dom.lo, dom.hi, count), step: null };
    return innerTicks(dom.lo, dom.hi, count);
  }, [dom, eqBottom, useLog]);
  const yTicks = yAxis.ticks;
  const ddTicks = useMemo(() => innerTicks(ddMin, 0, Math.max(1, Math.floor(ddH / 30))).ticks.filter((v) => v <= 0), [ddMin, ddH]);
  const xTicks = useMemo(() => {
    if (!W || !times || times.length < 2) return [];
    return thinTicks(timeTicks(times, Math.max(view.from, 0), Math.min(view.to, n - 1), Math.max(2, Math.floor(innerW / 90))), (i) => slotX(i + 0.5), 70);
  }, [times, W, n, innerW, view.from, view.to]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!n) return <div ref={boxRef} style={{ height, display: 'grid', placeItems: 'center', color: 'var(--bb-muted)', fontSize: 12 }}>No equity data</div>;

  const hovering = hover && hover.px >= 0 && hover.px <= innerW;
  const hi = hovering ? clamp(Math.floor(view.from + (hover.px / innerW) * span), 0, n - 1) : clamp(i1, 0, n - 1);
  const hx = slotX(hi + 0.5);
  const e0 = equity[0];
  const b0 = hasBench ? benchmark[0] : null;
  const linFmt = yAxis.step ? tickFormat(yAxis.step) : null;
  const fmtY = (v) => (Math.abs(v) >= 100000 ? compact(v) : linFmt ? linFmt(v) : num(v, Math.abs(v) >= 100 ? 0 : v >= 1 ? 1 : 2));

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
      aria-label={n ? `Equity curve, ${n.toLocaleString('en-US')} points. Final ${num(equity[n - 1], 2)} (${pct(equity[n - 1] / e0 - 1, 1, true)}).` : 'No data'}
      {...handlers}
      onPointerMove={onMove}
      onPointerLeave={() => setHover(null)}
      style={{ position: 'relative', width: '100%', height, userSelect: 'none', cursor: dragging() ? 'grabbing' : 'crosshair', touchAction: 'none', outline: 'none' }}
    >
      {W > 0 && (
        <>
          <svg width={W} height={H} style={{ display: 'block', position: 'absolute', inset: 0 }} aria-hidden="true">
            <defs>
              <clipPath id={`${uid}c`}><rect x={0} y={0} width={innerW} height={H} /></clipPath>
              <linearGradient id={`${uid}g`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: 'var(--bb-accent)', stopOpacity: 0.22 }} />
                <stop offset="100%" style={{ stopColor: 'var(--bb-accent)', stopOpacity: 0 }} />
              </linearGradient>
            </defs>
            {yTicks.map((v) => <line key={`g${v}`} x1={0} x2={innerW} y1={Math.round(yE(v)) + 0.5} y2={Math.round(yE(v)) + 0.5} style={gridLine} />)}
            {ddTicks.map((v) => <line key={`d${v}`} x1={0} x2={innerW} y1={Math.round(yD(v)) + 0.5} y2={Math.round(yD(v)) + 0.5} style={gridLine} />)}
            {xTicks.map((tk) => {
              const x = Math.round(slotX(tk.i + 0.5)) + 0.5;
              return <line key={`x${tk.i}`} x1={x} x2={x} y1={TOP - 6} y2={ddBottom} style={gridLine} />;
            })}
            <g clipPath={`url(#${uid}c)`}>
              {geom && (
                <>
                  {/* initial capital reference */}
                  {e0 > dom.lo && e0 < dom.hi && (
                    <line x1={0} x2={innerW} y1={Math.round(yE(e0)) + 0.5} y2={Math.round(yE(e0)) + 0.5} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '4 4', opacity: 0.6 }} />
                  )}
                  <path d={geom.eqArea} style={{ fill: `url(#${uid}g)` }} />
                  {hasBench && <path d={geom.bLine} style={{ fill: 'none', stroke: 'var(--bb-muted)', strokeWidth: 1.25, strokeLinejoin: 'round' }} />}
                  <path d={geom.eqLine} style={{ fill: 'none', stroke: 'var(--bb-accent)', strokeWidth: 2, strokeLinejoin: 'round' }} />
                  <path d={geom.ddArea} style={{ fill: 'var(--bb-down)', opacity: 0.2 }} />
                  {benchDD && <path d={geom.bdd} style={{ fill: 'none', stroke: 'var(--bb-muted)', strokeWidth: 1, opacity: 0.8 }} />}
                  <path d={geom.ddLine} style={{ fill: 'none', stroke: 'var(--bb-down)', strokeWidth: 1.25 }} />
                </>
              )}
              {hovering && (
                <g style={{ pointerEvents: 'none' }}>
                  <line x1={Math.round(hx) + 0.5} x2={Math.round(hx) + 0.5} y1={TOP - 6} y2={ddBottom} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3' }} />
                  {hasBench && <circle cx={hx} cy={yE(benchmark[hi])} r={3.5} style={{ fill: 'var(--bb-muted)', stroke: 'var(--bb-panel)', strokeWidth: 2 }} />}
                  <circle cx={hx} cy={yE(equity[hi])} r={4} style={{ fill: 'var(--bb-accent)', stroke: 'var(--bb-panel)', strokeWidth: 2 }} />
                  <circle cx={hx} cy={yD(dd[hi])} r={3.5} style={{ fill: 'var(--bb-down)', stroke: 'var(--bb-panel)', strokeWidth: 2 }} />
                </g>
              )}
            </g>
            <line x1={innerW + 0.5} x2={innerW + 0.5} y1={0} y2={ddBottom} style={gridLine} />
            <line x1={0} x2={innerW} y1={Math.round(ddTop) + 0.5} y2={Math.round(ddTop) + 0.5} style={{ ...gridLine, stroke: 'var(--bb-border)' }} />
            {yTicks.map((v) => <text key={`t${v}`} x={innerW + 6} y={yE(v)} dy="0.35em" style={axisText}>{fmtY(v)}</text>)}
            {ddTicks.map((v) => <text key={`td${v}`} x={innerW + 6} y={yD(v)} dy="0.35em" style={axisText}>{pct(v, 0)}</text>)}
            <text x={6} y={ddTop + 12} style={{ ...axisText, fontSize: 10, paintOrder: 'stroke', stroke: 'var(--bb-panel)', strokeWidth: 3 }}>Drawdown</text>
            {useLog && <text x={innerW - 6} y={eqBottom - 6} textAnchor="end" style={{ ...axisText, fontSize: 10 }}>log</text>}
            {xTicks.map((tk) => <text key={`tx${tk.i}`} x={slotX(tk.i + 0.5)} y={H - 6} textAnchor="middle" style={axisText}>{tk.label}</text>)}
            {hovering && times && (() => {
              const label = fmtTime(times[hi]);
              const w = label.length * 6.4 + 12;
              const x = clamp(hx - w / 2, 0, innerW - w);
              return (
                <g style={{ pointerEvents: 'none' }}>
                  <rect x={x} y={H - X_AXIS_H + 1} width={w} height={X_AXIS_H - 2} rx={2} style={{ fill: 'var(--bb-text)' }} />
                  <text x={x + w / 2} y={H - 6} textAnchor="middle" style={{ ...axisText, fill: 'var(--bb-bg)', fontWeight: 600 }}>{label}</text>
                </g>
              );
            })()}
          </svg>
          {/* legend + readout (values lead, series names follow) */}
          <div style={{
            position: 'absolute', left: 8, top: 5, right: AXIS_W + 8, pointerEvents: 'none', fontSize: 11, lineHeight: '16px',
            fontVariantNumeric: 'tabular-nums', color: 'var(--bb-muted)', display: 'flex', flexWrap: 'wrap', columnGap: 14,
          }}>
            <span style={{ color: 'var(--bb-text)' }}>{times ? fmtTime(times[hi]) : `#${hi}`}</span>
            <Key color="var(--bb-accent)" width={2} />
            <span style={{ marginLeft: -10 }}>Strategy <b style={rv}>{num(equity[hi], 2)}</b> <Pct v={equity[hi] / e0 - 1} /></span>
            {hasBench && (
              <>
                <Key color="var(--bb-muted)" width={1.25} />
                <span style={{ marginLeft: -10 }}>{benchmarkLabel} <b style={rv}>{num(benchmark[hi], 2)}</b> <Pct v={benchmark[hi] / b0 - 1} /></span>
              </>
            )}
            <span>DD <b style={{ ...rv, color: dd[hi] < 0 ? 'var(--bb-down)' : 'var(--bb-text)' }}>{pct(dd[hi], 2)}</b></span>
          </div>
        </>
      )}
    </div>
  );
}

const rv = { color: 'var(--bb-text)', fontWeight: 500 };
function Key({ color, width }) {
  return (
    <svg width="14" height="16" aria-hidden="true" style={{ alignSelf: 'center' }}>
      <line x1="0" x2="14" y1="8" y2="8" style={{ stroke: color, strokeWidth: width + 0.5 }} />
    </svg>
  );
}
function Pct({ v }) {
  return <span style={{ color: v > 0 ? 'var(--bb-up)' : v < 0 ? 'var(--bb-down)' : 'var(--bb-muted)' }}>{pct(v, 2, true)}</span>;
}
