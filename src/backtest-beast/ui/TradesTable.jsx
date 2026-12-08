import { useMemo, useRef, useState, useEffect, useCallback } from 'react';
import { ArrowUp, ArrowDown, Download } from 'lucide-react';
import { columnsFor, EXIT_REASONS, filterTrades, sortTrades, summarize, tradesToCsv, windowRange } from './trades-logic.js';
import { num, pct, money, price, dateTime, tone } from './format.js';

const ROW_H = 26;
const HEAD_H = 28;
const WIDTH = {
  id: 48, side: 52, symbol: 84, entryTime: 124, entryPrice: 92, entryOrder: 60, exitTime: 124, exitPrice: 92, units: 84, pnl: 92, pnlPct: 76,
  costs: 76, barsHeld: 56, mae: 68, mfe: 68, exitReason: 92,
};
const RIGHT = new Set(['id', 'entryPrice', 'exitPrice', 'units', 'pnl', 'pnlPct', 'costs', 'barsHeld', 'mae', 'mfe']);
const toneCls = { up: 'text-[var(--bb-up)]', down: 'text-[var(--bb-down)]', neutral: 'text-[var(--bb-muted)]' };

const sel = 'h-6 rounded border border-[var(--bb-border)] bg-[var(--bb-panel-2)] px-1.5 text-[11px] text-[var(--bb-text)] outline-none focus-visible:border-[var(--bb-accent)]';

function Cell({ t, k, currency }) {
  switch (k) {
    case 'id': return t.id;
    case 'side': return <span className={t.side === 1 ? 'text-[var(--bb-up)]' : 'text-[var(--bb-down)]'}>{t.side === 1 ? 'Long' : 'Short'}</span>;
    case 'entryTime': return dateTime(t.entryTime);
    case 'exitTime': return dateTime(t.exitTime);
    case 'entryPrice': return price(t.entryPrice);
    case 'exitPrice': return price(t.exitPrice);
    case 'units': return Math.abs(t.units) >= 100 ? num(t.units, 0) : num(t.units, 4).replace(/0+$/, '').replace(/\.$/, '');
    case 'pnl': return <span className={toneCls[tone(t.pnl)]}>{money(t.pnl, currency)}</span>;
    case 'pnlPct': return <span className={toneCls[tone(t.pnlPct)]}>{pct(t.pnlPct, 2, true)}</span>;
    case 'costs': return num(t.costs, 2);
    case 'barsHeld': return num(t.barsHeld, 0);
    case 'mae': return pct(t.mae, 2);
    case 'mfe': return pct(t.mfe, 2);
    case 'exitReason': return <span className="text-[var(--bb-muted)]">{t.exitReason}</span>;
    case 'symbol': return <span className="font-bb-mono text-[var(--bb-text)]">{t.symbol ?? ''}</span>;
    case 'entryOrder': return <span className={t.entryOrder && t.entryOrder !== 'market' ? 'text-[var(--bb-text)]' : 'text-[var(--bb-muted)]'}>{t.entryOrder ?? ''}</span>;
    default: return null;
  }
}

/** @param {{ trades: object[], bars?: object, currency?: string, onSelectTrade?: (t:object)=>void }} props */
export default function TradesTable({ trades = [], bars, currency = 'USD', onSelectTrade }) {
  const [filters, setFilters] = useState({ side: 'all', reason: 'all', outcome: 'all' });
  const [sort, setSort] = useState({ key: 'id', dir: 'asc' });
  const [selectedId, setSelectedId] = useState(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(400);
  const scroller = useRef(null);

  const COLUMNS = useMemo(() => columnsFor(trades), [trades]);
  const COLS = COLUMNS.map((c) => `${WIDTH[c.key] || 80}px`).join(' ');
  const TOTAL_W = COLUMNS.reduce((a, c) => a + (WIDTH[c.key] || 80), 0);
  const rows = useMemo(() => sortTrades(filterTrades(trades, filters), sort.key, sort.dir), [trades, filters, sort]);
  const sum = useMemo(() => summarize(rows), [rows]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    setViewH(el.clientHeight);
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onScroll = useCallback((e) => setScrollTop(e.currentTarget.scrollTop), []);
  const bodyH = Math.max(0, viewH - HEAD_H);
  const [first, last] = windowRange(scrollTop, bodyH, ROW_H, rows.length);

  const toggleSort = (key) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'id' || key.endsWith('Time') || key === 'exitReason' || key === 'side' ? 'asc' : 'desc' }));
    if (scroller.current) scroller.current.scrollTop = 0;
  };
  const setFilter = (patch) => {
    setFilters((f) => ({ ...f, ...patch }));
    if (scroller.current) scroller.current.scrollTop = 0;
  };

  const exportCsv = () => {
    const blob = new Blob([tradesToCsv(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `trades${bars?.symbol ? '-' + bars.symbol : ''}${rows.length !== trades.length ? '-filtered' : ''}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const visible = [];
  for (let i = first; i < last; i++) {
    const t = rows[i];
    const on = t.id === selectedId;
    visible.push(
      <div
        key={t.id}
        role="row"
        onClick={() => { setSelectedId(t.id); onSelectTrade?.(t); }}
        className={'absolute left-0 grid cursor-pointer items-center border-b border-[var(--bb-grid)] text-[11px] tabular-nums hover:bg-[var(--bb-panel-2)] ' + (on ? 'bg-[var(--bb-panel-2)] shadow-[inset_2px_0_0_var(--bb-accent)]' : '')}
        style={{ top: i * ROW_H, height: ROW_H, width: TOTAL_W, gridTemplateColumns: COLS }}
      >
        {COLUMNS.map((c) => (
          <div key={c.key} role="cell" className={'truncate px-2 ' + (RIGHT.has(c.key) ? 'text-right' : 'text-left')} style={{ fontVariantNumeric: 'tabular-nums' }}>
            <Cell t={t} k={c.key} currency={currency} />
          </div>
        ))}
      </div>,
    );
  }

  return (
    <div className="flex h-full min-h-[240px] flex-col overflow-hidden rounded border border-[var(--bb-border)] bg-[var(--bb-panel)] text-[var(--bb-text)]">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--bb-border)] px-2 py-1.5">
        <select aria-label="Side" className={sel} value={filters.side} onChange={(e) => setFilter({ side: e.target.value })}>
          <option value="all">All sides</option><option value="long">Long</option><option value="short">Short</option>
        </select>
        <select aria-label="Exit reason" className={sel} value={filters.reason} onChange={(e) => setFilter({ reason: e.target.value })}>
          <option value="all">All exits</option>
          {EXIT_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        <select aria-label="Outcome" className={sel} value={filters.outcome} onChange={(e) => setFilter({ outcome: e.target.value })}>
          <option value="all">Winners and losers</option><option value="win">Winners</option><option value="loss">Losers</option>
        </select>
        <div className="ml-1 text-[11px] tabular-nums text-[var(--bb-muted)]">
          <span className="text-[var(--bb-text)]">{num(sum.count, 0)}</span>{rows.length !== trades.length && ` of ${num(trades.length, 0)}`} trades
          {' · '}win rate <span className="text-[var(--bb-text)]">{pct(sum.winRate, 1)}</span>
          {' · '}net <span className={toneCls[tone(sum.pnl)]}>{money(sum.pnl, currency)}</span>
          {' · '}avg <span className={toneCls[tone(sum.avgPnl)]}>{money(sum.avgPnl, currency)}</span>
          {' · '}PF <span className="text-[var(--bb-text)]">{num(sum.profitFactor, 2)}</span>
          {' · '}costs {money(sum.costs, currency)}
        </div>
        <button type="button" onClick={exportCsv} disabled={!rows.length} className="ml-auto inline-flex h-6 items-center gap-1 rounded border border-[var(--bb-border)] bg-[var(--bb-panel-2)] px-2 text-[11px] hover:border-[var(--bb-accent)] disabled:opacity-40">
          <Download size={12} /> CSV
        </button>
      </div>

      <div ref={scroller} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-auto" role="table" aria-rowcount={rows.length}>
        <div style={{ width: TOTAL_W, minWidth: '100%' }}>
          <div role="row" className="sticky top-0 z-10 grid items-center border-b border-[var(--bb-border)] bg-[var(--bb-panel-2)] text-[10px] uppercase tracking-wide text-[var(--bb-muted)]" style={{ height: HEAD_H, width: TOTAL_W, gridTemplateColumns: COLS }}>
            {COLUMNS.map((c) => {
              const active = sort.key === c.key;
              return (
                <button key={c.key} type="button" role="columnheader" aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} onClick={() => toggleSort(c.key)}
                  className={'flex h-full items-center gap-1 px-2 hover:text-[var(--bb-text)] focus-visible:outline-1 focus-visible:outline-[var(--bb-accent)] ' + (RIGHT.has(c.key) ? 'justify-end' : 'justify-start') + (active ? ' text-[var(--bb-text)]' : '')}>
                  {c.label}
                  {active && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                </button>
              );
            })}
          </div>
          <div className="relative" style={{ height: rows.length * ROW_H, width: TOTAL_W }}>
            {visible}
          </div>
          {!rows.length && (
            <div className="px-3 py-6 text-center text-[12px] text-[var(--bb-muted)]">{trades.length ? 'No trades match the filters.' : 'No trades.'}</div>
          )}
        </div>
      </div>
    </div>
  );
}
