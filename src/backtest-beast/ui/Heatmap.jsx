// Heatmap: optimizer grid (param x by param y). Reworked from PUDDL3 analytics-11 (grid of cells, outlined selection).
// Colour: diverging around 0 (red / neutral / green) when values have both signs or are all negative,
// sequential accent ramp when every value is >= 0. NaN/null cells are left empty. Each cell is a button: hover or
// focus shows the value, click calls onPick(xValue, yValue). values[yIndex][xIndex].
import { useMemo, useState } from 'react';
import { num } from './format.js';
import { clamp, divergingFill, sequentialFill, useMeasure } from './chart-utils.js';

const LABEL_W = 56;
/** Axis label: numbers formatted, strings (e.g. tickers) as they are. */
const lab = (v) => (typeof v === 'string' ? v : num(v, Number.isInteger(v) ? 0 : 2));

/**
 * @param {{ xLabel?:string, yLabel?:string, xs:number[], ys?:number[], values:(number|null)[][],
 *   format?:(v:number)=>string, selected?:{x:number,y:number}|null, onPick?:(x:number, y:number)=>void, maxHeight?:number,
 *   diverging?:boolean }} props
 *   xs / ys may also be strings (shown as they are). diverging: always colour around 0 (e.g. correlations).
 */
export default function Heatmap({ xLabel = '', yLabel = '', xs = [], ys = [], values = [], format = (v) => num(v, 2), selected = null, onPick, maxHeight = 440, diverging = false }) {
  const [boxRef, size] = useMeasure();
  const [hover, setHover] = useState(null); // { xi, yi }
  const rows = ys.length ? ys : [null];
  const nx = xs.length, ny = rows.length;

  const stats = useMemo(() => {
    let lo = Infinity, hi = -Infinity;
    for (const r of values) for (const v of r || []) if (v != null && Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (!Number.isFinite(lo)) return { lo: 0, hi: 0, mode: 'none' };
    return { lo, hi, mode: lo >= 0 && !diverging ? 'seq' : 'div', maxAbs: Math.max(Math.abs(lo), Math.abs(hi)) };
  }, [values, diverging]);
  const fill = (v) => {
    if (v == null || !Number.isFinite(v)) return 'transparent';
    if (stats.mode === 'seq') return sequentialFill(stats.hi > stats.lo ? (v - stats.lo) / (stats.hi - stats.lo) : 1);
    return divergingFill(v, stats.maxAbs);
  };

  const W = size.width;
  const gridW = Math.max(W - LABEL_W, 1);
  const cellW = nx ? gridW / nx : 0;
  const cellH = clamp(Math.min(cellW * 0.62, (maxHeight - 40) / ny), 6, 30);
  const showText = cellW >= 42 && cellH >= 16 && nx * ny <= 600;
  const xEvery = Math.max(1, Math.ceil(44 / Math.max(cellW, 1)));
  const yEvery = Math.max(1, Math.ceil(14 / Math.max(cellH, 1)));
  const isSel = (xi, yi) => selected != null && selected.x === xs[xi] && (ys.length ? selected.y === ys[yi] : true);

  const hv = hover ? values[hover.yi]?.[hover.xi] : null;

  return (
    <div ref={boxRef} style={{ position: 'relative', width: '100%', fontSize: 11, fontVariantNumeric: 'tabular-nums', color: 'var(--bb-muted)' }}>
      {W > 0 && nx > 0 && (
        <>
          <div style={{ display: 'flex' }}>
            {/* y axis */}
            <div style={{ width: LABEL_W, position: 'relative', flex: 'none' }}>
              {ys.length > 0 && rows.map((y, yi) => (yi % yEvery === 0 ? (
                <div key={yi} style={{ position: 'absolute', right: 6, top: yi * cellH, height: cellH, lineHeight: `${cellH}px`, whiteSpace: 'nowrap' }}>{lab(y)}</div>
              ) : null))}
            </div>
            {/* cells */}
            <div
              role="grid"
              aria-label={`${yLabel || 'value'} by ${xLabel}`}
              style={{ display: 'grid', gridTemplateColumns: `repeat(${nx}, 1fr)`, gridAutoRows: `${cellH}px`, width: gridW, gap: cellW >= 8 && cellH >= 8 ? 1 : 0, background: 'var(--bb-panel)' }}
              onPointerLeave={() => setHover(null)}
            >
              {rows.map((y, yi) => xs.map((x, xi) => {
                const v = values[yi]?.[xi];
                const sel = isSel(xi, yi);
                const on = hover && hover.xi === xi && hover.yi === yi;
                return (
                  <button
                    key={`${yi}-${xi}`}
                    type="button"
                    aria-label={`${xLabel} ${x}${ys.length ? `, ${yLabel} ${y}` : ''}: ${v == null || !Number.isFinite(v) ? 'no result' : format(v)}`}
                    aria-pressed={sel}
                    onPointerEnter={() => setHover({ xi, yi })}
                    onFocus={() => setHover({ xi, yi })}
                    onBlur={() => setHover(null)}
                    onClick={() => onPick?.(x, ys.length ? y : null)}
                    style={{
                      all: 'unset', boxSizing: 'border-box', cursor: onPick ? 'pointer' : 'default', position: 'relative',
                      background: fill(v), borderRadius: cellW >= 10 ? 2 : 0,
                      outline: sel ? '2px solid var(--bb-text)' : on ? '1px solid var(--bb-muted)' : 'none',
                      outlineOffset: sel ? -2 : -1, zIndex: sel ? 2 : on ? 1 : 0,
                      color: 'var(--bb-text)', fontSize: 10.5, textAlign: 'center', lineHeight: `${cellH}px`, overflow: 'hidden', whiteSpace: 'nowrap',
                    }}
                  >
                    {showText && v != null && Number.isFinite(v) ? format(v) : ''}
                  </button>
                );
              }))}
            </div>
          </div>
          {/* x axis */}
          <div style={{ marginLeft: LABEL_W, position: 'relative', height: 16 }}>
            {xs.map((x, xi) => (xi % xEvery === 0 ? (
              <div key={xi} style={{ position: 'absolute', left: (xi + 0.5) * cellW, transform: 'translateX(-50%)', top: 2, whiteSpace: 'nowrap' }}>{lab(x)}</div>
            ) : null))}
          </div>
          {/* axis titles + legend */}
          <div style={{ marginLeft: LABEL_W, display: 'flex', alignItems: 'center', gap: 12, marginTop: 4, flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--bb-text)' }}>{xLabel}{ys.length ? <span style={{ color: 'var(--bb-muted)' }}> (x) · </span> : null}{ys.length ? yLabel : ''}{ys.length ? <span style={{ color: 'var(--bb-muted)' }}> (y)</span> : null}</span>
            {stats.mode !== 'none' && (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
                <span>{format(stats.lo)}</span>
                <span style={{
                  width: 120, height: 8, borderRadius: 2, display: 'inline-block',
                  background: stats.mode === 'seq'
                    ? `linear-gradient(90deg, ${sequentialFill(0)}, ${sequentialFill(0.5)}, ${sequentialFill(1)})`
                    : (() => {
                      const a = stats.lo / stats.maxAbs, b = stats.hi / stats.maxAbs; // -1..1 range actually present
                      const stops = [a, (a + 0) / 2, 0, b / 2, b].filter((s, i, arr) => s >= a && s <= b && arr.indexOf(s) === i);
                      return `linear-gradient(90deg, ${stops.map((s) => `${divergingFill(s * stats.maxAbs, stats.maxAbs)} ${b > a ? ((s - a) / (b - a)) * 100 : 0}%`).join(', ')})`;
                    })(),
                }} />
                <span>{format(stats.hi)}</span>
              </span>
            )}
          </div>
          {/* hover readout */}
          {hover && (
            <div style={{
              position: 'absolute', pointerEvents: 'none', zIndex: 5,
              left: clamp(LABEL_W + (hover.xi + 0.5) * cellW, 70, W - 70), top: hover.yi * cellH - 6, transform: 'translate(-50%, -100%)',
              background: 'var(--bb-panel-2)', border: '1px solid var(--bb-border)', borderRadius: 4, padding: '4px 8px', whiteSpace: 'nowrap',
              boxShadow: '0 4px 12px rgba(0,0,0,0.35)',
            }}>
              <div style={{ color: 'var(--bb-text)', fontWeight: 600, fontSize: 12 }}>{hv == null || !Number.isFinite(hv) ? 'No result' : format(hv)}</div>
              <div>{xLabel} {lab(xs[hover.xi])}{ys.length ? ` · ${yLabel} ${lab(ys[hover.yi])}` : ''}</div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
