// Histogram: distribution of Monte Carlo outcomes (final equity, max drawdown, returns...). Equal-width bins,
// 2 px gaps, bars rounded at the data end. Bars are green/red by side of 0 when the values straddle 0, accent otherwise.
// markers draw labelled vertical rules (percentiles, the actual backtest). Hover a bar for its range, count and share.
import { useMemo, useState } from 'react';
import { num, pct } from './format.js';
import { axisText, clamp, gridLine, innerTicks, linear, useMeasure } from './chart-utils.js';

const AXIS_W = 44;
const X_AXIS_H = 20;

/**
 * @param {{ values:ArrayLike<number>, bins?:number, format?:(v:number)=>string, markers?:{ value:number, label:string }[], height?:number }} props
 */
export default function Histogram({ values = [], bins = 40, format = (v) => num(v, 2), markers = [], height = 220 }) {
  const [boxRef, size] = useMeasure();
  const [hover, setHover] = useState(null);
  const W = size.width;
  const innerW = Math.max(W - AXIS_W, 1);
  const H = height;
  const markerRows = Math.min(markers.length, 3);
  const TOP = 8 + markerRows * 14;
  const bottom = H - X_AXIS_H;

  const hist = useMemo(() => {
    const fin = [];
    for (const v of values) if (Number.isFinite(v)) fin.push(v);
    if (!fin.length) return null;
    fin.sort((a, b) => a - b);
    // Bin range = 0.5th..99.5th percentile (plus markers); the few values outside land in the end bins,
    // so one extreme run does not squash the rest into a single bar.
    const q = (p) => fin[Math.min(fin.length - 1, Math.max(0, Math.round(p * (fin.length - 1))))];
    const tail = fin.length >= 200;
    let lo = tail ? q(0.005) : fin[0], hi = tail ? q(0.995) : fin[fin.length - 1];
    for (const m of markers) if (Number.isFinite(m.value)) { if (m.value < lo) lo = m.value; if (m.value > hi) hi = m.value; }
    if (lo === hi) { const d = Math.abs(lo) * 0.01 || 1; lo -= d; hi += d; }
    const nb = clamp(Math.round(bins) || 40, 1, 400);
    const w = (hi - lo) / nb;
    const counts = new Array(nb).fill(0);
    for (const v of fin) counts[clamp(Math.floor((v - lo) / w), 0, nb - 1)]++;
    let max = 0;
    for (const c of counts) if (c > max) max = c;
    return { lo, hi, w, nb, counts, max, total: fin.length, straddle: lo < 0 && hi > 0, clipLo: fin[0] < lo, clipHi: fin[fin.length - 1] > hi };
  }, [values, bins, markers]);

  if (!hist) return <div ref={boxRef} style={{ height, display: 'grid', placeItems: 'center', color: 'var(--bb-muted)', fontSize: 12 }}>No values</div>;

  const x = linear(hist.lo, hist.hi, 0, innerW);
  const y = linear(0, hist.max * 1.05, bottom, TOP);
  const bw = innerW / hist.nb;
  const gap = bw > 6 ? 2 : bw > 3 ? 1 : 0;
  const yTicks = innerTicks(0, hist.max * 1.05, Math.max(2, Math.floor((bottom - TOP) / 40))).ticks.filter((v) => Number.isInteger(v));
  const xTicks = innerTicks(hist.lo, hist.hi, Math.max(2, Math.floor(innerW / 90))).ticks;

  const bar = (i) => {
    const x0 = i * bw + gap / 2, w = Math.max(bw - gap, 0.8), y0 = y(hist.counts[i]), h = bottom - y0;
    if (h <= 0) return '';
    const r = Math.min(2, w / 2, h);
    return `M${x0} ${bottom}V${y0 + r}Q${x0} ${y0} ${x0 + r} ${y0}H${x0 + w - r}Q${x0 + w} ${y0} ${x0 + w} ${y0 + r}V${bottom}Z`;
  };
  const colorOf = (i) => {
    if (!hist.straddle) return 'var(--bb-accent)';
    const mid = hist.lo + (i + 0.5) * hist.w;
    return mid < 0 ? 'var(--bb-down)' : 'var(--bb-up)';
  };

  // Stagger marker labels onto two rows when they collide.
  const placed = [];
  const marks = markers.filter((m) => Number.isFinite(m.value)).map((m) => {
    const px = x(m.value);
    const wpx = (m.label.length + format(m.value).length + 1) * 6 + 8;
    let row = 0;
    while (placed.some((p) => p.row === row && Math.abs(p.px - px) < (p.w + wpx) / 2) && row < markerRows - 1) row++;
    placed.push({ px, w: wpx, row });
    return { ...m, px, row, wpx };
  });

  return (
    <div ref={boxRef} style={{ position: 'relative', width: '100%', height, userSelect: 'none' }}>
      {W > 0 && (
        <svg width={W} height={H} style={{ display: 'block' }} role="img" aria-label={`Histogram of ${hist.total} values from ${format(hist.lo)} to ${format(hist.hi)}`}>
          {yTicks.map((v) => <line key={v} x1={0} x2={innerW} y1={Math.round(y(v)) + 0.5} y2={Math.round(y(v)) + 0.5} style={gridLine} />)}
          {hist.counts.map((c, i) => (
            <path key={i} d={bar(i)} style={{ fill: colorOf(i), opacity: hover === i ? 1 : 0.78 }} />
          ))}
          {hist.straddle && <line x1={Math.round(x(0)) + 0.5} x2={Math.round(x(0)) + 0.5} y1={TOP} y2={bottom} style={{ stroke: 'var(--bb-muted)', strokeWidth: 1 }} />}
          {marks.map((m, j) => (
            <g key={j} style={{ pointerEvents: 'none' }}>
              <line x1={Math.round(m.px) + 0.5} x2={Math.round(m.px) + 0.5} y1={8 + m.row * 14 + 4} y2={bottom} style={{ stroke: 'var(--bb-text)', strokeDasharray: '3 3', strokeWidth: 1 }} />
              <text x={clamp(m.px + 4, 0, innerW - m.wpx)} y={8 + m.row * 14 + 3} dy="0.35em" style={{ ...axisText, fill: 'var(--bb-text)' }}>
                {m.label} <tspan style={{ fill: 'var(--bb-muted)' }}>{format(m.value)}</tspan>
              </text>
            </g>
          ))}
          <line x1={0} x2={innerW} y1={bottom + 0.5} y2={bottom + 0.5} style={{ ...gridLine, stroke: 'var(--bb-border)' }} />
          {yTicks.map((v) => <text key={`t${v}`} x={innerW + 6} y={y(v)} dy="0.35em" style={axisText}>{num(v, 0)}</text>)}
          {xTicks.map((v) => <text key={`x${v}`} x={clamp(x(v), 16, innerW - 16)} y={H - 6} textAnchor="middle" style={axisText}>{format(v)}</text>)}
          {/* hit targets: full-height columns */}
          {hist.counts.map((c, i) => (
            <rect
              key={`h${i}`} x={i * bw} y={TOP} width={bw} height={bottom - TOP} style={{ fill: 'transparent' }}
              onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover((h) => (h === i ? null : h))}
            />
          ))}
        </svg>
      )}
      {W > 0 && hover != null && (
        <div style={{
          position: 'absolute', pointerEvents: 'none', left: clamp((hover + 0.5) * bw, 80, W - 80), top: Math.max(y(hist.counts[hover]) - 8, 0),
          transform: 'translate(-50%, -100%)', background: 'var(--bb-panel-2)', border: '1px solid var(--bb-border)', borderRadius: 4,
          padding: '4px 8px', fontSize: 11, fontVariantNumeric: 'tabular-nums', color: 'var(--bb-muted)', whiteSpace: 'nowrap',
          boxShadow: '0 4px 12px rgba(0,0,0,0.35)',
        }}>
          <div style={{ color: 'var(--bb-text)', fontWeight: 600, fontSize: 12 }}>{num(hist.counts[hover], 0)} <span style={{ fontWeight: 400, color: 'var(--bb-muted)' }}>({pct(hist.counts[hover] / hist.total, 1)})</span></div>
          <div>{hover === 0 && hist.clipLo ? 'min' : format(hist.lo + hover * hist.w)} to {hover === hist.nb - 1 && hist.clipHi ? 'max' : format(hist.lo + (hover + 1) * hist.w)}</div>
        </div>
      )}
    </div>
  );
}
