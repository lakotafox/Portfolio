// Optimize tab: grid-search 1-2 strategy parameters, heatmap of the objective, top 20, out-of-sample check,
// deflated Sharpe. The run itself happens in App (engine worker); this panel owns the form and the display.
import { useMemo, useState } from 'react';
import { Check, Play, Square } from 'lucide-react';
import Heatmap from './Heatmap.jsx';
import { NumberField, Select, buttonClass, cx, primaryButtonClass } from './controls.jsx';
import { DataTable, Notice, NeedsRun, Panel, ProgressLine, StatStrip } from './panels.jsx';
import { OBJECTIVES, defaultRange, objectiveFormat, objectiveLabel, rangeValues } from './app-util.js';
import { date, num, pct, tone } from './format.js';

const MAX_COMBOS = 5000;

/** Fill a (possibly empty or stale) form from the strategy's numeric params. */
export function normalizeOptForm(form, nparams) {
  const keys = nparams.map((p) => p.key);
  const f = { objective: 'sharpe', minTrades: 5, isFraction: 0.7, ranges: {}, ...(form || {}) };
  if (!keys.includes(f.p1)) f.p1 = keys[0] || '';
  if (f.p2 !== '' && (!keys.includes(f.p2) || f.p2 === f.p1)) f.p2 = keys.find((k) => k !== f.p1) || '';
  const ranges = { ...f.ranges };
  for (const p of nparams) if (!ranges[p.key]) ranges[p.key] = defaultRange(p);
  f.ranges = ranges;
  return f;
}

/** The engine grid for a form: { key: {from, to, step} }. */
export function gridOf(f) {
  const g = {};
  if (f.p1) g[f.p1] = f.ranges[f.p1];
  if (f.p2) g[f.p2] = f.ranges[f.p2];
  return g;
}

export const comboCount = (f) => Object.values(gridOf(f)).reduce((n, r) => n * rangeValues(r, 100000).length, 1);

const paramText = (p) => Object.entries(p || {}).map(([k, v]) => `${k} ${num(v, Number.isInteger(v) ? 0 : 2)}`).join(' · ');

function RangeRow({ label, range, onChange, step }) {
  const set = (k) => (v) => v != null && onChange({ ...range, [k]: v });
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_repeat(3,84px)] items-center gap-1.5">
      <span className="truncate text-[12px] text-bb-text-2">{label}</span>
      <NumberField value={range.from} onChange={set('from')} step={step} ariaLabel={`${label} from`} />
      <NumberField value={range.to} onChange={set('to')} step={step} ariaLabel={`${label} to`} />
      <NumberField value={range.step} onChange={set('step')} step={step} min={step} ariaLabel={`${label} step`} />
    </div>
  );
}

/**
 * @param {{ nparams:{key,label,def,min,max,step}[], form:object, setForm:(f:object)=>void, opt:object|null, stale?:boolean,
 *   running:boolean, busy:boolean, progress:number|null, hasRun:boolean, onRun:()=>void, onCancel:()=>void,
 *   onApply:(params:object)=>void, currentParams:object }} props
 */
export default function OptimizePanel({ nparams, form: rawForm, setForm, opt, stale, running, busy, progress, hasRun, onRun, onCancel, onApply, currentParams }) {
  const form = normalizeOptForm(rawForm, nparams);
  const set = (patch) => setForm({ ...form, ...patch });
  const combos = comboCount(form);
  const [picked, setPicked] = useState(null); // {x, y}

  const res = opt?.res || null;
  const of = opt?.form || form;
  const fmt = objectiveFormat(of.objective);

  const view = useMemo(() => {
    if (!res) return null;
    const p1 = of.p1, p2 = of.p2;
    const xs = rangeValues(of.ranges[p1], 100000);
    const ys = p2 ? rangeValues(of.ranges[p2], 100000) : [];
    const kf = (v) => Number(v).toFixed(8);
    const xi = new Map(xs.map((v, i) => [kf(v), i]));
    const yi = new Map(ys.map((v, i) => [kf(v), i]));
    const values = (p2 ? ys : [null]).map(() => new Array(xs.length).fill(null));
    for (const r of res.rows) {
      const x = xi.get(kf(r.params[p1]));
      const y = p2 ? yi.get(kf(r.params[p2])) : 0;
      if (x == null || y == null) continue;
      values[y][x] = r.metrics.trades >= of.minTrades && Number.isFinite(r.score) ? r.score : null;
    }
    const top = res.rows
      .filter((r) => r.metrics.trades >= of.minTrades && Number.isFinite(r.score))
      .sort((a, b) => b.score - a.score)
      .slice(0, 20);
    return { xs, ys, values, top, p1, p2 };
  }, [res, of]);

  const best = res?.best || null;
  const pickedRow = useMemo(() => {
    if (!res || !picked || !view) return null;
    return res.rows.find((r) => r.params[view.p1] === picked.x && (!view.p2 || r.params[view.p2] === picked.y)) || null;
  }, [res, picked, view]);
  const focusRow = pickedRow || best;
  const sel = focusRow && view ? { x: focusRow.params[view.p1], y: view.p2 ? focusRow.params[view.p2] : null } : null;
  const applied = focusRow && currentParams && Object.entries(focusRow.params).every(([k, v]) => currentParams[k] === v);

  if (!nparams.length) {
    return <div className="p-3"><NeedsRun>This strategy has no numeric parameters to optimize. Add some to <code>params</code> in the code tab.</NeedsRun></div>;
  }

  const paramOptions = nparams.map((p) => ({ value: p.key, label: p.label }));
  const m = focusRow?.metrics;
  const oos = res?.oos?.metrics;

  return (
    <div className="flex flex-col gap-3 p-3">
      <Panel
        title="Parameter sweep"
        sub={`${num(combos, 0)} combinations${combos > MAX_COMBOS ? ` (max ${num(MAX_COMBOS, 0)})` : ''}`}
        actions={running ? (
          <button type="button" className={buttonClass} onClick={onCancel}><Square aria-hidden="true" className="h-3 w-3" />Stop</button>
        ) : (
          <button type="button" className={primaryButtonClass} onClick={onRun} disabled={busy || combos < 1 || combos > MAX_COMBOS}>
            <Play aria-hidden="true" className="h-3 w-3 fill-current" />Optimize
          </button>
        )}
      >
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          <div className="space-y-2">
            <div className="grid grid-cols-[minmax(0,1fr)_repeat(3,84px)] gap-1.5 text-[10px] uppercase tracking-wide text-bb-faint">
              <span>Parameter</span><span>From</span><span>To</span><span>Step</span>
            </div>
            {[['p1', 'X axis'], ['p2', 'Y axis']].map(([slot, axis]) => {
              const key = form[slot];
              const meta = nparams.find((p) => p.key === key);
              return (
                <div key={slot} className="space-y-1.5">
                  <Select
                    ariaLabel={`${axis} parameter`}
                    value={key || ''}
                    onChange={(v) => set({ [slot]: v })}
                    options={slot === 'p2' ? [{ value: '', label: 'None (1-D sweep)' }, ...paramOptions.filter((o) => o.value !== form.p1)] : paramOptions}
                  />
                  {meta && <RangeRow label={`${axis}: ${meta.label}`} range={form.ranges[key]} step={meta.step || 1} onChange={(r) => set({ ranges: { ...form.ranges, [key]: r } })} />}
                </div>
              );
            })}
          </div>
          <div className="space-y-2">
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              Objective
              <span className="w-[160px]"><Select ariaLabel="Objective" value={form.objective} onChange={(objective) => set({ objective })} options={OBJECTIVES} /></span>
            </label>
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              Min trades
              <span className="w-[160px]"><NumberField value={form.minTrades} onChange={(v) => set({ minTrades: Math.max(0, v ?? 0) })} min={0} step={1} ariaLabel="Minimum trades" /></span>
            </label>
            <label className="flex items-center justify-between gap-3 text-[12px] text-bb-text-2">
              In-sample share
              <span className="w-[160px]"><NumberField value={form.isFraction} onChange={(v) => set({ isFraction: v == null ? 0.7 : Math.min(0.95, Math.max(0.3, v)) })} scale={100} suffix="%" min={0.3} max={0.95} step={0.05} ariaLabel="In-sample share" /></span>
            </label>
            <p className="text-[11px] leading-snug text-bb-faint">
              The sweep runs on the first {pct(form.isFraction, 0)} of the range. The best set is then run once on the remaining {pct(1 - form.isFraction, 0)} (out of sample).
            </p>
          </div>
        </div>
        {running && <div className="mt-3"><ProgressLine label="Optimizing" progress={progress} /></div>}
        {!hasRun && !res && <p className="mt-3 text-[11px] text-bb-faint">Uses the market, costs and range from the settings column.</p>}
      </Panel>

      {stale && res && <Notice kind="info">These results are from an earlier market or strategy. Run the optimizer again to refresh them.</Notice>}

      {res && view && (
        <>
          <div className="grid gap-3 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
            <Panel
              title={`${objectiveLabel(of.objective)} by parameter`}
              sub={`in sample ${date(res.isRange?.from)} to ${date(res.isRange?.to)}`}
            >
              <Heatmap
                xLabel={nparams.find((p) => p.key === view.p1)?.label || view.p1}
                yLabel={view.p2 ? nparams.find((p) => p.key === view.p2)?.label || view.p2 : ''}
                xs={view.xs}
                ys={view.ys}
                values={view.values}
                format={fmt}
                selected={sel}
                onPick={(x, y) => setPicked({ x, y })}
                maxHeight={380}
              />
              <p className="mt-2 text-[11px] text-bb-faint">Empty cells had fewer than {of.minTrades} trades. Click a cell to inspect it.</p>
            </Panel>

            <Panel
              title={pickedRow && pickedRow !== best ? 'Picked set' : 'Best set'}
              sub={focusRow ? paramText(focusRow.params) : ''}
              actions={focusRow && (
                <button type="button" className={applied ? buttonClass : primaryButtonClass} onClick={() => onApply(focusRow.params)} disabled={busy || applied}>
                  <Check aria-hidden="true" className="h-3 w-3" />{applied ? 'Applied' : 'Apply these params'}
                </button>
              )}
            >
              {focusRow ? (
                <div className="space-y-3">
                  <div>
                    <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-bb-faint">In sample</p>
                    <StatStrip items={[
                      { label: objectiveLabel(of.objective), value: fmt(focusRow.score) },
                      { label: 'CAGR', value: pct(m.cagr, 1), tone: tone(m.cagr) === 'neutral' ? null : tone(m.cagr) },
                      { label: 'Max DD', value: pct(m.maxDrawdown, 1) },
                      { label: 'Trades', value: num(m.trades, 0) },
                    ]} />
                  </div>
                  {focusRow === best && oos ? (
                    <div>
                      <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-bb-faint">
                        Out of sample · {date(res.oosRange?.from)} to {date(res.oosRange?.to)}
                      </p>
                      <StatStrip items={[
                        { label: 'Sharpe', value: num(oos.sharpe, 2), tone: oos.sharpe > 0 ? 'up' : oos.sharpe < 0 ? 'down' : null },
                        { label: 'CAGR', value: pct(oos.cagr, 1), tone: oos.cagr > 0 ? 'up' : oos.cagr < 0 ? 'down' : null },
                        { label: 'Max DD', value: pct(oos.maxDrawdown, 1) },
                        { label: 'Trades', value: num(oos.trades, 0) },
                      ]} />
                    </div>
                  ) : focusRow !== best ? (
                    <p className="text-[11px] text-bb-faint">The out-of-sample run covers the best set only.</p>
                  ) : null}
                  <StatStrip items={[
                    { label: 'Deflated Sharpe', value: pct(res.deflatedSharpe, 1), sub: 'P(true Sharpe > 0) after trials', tone: res.deflatedSharpe >= 0.95 ? 'up' : res.deflatedSharpe < 0.5 ? 'down' : null },
                    { label: 'Trials', value: num(res.trials, 0), sub: 'combinations tested' },
                  ]} />
                  {res.deflatedSharpe != null && res.deflatedSharpe < 0.95 && (
                    <p className="text-[11px] leading-snug text-bb-muted">
                      After correcting for {num(res.trials, 0)} trials, the chance the best Sharpe is truly above zero is {pct(res.deflatedSharpe, 1)}, below the usual 95% bar. Treat the edge as unproven.
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-[12px] text-bb-muted">No combination reached {of.minTrades} trades. Lower the minimum or widen the ranges.</p>
              )}
            </Panel>
          </div>

          <Panel title="Top 20" sub={`ranked by in-sample ${objectiveLabel(of.objective).toLowerCase()}`} flush>
            <DataTable
              rows={view.top}
              rowKey={(r) => JSON.stringify(r.params)}
              activeKey={focusRow ? JSON.stringify(focusRow.params) : null}
              onRowClick={(r) => setPicked({ x: r.params[view.p1], y: view.p2 ? r.params[view.p2] : null })}
              columns={[
                { key: 'rank', label: '#', render: (_r, i) => i + 1 },
                { key: 'params', label: 'Params', render: (r) => <span className="font-bb-mono text-bb-text">{paramText(r.params)}</span> },
                { key: 'score', label: objectiveLabel(of.objective), align: 'right', render: (r) => fmt(r.score) },
                { key: 'cagr', label: 'CAGR', align: 'right', render: (r) => <span className={cx(r.metrics.cagr > 0 ? 'text-bb-up' : r.metrics.cagr < 0 ? 'text-bb-down' : '')}>{pct(r.metrics.cagr, 1)}</span> },
                ...(of.objective === 'sharpe' ? [] : [{ key: 'sharpe', label: 'Sharpe', align: 'right', render: (r) => num(r.metrics.sharpe, 2) }]),
                { key: 'dd', label: 'Max DD', align: 'right', render: (r) => pct(r.metrics.maxDrawdown, 1) },
                { key: 'pf', label: 'PF', align: 'right', render: (r) => num(r.metrics.profitFactor, 2) },
                { key: 'trades', label: 'Trades', align: 'right', render: (r) => num(r.metrics.trades, 0) },
              ]}
            />
          </Panel>
        </>
      )}
    </div>
  );
}
