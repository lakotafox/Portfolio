import { test, expect } from 'bun:test';
import { filterTrades, sortTrades, summarize, tradesToCsv, windowRange } from './trades-logic.js';

const mk = (id, side, pnl, reason = 'signal', extra = {}) => ({ id, side, entryTime: Date.UTC(2024, 0, id), entryPrice: 100, exitTime: Date.UTC(2024, 0, id + 1), exitPrice: 101, units: 1, pnl, pnlPct: pnl / 100, costs: 0.5, barsHeld: id, mae: -0.01, mfe: 0.02, exitReason: reason, ...extra });
const T = [mk(1, 1, 10), mk(2, -1, -5, 'stop'), mk(3, 1, 7, 'end'), mk(4, -1, 0, 'signal')];

test('filters', () => {
  expect(filterTrades(T, {}).length).toBe(4);
  expect(filterTrades(T, { side: 'short' }).map((t) => t.id)).toEqual([2, 4]);
  expect(filterTrades(T, { outcome: 'win' }).map((t) => t.id)).toEqual([1, 3]);
  expect(filterTrades(T, { outcome: 'loss' }).map((t) => t.id)).toEqual([2, 4]);
  expect(filterTrades(T, { reason: 'stop', side: 'short' }).map((t) => t.id)).toEqual([2]);
});

test('sorting numeric, string, NaN last, stable, no mutation', () => {
  expect(sortTrades(T, 'pnl', 'desc').map((t) => t.id)).toEqual([1, 3, 4, 2]);
  expect(sortTrades(T, 'pnl', 'asc').map((t) => t.id)).toEqual([2, 4, 3, 1]);
  expect(sortTrades(T, 'exitReason', 'asc').map((t) => t.id)).toEqual([3, 1, 4, 2]);
  const withNaN = [mk(1, 1, NaN), mk(2, 1, 3), mk(3, 1, 1)];
  expect(sortTrades(withNaN, 'pnl', 'asc').map((t) => t.id)).toEqual([3, 2, 1]);
  expect(sortTrades(withNaN, 'pnl', 'desc').map((t) => t.id)).toEqual([2, 3, 1]);
  expect(T.map((t) => t.id)).toEqual([1, 2, 3, 4]);
  expect(sortTrades([mk(1, 1, 1), mk(2, 1, 1)], 'pnl', 'desc').map((t) => t.id)).toEqual([1, 2]);
});

test('summary', () => {
  const s = summarize(T);
  expect(s.count).toBe(4); expect(s.wins).toBe(2); expect(s.pnl).toBe(12); expect(s.winRate).toBe(0.5);
  expect(s.profitFactor).toBeCloseTo(17 / 5);
  expect(summarize([]).count).toBe(0);
});

test('csv', () => {
  const csv = tradesToCsv([mk(1, 1, 10, 'signal'), mk(2, -1, -5, 'a,"b"', { pnlPct: NaN })]);
  const lines = csv.trimEnd().split('\n');
  expect(lines[0]).toBe('id,side,entry_time,entry_price,exit_time,exit_price,units,pnl,pnl_pct,costs,bars_held,mae_pct,mfe_pct,exit_reason');
  expect(lines[1]).toBe('1,long,2024-01-01 00:00:00,100,2024-01-02 00:00:00,101,1,10,10,0.5,1,-1,2,signal');
  expect(lines[2]).toBe('2,short,2024-01-02 00:00:00,100,2024-01-03 00:00:00,101,1,-5,,0.5,2,-1,2,"a,""b"""');
  expect(tradesToCsv([]).trim().split('\n').length).toBe(1);
});

test('windowRange', () => {
  expect(windowRange(0, 100, 20, 1000, 2)).toEqual([0, 7]);
  expect(windowRange(2000, 100, 20, 1000, 2)).toEqual([98, 107]);
  expect(windowRange(0, 100, 20, 3, 2)).toEqual([0, 3]);
});

test('v2 columns: symbol and entry order appear only when trades carry them', async () => {
  const { columnsFor } = await import('./trades-logic.js');
  expect(columnsFor(T).some((c) => c.key === 'entryOrder')).toBe(false);
  const v2 = [mk(1, 1, 10, 'signal', { symbol: 'SPY', entryOrder: 'limit' })];
  expect(columnsFor(v2).map((c) => c.key).slice(0, 6)).toEqual(['id', 'side', 'symbol', 'entryTime', 'entryPrice', 'entryOrder']);
  const lines = tradesToCsv(v2).trimEnd().split('\n');
  expect(lines[0]).toBe('id,side,symbol,entry_time,entry_price,entry_order,exit_time,exit_price,units,pnl,pnl_pct,costs,bars_held,mae_pct,mfe_pct,exit_reason');
  expect(lines[1]).toBe('1,long,SPY,2024-01-01 00:00:00,100,limit,2024-01-02 00:00:00,101,1,10,10,0.5,1,-1,2,signal');
});
