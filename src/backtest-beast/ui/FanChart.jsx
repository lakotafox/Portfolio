// FanChart: Monte Carlo equity percentile bands (p5-p95 outer, p25-p75 inner, p50 median line) over trade steps.
// Crosshair snaps to the nearest step; the readout lists every percentile there.
import { useId, useMemo, useState } from 'react';
import { area, line } from 'd3-shape';
import { compact, num } from './format.js';
import { axisText, clamp, gridLine, innerTicks, linear, logScale as logS, logTicks, lowerBound, niceTicks, tickFormat, useMeasure } from './chart-utils.js';

const AXIS_W = 64;
const X_AXIS_H = 20;
const TOP = 26;
const KEYS = ['p95', 'p75', 'p50', 'p25', 'p5'];

/**
 * @param {{ bands:{ p5:number[], p25:number[], p50:number[], p75:number[], p95:number[] }, steps?:number[], height?:number, xLabel?:string, logScale?:boolean }} props
 *   logScale: log10 y axis (bootstrap bands of a strong edge fan out over several decades); needs positive values.
 *   steps[i] is the trade number of point i (Monte Carlo bands are thinned, so steps are not 0..n-1).
 */
export default function FanChart({ bands, steps, height = 300, xLabel = 'Trade', logScale = false }) {
  const [boxRef, size] = useMeasure();
  const uid = useId().replace(/:/g, '');
  const [hover, setHover] = useState(null);
  const n = bands?.p50?.length ?? 0;
  const xs = useMemo(() => (steps && steps.length === n ? steps : Array.from({ length: n }, (_, i) => i)), [steps, n]);
  const W = size.width;
  const innerW = Math.max(W - AXIS_W, 1);
  const H = height;
  const bottom = H - X_AXIS_H;

  const dom = useMemo(() => {
    let lo = Infinity, hi = -Infinity;
    for (const k of KEYS) for (const v of bands?.[k] || []) if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!Number.isFinite(lo)) return { lo: 0, hi: 1, log: false };
    if (logScale && lo > 0) {
      const f = (hi / lo) ** 0.04 || 1.05;
      return { lo: lo / f, hi: hi * f, log: true };
    }
    const p = (hi - lo) * 0.05 || 1;
    return { lo: lo - p, hi: hi + p, log: false };
  }, [bands, logScale]);
  const x = linear(xs[0] ?? 0, xs[n - 1] ?? 1, 0, innerW);
  const y = dom.log ? logS(dom.lo, dom.hi, bottom, TOP) : linear(dom.lo, dom.hi, bottom, TOP);

  const geom = useMemo(() => {
    if (!W || n < 2) return null;
    const idx = Array.from({ length: n }, (_, i) => i);
    const band = (lo, hi) => area().x((i) => x(xs[i])).y0((i) => y(bands[lo][i])).y1((i) => y(bands[hi][i]))(idx) ?? '';
    return {
      outer: band('p5', 'p95'), inner: band('p25', 'p75'),
      mid: line().x((i) => x(xs[i])).y((i) => y(bands.p50[i]))(idx) ?? '',
      lo: line().x((i) => x(xs[i])).y((i) => y(bands.p5[i]))(idx) ?? '',
    };
  }, [W, n, bands, xs, dom, innerW, bottom]); // eslint-disable-line react-hooks/exhaustive-deps

  const yAxis = useMemo(() => {
    const count = Math.max(2, Math.floor((bottom - TOP) / 46));
    if (dom.log) return { ticks: logTicks(dom.lo, dom.hi, count), step: null };
    return innerTicks(dom.lo, dom.hi, count);
  }, [dom, bottom]);
  const yTicks = yAxis.ticks;
  const xTicks = useMemo(() => (n ? niceTicks(xs[0], xs[n - 1], Math.max(2, Math.floor(innerW / 80))).ticks.filter((v) => v >= xs[0] && v <= xs[n - 1]) : []), [xs, n, innerW]);

  if (n < 2) return <div ref={boxRef} style={{ height, display: 'grid', placeItems: 'center', color: 'var(--bb-muted)', fontSize: 12 }}>No simulation data</div>;

  const start = bands.p50[0];
  let hi = n - 1;
  if (hover) {
    const xv = x.invert(hover.px);
    hi = clamp(lowerBound(xs, xv), 0, n - 1);
    if (hi > 0 && Math.abs(xs[hi - 1] - xv) < Math.abs(xs[hi] - xv)) hi -= 1;
  }
  const hx = x(xs[hi]);
  const tickF = yAxis.step == null ? (v) => (Math.abs(v) >= 1000 ? compact(v) : num(v, v >= 1 ? 0 : 2)) : tickFormat(yAxis.step);
  const fmtY = (v) => (Math.abs(v) >= 100000 ? compact(v) : num(v, Math.abs(v) >= 100 ? 0 : 2));

  return (
    <div ref={boxRef} style={{ position: 'relative', width: '100%', height, userSelect: 'none' }}>
      {W > 0 && geom && (
        <>
          <svg width={W} height={H} style={{ display: 'block', position: 'absolute', inset: 0 }} aria-hidden="true">
            <defs><clipPath id={`${uid}c`}><rect x={0} y={0} width={innerW} height={H} /></clipPath></defs>
            {yTicks.map((v) => <line key={v} x1={0} x2={innerW} y1={Math.round(y(v)) + 0.5} y2={Math.round(y(v)) + 0.5} style={gridLine} />)}
            <g clipPath={`url(#${uid}c)`}>
              <line x1={0} x2={innerW} y1={Math.round(y(start)) + 0.5} y2={Math.round(y(start)) + 0.5} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '4 4', opacity: 0.6 }} />
              <path d={geom.outer} style={{ fill: 'var(--bb-accent)', opacity: 0.14 }} />
              <path d={geom.inner} style={{ fill: 'var(--bb-accent)', opacity: 0.3 }} />
              <path d={geom.lo} style={{ fill: 'none', stroke: 'var(--bb-down)', strokeWidth: 1, strokeDasharray: '2 3', opacity: 0.8 }} />
              <path d={geom.mid} style={{ fill: 'none', stroke: 'var(--bb-accent)', strokeWidth: 2 }} />
              {hover && (
                <g style={{ pointerEvents: 'none' }}>
                  <line x1={Math.round(hx) + 0.5} x2={Math.round(hx) + 0.5} y1={TOP - 6} y2={bottom} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3' }} />
                  <circle cx={hx} cy={y(bands.p50[hi])} r={4} style={{ fill: 'var(--bb-accent)', stroke: 'var(--bb-panel)', strokeWidth: 2 }} />
                </g>
              )}
            </g>
            <line x1={innerW + 0.5} x2={innerW + 0.5} y1={0} y2={bottom} style={gridLine} />
            <line x1={0} x2={innerW} y1={bottom + 0.5} y2={bottom + 0.5} style={gridLine} />
            {yTicks.map((v) => <text key={`t${v}`} x={innerW + 6} y={y(v)} dy="0.35em" style={axisText}>{Math.abs(v) >= 100000 ? compact(v) : tickF(v)}</text>)}
            {xTicks.map((v) => <text key={`x${v}`} x={clamp(x(v), 10, innerW - 10)} y={H - 6} textAnchor="middle" style={axisText}>{num(v, 0)}</text>)}
            <text x={innerW + 6} y={H - 6} style={axisText}>{xLabel}</text>
            {dom.log && <text x={innerW - 6} y={bottom - 6} textAnchor="end" style={{ ...axisText, fontSize: 10 }}>log</text>}
          </svg>
          <div style={{
            position: 'absolute', left: 8, top: 5, right: AXIS_W + 8, pointerEvents: 'none', fontSize: 11, lineHeight: '16px',
            fontVariantNumeric: 'tabular-nums', color: 'var(--bb-muted)', display: 'flex', flexWrap: 'wrap', columnGap: 12,
          }}>
            <span style={{ color: 'var(--bb-text)' }}>{xLabel} {num(xs[hi], 0)}</span>
            {KEYS.slice().reverse().map((k) => (
              <span key={k}>
                {k.toUpperCase()} <b style={{ color: k === 'p50' ? 'var(--bb-accent)' : 'var(--bb-text)', fontWeight: k === 'p50' ? 600 : 500 }}>{fmtY(bands[k][hi])}</b>
              </span>
            ))}
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <i style={{ width: 12, height: 8, background: 'var(--bb-accent)', opacity: 0.3, display: 'inline-block' }} />25-75
              <i style={{ width: 12, height: 8, background: 'var(--bb-accent)', opacity: 0.14, display: 'inline-block' }} />5-95
            </span>
          </div>
          <div
            role="img"
            aria-label={`Monte Carlo equity bands over ${num(xs[n - 1], 0)} trades. Median end ${fmtY(bands.p50[n - 1])}, 5th percentile ${fmtY(bands.p5[n - 1])}, 95th percentile ${fmtY(bands.p95[n - 1])}.`}
            onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const px = e.clientX - r.left; setHover(px <= innerW ? { px } : null); }}
            onPointerLeave={() => setHover(null)}
            style={{ position: 'absolute', inset: 0, cursor: 'crosshair' }}
          />
        </>
      )}
    </div>
  );
}
