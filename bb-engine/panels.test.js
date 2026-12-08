// Panels kept on BB, panel summaries, shaped results and the trade pages (CONTRACT.md section 16).
import { describe, expect, test } from 'bun:test';
import { createPanelStore, panelBytes, panelKey, panelSummary } from './panels.js';
import { createTradeStore, shapeResult, CORR_CAP } from './results.js';
import { createPool } from './pool.js';
import { createTaskHandler } from './worker-tasks.js';
import * as ind from '../src/backtest-beast/indicators/index.js';
import { mkPanel } from '../src/backtest-beast/engine/test-helpers.js';
import { runPortfolio } from '../src/backtest-beast/engine/portfolio.js';
import { correlationMatrix, correlationPick, panelPayload, panelStaysOnBB, REMOTE_PANEL_MIN } from '../src/backtest-beast/ui/portfolio-util.js';
import { packMessage } from '../src/backtest-beast/remote/wire.js';

function panel(S, n, { member = false } = {}) {
  const symbols = [], c = [], m = [];
  for (let k = 0; k < S; k++) {
    symbols.push(`S${k}`);
    c.push(Array.from({ length: n }, (_, i) => (i < k ? NaN : 100 + Math.sin(i * 0.1 + k) * 10 + i * 0.01 * (k % 5))));
    m.push(Array.from({ length: n }, (_, i) => (i >= 2 * k ? 1 : 0)));
  }
  return mkPanel({ symbols, c, member: member ? m : null }, { coverage: member ? { members: S, withPrices: S, missing: [] } : null, align: 'union' });
}

describe('panel summary', () => {
  test('what the browser needs, no prices', () => {
    const p = panel(40, 1200, { member: true });
    const s = panelSummary(p, 'k', { samples: 100 });
    expect(s.remote).toEqual({ key: 'k', bytes: panelBytes(p) });
    expect(s.symbols).toEqual(p.symbols);
    expect(s.t).toBe(p.t);
    expect(s.coverage).toEqual(p.coverage);
    expect(s.c).toBeUndefined();
    expect(s.o).toBeUndefined();
    expect(s.counts.t.length).toBeLessThanOrEqual(101);
    expect(s.counts.t[s.counts.t.length - 1]).toBe(p.t[p.t.length - 1]);
    // bar 0: only S0 has a bar and is a member; last bar: everyone
    expect([s.counts.alive[0], s.counts.members[0], s.counts.priced[0]]).toEqual([1, 1, 1]);
    const L = s.counts.t.length - 1;
    expect([s.counts.alive[L], s.counts.members[L], s.counts.priced[L]]).toEqual([40, 40, 40]);
    expect(panelSummary(panel(3, 10), 'x').counts.members).toBe(null);
    // a summary is a few hundred KB even for a big panel: no o/h/l/c/v columns
    expect(packMessage(s).byteLength).toBeLessThan(panelBytes(p) / 10);
  });

  test('keys are stable; the stay-on-BB rule', () => {
    const u = { members: [{ source: 'yahoo', symbol: 'SPY', interval: '1d' }], align: 'union' };
    expect(panelKey(u)).toBe(panelKey({ ...u }));
    expect(panelKey(u)).not.toBe(panelKey({ ...u, align: 'intersection' }));
    expect(panelStaysOnBB({ pointInTime: 'sp500', members: [] })).toBe(true);
    expect(panelStaysOnBB({ members: new Array(REMOTE_PANEL_MIN).fill(u.members[0]) })).toBe(false);
    expect(panelStaysOnBB({ members: new Array(REMOTE_PANEL_MIN + 1).fill(u.members[0]) })).toBe(true);
    const local = { symbols: ['A'] };
    expect(panelPayload(local)).toEqual({ panel: local });
    expect(panelPayload({ remote: { key: 'k', universe: u } })).toEqual({ panelRef: { key: 'k', universe: u } });
  });
});

describe('panel store', () => {
  test('LRU of 2, concurrent loads share one promise, entries expire', async () => {
    let t = 0, loads = 0;
    const store = createPanelStore({ max: 2, maxAgeMs: 1000, now: () => t });
    const loader = (x) => () => { loads++; return new Promise((r) => setTimeout(() => r({ x }), 5)); };
    const [a1, a2] = await Promise.all([store.load('a', loader('a')), store.load('a', loader('a'))]);
    expect(a1).toBe(a2);
    expect(loads).toBe(1);
    await store.load('b', loader('b'));
    store.get('a'); // a is now the most recent
    await store.load('c', loader('c'));
    expect(store.get('b')).toBe(null);
    expect(store.get('a')).toBe(a1);
    t = 5000;
    expect(store.get('a')).toBe(null);
    await expect(store.load('z', () => { throw new Error('no data'); })).rejects.toThrow('no data');
    expect(store.get('z')).toBe(null);
  });
});

describe('shaped results and trade pages', () => {
  test('portfolio result: correlation of the most-weighted symbols computed on BB, trades cut and paged', () => {
    const p = panel(80, 600);
    const n = p.t.length;
    const w = p.symbols.map((_, k) => Float64Array.from({ length: n }, (_, i) => (p.alive[k][i] && (Math.floor(i / 3) + k) % 9 === 0 ? 0.2 : 0)));
    const res = runPortfolio(p, w, { rebalance: 'bar' });
    expect(res.trades.length).toBeGreaterThan(300);
    const { result, trades } = shapeResult('portfolio', res, { panel: p, limits: { maxTrades: 100 } });
    const pick = correlationPick(p.symbols, res.contrib, CORR_CAP);
    expect(result.correlation).toEqual(correlationMatrix(p, { i0: res.startIndex, i1: res.endIndex, pick }));
    expect(result.correlation.labels.length).toBe(CORR_CAP);
    expect(result.weights.w.length).toBeLessThanOrEqual(30);
    expect(result.trades.length).toBe(100);
    expect(trades).toBe(res.trades);
    const store = createTradeStore({ max: 2 });
    const key = store.put(trades);
    const page = store.page(key, 50, 25);
    expect(page.total).toBe(res.trades.length);
    expect(page.trades).toEqual(res.trades.slice(50, 75));
    store.put([]); store.put([]);
    expect(() => store.page(key)).toThrow(/no longer on BB/);
    // other request types pass through untouched
    const mc = { finalEquity: {} };
    expect(shapeResult('monteCarlo', mc).result).toBe(mc);
  });

  test('the pool sends a panel to a worker once, not once per job', async () => {
    const seen = [];
    const factory = () => {
      const handle = createTaskHandler(ind);
      return {
        onmessage: null, onerror: null,
        postMessage(msg) {
          msg.port.onmessage = (ev) => { seen.push(!!ev.data.panel); setTimeout(() => handle(ev.data, (m) => msg.port.postMessage(m)), 0); };
        },
        terminate() {},
      };
    };
    const pool = createPool({ size: 1, createWorker: factory, wallMs: 0 });
    const p = panel(4, 300);
    const code = `export const kind = 'portfolio';
export function strategy({ panel }) { return panel.symbols.map(() => new Float64Array(panel.t.length).fill(0.25)); }`;
    const r1 = await pool.runJob('portfolio', { panel: p, code, params: {}, config: {} });
    const r2 = await pool.runJob('portfolio', { panel: p, code, params: {}, config: {} });
    expect(seen).toEqual([true, false]);
    expect(r2.metrics.totalReturn).toBe(r1.metrics.totalReturn);
    pool.close();
  });
});
