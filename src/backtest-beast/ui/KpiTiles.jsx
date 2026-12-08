// Headline metrics strip, reworked from PUDDL3 dashboard-3's KPI tiles (label / value / delta line),
// with digit-roll on Net return. Deltas compare against buy & hold of the same bars.
import { cx } from './controls.jsx';
import DigitRoll from './DigitRoll.jsx';
import { isNum, money, num, pct } from './format.js';

const signed = (x, d, unit = '') => (isNum(x) ? (x > 0 ? '+' : x < 0 ? '−' : '') + num(Math.abs(x), d) + unit : '—');
const ratio = (x, d = 2) => (x === Infinity ? '∞' : num(x, d));

function sqnLabel(x) {
  if (!isNum(x)) return '';
  if (x < 1.6) return 'poor';
  if (x < 2) return 'below average';
  if (x < 2.5) return 'average';
  if (x < 3) return 'good';
  if (x < 5) return 'excellent';
  return x < 7 ? 'superb' : 'check for overfit';
}

/**
 * Tile specs. `delta(m, b)` returns [text, better:boolean|null] vs buy & hold; `sub(m)` a plain hint line.
 * `toneOf` colors the value itself by sign.
 */
const TILES = [
  { key: 'cagr', label: 'CAGR', value: (m) => pct(m.cagr, 2), toneOf: (m) => m.cagr, delta: (m, b) => [signed((m.cagr - b.cagr) * 100, 1, ' pp'), m.cagr - b.cagr] },
  { key: 'sharpe', label: 'Sharpe', value: (m) => num(m.sharpe, 2), delta: (m, b) => [signed(m.sharpe - b.sharpe, 2), m.sharpe - b.sharpe] },
  { key: 'sortino', label: 'Sortino', value: (m) => ratio(m.sortino), delta: (m, b) => [signed(m.sortino - b.sortino, 2), m.sortino - b.sortino] },
  {
    key: 'maxDrawdown', label: 'Max DD', value: (m) => pct(m.maxDrawdown, 1),
    delta: (m, b) => [signed((m.maxDrawdown - b.maxDrawdown) * 100, 1, ' pp'), m.maxDrawdown - b.maxDrawdown],
  },
  {
    key: 'annualVol', label: 'Ann. vol', value: (m) => pct(m.annualVol, 1),
    sub: (m, _c, b) => (b && isNum(b.annualVol) ? `B&H ${pct(b.annualVol, 1)}` : isNum(m.ulcerIndex) ? `ulcer ${pct(m.ulcerIndex, 1)}` : ''),
  },
  { key: 'calmar', label: 'Calmar', value: (m) => ratio(m.calmar), delta: (m, b) => [signed(m.calmar - b.calmar, 2), m.calmar - b.calmar] },
  { key: 'winRate', label: 'Win rate', value: (m) => pct(m.winRate, 1), sub: (m) => (isNum(m.payoffRatio) ? `payoff ${num(m.payoffRatio, 2)}` : '') },
  { key: 'profitFactor', label: 'Profit factor', value: (m) => ratio(m.profitFactor), sub: (m, cur) => (isNum(m.expectancy) ? `${money(m.expectancy, cur, 2)} / trade` : isNum(m.expectancyPct) ? `${pct(m.expectancyPct, 2, true)} / trade` : '') },
  { key: 'trades', label: 'Trades', value: (m) => num(m.trades, 0), sub: (m) => (isNum(m.avgBarsHeld) ? `avg ${num(m.avgBarsHeld, 1)} bars` : '') },
  {
    key: 'exposurePct', label: 'Exposure', value: (m) => pct(m.exposurePct, 1),
    // perps (section 14): metrics.fundingPaid > 0 = paid, < 0 = received
    sub: (m, cur, _b, o) => (o.showFunding && isNum(m.fundingPaid) ? `funding ${m.fundingPaid >= 0 ? 'paid' : 'received'} ${money(Math.abs(m.fundingPaid), cur, 0)}` : 'time in market'),
  },
  { key: 'sqn', label: 'SQN', value: (m) => num(m.sqn, 2), sub: (m) => sqnLabel(m.sqn) },
  { key: 'psr', label: 'PSR', value: (m) => pct(m.psr, 1), sub: () => 'P(Sharpe > 0)' },
];

const toneClass = (x) => (!isNum(x) || x === 0 ? 'text-bb-text' : x > 0 ? 'text-bb-up' : 'text-bb-down');

/**
 * @param {{ metrics?:object|null, benchmark?:object|null, currency?:string, showFunding?:boolean }} props
 *   benchmark: buy & hold Metrics (or Result.benchmark, whose .metrics is used).
 *   showFunding: perp data with funding on: the Exposure tile shows metrics.fundingPaid.
 */
export default function KpiTiles({ metrics, benchmark, currency = 'USD', showFunding = false }) {
  const m = metrics || null;
  const b = (benchmark && benchmark.metrics) || benchmark || null;
  const empty = !m;

  const net = m ? pct(m.totalReturn, 2, true) : '—';
  const netDelta = m && b && isNum(m.totalReturn) && isNum(b.totalReturn) ? m.totalReturn - b.totalReturn : null;
  const span = m && isNum(m.years) ? `over ${num(m.years, 1)} years` : '';

  return (
    // Container-sized grid with no holes: 2 cols (net on its own row), 4 cols or 8 cols (net is a 2x2 block, 12 tiles fill the rest).
    <div className="@container">
    <div
      className={cx(
        'grid grid-cols-2 gap-px overflow-hidden rounded-[6px] border border-bb-border bg-bb-border @lg:grid-cols-4 @4xl:grid-cols-8',
        empty && 'opacity-70',
      )}
      aria-busy={empty || undefined}
    >
      <div className="col-span-2 flex flex-col justify-center bg-bb-panel px-3 py-2 @lg:row-span-2">
        <p className="truncate text-[11px] font-medium text-bb-muted">Net return</p>
        <p className={cx('mt-1.5 text-[28px] font-semibold leading-none tracking-[-0.02em]', toneClass(m?.totalReturn))}>
          {m ? <DigitRoll text={net} /> : '—'}
        </p>
        <p className="mt-1.5 truncate text-[11px] tabular-nums">
          {netDelta != null ? (
            <>
              <span className={netDelta >= 0 ? 'text-bb-up' : 'text-bb-down'}>{signed(netDelta * 100, 1, ' pp')}</span>
              <span className="text-bb-faint"> vs B&amp;H {pct(b.totalReturn, 1, true)}</span>
            </>
          ) : (
            <span className="text-bb-faint">{empty ? 'run a backtest' : span}</span>
          )}
        </p>
      </div>

      {TILES.map((t) => {
        let deltaText = null;
        let better = null;
        if (m && b && t.delta) {
          const [text, d] = t.delta(m, b);
          if (isNum(d)) {
            deltaText = text;
            better = d;
          }
        }
        const sub = m && t.sub ? t.sub(m, currency, b, { showFunding }) : '';
        return (
          <div key={t.key} className="min-w-0 bg-bb-panel px-3 py-2">
            <p className="truncate text-[11px] font-medium text-bb-muted">{t.label}</p>
            <p className={cx('mt-1 truncate text-[17px] font-semibold leading-tight tracking-[-0.01em] tabular-nums', toneClass(m && t.toneOf ? t.toneOf(m) : null))}>
              {m ? t.value(m) : '—'}
            </p>
            <p className="mt-0.5 truncate text-[11px] tabular-nums">
              {deltaText != null ? (
                <>
                  <span className={better > 0 ? 'text-bb-up' : better < 0 ? 'text-bb-down' : 'text-bb-muted'}>{deltaText}</span>
                  <span className="text-bb-faint"> vs B&amp;H</span>
                </>
              ) : (
                <span className="text-bb-faint">{sub || ' '}</span>
              )}
            </p>
          </div>
        );
      })}
    </div>
    </div>
  );
}
