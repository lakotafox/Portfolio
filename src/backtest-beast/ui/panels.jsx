// Small layout pieces shared by the tabs: a titled panel, a stat strip, a dense table, inline notices.
import { AlertTriangle, Info, X } from 'lucide-react';
import { cx } from './controls.jsx';

/** Titled bordered panel. */
export function Panel({ title, sub, actions, children, className, bodyClassName, flush = false }) {
  return (
    <section className={cx('min-w-0 rounded-[6px] border border-bb-border bg-bb-panel', className)}>
      {(title || actions) && (
        <header className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-b border-bb-border px-3 py-1.5">
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-bb-text-2">{title}</h2>
          {sub && <span className="min-w-0 truncate text-[11px] text-bb-faint">{sub}</span>}
          {actions && <div className="ml-auto flex items-center gap-1.5">{actions}</div>}
        </header>
      )}
      <div className={cx(flush ? '' : 'p-3', bodyClassName)}>{children}</div>
    </section>
  );
}

/** Row of labelled numbers. items: [{ label, value, tone?: 'up'|'down'|null, sub? }] */
export function StatStrip({ items, className }) {
  return (
    <div className={cx('grid gap-px overflow-hidden rounded-[6px] border border-bb-border bg-bb-border', className)} style={{ gridTemplateColumns: `repeat(auto-fit, minmax(120px, 1fr))` }}>
      {items.map((it) => (
        <div key={it.label} className="min-w-0 bg-bb-panel px-3 py-2">
          <p className="truncate text-[11px] font-medium text-bb-muted">{it.label}</p>
          <p className={cx('mt-0.5 truncate text-[16px] font-semibold tabular-nums leading-tight', it.tone === 'up' ? 'text-bb-up' : it.tone === 'down' ? 'text-bb-down' : 'text-bb-text')}>{it.value}</p>
          {it.sub != null && <p className="mt-0.5 truncate text-[11px] tabular-nums text-bb-faint">{it.sub || ' '}</p>}
        </div>
      ))}
    </div>
  );
}

/** Dense table. columns: [{ key, label, align?: 'right', render?(row, i) }] */
export function DataTable({ columns, rows, rowKey = (r, i) => i, onRowClick, activeKey, maxHeight, empty = 'Nothing to show' }) {
  return (
    <div className="overflow-auto" style={maxHeight ? { maxHeight } : undefined}>
      <table className="w-full border-collapse text-[11px] tabular-nums">
        <thead className="sticky top-0 z-10 bg-bb-panel-2">
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={cx('h-7 whitespace-nowrap border-b border-bb-border px-2 font-medium uppercase tracking-wide text-[10px] text-bb-muted', c.align === 'right' ? 'text-right' : 'text-left')}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr><td colSpan={columns.length} className="px-2 py-4 text-center text-bb-faint">{empty}</td></tr>
          )}
          {rows.map((r, i) => {
            const k = rowKey(r, i);
            return (
              <tr
                key={k}
                onClick={onRowClick ? () => onRowClick(r, i) : undefined}
                className={cx('border-b border-bb-grid', onRowClick && 'cursor-pointer hover:bg-bb-panel-2', activeKey === k && 'bg-bb-panel-2 shadow-[inset_2px_0_0_var(--bb-accent)]')}
              >
                {columns.map((c) => (
                  <td key={c.key} className={cx('h-6 whitespace-nowrap px-2 text-bb-text-2', c.align === 'right' ? 'text-right' : 'text-left')}>
                    {c.render ? c.render(r, i) : r[c.key]}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Inline error / warning / info line (never an alert()). */
export function Notice({ kind = 'error', children, onClose }) {
  const Icon = kind === 'info' ? Info : AlertTriangle;
  const color = kind === 'error' ? 'border-bb-down/40 bg-[var(--bb-down-soft)] text-bb-text' : kind === 'warn' ? 'border-bb-warn/40 bg-bb-warn/10 text-bb-text-2' : 'border-bb-border bg-bb-panel-2 text-bb-text-2';
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} className={cx('flex items-start gap-2 rounded-[6px] border px-3 py-2 text-[12px] leading-snug', color)}>
      <Icon aria-hidden="true" className={cx('mt-px h-3.5 w-3.5 shrink-0', kind === 'error' ? 'text-bb-down' : kind === 'warn' ? 'text-bb-warn' : 'text-bb-muted')} />
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">{children}</div>
      {onClose && (
        <button type="button" onClick={onClose} aria-label="Dismiss" className="-mr-1 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-bb-muted hover:text-bb-text">
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/** "Run the backtest first" placeholder for research tabs. */
export function NeedsRun({ children = 'Run a backtest first: the research tools use the same market, strategy and settings.', action }) {
  return (
    <div className="flex min-h-[240px] flex-col items-center justify-center gap-3 rounded-[6px] border border-dashed border-bb-border p-6 text-center text-[12px] text-bb-muted">
      <p className="max-w-[420px]">{children}</p>
      {action}
    </div>
  );
}

/** Progress line used by the research panels. */
export function ProgressLine({ label, progress }) {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : null;
  return (
    <div className="flex items-center gap-3 text-[11px] text-bb-muted">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-bb-panel-3">
        {p == null ? <div className="bb-indeterminate h-full w-2/5 bg-bb-accent" /> : <div className="h-full bg-bb-accent transition-[width] duration-200" style={{ width: `${p * 100}%` }} />}
      </div>
      <span className="shrink-0 tabular-nums">{label}{p != null ? ` ${Math.round(p * 100)}%` : ''}</span>
    </div>
  );
}
