// Monte Carlo tab: resample the backtest's trade returns (bootstrap or shuffle) to see the spread of equity paths,
// final equity and max drawdown the same edge could have produced.
import { useMemo, useState } from 'react';
import { Play, Square } from 'lucide-react';
import FanChart from './FanChart.jsx';
import Histogram from './Histogram.jsx';
import { NumberField, Segmented, Switch, buttonClass, primaryButtonClass } from './controls.jsx';
import { DataTable, NeedsRun, Notice, Panel, ProgressLine, StatStrip } from './panels.jsx';
import { mcSamples } from './app-util.js';
import { money, num, pct } from './format.js';

export const DEFAULT_MC_FORM = { runs: 1000, method: 'bootstrap', ruinDrawdown: 0.5 };
const Q = [['p5', '5th'], ['p25', '25th'], ['p50', 'Median'], ['p75', '75th'], ['p95', '95th']];

/**
 * @param {{ form:object, setForm:(f:object)=>void, mc:object|null, stale?:boolean, run:object|null, currency:string,
 *   running:boolean, busy:boolean, progress:number|null, onRun:()=>void, onCancel:()=>void }} props
 */
export default function MonteCarloPanel({ form, setForm, mc, stale, run, currency, running, busy, progress, onRun, onCancel }) {
  const set = (patch) => setForm({ ...form, ...patch });
  const res = mc?.res || null;
  const E0 = run?.res?.config?.initialCapital ?? 10000;
  const actualFinal = run?.res ? run.res.equity[run.res.equity.length - 1] : null;
  const actualDD = run?.res?.metrics?.maxDrawdown;

  // The engine returns percentiles; the histograms need the individual runs (same seed and method).
  const samples = useMemo(() => (res && mc?.source ? mcSamples(mc.source, { runs: mc.form.runs, method: mc.form.method }) : null), [res, mc]);
  // A strong edge compounds over many trades: the bands span decades, so default to a log axis then.
  const wide = !!res && res.finalEquity.p5 > 0 && res.finalEquity.p95 / res.finalEquity.p5 > 20;
  const [logPref, setLogPref] = useState(null);
  const useLog = (logPref ?? wide) && !!res && res.bands.p5.every((v) => v > 0);
  const finalsView = useMemo(() => {
    if (!samples) return null;
    if (!useLog) return { values: samples.finals, format: (v) => money(v, currency, 0), at: (v) => v };
    const lg = (v) => Math.log10(Math.max(v, 1e-6));
    return { values: Float64Array.from(samples.finals, lg), format: (v) => money(10 ** v, currency, 0), at: lg };
  }, [samples, useLog, currency]);

  if (!run) return <div className="p-3"><NeedsRun /></div>;
  const nTrades = run.res.tradesTotal ?? run.res.trades.length; // a cut list (BB) still runs on every trade (tradeReturns)

  return (
    <div className="flex flex-col gap-3 p-3">
      <Panel
        title="Monte Carlo"
        sub={`${num(nTrades, 0)} trades from the last backtest`}
        actions={running ? (
          <button type="button" className={buttonClass} onClick={onCancel}><Square aria-hidden="true" className="h-3 w-3" />Stop</button>
        ) : (
          <button type="button" className={primaryButtonClass} onClick={onRun} disabled={busy || nTrades < 2}>
            <Play aria-hidden="true" className="h-3 w-3 fill-current" />Simulate
          </button>
        )}
      >
        <div className="grid gap-4 lg:grid-cols-[repeat(3,minmax(0,1fr))]">
          <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
            Runs
            <span className="w-[120px]"><NumberField value={form.runs} onChange={(v) => v >= 10 && set({ runs: Math.min(20000, Math.round(v)) })} min={10} max={20000} step={500} ariaLabel="Runs" /></span>
          </label>
          <div className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
            Method
            <span className="w-[180px]">
              <Segmented ariaLabel="Method" value={form.method} onChange={(method) => set({ method })} options={[
                { value: 'bootstrap', label: 'Bootstrap', title: 'Draw trades with replacement' },
                { value: 'shuffle', label: 'Shuffle', title: 'Reorder the same trades' },
              ]} />
            </span>
          </div>
          <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
            Ruin at drawdown
            <span className="w-[120px]"><NumberField value={form.ruinDrawdown} onChange={(v) => v > 0 && set({ ruinDrawdown: Math.min(1, v) })} scale={100} suffix="%" min={0.01} max={1} step={0.05} ariaLabel="Ruin drawdown" /></span>
          </label>
        </div>
        <p className="mt-2 text-[11px] leading-snug text-bb-faint">
          {form.method === 'bootstrap'
            ? 'Bootstrap draws the trades with replacement: final equity and the path both vary.'
            : 'Shuffle keeps the same trades in a random order: final equity is fixed, only the path and drawdowns change.'}
        </p>
        {nTrades < 2 && <p className="mt-2 text-[11px] text-bb-down">Needs at least 2 trades.</p>}
        {running && <div className="mt-3"><ProgressLine label="Simulating" progress={progress} /></div>}
      </Panel>

      {stale && res && <Notice kind="info">These results are from an earlier backtest. Simulate again to refresh them.</Notice>}

      {res && (
        <>
          <StatStrip items={[
            { label: 'Median final equity', value: money(res.finalEquity.p50, currency, 0), sub: `actual ${money(actualFinal, currency, 0)}` },
            { label: '5th pct final', value: money(res.finalEquity.p5, currency, 0), tone: res.finalEquity.p5 < E0 ? 'down' : 'up', sub: pct(res.finalEquity.p5 / E0 - 1, 1, true) },
            { label: '95th pct final', value: money(res.finalEquity.p95, currency, 0), sub: pct(res.finalEquity.p95 / E0 - 1, 1, true) },
            { label: 'Median max DD', value: pct(res.maxDD.p50, 1), sub: `actual ${pct(actualDD, 1)}` },
            { label: 'Bad-tail max DD', value: pct(res.maxDD.p5, 1), tone: 'down', sub: '5th percentile' },
            { label: 'Risk of ruin', value: pct(res.probRuin, 1), tone: res.probRuin > 0.05 ? 'down' : null, sub: `DD of ${pct(mc.form.ruinDrawdown, 0)} or worse` },
          ]} />

          <Panel
            title="Equity paths"
            sub={`${num(res.runs, 0)} runs · 5-95 and 25-75 percentile bands · median line`}
            actions={<label className="flex items-center gap-2 text-[11px] text-bb-muted">Log scale<Switch checked={useLog} onChange={setLogPref} label="Log scale" /></label>}
            flush
            bodyClassName="p-1"
          >
            <FanChart bands={res.bands} steps={res.steps} height={300} logScale={useLog} />
          </Panel>

          <div className="grid gap-3 lg:grid-cols-2">
            <Panel title="Final equity" sub={useLog ? 'log bins' : ''} flush bodyClassName="p-1">
              {finalsView && (
                <Histogram
                  values={finalsView.values}
                  format={finalsView.format}
                  markers={[{ value: finalsView.at(res.finalEquity.p5), label: 'p5' }, { value: finalsView.at(res.finalEquity.p50), label: 'median' }, ...(Number.isFinite(actualFinal) ? [{ value: finalsView.at(actualFinal), label: 'actual' }] : [])]}
                  height={230}
                />
              )}
            </Panel>
            <Panel title="Max drawdown" flush bodyClassName="p-1">
              {samples && (
                <Histogram
                  values={samples.dds}
                  format={(v) => pct(v, 0)}
                  markers={[{ value: res.maxDD.p5, label: 'p5' }, { value: res.maxDD.p50, label: 'median' }, ...(Number.isFinite(actualDD) ? [{ value: actualDD, label: 'actual' }] : [])]}
                  height={230}
                />
              )}
            </Panel>
          </div>

          <Panel title="Percentiles" flush>
            <DataTable
              rows={Q}
              rowKey={(r) => r[0]}
              columns={[
                { key: 'q', label: 'Percentile', render: (r) => r[1] },
                { key: 'fe', label: 'Final equity', align: 'right', render: (r) => money(res.finalEquity[r[0]], currency, 0) },
                { key: 'ret', label: 'Return', align: 'right', render: (r) => { const x = res.finalEquity[r[0]] / E0 - 1; return <span className={x > 0 ? 'text-bb-up' : x < 0 ? 'text-bb-down' : ''}>{pct(x, 1, true)}</span>; } },
                { key: 'dd', label: 'Max drawdown', align: 'right', render: (r) => pct(res.maxDD[r[0]], 1) },
              ]}
            />
            <p className="border-t border-bb-border px-3 py-2 text-[11px] text-bb-faint">Max drawdown is measured trade to trade, so it is usually smaller than the bar-by-bar drawdown of the backtest.</p>
          </Panel>
        </>
      )}
    </div>
  );
}
