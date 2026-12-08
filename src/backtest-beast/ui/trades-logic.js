// Pure logic for the trades table: columns, filtering, sorting, summary, CSV. No DOM.
/** @typedef {{ id:number, side:1|-1, entryTime:number, entryPrice:number, exitTime:number, exitPrice:number, units:number, pnl:number, pnlPct:number, costs:number, barsHeld:number, mae:number, mfe:number, exitReason:string }} Trade */

export const COLUMNS = [
  { key: 'id', label: '#', csv: 'id' },
  { key: 'side', label: 'Side', csv: 'side' },
  { key: 'entryTime', label: 'Entry time', csv: 'entry_time' },
  { key: 'entryPrice', label: 'Entry', csv: 'entry_price' },
  { key: 'exitTime', label: 'Exit time', csv: 'exit_time' },
  { key: 'exitPrice', label: 'Exit', csv: 'exit_price' },
  { key: 'units', label: 'Units', csv: 'units' },
  { key: 'pnl', label: 'P&L', csv: 'pnl' },
  { key: 'pnlPct', label: 'P&L %', csv: 'pnl_pct' },
  { key: 'costs', label: 'Costs', csv: 'costs' },
  { key: 'barsHeld', label: 'Bars', csv: 'bars_held' },
  { key: 'mae', label: 'MAE', csv: 'mae_pct' },
  { key: 'mfe', label: 'MFE', csv: 'mfe_pct' },
  { key: 'exitReason', label: 'Exit reason', csv: 'exit_reason' },
];
/** Optional columns, shown only when some trade carries the field (v2: portfolios add symbol, entry orders add entryOrder). */
export const SYMBOL_COLUMN = { key: 'symbol', label: 'Symbol', csv: 'symbol' };
export const ENTRY_ORDER_COLUMN = { key: 'entryOrder', label: 'Order', csv: 'entry_order' };

/** Columns for a list of trades: the base set plus symbol (after side) and entry order (after entry price) when present. */
export function columnsFor(trades) {
  const hasSym = trades.some((t) => t.symbol != null && t.symbol !== '');
  const hasOrder = trades.some((t) => t.entryOrder != null);
  if (!hasSym && !hasOrder) return COLUMNS;
  const out = [];
  for (const c of COLUMNS) {
    out.push(c);
    if (c.key === 'side' && hasSym) out.push(SYMBOL_COLUMN);
    if (c.key === 'entryPrice' && hasOrder) out.push(ENTRY_ORDER_COLUMN);
  }
  return out;
}

export const EXIT_REASONS = ['signal', 'stop', 'takeProfit', 'trailing', 'end'];

/** filters: { side: 'all'|'long'|'short', reason: 'all'|<reason>, outcome: 'all'|'win'|'loss' } */
export function filterTrades(trades, f = {}) {
  const { side = 'all', reason = 'all', outcome = 'all' } = f;
  if (side === 'all' && reason === 'all' && outcome === 'all') return trades;
  return trades.filter((t) => {
    if (side === 'long' && t.side !== 1) return false;
    if (side === 'short' && t.side !== -1) return false;
    if (reason !== 'all' && t.exitReason !== reason) return false;
    if (outcome === 'win' && !(t.pnl > 0)) return false;
    if (outcome === 'loss' && !(t.pnl <= 0)) return false;
    return true;
  });
}

/** Stable sort, returns a new array. dir: 'asc'|'desc'. NaN/undefined always last. */
export function sortTrades(trades, key, dir = 'asc') {
  const m = dir === 'desc' ? -1 : 1;
  const isStr = key === 'exitReason' || key === 'symbol' || key === 'entryOrder';
  return trades
    .map((t, i) => [t, i])
    .sort((a, b) => {
      const x = a[0][key], y = b[0][key];
      const bx = isStr ? x == null : !Number.isFinite(x), by = isStr ? y == null : !Number.isFinite(y);
      if (bx || by) return bx === by ? a[1] - b[1] : bx ? 1 : -1;
      const c = isStr ? (x < y ? -1 : x > y ? 1 : 0) : x - y;
      return c !== 0 ? c * m : a[1] - b[1];
    })
    .map((p) => p[0]);
}

export function summarize(trades) {
  let wins = 0, pnl = 0, costs = 0, gp = 0, gl = 0;
  for (const t of trades) {
    pnl += t.pnl; costs += t.costs;
    if (t.pnl > 0) { wins++; gp += t.pnl; } else gl += t.pnl;
  }
  const n = trades.length;
  return { count: n, wins, losses: n - wins, winRate: n ? wins / n : NaN, pnl, costs, avgPnl: n ? pnl / n : NaN, profitFactor: gl < 0 ? gp / -gl : gp > 0 ? Infinity : NaN };
}

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 19).replace('T', ' ') : '');
const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

/** CSV text (header + rows). Times as UTC 'YYYY-MM-DD HH:MM:SS', mae/mfe/pnl_pct as percent numbers, prices raw. */
export function tradesToCsv(trades) {
  const cols = columnsFor(trades);
  const rows = [cols.map((c) => c.csv).join(',')];
  const p100 = (x) => (Number.isFinite(x) ? +(x * 100).toFixed(4) : '');
  const cell = {
    side: (t) => (t.side === 1 ? 'long' : 'short'), entryTime: (t) => iso(t.entryTime), exitTime: (t) => iso(t.exitTime),
    pnlPct: (t) => p100(t.pnlPct), mae: (t) => p100(t.mae), mfe: (t) => p100(t.mfe),
  };
  for (const t of trades) rows.push(cols.map((c) => csvCell(cell[c.key] ? cell[c.key](t) : t[c.key])).join(','));
  return rows.join('\n') + '\n';
}

/** Visible window for fixed-height rows. */
export function windowRange(scrollTop, viewH, rowH, total, overscan = 8) {
  const first = Math.max(0, Math.floor(scrollTop / rowH) - overscan);
  const last = Math.min(total, Math.ceil((scrollTop + viewH) / rowH) + overscan);
  return [first, Math.max(first, last)];
}
