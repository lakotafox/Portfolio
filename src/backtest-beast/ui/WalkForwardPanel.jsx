// Walk-forward tab: rolling (or anchored) train/test windows. Each window picks the best grid point on its training
// bars and trades it on the following test bars; the test segments are stitched into one out-of-sample equity curve.
import { useMemo } from 'react';
import { Play, Square } from 'lucide-react';
import EquityChart from './EquityChart.jsx';
import { NumberField, Select, Switch, buttonClass, primaryButtonClass } from './controls.jsx';
import { DataTable, NeedsRun, Notice, Panel, ProgressLine, StatStrip } from './panels.jsx';
import { OBJECTIVES, objectiveLabel, rangeValues } from './app-util.js';
import { gridOf } from './OptimizePanel.jsx';
import { date, num, pct } from './format.js';

const signTone = (x) => (x > 0 ? 'up' : x < 0 ? 'down' : null);

/** Default window sizes from the number of bars in the traded range: ~5 test windows after a 40% first training window. */
export function defaultWfForm(nBars) {
  const n = Math.max(nBars || 0, 100);
  const train = Math.max(50, Math.round(n * 0.4));
  const test = Math.max(20, Math.round((n - train) / 6));
  return { trainBars: train, testBars: test, anchored: false, objective: 'sharpe', minTrades: 3 };
}

/**
 * @param {{ form:object, setForm:(f:object)=>void, optForm:object, nparams:object[], wf:object|null, stale?:boolean,
 *   bars:object|null, running:boolean, busy:boolean, progress:number|null, onRun:()=>void, onCancel:()=>void, onGoOptimize:()=>void }} props
 */
export default function WalkForwardPanel({ form, setForm, optForm, nparams, wf, stale, bars, running, busy, progress, onRun, onCancel, onGoOptimize }) {
  const set = (patch) => setForm({ ...form, ...patch });
  const grid = gridOf(optForm);
  const gridKeys = Object.keys(grid);
  const combos = gridKeys.reduce((n, k) => n * rangeValues(grid[k], 100000).length, 1);
  const res = wf?.res || null;

  const times = useMemo(() => (res && bars ? bars.t.subarray(res.startIndex, res.endIndex + 1) : null), [res, bars]);
  const m = res?.metrics;
  const bm = res?.benchmark?.metrics;
  const labelOf = (k) => nparams.find((p) => p.key === k)?.label || k;

  if (!nparams.length) {
    return <div className="p-3"><NeedsRun>This strategy has no numeric parameters, so there is nothing to re-fit per window.</NeedsRun></div>;
  }

  return (
    <div className="flex flex-col gap-3 p-3">
      <Panel
        title="Walk-forward"
        sub={`${num(combos, 0)} combinations per window`}
        actions={running ? (
          <button type="button" className={buttonClass} onClick={onCancel}><Square aria-hidden="true" className="h-3 w-3" />Stop</button>
        ) : (
          <button type="button" className={primaryButtonClass} onClick={onRun} disabled={busy || !gridKeys.length}>
            <Play aria-hidden="true" className="h-3 w-3 fill-current" />Run walk-forward
          </button>
        )}
      >
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              Train bars
              <span className="w-[160px]"><NumberField value={form.trainBars} onChange={(v) => v >= 2 && set({ trainBars: Math.round(v) })} min={2} step={10} ariaLabel="Train bars" /></span>
            </label>
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              Test bars
              <span className="w-[160px]"><NumberField value={form.testBars} onChange={(v) => v >= 1 && set({ testBars: Math.round(v) })} min={1} step={10} ariaLabel="Test bars" /></span>
            </label>
            <div className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              <span>Anchored <span className="text-bb-faint">(training always starts at the first bar)</span></span>
              <Switch checked={!!form.anchored} onChange={(anchored) => set({ anchored })} label="Anchored windows" />
            </div>
          </div>
          <div className="space-y-2">
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              Objective
              <span className="w-[160px]"><Select ariaLabel="Objective" value={form.objective} onChange={(objective) => set({ objective })} options={OBJECTIVES} /></span>
            </label>
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              Min trades in training
              <span className="w-[160px]"><NumberField value={form.minTrades} onChange={(v) => set({ minTrades: Math.max(0, v ?? 0) })} min={0} step={1} ariaLabel="Minimum trades" /></span>
            </label>
            <p className="text-[11px] leading-snug text-bb-faint">
              Grid from the Optimize tab:{' '}
              {gridKeys.map((k, i) => (
                <span key={k} className="font-bb-mono text-bb-text-2">{i ? ' × ' : ''}{labelOf(k)} {grid[k].from}..{grid[k].to} step {grid[k].step}</span>
              ))}
              .{' '}
              <button type="button" onClick={onGoOptimize} className="cursor-pointer text-bb-accent hover:underline">Change</button>
            </p>
          </div>
        </div>
        {running && <div className="mt-3"><ProgressLine label="Walking forward" progress={progress} /></div>}
      </Panel>

      {stale && res && <Notice kind="info">These results are from an earlier market or strategy. Run walk-forward again to refresh them.</Notice>}
      {res?.warnings?.length > 0 && <Notice kind="warn">{res.warnings.slice(0, 4).join('\n')}{res.warnings.length > 4 ? `\n…and ${res.warnings.length - 4} more` : ''}</Notice>}

      {res && (
        <>
          <StatStrip items={[
            { label: 'OOS net return', value: pct(m.totalReturn, 1, true), tone: signTone(m.totalReturn), sub: bm ? `B&H ${pct(bm.totalReturn, 1, true)}` : '' },
            { label: 'OOS CAGR', value: pct(m.cagr, 2), tone: signTone(m.cagr), sub: bm ? `B&H ${pct(bm.cagr, 2)}` : '' },
            { label: 'OOS Sharpe', value: num(m.sharpe, 2), sub: bm ? `B&H ${num(bm.sharpe, 2)}` : '' },
            { label: 'OOS max DD', value: pct(m.maxDrawdown, 1), sub: bm ? `B&H ${pct(bm.maxDrawdown, 1)}` : '' },
            { label: 'Trades', value: num(m.trades, 0), sub: `${res.windows.length} windows` },
            { label: 'Efficiency', value: res.efficiency == null ? '—' : pct(res.efficiency, 0), tone: res.efficiency == null ? null : res.efficiency >= 0.5 ? 'up' : 'down', sub: 'OOS / IS annual return' },
          ]} />

          <Panel title="Stitched out-of-sample equity" sub={`${date(bars?.t[res.startIndex])} to ${date(bars?.t[res.endIndex])} vs buy & hold`} flush bodyClassName="p-1">
            <EquityChart times={times} equity={res.equity} benchmark={res.benchmark?.equity} drawdown={res.drawdown} height={320} />
          </Panel>

          <Panel title="Windows" sub={`${form.anchored ? 'anchored' : 'rolling'} · picked by ${objectiveLabel(wf.form?.objective || form.objective).toLowerCase()}`} flush>
            <DataTable
              rows={res.windows}
              maxHeight={360}
              columns={[
                { key: 'i', label: '#', render: (_w, i) => i + 1 },
                { key: 'train', label: 'Train', render: (w) => `${date(w.trainFrom)} to ${date(w.trainTo)}` },
                { key: 'test', label: 'Test', render: (w) => `${date(w.testFrom)} to ${date(w.testTo)}` },
                { key: 'params', label: 'Params picked', render: (w) => (w.params ? <span className="font-bb-mono text-bb-text">{Object.entries(w.params).map(([k, v]) => `${k} ${v}`).join(' · ')}</span> : <span className="text-bb-faint">cash</span>) },
                { key: 'is', label: 'IS CAGR', align: 'right', render: (w) => pct(w.isMetrics?.cagr, 1) },
                { key: 'ret', label: 'OOS return', align: 'right', render: (w) => <span className={w.oosMetrics.totalReturn > 0 ? 'text-bb-up' : w.oosMetrics.totalReturn < 0 ? 'text-bb-down' : ''}>{pct(w.oosMetrics.totalReturn, 1, true)}</span> },
                { key: 'sh', label: 'OOS Sharpe', align: 'right', render: (w) => num(w.oosMetrics.sharpe, 2) },
                { key: 'dd', label: 'OOS max DD', align: 'right', render: (w) => pct(w.oosMetrics.maxDrawdown, 1) },
                { key: 'tr', label: 'Trades', align: 'right', render: (w) => num(w.oosMetrics.trades, 0) },
              ]}
            />
          </Panel>
        </>
      )}
    </div>
  );
}
