// MonthlyGrid: monthly returns table (years x months + year total). Cells are tinted green/red by magnitude on a
// diverging scale around 0 (months and the year column each have their own scale); text stays in text colours.
import { useMemo, useState } from 'react';
import { pct } from './format.js';
import { divergingFill } from './chart-utils.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Robust scale: 95th percentile of |x| so one outlier month does not wash out the rest. */
function scaleOf(values) {
  const a = values.filter((x) => x != null && Number.isFinite(x)).map(Math.abs).sort((x, y) => x - y);
  if (!a.length) return 1;
  return a[Math.min(a.length - 1, Math.floor(a.length * 0.95))] || a[a.length - 1] || 1;
}

/** @param {{ monthly: { year:number, months:(number|null)[], total:number }[] }} props  values are fractions (0.05 = +5%) */
export default function MonthlyGrid({ monthly = [] }) {
  const [hover, setHover] = useState(null); // `${year}-${m}`
  const mScale = useMemo(() => scaleOf(monthly.flatMap((r) => r.months)), [monthly]);
  const yScale = useMemo(() => scaleOf(monthly.map((r) => r.total)), [monthly]);

  if (!monthly.length) return <div style={{ padding: 16, color: 'var(--bb-muted)', fontSize: 12 }}>No monthly returns</div>;

  const cell = (v, scale, key, label) => {
    const has = v != null && Number.isFinite(v);
    const on = hover === key;
    return (
      <td
        key={key}
        title={has ? `${label}: ${pct(v, 2, true)}` : `${label}: no data`}
        onPointerEnter={() => setHover(key)}
        onPointerLeave={() => setHover((h) => (h === key ? null : h))}
        style={{
          ...td,
          background: has ? divergingFill(v, scale) : 'transparent',
          color: has ? 'var(--bb-text)' : 'var(--bb-muted)',
          outline: on ? '1px solid var(--bb-text)' : 'none',
          outlineOffset: -1,
        }}
      >
        {has ? pct(v, 1) : ''}
      </td>
    );
  };

  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'separate', borderSpacing: 2, width: '100%', minWidth: 720, fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
        <thead>
          <tr>
            <th style={{ ...th, textAlign: 'left' }}>Year</th>
            {MONTHS.map((m) => <th key={m} style={th}>{m}</th>)}
            <th style={{ ...th, paddingLeft: 10 }}>Year</th>
          </tr>
        </thead>
        <tbody>
          {monthly.map((r) => (
            <tr key={r.year}>
              <th scope="row" style={{ ...th, textAlign: 'left', color: 'var(--bb-text)', fontWeight: 500 }}>{r.year}</th>
              {MONTHS.map((m, i) => cell(r.months[i], mScale, `${r.year}-${i}`, `${m} ${r.year}`))}
              {(() => {
                const v = r.total, key = `${r.year}-y`;
                const has = v != null && Number.isFinite(v);
                return (
                  <td
                    key={key}
                    title={`${r.year}: ${pct(v, 2, true)}`}
                    onPointerEnter={() => setHover(key)}
                    onPointerLeave={() => setHover((h) => (h === key ? null : h))}
                    style={{
                      ...td, fontWeight: 600, borderLeft: '8px solid var(--bb-panel)',
                      background: has ? divergingFill(v, yScale) : 'transparent',
                      color: 'var(--bb-text)', outline: hover === key ? '1px solid var(--bb-text)' : 'none', outlineOffset: -1,
                    }}
                  >
                    {pct(v, 1)}
                  </td>
                );
              })()}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const th = { color: 'var(--bb-muted)', fontWeight: 400, textAlign: 'right', padding: '2px 6px', whiteSpace: 'nowrap' };
const td = { textAlign: 'right', padding: '4px 6px', borderRadius: 2, whiteSpace: 'nowrap', minWidth: 46 };
