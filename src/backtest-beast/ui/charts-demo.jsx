// Dev-only demo for the Backtest Beast charts (entry: backtest-beast/charts-demo.html, not in the Vite build input).
// Renders every chart with synthetic data: 100k random-walk hourly bars, SMA crossover trades, equity, monthly grid,
// an optimizer heatmap, Monte Carlo fan + histogram.
import { StrictMode, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import PriceChart from './PriceChart.jsx';
import EquityChart from './EquityChart.jsx';
import MonthlyGrid from './MonthlyGrid.jsx';
import Heatmap from './Heatmap.jsx';
import FanChart from './FanChart.jsx';
import Histogram from './Histogram.jsx';
import { compact, money, num, pct } from './format.js';

// Use the shell's theme if it exists; fall back to local values otherwise (backtest.css is written by another part).
import.meta.glob('./backtest.css', { eager: true });
const FALLBACK_CSS = `
:where(:root) {
  --bb-bg: #0b0d10; --bb-panel: #12151a; --bb-panel-2: #1a1e25; --bb-border: #262b33; --bb-text: #e6e8eb;
  --bb-muted: #8a919c; --bb-accent: #4f8ff7; --bb-up: #22c55e; --bb-down: #ef4444; --bb-grid: #1c2027;
}
html, body { margin: 0; background: var(--bb-bg); color: var(--bb-text); font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
`;

// ---- synthetic data ----------------------------------------------------------------------------------------------
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }

function makeBars(n = 100_000) {
  const r = rng(7);
  const t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n), v = new Float64Array(n);
  let p = 400, regime = 0.00002;
  const t0 = Date.UTC(2015, 0, 1);
  for (let i = 0; i < n; i++) {
    if (i % 2000 === 0) regime = (r() - 0.47) * 0.0007;
    const ret = regime + gauss(r) * 0.009;
    const open = p, close = open * Math.exp(ret);
    h[i] = Math.max(open, close) * (1 + Math.abs(gauss(r)) * 0.003);
    l[i] = Math.min(open, close) * (1 - Math.abs(gauss(r)) * 0.003);
    o[i] = open; c[i] = close; t[i] = t0 + i * 3_600_000;
    v[i] = 1000 * (1 + Math.abs(gauss(r)) * 2) * (1 + Math.abs(ret) * 80);
    p = close;
  }
  return { symbol: 'SYNTH', name: 'Synthetic random walk', source: 'csv', interval: '1h', t, o, h, l, c, v, adjusted: false, assetClass: 'crypto' };
}
function sma(src, n) {
  const out = new Float64Array(src.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < src.length; i++) { s += src[i]; if (i >= n) s -= src[i - n]; if (i >= n - 1) out[i] = s / n; }
  return out;
}
function backtest(bars, fast, slow, start) {
  const { c, o, t } = bars;
  const n = c.length;
  const target = new Float64Array(n);
  for (let i = 0; i < n; i++) target[i] = Number.isFinite(slow[i]) ? (fast[i] > slow[i] ? 1 : -1) : 0;
  const len = n - start;
  const equity = new Float64Array(len), bench = new Float64Array(len);
  const trades = [];
  let cash = 10000, units = 0, pos = 0, cur = null;
  const cost = 0.0015;
  for (let i = start; i < n; i++) {
    const want = i > start ? target[i - 1] : 0;
    if (want !== pos) {
      const px = o[i];
      if (pos !== 0) { // close
        cash += units * px - Math.abs(units * px) * cost;
        const pnl = units * (px - cur.entryPrice) - cur.costs - Math.abs(units * px) * cost;
        trades.push({ ...cur, exitIndex: i, exitTime: t[i], exitPrice: px, pnl, pnlPct: pnl / Math.abs(units * cur.entryPrice), barsHeld: i - cur.entryIndex, exitReason: 'signal' });
        units = 0;
      }
      if (want !== 0) {
        const eq = cash;
        units = (want * eq * 0.98) / px;
        const fee = Math.abs(units * px) * cost;
        cash -= units * px + fee;
        cur = { id: trades.length + 1, side: want, entryIndex: i, entryTime: t[i], entryPrice: px, units: Math.abs(units), costs: fee };
      }
      pos = want;
    }
    equity[i - start] = cash + units * c[i];
    bench[i - start] = 10000 * (c[i] / o[start]);
  }
  return { equity, bench, trades };
}
function drawdownOf(eq) {
  const dd = new Float64Array(eq.length);
  let peak = -Infinity;
  for (let i = 0; i < eq.length; i++) { if (eq[i] > peak) peak = eq[i]; dd[i] = eq[i] / peak - 1; }
  return dd;
}
function monthlyOf(eq, times) {
  const rows = new Map();
  let prev = eq[0], key = null, last = eq[0];
  for (let i = 0; i < eq.length; i++) {
    const d = new Date(times[i]);
    const k = d.getUTCFullYear() * 12 + d.getUTCMonth();
    if (key !== null && k !== key) {
      const y = Math.floor(key / 12), m = key % 12;
      if (!rows.has(y)) rows.set(y, { year: y, months: Array(12).fill(null), start: prev });
      rows.get(y).months[m] = last / prev - 1;
      prev = last;
    }
    key = k; last = eq[i];
  }
  const y = Math.floor(key / 12), m = key % 12;
  if (!rows.has(y)) rows.set(y, { year: y, months: Array(12).fill(null), start: prev });
  rows.get(y).months[m] = last / prev - 1;
  return [...rows.values()].map((r) => ({ year: r.year, months: r.months, total: r.months.reduce((a, x) => (x == null ? a : a * (1 + x)), 1) - 1 }));
}
function monteCarlo(trades, runs = 400) {
  const r = rng(11);
  const rets = trades.map((t) => t.pnlPct * 0.25); // scaled down: the synthetic trades are far more volatile than real ones
  const n = rets.length;
  const paths = [];
  const finals = [], dds = [];
  for (let k = 0; k < runs; k++) {
    let e = 10000, peak = e, mdd = 0;
    const p = new Float64Array(n + 1);
    p[0] = e;
    for (let i = 0; i < n; i++) { e *= 1 + rets[Math.floor(r() * n)]; p[i + 1] = e; if (e > peak) peak = e; mdd = Math.min(mdd, e / peak - 1); }
    paths.push(p); finals.push(e); dds.push(mdd);
  }
  const every = Math.max(1, Math.ceil((n + 1) / 500));
  const steps = [];
  for (let i = 0; i <= n; i += every) steps.push(i);
  if (steps[steps.length - 1] !== n) steps.push(n);
  const q = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
  const bands = { p5: [], p25: [], p50: [], p75: [], p95: [] };
  for (const s of steps) {
    const col = paths.map((p) => p[s]);
    bands.p5.push(q(col, 0.05)); bands.p25.push(q(col, 0.25)); bands.p50.push(q(col, 0.5)); bands.p75.push(q(col, 0.75)); bands.p95.push(q(col, 0.95));
  }
  return { bands, steps, finals, dds, q };
}

// ---- demo --------------------------------------------------------------------------------------------------------
function Panel({ title, meta, children }) {
  return (
    <section style={{ background: 'var(--bb-panel)', border: '1px solid var(--bb-border)', borderRadius: 6, padding: '8px 10px 10px', minWidth: 0 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
        <span style={{ fontWeight: 600, color: 'var(--bb-text)' }}>{title}</span>
        <span style={{ color: 'var(--bb-muted)', fontVariantNumeric: 'tabular-nums' }}>{meta}</span>
      </header>
      {children}
    </section>
  );
}

function Demo() {
  const data = useMemo(() => {
    const t0 = performance.now();
    const bars = makeBars(100_000);
    const fast = sma(bars.c, 200), slow = sma(bars.c, 800);
    const start = 2000;
    const { equity, bench, trades } = backtest(bars, fast, slow, start);
    const times = bars.t.subarray(start);
    const mc = monteCarlo(trades);
    const xs = Array.from({ length: 12 }, (_, i) => 5 + i * 5);
    const ys = Array.from({ length: 9 }, (_, i) => 50 + i * 25);
    const values = ys.map((y) => xs.map((x) => (x >= y ? null : Math.sin(x / 14) * 0.9 + Math.cos(y / 80) * 0.7 - 0.25 + ((x * 7 + y) % 5) * 0.04)));
    return { bars, fast, slow, start, equity, bench, trades, times, dd: drawdownOf(equity), monthly: monthlyOf(equity, times), mc, xs, ys, values, ms: performance.now() - t0 };
  }, []);
  const [log, setLog] = useState(false);
  const [sel, setSel] = useState({ x: 20, y: 150 });
  const { bars, mc } = data;
  const actual = data.equity[data.equity.length - 1];
  const wins = data.trades.filter((t) => t.pnl > 0).length;

  return (
    <div className="dark" style={{ padding: 12, display: 'grid', gap: 10, gridTemplateColumns: 'minmax(0,3fr) minmax(0,2fr)', fontSize: 12 }}>
      <style>{FALLBACK_CSS}</style>
      <div style={{ gridColumn: '1 / -1' }}>
        <Panel title="PriceChart" meta={`${num(bars.c.length, 0)} bars · ${data.trades.length} trades · built in ${num(data.ms, 0)} ms`}>
          <PriceChart
            bars={bars}
            startIndex={data.start}
            endIndex={bars.c.length - 1}
            trades={data.trades}
            overlays={[{ name: 'SMA 200', values: data.fast, color: '#e0a030' }, { name: 'SMA 800', values: data.slow, color: '#9085e9' }]}
            height={440}
          />
        </Panel>
      </div>
      <Panel title="PriceChart zoomed (last 120 bars)" meta="entry triangles, exit diamonds">
        <PriceChart
          bars={bars}
          startIndex={bars.c.length - 120}
          endIndex={bars.c.length - 1}
          trades={data.trades}
          overlays={[{ name: 'SMA 200', values: data.fast, color: '#e0a030' }]}
          height={300}
        />
      </Panel>
      <Panel title="Heatmap" meta="Sharpe by fast x slow">
        <Heatmap xLabel="Fast" yLabel="Slow" xs={data.xs} ys={data.ys} values={data.values} format={(v) => num(v, 2)} selected={sel} onPick={(x, y) => setSel({ x, y })} />
        <div style={{ color: 'var(--bb-muted)', marginTop: 6 }}>Selected fast {sel.x}, slow {sel.y}</div>
      </Panel>
      <Panel title="EquityChart" meta={
        <label style={{ cursor: 'pointer' }}><input type="checkbox" checked={log} onChange={(e) => setLog(e.target.checked)} /> log scale · final {money(actual)} · win rate {pct(wins / data.trades.length, 1)}</label>
      }>
        <EquityChart times={data.times} equity={data.equity} benchmark={data.bench} drawdown={data.dd} logScale={log} height={360} />
      </Panel>
      <Panel title="FanChart" meta="Monte Carlo, 400 bootstrap runs">
        <FanChart bands={mc.bands} steps={mc.steps} height={360} />
      </Panel>
      <Panel title="MonthlyGrid" meta="strategy monthly returns">
        <MonthlyGrid monthly={data.monthly} />
      </Panel>
      <div style={{ display: 'grid', gap: 10 }}>
        <Panel title="Histogram" meta="final equity">
          <Histogram
            values={mc.finals}
            bins={40}
            format={(v) => (Math.abs(v) >= 100000 ? '$' + compact(v) : money(v, 'USD', 0))}
            markers={[{ value: mc.q(mc.finals, 0.05), label: 'P5' }, { value: mc.q(mc.finals, 0.5), label: 'Median' }, { value: actual, label: 'Actual' }]}
            height={200}
          />
        </Panel>
        <Panel title="Histogram" meta="per-trade return (straddles 0)">
          <Histogram values={data.trades.map((t) => t.pnlPct)} bins={30} format={(v) => pct(v, 1)} markers={[{ value: 0, label: 'Break-even' }]} height={170} />
        </Panel>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<StrictMode><Demo /></StrictMode>);
