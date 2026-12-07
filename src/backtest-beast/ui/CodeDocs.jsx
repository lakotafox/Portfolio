import { useState } from 'react';
import { Copy, Check } from 'lucide-react';

const IND = [
  ['sma(src, n)', 'Simple moving average.'],
  ['ema(src, n)', 'Exponential MA, seeded with the SMA of the first n values.'],
  ['wma(src, n)', 'Linearly weighted moving average.'],
  ['rma(src, n)', 'Wilder smoothing (RMA).'],
  ['stdev(src, n)', 'Rolling population standard deviation.'],
  ['rsi(src, n=14)', 'Wilder RSI, 0..100.'],
  ['macd(src, fast=12, slow=26, signal=9)', 'Returns { macd, signal, hist }.'],
  ['bollinger(src, n=20, k=2)', 'Returns { mid, upper, lower }.'],
  ['atr(h, l, c, n=14)', 'Wilder average true range.'],
  ['donchian(h, l, n=20)', 'Returns { upper, lower, mid } of the n-bar high/low channel.'],
  ['stoch(h, l, c, k=14, d=3)', 'Returns { k, d }; a flat range gives 50.'],
  ['adx(h, l, c, n=14)', 'Returns { adx, plusDi, minusDi }.'],
  ['roc(src, n)', 'Rate of change in percent.'],
  ['zscore(src, n)', 'Rolling z-score of src.'],
  ['highest(src, n)', 'Rolling max over n bars (includes the current bar).'],
  ['lowest(src, n)', 'Rolling min over n bars (includes the current bar).'],
  ['vwap(h, l, c, v, n)', 'Rolling n-bar VWAP on the typical price.'],
  ['obv(c, v)', 'On-balance volume.'],
  ['change(src, n=1)', 'src[i] - src[i-n].'],
  ['returns(src, n=1)', 'src[i] / src[i-n] - 1.'],
];
const UTIL = [
  ['gt(a, b)', 'a > b per bar (0/1). a and b are arrays or numbers.'],
  ['lt(a, b)', 'a < b per bar (0/1).'],
  ['crossOver(a, b)', '1 on the bar where a crosses above b.'],
  ['crossUnder(a, b)', '1 on the bar where a crosses below b.'],
  ['where(cond, x, y)', 'Per bar: x if cond is truthy, else y (x, y arrays or numbers).'],
  ['hold(entries, exits, side=1)', 'Stateful position: enter on entries, leave on exits; side 1 long, -1 short.'],
  ['shift(a, n)', 'Delay a by n bars (NaN-filled at the start).'],
  ['fill(a)', 'Forward-fill NaN values.'],
  ['and(a, b)', 'Per-bar logical AND.'],
  ['or(a, b)', 'Per-bar logical OR.'],
  ['not(a)', 'Per-bar logical NOT.'],
];

const EXAMPLES = [
  {
    title: 'SMA crossover',
    code: `// @name SMA crossover
// @description Long when the fast SMA is above the slow SMA, flat otherwise.
export const params = {
  fast: { default: 20, min: 2, max: 200, step: 1, label: 'Fast SMA' },
  slow: { default: 50, min: 5, max: 400, step: 1, label: 'Slow SMA' },
};
export function strategy({ data, ind, params, util }) {
  const f = ind.sma(data.c, params.fast), s = ind.sma(data.c, params.slow);
  return util.where(util.gt(f, s), 1, 0);
}`,
  },
  {
    title: 'RSI mean reversion (stateful)',
    code: `// @name RSI reversion
export const params = {
  n: { default: 14, min: 2, max: 50, step: 1, label: 'RSI length' },
  lo: { default: 30, min: 5, max: 45, step: 1, label: 'Buy below' },
  hi: { default: 55, min: 50, max: 90, step: 1, label: 'Exit above' },
};
export function strategy({ data, ind, params, util }) {
  const r = ind.rsi(data.c, params.n);
  return util.hold(util.lt(r, params.lo), util.gt(r, params.hi), 1);
}`,
  },
];

const mono = 'font-mono text-[11px]';

function CopyBtn({ text }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button" aria-label="Copy" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1200); } catch { /* clipboard blocked */ }
    }} className="inline-flex h-5 items-center gap-1 rounded border border-[var(--bb-border)] bg-[var(--bb-panel-2)] px-1.5 text-[10px] text-[var(--bb-muted)] hover:border-[var(--bb-accent)] hover:text-[var(--bb-text)]">
      {ok ? <Check size={10} /> : <Copy size={10} />} {ok ? 'Copied' : 'Copy'}
    </button>
  );
}

function Section({ title, children }) {
  return (
    <section className="border-b border-[var(--bb-border)] px-3 py-2.5 last:border-b-0">
      <h3 className="mb-1.5 text-[10px] font-medium uppercase tracking-wide text-[var(--bb-muted)]">{title}</h3>
      {children}
    </section>
  );
}

function Rows({ rows, prefix }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {rows.map(([sig, desc]) => (
        <div key={sig} className="contents">
          <dt className={mono + ' flex items-start gap-1 text-[var(--bb-accent)]'}>
            <span className="whitespace-nowrap">{prefix}.{sig}</span>
          </dt>
          <dd className="text-[11px] text-[var(--bb-text)]">{desc}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function CodeDocs() {
  return (
    <div className="h-full overflow-auto rounded border border-[var(--bb-border)] bg-[var(--bb-panel)] text-[var(--bb-text)]">
      <Section title="Strategy shape">
        <p className="mb-1.5 text-[11px] text-[var(--bb-muted)]">
          <code className={mono}>strategy</code> runs once over the whole series and returns the target exposure per bar. The value at bar i may use data up to bar i's close; the engine acts on it at bar i+1. Strategies never see fills.
        </p>
        <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
          <li><code className={mono}>1</code> fully long, <code className={mono}>-1</code> fully short, <code className={mono}>0</code> flat, values between are partial size.</li>
          <li><code className={mono}>NaN</code>, <code className={mono}>null</code> or <code className={mono}>undefined</code> keep the previous target.</li>
          <li>Return an Array or Float64Array with one value per bar.</li>
          <li>Header comments <code className={mono}>// @name</code> and <code className={mono}>// @description</code> are shown in the UI.</li>
          <li>No DOM, no network. A run over 10 s is stopped. Boolean helpers return 0/1 arrays: test truthiness, not <code className={mono}>=== true</code>.</li>
        </ul>
      </Section>

      <Section title="params (optional)">
        <pre className={mono + ' overflow-auto rounded bg-[var(--bb-bg)] p-2'}>{`export const params = {
  fast: { default: 20, min: 2, max: 200, step: 1, label: 'Fast SMA' },
};`}</pre>
        <p className="mt-1.5 text-[11px] text-[var(--bb-muted)]">Each entry becomes a slider in Settings and a resolved number in <code className={mono}>params</code>. The optimizer sweeps these.</p>
      </Section>

      <Section title="strategy({ data, ind, params, util })">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
          <dt className={mono + ' text-[var(--bb-accent)]'}>data.t</dt><dd>Bar open time, ms since epoch UTC (Float64Array).</dd>
          <dt className={mono + ' text-[var(--bb-accent)]'}>data.o h l c v</dt><dd>Open, high, low, close, volume (Float64Array each).</dd>
          <dt className={mono + ' text-[var(--bb-accent)]'}>data.symbol, interval</dt><dd>Symbol and bar interval strings.</dd>
          <dt className={mono + ' text-[var(--bb-accent)]'}>params</dt><dd>Resolved numbers from the schema above.</dd>
          <dt className={mono + ' text-[var(--bb-accent)]'}>ind</dt><dd>Indicator library below. Output has the same length as input, NaN during warm-up.</dd>
          <dt className={mono + ' text-[var(--bb-accent)]'}>util</dt><dd>Signal helpers below.</dd>
        </dl>
      </Section>

      <Section title="ind.* indicators"><Rows rows={IND} prefix="ind" /></Section>
      <Section title="util.* helpers"><Rows rows={UTIL} prefix="util" /></Section>

      <Section title="Examples">
        <div className="space-y-2">
          {EXAMPLES.map((ex) => (
            <div key={ex.title}>
              <div className="mb-1 flex items-center justify-between"><span className="text-[11px]">{ex.title}</span><CopyBtn text={ex.code} /></div>
              <pre className={mono + ' overflow-auto rounded bg-[var(--bb-bg)] p-2 leading-relaxed'}>{ex.code}</pre>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}
