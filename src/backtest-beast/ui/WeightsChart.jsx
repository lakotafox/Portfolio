// WeightsChart: portfolio weights over time as a stacked area (longs stack up from 0, shorts stack down), with the
// gross and net exposure lines on the same axis (both are fractions of equity, so one y scale is honest).
// Reworked from PUDDL3 analytics-12 (stacked area, legend chips, crosshair readout); time-based x axis because
// result.weights is sampled (section 12) and the exposure lines are per bar.
import { useMemo, useState } from 'react';
import { date, pct } from './format.js';
import { axisText, clamp, gridLine, innerTicks, linear, lowerBound, thinTicks, timeTicks, useMeasure } from './chart-utils.js';

const AXIS_W = 52;
const X_AXIS_H = 20;
const TOP = 8;

/** Indexes 0..len-1 thinned to about `cols` points (always keeps the last). */
function strideIdx(len, cols) {
  const k = Math.max(1, Math.ceil(len / Math.max(cols, 1)));
  const out = [];
  for (let i = 0; i < len; i += k) out.push(i);
  if (out[out.length - 1] !== len - 1) out.push(len - 1);
  return out;
}

/**
 * @param {{ times: ArrayLike<number>, series: { name:string, color:string, values:ArrayLike<number> }[],
 *   exposureTimes?: ArrayLike<number>|null, gross?: ArrayLike<number>|null, net?: ArrayLike<number>|null, height?: number }} props
 *   series values are signed fractions of equity at `times`; gross/net are per bar at `exposureTimes`.
 */
export default function WeightsChart({ times, series = [], exposureTimes = null, gross = null, net = null, height = 300 }) {
  const [boxRef, size] = useMeasure();
  const [hover, setHover] = useState(null); // px
  const [hidden, setHidden] = useState(() => new Set());
  const W = size.width;
  const innerW = Math.max(W - AXIS_W, 1);
  const H = height;
  const bottom = H - X_AXIS_H;
  const len = times?.length ?? 0;
  const shown = series.filter((s) => !hidden.has(s.name));

  const idx = useMemo(() => (len ? strideIdx(len, Math.round(innerW / 2)) : []), [len, innerW]);
  const eIdx = useMemo(() => (exposureTimes?.length ? strideIdx(exposureTimes.length, Math.round(innerW / 1.5)) : []), [exposureTimes, innerW]);

  const t0 = len ? Math.min(times[0], exposureTimes?.[0] ?? Infinity) : 0;
  const t1 = len ? Math.max(times[len - 1], exposureTimes?.[exposureTimes.length - 1] ?? -Infinity) : 1;
  const x = linear(t0, t1 > t0 ? t1 : t0 + 1, 0, innerW);

  // stacked boundaries per shown series at the sampled points
  const stacks = useMemo(() => {
    const pos = new Float64Array(idx.length), neg = new Float64Array(idx.length);
    return shown.map((s) => {
      const y0 = new Float64Array(idx.length), y1 = new Float64Array(idx.length);
      idx.forEach((i, k) => {
        const w = s.values[i];
        const v = w === w && w != null ? w : 0;
        if (v >= 0) { y0[k] = pos[k]; pos[k] += v; y1[k] = pos[k]; } else { y0[k] = neg[k]; neg[k] += v; y1[k] = neg[k]; }
      });
      return { ...s, y0, y1 };
    });
  }, [shown, idx]); // eslint-disable-line react-hooks/exhaustive-deps

  const dom = useMemo(() => {
    let lo = 0, hi = 0;
    for (const s of stacks) for (let k = 0; k < idx.length; k++) { lo = Math.min(lo, s.y1[k], s.y0[k]); hi = Math.max(hi, s.y1[k], s.y0[k]); }
    for (const a of [gross, net]) if (a) for (const i of eIdx) { const v = a[i]; if (v === v) { lo = Math.min(lo, v); hi = Math.max(hi, v); } }
    if (hi - lo < 1e-9) hi = lo + 1;
    return { lo: lo < 0 ? lo - (hi - lo) * 0.03 : lo, hi: hi + (hi - lo) * 0.04 };
  }, [stacks, idx, gross, net, eIdx]);
  const y = linear(dom.lo, dom.hi, bottom, TOP);
  const yTicks = useMemo(() => innerTicks(dom.lo, dom.hi, Math.max(2, Math.floor((bottom - TOP) / 44))).ticks, [dom, bottom]);

  const areas = useMemo(() => {
    if (!W) return [];
    return stacks.map((s) => {
      let up = '', down = '';
      idx.forEach((i, k) => { up += `${k ? 'L' : 'M'}${x(times[i]).toFixed(1)} ${y(s.y1[k]).toFixed(1)}`; });
      for (let k = idx.length - 1; k >= 0; k--) down += `L${x(times[idx[k]]).toFixed(1)} ${y(s.y0[k]).toFixed(1)}`;
      return { name: s.name, color: s.color, d: `${up}${down}Z` };
    });
  }, [stacks, idx, W, dom]); // eslint-disable-line react-hooks/exhaustive-deps

  const linePath = (a) => {
    if (!a || !exposureTimes || !W) return '';
    let d = '', pen = false;
    for (const i of eIdx) {
      const v = a[i];
      if (v !== v || v == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${x(exposureTimes[i]).toFixed(1)} ${y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
  };

  const xTicks = useMemo(() => {
    if (!len || !W) return [];
    return thinTicks(timeTicks(times, 0, len - 1, Math.max(2, Math.floor(innerW / 90))), (i) => x(times[i]), 70);
  }, [times, len, W, innerW]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!len) return <div ref={boxRef} style={{ height, display: 'grid', placeItems: 'center', color: 'var(--bb-muted)', fontSize: 12 }}>No weights</div>;

  // hover readout: nearest sampled point
  let hk = -1, hTime = null;
  if (hover != null) {
    hTime = x.invert(clamp(hover, 0, innerW));
    const i = clamp(lowerBound(times, hTime), 0, len - 1);
    const j = i > 0 && Math.abs(times[i - 1] - hTime) < Math.abs(times[i] - hTime) ? i - 1 : i;
    hk = j;
  }
  const at = (a, tArr, t) => {
    if (!a || !tArr?.length) return null;
    const i = clamp(lowerBound(tArr, t), 0, tArr.length - 1);
    return a[i];
  };
  const hoverRows = hk >= 0
    ? shown.map((s) => ({ name: s.name, color: s.color, v: s.values[hk] })).filter((r) => r.v === r.v && Math.abs(r.v) > 1e-6).sort((a, b) => b.v - a.v).slice(0, 10)
    : [];
  const zeroY = y(0);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1 pt-1.5 text-[11px] text-bb-muted">
        {series.map((s) => {
          const off = hidden.has(s.name);
          return (
            <button
              key={s.name}
              type="button"
              aria-pressed={!off}
              onClick={() => setHidden((h) => { const n = new Set(h); if (n.has(s.name)) n.delete(s.name); else n.add(s.name); return n; })}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded px-0.5 hover:text-bb-text"
              style={{ opacity: off ? 0.45 : 1 }}
            >
              <span className="inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: s.color }} />
              <span className="font-bb-mono text-bb-text-2">{s.name}</span>
            </button>
          );
        })}
        {gross && <span className="inline-flex items-center gap-1.5"><svg width="14" height="4" aria-hidden="true"><line x1="0" x2="14" y1="2" y2="2" style={{ stroke: 'var(--bb-text)', strokeWidth: 1.5, strokeDasharray: '3 2' }} /></svg>Gross</span>}
        {net && <span className="inline-flex items-center gap-1.5"><svg width="14" height="4" aria-hidden="true"><line x1="0" x2="14" y1="2" y2="2" style={{ stroke: 'var(--bb-text)', strokeWidth: 2 }} /></svg>Net</span>}
      </div>
      <div
        ref={boxRef}
        role="img"
        aria-label={`Portfolio weights over time, ${series.length} series${gross ? ', with gross and net exposure' : ''}.`}
        onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(e.clientX - r.left); }}
        onPointerLeave={() => setHover(null)}
        style={{ position: 'relative', width: '100%', height, cursor: 'crosshair', userSelect: 'none' }}
      >
        {W > 0 && (
          <svg width={W} height={H} style={{ display: 'block', position: 'absolute', inset: 0 }} aria-hidden="true">
            {yTicks.map((v) => <line key={`g${v}`} x1={0} x2={innerW} y1={Math.round(y(v)) + 0.5} y2={Math.round(y(v)) + 0.5} style={gridLine} />)}
            {areas.map((a) => <path key={a.name} d={a.d} style={{ fill: a.color, fillOpacity: 0.82, stroke: 'var(--bb-panel)', strokeWidth: 0.75 }} />)}
            <line x1={0} x2={innerW} y1={Math.round(zeroY) + 0.5} y2={Math.round(zeroY) + 0.5} style={{ stroke: 'var(--bb-muted)', strokeWidth: 1, opacity: 0.6 }} />
            {gross && <path d={linePath(gross)} style={{ fill: 'none', stroke: 'var(--bb-text)', strokeWidth: 1.25, strokeDasharray: '4 3', opacity: 0.85 }} />}
            {net && <path d={linePath(net)} style={{ fill: 'none', stroke: 'var(--bb-text)', strokeWidth: 1.5, opacity: 0.95 }} />}
            <line x1={innerW + 0.5} x2={innerW + 0.5} y1={0} y2={bottom} style={gridLine} />
            {yTicks.map((v) => <text key={`t${v}`} x={innerW + 6} y={y(v)} dy="0.35em" style={axisText}>{pct(v, Math.abs(v) < 0.1 && v !== 0 ? 1 : 0)}</text>)}
            {xTicks.map((tk) => <text key={`x${tk.i}`} x={x(times[tk.i])} y={H - 6} textAnchor="middle" style={axisText}>{tk.label}</text>)}
            {hk >= 0 && <line x1={Math.round(x(times[hk])) + 0.5} x2={Math.round(x(times[hk])) + 0.5} y1={TOP} y2={bottom} style={{ stroke: 'var(--bb-muted)', strokeDasharray: '3 3' }} />}
          </svg>
        )}
        {hk >= 0 && W > 0 && (
          <div
            style={{
              position: 'absolute', top: 8, pointerEvents: 'none', zIndex: 3,
              ...(x(times[hk]) > innerW / 2 ? { right: W - x(times[hk]) + 12 } : { left: x(times[hk]) + 12 }),
              background: 'var(--bb-panel-2)', border: '1px solid var(--bb-border)', borderRadius: 4, padding: '6px 8px',
              fontSize: 11, fontVariantNumeric: 'tabular-nums', color: 'var(--bb-muted)', minWidth: 150, boxShadow: '0 4px 12px rgba(0,0,0,0.35)',
            }}
          >
            <div style={{ color: 'var(--bb-text)', fontWeight: 600, marginBottom: 3 }}>{date(times[hk])}</div>
            {hoverRows.map((r) => (
              <div key={r.name} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: r.color, display: 'inline-block' }} />
                <span style={{ color: 'var(--bb-text-2)' }}>{r.name}</span>
                <span style={{ marginLeft: 'auto', color: 'var(--bb-text)' }}>{pct(r.v, 1)}</span>
              </div>
            ))}
            {hoverRows.length === 0 && <div>flat</div>}
            {(gross || net) && (
              <div style={{ marginTop: 4, paddingTop: 4, borderTop: '1px solid var(--bb-border)', display: 'flex', gap: 10 }}>
                {gross && <span>Gross <b style={{ color: 'var(--bb-text)', fontWeight: 500 }}>{pct(at(gross, exposureTimes, times[hk]), 1)}</b></span>}
                {net && <span>Net <b style={{ color: 'var(--bb-text)', fontWeight: 500 }}>{pct(at(net, exposureTimes, times[hk]), 1)}</b></span>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
