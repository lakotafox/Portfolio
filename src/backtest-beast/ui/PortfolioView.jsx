// Portfolio results (CONTRACT.md sections 12 and 15): survivorship coverage banner, KPI tiles vs the equal-weight
// benchmark, equity vs benchmark, stacked weights with gross / net exposure, per-symbol contribution, a correlation
// heatmap of member returns over the traded range, and monthly returns.
import { useMemo } from 'react';
import KpiTiles from './KpiTiles.jsx';
import EquityChart from './EquityChart.jsx';
import WeightsChart from './WeightsChart.jsx';
import Heatmap from './Heatmap.jsx';
import MonthlyGrid from './MonthlyGrid.jsx';
import { DataTable, Notice, Panel, StatStrip } from './panels.jsx';
import { Switch } from './controls.jsx';
import { date, money, num, pct } from './format.js';
import { correlationMatrix, correlationPick, groupSeries, normalizeWeights, seriesStats } from './portfolio-util.js';

const CORR_CAP = 30;

/** Survivorship banner (section 15): shown when the result's coverage lists missing members. */
export function CoverageBanner({ coverage }) {
  const missing = coverage?.missing || [];
  if (!missing.length) return null;
  const shown = missing.slice(0, 12).join(', ');
  return (
    <Notice kind="warn">
      <b className="font-semibold text-bb-text">Survivorship bias: {num(missing.length, 0)} of {num(coverage.members, 0)} members have no prices</b>
      {` (${num(coverage.withPrices, 0)} priced). Missing: ${shown}${missing.length > 12 ? ` and ${num(missing.length - 12, 0)} more` : ''}.\n`}
      {coverage.biasNote || 'Most missing names are delisted companies, so results are biased upward: losers that left the index are not in the backtest.'}
    </Notice>
  );
}

/**
 * @param {{ res:object, panel:object, currency?:string, logScale:boolean, onLogScale:(v:boolean)=>void, name?:string }} props
 */
export default function PortfolioView({ res, panel, currency = 'USD', logScale, onLogScale, name }) {
  const symbols = res.symbols || panel?.symbols || [];
  const t = panel?.t;
  const times = useMemo(() => (t ? t.subarray(res.startIndex, res.endIndex + 1) : null), [t, res]);
  const coverage = res.coverage || panel?.coverage || null;

  const weights = useMemo(() => {
    const w = normalizeWeights(res.weights, symbols, times, t, res.startIndex);
    // BB sends the most-weighted symbols plus `others` (the rest, summed per sample), section 16
    const extra = res.weights?.others ? { values: res.weights.others, count: res.weights.othersCount ?? 0 } : null;
    return w ? { times: w.times, series: groupSeries(res.weights?.symbols || symbols, w.series, undefined, extra) } : null;
  }, [res, symbols, times, t]);

  const gross = seriesStats(res.grossExposure), net = seriesStats(res.netExposure);
  const turnover = res.metrics?.turnover ?? (Number.isFinite(res.turnover) ? res.turnover : null);

  const contribRows = useMemo(
    () => (res.contrib || []).slice().sort((a, b) => (b.pnl || 0) - (a.pnl || 0)),
    [res],
  );
  const maxAbsPnl = useMemo(() => contribRows.reduce((m, r) => Math.max(m, Math.abs(r.pnl || 0)), 0) || 1, [contribRows]);

  const corr = useMemo(() => {
    if (res.correlation?.labels) return res.correlation; // computed on BB (the browser may hold only a panel summary)
    if (!panel?.c?.length) return null;
    const pick = correlationPick(panel.symbols, res.contrib, CORR_CAP);
    return correlationMatrix(panel, { i0: res.startIndex, i1: res.endIndex, pick });
  }, [panel, res]);

  const rangeText = times?.length ? `${date(times[0])} to ${date(times[times.length - 1])}` : '';

  const contribCols = [
    { key: 'symbol', label: 'Symbol', render: (r) => <span className="font-bb-mono text-bb-text">{r.symbol}</span> },
    {
      key: 'pnl', label: 'P&L', align: 'right',
      render: (r) => (
        <span className="inline-flex items-center justify-end gap-2">
          <span className="relative inline-block h-1.5 w-16 overflow-hidden rounded-full bg-bb-panel-3" aria-hidden="true">
            <span
              className="absolute top-0 h-full rounded-full"
              style={{
                background: r.pnl >= 0 ? 'var(--bb-up)' : 'var(--bb-down)',
                width: `${(Math.abs(r.pnl || 0) / maxAbsPnl) * 50}%`,
                left: r.pnl >= 0 ? '50%' : `${50 - (Math.abs(r.pnl || 0) / maxAbsPnl) * 50}%`,
              }}
            />
          </span>
          <span className={r.pnl > 0 ? 'text-bb-up' : r.pnl < 0 ? 'text-bb-down' : ''}>{money(r.pnl, currency, 0)}</span>
        </span>
      ),
    },
    { key: 'pnlPct', label: 'Of capital', align: 'right', render: (r) => <span className={r.pnlPct > 0 ? 'text-bb-up' : r.pnlPct < 0 ? 'text-bb-down' : ''}>{pct(r.pnlPct, 1, true)}</span> },
    { key: 'trades', label: 'Trades', align: 'right', render: (r) => num(r.trades, 0) },
    { key: 'avgWeight', label: 'Avg weight', align: 'right', render: (r) => pct(r.avgWeight, 1) },
  ];

  return (
    <div className="flex flex-col gap-3 p-3">
      <CoverageBanner coverage={coverage} />
      <KpiTiles metrics={res.metrics} benchmark={res.benchmark} currency={currency} />

      <Panel
        title="Equity vs benchmark"
        sub={`${name || 'Portfolio'} · ${num(symbols.length, 0)} symbols · ${rangeText} · benchmark ${res.config?.benchmarkSymbol || 'equal weight, monthly'}`}
        actions={<label className="flex items-center gap-2 text-[11px] text-bb-muted">Log scale<Switch checked={logScale} onChange={onLogScale} label="Log scale" /></label>}
        flush
        bodyClassName="p-1"
      >
        <EquityChart times={times} equity={res.equity} benchmark={res.benchmark?.equity} drawdown={res.drawdown} logScale={logScale} height={320} benchmarkLabel={res.config?.benchmarkSymbol || 'Equal weight'} />
      </Panel>

      <Panel title="Weights and exposure" sub="share of equity per symbol at each close; gross = sum of |weights|, net = longs minus shorts" flush bodyClassName="p-1">
        <StatStrip
          className="mx-1 mb-1 mt-1"
          items={[
            { label: 'Avg gross', value: gross ? pct(gross.avg, 0) : '—', sub: gross ? `max ${pct(gross.max, 0)}` : '' },
            { label: 'Avg net', value: net ? pct(net.avg, 0) : '—', sub: net ? `now ${pct(net.last, 0)}` : '', tone: net && net.avg < 0 ? 'down' : null },
            { label: 'Turnover', value: Number.isFinite(turnover) ? `${num(turnover, 1)}x` : '—', sub: 'per year' },
            { label: 'Trades', value: num(res.tradesTotal ?? res.trades?.length ?? res.metrics?.trades, 0), sub: `${num(symbols.length, 0)} symbols` },
          ]}
        />
        {weights ? (
          <WeightsChart times={weights.times} series={weights.series} exposureTimes={times} gross={res.grossExposure} net={res.netExposure} height={260} />
        ) : (
          <p className="px-3 py-6 text-center text-[12px] text-bb-muted">This result has no weight samples.</p>
        )}
      </Panel>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Panel title="Contribution by symbol" sub="P&L of each symbol, costs included" flush>
          <DataTable columns={contribCols} rows={contribRows} rowKey={(r) => r.symbol} maxHeight={380} empty="No contribution data" />
        </Panel>
        <Panel
          title="Correlation"
          sub={corr ? `daily returns over the range${symbols.length > CORR_CAP ? ` · the ${CORR_CAP} most-weighted of ${num(symbols.length, 0)}` : ''}` : ''}
          bodyClassName="p-2"
        >
          {corr && corr.labels.length > 1 ? (
            <Heatmap xs={corr.labels} ys={corr.labels} values={corr.values} xLabel="Symbol" yLabel="Symbol" format={(v) => num(v, 2)} diverging maxHeight={360} />
          ) : (
            <p className="py-6 text-center text-[12px] text-bb-muted">Needs at least two members with overlapping prices.</p>
          )}
        </Panel>
      </div>

      <Panel title="Monthly returns" flush bodyClassName="p-1 overflow-x-auto">
        <MonthlyGrid monthly={res.monthly} />
      </Panel>
    </div>
  );
}
