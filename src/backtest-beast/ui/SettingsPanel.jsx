// Left settings column: Market, Strategy, Costs, Sizing, Exits, Fill, Risk-free.
// Rows and controls reworked from PUDDL3 settings-form-1 (Switch/Select/field rows) and filtering-1 (RangeSlider).
// onChange receives a SHALLOW patch of `state`; config edits arrive as a full merged `config` object.
import { useId, useMemo, useState } from 'react';
import { ChevronRight, Code2, FileUp, RotateCcw } from 'lucide-react';
import { SOURCES, POPULAR } from '../data/index.js';
import { PRESETS } from '../presets/index.js';
import { DEFAULT_CONFIG } from '../engine/backtest.js';
import { Field, NumberField, RangeSlider, Segmented, Select, Switch, buttonClass, cx, fieldClass } from './controls.jsx';
import { num } from './format.js';

export const CUSTOM_ID = 'custom';

/** Default values from a params schema ({ key: { default, ... } }). */
export function paramDefaults(schema) {
  const out = {};
  for (const [k, s] of Object.entries(schema || {})) out[k] = s && typeof s === 'object' ? s.default : s;
  return out;
}

const POPULAR_LABELS = { crypto: 'Crypto', stocks: 'Stocks and ETFs', indices: 'Indices', fx: 'FX', futures: 'Futures' };

const toDateInput = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '');
const fromDateInput = (s, endOfDay) => {
  if (!s) return null;
  const t = Date.parse(s + (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00Z'));
  return Number.isFinite(t) ? t : null;
};

/** Collapsible section header (dense, uppercase). */
function Section({ title, summary, open, onToggle, children }) {
  const id = useId();
  return (
    <section className="border-b border-bb-border">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
          className="flex h-9 w-full cursor-pointer items-center gap-1.5 px-3 text-left [outline-offset:-2px] hover:bg-bb-panel-2"
        >
          <ChevronRight
            aria-hidden="true"
            className={cx('h-3.5 w-3.5 shrink-0 text-bb-faint transition-transform duration-150', open && 'rotate-90')}
          />
          <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-bb-text-2">{title}</span>
          {!open && summary && <span className="ml-auto min-w-0 truncate pl-2 text-[11px] text-bb-faint">{summary}</span>}
        </button>
      </h3>
      {open && (
        <div id={id} className="space-y-2.5 px-3 pb-3 pt-0.5">
          {children}
        </div>
      )}
    </section>
  );
}

/** One strategy parameter: label + value field over a slider (numbers), a switch (booleans) or a select (options). */
function ParamControl({ name, schema, value, onChange }) {
  const id = useId();
  const s = schema && typeof schema === 'object' ? schema : { default: schema };
  const label = s.label || name;
  if (typeof s.default === 'boolean') {
    return (
      <Field label={label} hint={s.description}>
        <div className="flex justify-end">
          <Switch checked={!!value} onChange={onChange} label={label} />
        </div>
      </Field>
    );
  }
  if (Array.isArray(s.options)) {
    const opts = s.options.map((o) => (typeof o === 'object' ? { value: String(o.value), label: o.label ?? String(o.value) } : { value: String(o), label: String(o) }));
    return (
      <Field label={label} htmlFor={id} hint={s.description}>
        <Select
          id={id}
          value={String(value ?? s.default)}
          options={opts}
          onChange={(v) => {
            const raw = s.options.map((o) => (typeof o === 'object' ? o.value : o)).find((o) => String(o) === v);
            onChange(raw ?? v);
          }}
        />
      </Field>
    );
  }
  const v = Number.isFinite(value) ? value : s.default;
  const hasRange = Number.isFinite(s.min) && Number.isFinite(s.max) && s.max > s.min;
  const step = Number.isFinite(s.step) && s.step > 0 ? s.step : hasRange && s.max - s.min <= 5 ? 0.1 : 1;
  const decimals = (String(step).split('.')[1] || '').length;
  return (
    <div className="space-y-1.5">
      <Field label={label} htmlFor={id} hint={s.description}>
        <NumberField id={id} value={v} onChange={(x) => x != null && onChange(x)} min={s.min} max={s.max} step={step} />
      </Field>
      {hasRange && (
        <div className="flex items-center gap-2">
          <span className="w-8 shrink-0 text-[10px] text-bb-faint">{num(s.min, decimals)}</span>
          <RangeSlider min={s.min} max={s.max} step={step} value={Math.min(s.max, Math.max(s.min, v))} onChange={onChange} labels={label} format={(n) => num(n, decimals)} />
          <span className="w-8 shrink-0 text-right text-[10px] text-bb-faint">{num(s.max, decimals)}</span>
        </div>
      )}
    </div>
  );
}

const SIZING = {
  percentEquity: { label: '% of equity', hint: 'Fraction of equity per unit of target, up to leverage.', scale: 100, suffix: '%', min: 0, step: 5 },
  fixedCash: { label: 'Fixed cash', hint: 'Currency amount per unit of target.', scale: 1, suffix: '', min: 0, step: 100 },
  fixedUnits: { label: 'Fixed units', hint: 'Shares / coins per unit of target.', scale: 1, suffix: 'u', min: 0, step: 1 },
  volTarget: { label: 'Volatility target', hint: 'Annual vol target; 20-bar realized vol, capped by leverage.', scale: 100, suffix: '%', min: 0, step: 1 },
  contracts: { label: 'Contracts', hint: 'Number of futures contracts; P&L uses the contract multiplier.', scale: 1, suffix: '', min: 1, step: 1, futuresOnly: true },
};

/** Futures symbol (Yahoo continuous XX=F, a contract month like ESZ26.CME, or the futures source). */
export const isFutures = (state) => state.source === 'futures' || state.source === 'cboe-vx' || /=F$/i.test(state.symbol || '') || /^[A-Z0-9]{1,3}[FGHJKMNQUVXZ]\d{2}\.[A-Z]{3}$/i.test(state.symbol || '');
const isPerp = (state) => state.source === 'binance-perp';
/** The continuous VIX futures series (VX, VX1, VX2): the only cboe-vx symbols with rolls. */
const isVxContinuous = (state) => state.source === 'cboe-vx' && /^(\/?VX[12]?|VX=F)$/i.test(String(state.symbol || '').trim());
const ADJUST = [
  { value: 'none', label: 'None (raw stitch)' },
  { value: 'difference', label: 'Difference (back-adjust)' },
  { value: 'ratio', label: 'Ratio (proportional)' },
];

/**
 * @param {{ state:{ source:string, symbol:string, interval:string, from:number|null, to:number|null, adjusted:boolean,
 *   strategyId:string, params:object, code:string, config:object, file?:File },
 *   onChange:(patch:object)=>void, sources?:object, popular?:object,
 *   presets?:{id:string,name:string,description:string,code:string,params:object}[],
 *   paramSchema?:object, onOpenCode?:()=>void }} props
 *   paramSchema: schema for "Custom code" params (from compiling the editor code); presets carry their own.
 */
export default function SettingsPanel({
  state, onChange, sources = SOURCES, popular = POPULAR, presets = PRESETS, paramSchema, onOpenCode,
  mode = 'single', onModeChange, universePicker = null, benchmarkSymbols = [], unadjustedNote = null,
}) {
  const portfolio = mode === 'portfolio';
  const ids = { source: useId(), interval: useId(), symbol: useId(), popular: useId(), from: useId(), to: useId(), preset: useId(), file: useId() };
  const [open, setOpen] = useState({ market: true, strategy: true, costs: true, sizing: true, exits: false, fill: false, rf: false });
  const toggle = (k) => () => setOpen((o) => ({ ...o, [k]: !o[k] }));

  const list = Array.isArray(presets) ? presets : [];
  const src = sources?.[state.source] || {};
  const config = useMemo(() => {
    const c = state.config || {};
    return {
      ...DEFAULT_CONFIG,
      ...c,
      sizing: { ...DEFAULT_CONFIG.sizing, ...(c.sizing || {}) },
      stops: { ...DEFAULT_CONFIG.stops, ...(c.stops || {}) },
    };
  }, [state.config]);
  const setConfig = (patch) => onChange({ config: { ...(state.config || {}), ...patch } });
  const setStops = (patch) => setConfig({ stops: { ...config.stops, ...patch } });
  const setSizing = (patch) => setConfig({ sizing: { ...config.sizing, ...patch } });

  const preset = list.find((p) => p.id === state.strategyId) || null;
  const isCustom = !preset;
  const schema = (preset ? preset.params : paramSchema) || null;
  const params = state.params || {};
  // Custom code with no schema yet: show the current params as plain numbers.
  const schemaEntries = schema
    ? Object.entries(schema)
    : Object.entries(params)
        .filter(([, v]) => typeof v === 'number')
        .map(([k, v]) => [k, { default: v, label: k }]);

  const pickPreset = (id) => {
    if (id === CUSTOM_ID) return onChange({ strategyId: CUSTOM_ID });
    const p = list.find((x) => x.id === id);
    if (p) onChange({ strategyId: p.id, code: p.code, params: paramDefaults(p.params) });
  };

  const sourceOptions = Object.entries(sources || {}).map(([value, s]) => ({ value, label: s.label || value }));
  const intervalOptions = (src.intervals || []).map((v) => ({ value: v, label: v }));
  const popularGroups = Object.entries(popular || {})
    .map(([cls, items]) => ({
      group: POPULAR_LABELS[cls] || cls,
      options: (items || [])
        .filter((p) => !p.source || p.source === state.source || (state.source === 'coinbase' && p.source === 'binance'))
        .map((p) => ({ value: `${p.source}|${p.symbol}`, label: `${p.symbol}  ${p.name || ''}` })),
    }))
    .filter((g) => g.options.length);

  const pickPopular = (v) => {
    const [source, symbol] = v.split('|');
    if (state.source === 'coinbase' && source === 'binance') {
      // Same coin on Coinbase: BTCUSDT -> BTC-USD.
      const base = symbol.replace(/(USDT|USDC|BUSD|USD)$/, '');
      return onChange({ symbol: `${base}-USD` });
    }
    onChange({ source, symbol, ...(sources?.[source]?.intervals?.includes(state.interval) ? {} : { interval: '1d' }) });
  };

  const changeSource = (source) => {
    const s = sources?.[source] || {};
    const patch = { source };
    if (s.intervals?.length && !s.intervals.includes(state.interval)) patch.interval = s.intervals.includes('1d') ? '1d' : s.intervals[0];
    if (s.example && source !== 'csv') patch.symbol = s.example;
    onChange(patch);
  };

  const futures = !portfolio && isFutures(state);
  const sz = SIZING[config.sizing.mode] || SIZING.percentEquity;
  const pctStr = (x) => (x == null ? 'off' : `${num(x * 100, 2).replace(/\.?0+$/, '')}%`);

  return (
    <div className="pb-6 text-[12px]">
      {onModeChange && (
        <div className="border-b border-bb-border px-3 py-2.5">
          <Segmented
            ariaLabel="Backtest mode"
            value={portfolio ? 'portfolio' : 'single'}
            onChange={onModeChange}
            options={[{ value: 'single', label: 'Single asset' }, { value: 'portfolio', label: 'Portfolio' }]}
          />
        </div>
      )}
      {portfolio && (
        <Section title="Universe" open={open.market} onToggle={toggle('market')} summary={state.universe?.name || '—'}>
          {universePicker}
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label htmlFor={ids.from} className="block text-[11px] text-bb-muted">From</label>
              <input id={ids.from} type="date" className={fieldClass} value={toDateInput(state.from)} onChange={(e) => onChange({ from: fromDateInput(e.target.value, false) })} />
            </div>
            <div className="space-y-1">
              <label htmlFor={ids.to} className="block text-[11px] text-bb-muted">To</label>
              <input id={ids.to} type="date" className={fieldClass} value={toDateInput(state.to)} onChange={(e) => onChange({ to: fromDateInput(e.target.value, true) })} />
            </div>
          </div>
        </Section>
      )}
      {!portfolio && (
      <Section title="Market" open={open.market} onToggle={toggle('market')} summary={`${state.symbol || '—'} · ${state.interval || ''}`}>
        <Field label="Source" htmlFor={ids.source}>
          <Select id={ids.source} value={state.source} onChange={changeSource} options={sourceOptions} />
        </Field>

        {state.source === 'csv' ? (
          <Field label="CSV file" htmlFor={ids.file} inline={false} hint={src.history}>
            <label htmlFor={ids.file} className={cx(buttonClass, 'w-full justify-start')}>
              <FileUp aria-hidden="true" className="h-3.5 w-3.5" />
              <span className="truncate">{state.file?.name || 'Choose a file'}</span>
            </label>
            <input
              id={ids.file}
              type="file"
              accept=".csv,.txt,text/csv"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) onChange({ file, symbol: file.name.replace(/\.(csv|txt)$/i, '') });
              }}
            />
          </Field>
        ) : (
          <>
            <Field label="Symbol" htmlFor={ids.symbol}>
              <input
                id={ids.symbol}
                className={cx(fieldClass, 'font-bb-mono uppercase')}
                value={state.symbol || ''}
                spellCheck={false}
                autoComplete="off"
                placeholder={src.example}
                onChange={(e) => onChange({ symbol: e.target.value.toUpperCase().trim() })}
              />
            </Field>
            {popularGroups.length > 0 && (
              <Field label="Popular" htmlFor={ids.popular}>
                <Select id={ids.popular} value="" placeholder="Pick…" onChange={pickPopular} options={popularGroups} />
              </Field>
            )}
            <Field label="Interval" htmlFor={ids.interval}>
              <Select id={ids.interval} value={state.interval} onChange={(interval) => onChange({ interval })} options={intervalOptions} />
            </Field>
          </>
        )}

        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <label htmlFor={ids.from} className="block text-[11px] text-bb-muted">From</label>
            <input
              id={ids.from}
              type="date"
              className={fieldClass}
              value={toDateInput(state.from)}
              onChange={(e) => onChange({ from: fromDateInput(e.target.value, false) })}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.to} className="block text-[11px] text-bb-muted">To</label>
            <input
              id={ids.to}
              type="date"
              className={fieldClass}
              value={toDateInput(state.to)}
              onChange={(e) => onChange({ to: fromDateInput(e.target.value, true) })}
            />
          </div>
        </div>
        <p className="text-[11px] leading-snug text-bb-faint">
          {src.rangeLoad
            ? 'Only this window is loaded on BB, plus 2,000 warm-up bars before From, at most 1,000,000 bars. Empty From loads the newest 1,000,000 bars.'
            : 'Empty dates use all history. Indicators warm up on bars before From.'}
        </p>

        {state.source === 'yahoo' && (
          <Field label="Adjusted prices" hint="Splits and dividends applied to OHLC.">
            <div className="flex justify-end">
              <Switch checked={state.adjusted !== false} onChange={(adjusted) => onChange({ adjusted })} label="Adjusted prices" />
            </div>
          </Field>
        )}
        {src.sessions && (
          <Field label="Extended hours" hint="Add pre-market (from 04:00) and after-hours (to 20:00 New York) bars. Off: the regular session, 09:30 to 16:00.">
            <div className="flex justify-end">
              <Switch checked={state.session === 'extended'} onChange={(on) => onChange({ session: on ? 'extended' : 'regular' })} label="Extended hours" />
            </div>
          </Field>
        )}
        {isVxContinuous(state) && (
          <Field label="Roll adjust" inline={false} hint="How the monthly contracts are stitched at each roll (ratio keeps percent returns real; VX contango drives difference-adjusted history below zero).">
            <Select ariaLabel="VIX futures roll adjustment" value={['ratio', 'difference', 'none'].includes(state.adjust) ? state.adjust : 'ratio'} onChange={(adjust) => onChange({ adjust })} options={ADJUST.filter((a) => (src.adjustModes || []).includes(a.value))} />
          </Field>
        )}
        {futures && state.source === 'yahoo' && (
          <p className="flex items-start gap-1.5 text-[11px] leading-snug text-bb-text-2">
            <span className="shrink-0 rounded-[3px] bg-bb-warn/15 px-1 py-px text-[9px] font-semibold uppercase tracking-[0.08em] text-bb-warn">Unadjusted</span>
            <span>Yahoo's {state.symbol} is a raw front-month stitch: every roll is a price jump. Pick the Futures source for roll-adjusted data.</span>
          </p>
        )}
        {futures && state.source === 'futures' && (
          <>
            <Field label="Roll adjust" inline={false} hint="How contract rolls are stitched together (daily bars only).">
              <Select ariaLabel="Futures roll adjustment" value={state.adjust || 'difference'} onChange={(adjust) => onChange({ adjust })} options={ADJUST} />
            </Field>
            {unadjustedNote && (
              <p className="flex items-start gap-1.5 text-[11px] leading-snug text-bb-text-2">
                <span className="shrink-0 rounded-[3px] bg-bb-warn/15 px-1 py-px text-[9px] font-semibold uppercase tracking-[0.08em] text-bb-warn">Unadjusted</span>
                <span>{unadjustedNote}</span>
              </p>
            )}
          </>
        )}
        {isPerp(state) && (
          <Field label="Funding payments" hint="Pay or receive the perp funding rate at each funding time while a position is open.">
            <div className="flex justify-end">
              <Switch checked={config.funding !== false} onChange={(funding) => setConfig({ funding })} label="Funding payments" />
            </div>
          </Field>
        )}
        {src.history && state.source !== 'csv' && <p className="text-[11px] leading-snug text-bb-faint">{src.history}</p>}
      </Section>
      )}

      <Section title="Strategy" open={open.strategy} onToggle={toggle('strategy')} summary={preset ? preset.name : 'Custom code'}>
        <Field label="Strategy" htmlFor={ids.preset} inline={false}>
          <Select
            id={ids.preset}
            value={preset ? preset.id : CUSTOM_ID}
            onChange={pickPreset}
            options={[...list.map((p) => ({ value: p.id, label: p.name })), { value: CUSTOM_ID, label: 'Custom code' }]}
          />
        </Field>
        {preset?.description && <p className="text-[11px] leading-snug text-bb-muted">{preset.description}</p>}
        {list.length === 0 && <p className="text-[11px] text-bb-faint">No preset strategies loaded. Write your own in the code tab.</p>}

        {schemaEntries.length > 0 && (
          <div className="space-y-2.5 rounded-[6px] border border-bb-border bg-bb-panel-2/50 p-2.5">
            {schemaEntries.map(([k, s]) => (
              <ParamControl key={k} name={k} schema={s} value={params[k]} onChange={(v) => onChange({ params: { ...params, [k]: v } })} />
            ))}
          </div>
        )}
        {schemaEntries.length === 0 && !isCustom && <p className="text-[11px] text-bb-faint">This strategy has no parameters.</p>}

        <div className="flex gap-1.5">
          {onOpenCode && (
            <button type="button" onClick={onOpenCode} className={cx(buttonClass, 'flex-1')}>
              <Code2 aria-hidden="true" className="h-3.5 w-3.5" />
              {isCustom ? 'Edit code' : 'View / edit code'}
            </button>
          )}
          {schema && schemaEntries.length > 0 && (
            <button type="button" onClick={() => onChange({ params: paramDefaults(schema) })} className={buttonClass} title="Reset parameters to defaults">
              <RotateCcw aria-hidden="true" className="h-3.5 w-3.5" />
              Defaults
            </button>
          )}
        </div>
      </Section>

      <Section
        title="Costs"
        open={open.costs}
        onToggle={toggle('costs')}
        summary={`${pctStr(config.commissionPct)} + ${pctStr(config.slippagePct)} slip`}
      >
        <Field label="Commission" hint="Of traded notional, each side.">
          <NumberField value={config.commissionPct} onChange={(v) => setConfig({ commissionPct: v ?? 0 })} scale={100} suffix="%" min={0} max={0.1} step={0.0001} ariaLabel="Commission percent" />
        </Field>
        <Field label="Per fill" hint="Fixed fee per order.">
          <NumberField value={config.commissionPerTrade} onChange={(v) => setConfig({ commissionPerTrade: v ?? 0 })} min={0} step={0.5} prefix="$" ariaLabel="Commission per fill" />
        </Field>
        <Field label="Slippage" hint="Adverse move per fill.">
          <NumberField value={config.slippagePct} onChange={(v) => setConfig({ slippagePct: v ?? 0 })} scale={100} suffix="%" min={0} max={0.1} step={0.0001} ariaLabel="Slippage percent" />
        </Field>
        <Field label="Short borrow" hint="Annual, on short notional.">
          <NumberField value={config.borrowPctAnnual} onChange={(v) => setConfig({ borrowPctAnnual: v ?? 0 })} scale={100} suffix="%" min={0} max={1} step={0.005} ariaLabel="Short borrow percent per year" />
        </Field>
      </Section>

      <Section title="Sizing" open={open.sizing} onToggle={toggle('sizing')} summary={`${sz.label} · ${num(config.leverage, 1)}x`}>
        <Field label="Initial capital">
          <NumberField value={config.initialCapital} onChange={(v) => v > 0 && setConfig({ initialCapital: v })} min={1} step={1000} prefix="$" ariaLabel="Initial capital" />
        </Field>
        {!portfolio && (
        <>
        <Field label="Mode" inline={false}>
          <Select
            value={config.sizing.mode}
            ariaLabel="Sizing mode"
            onChange={(mode) => {
              const value = mode === 'percentEquity' ? 1 : mode === 'fixedCash' ? 10000 : mode === 'fixedUnits' || mode === 'contracts' ? 1 : 0.15;
              if (mode === 'contracts') setConfig({ sizing: { ...config.sizing, mode, value }, fractional: false });
              else setSizing({ mode, value });
            }}
            options={Object.entries(SIZING).filter(([value, s]) => !s.futuresOnly || futures || value === config.sizing.mode).map(([value, s]) => ({ value, label: s.label }))}
          />
        </Field>
        <Field label={sz.label} hint={sz.hint}>
          <NumberField
            value={config.sizing.value}
            onChange={(v) => v != null && setSizing({ value: v })}
            scale={sz.scale}
            suffix={sz.suffix}
            prefix={config.sizing.mode === 'fixedCash' ? '$' : undefined}
            min={sz.min}
            step={sz.step / sz.scale}
            ariaLabel="Sizing value"
          />
        </Field>
        </>
        )}
        <Field label="Max leverage" hint="Gross exposure / equity.">
          <NumberField value={config.leverage} onChange={(v) => v > 0 && setConfig({ leverage: v })} min={0.1} max={100} step={0.5} suffix="x" ariaLabel="Max leverage" />
        </Field>
        <Field label="Allow shorts" hint="Off: negative targets become flat.">
          <div className="flex justify-end">
            <Switch checked={config.allowShort} onChange={(allowShort) => setConfig({ allowShort })} label="Allow shorts" />
          </div>
        </Field>
        <Field label="Fractional units" hint="Off: whole shares only.">
          <div className="flex justify-end">
            <Switch checked={config.fractional} onChange={(fractional) => setConfig({ fractional })} label="Fractional units" />
          </div>
        </Field>
      </Section>

      {portfolio && (
        <Section title="Portfolio" open={open.pf ?? true} onToggle={toggle('pf')} summary={config.benchmarkSymbol ? `vs ${config.benchmarkSymbol}` : 'vs equal weight'}>
          <Field label="Benchmark" inline={false} hint="Equal-weight buy & hold of the alive members, rebalanced monthly, or one symbol.">
            <Select
              ariaLabel="Benchmark"
              value={config.benchmarkSymbol || ''}
              onChange={(v) => setConfig({ benchmarkSymbol: v || null })}
              options={[{ value: '', label: 'Equal weight (members)' }, ...benchmarkSymbols.map((sym) => ({ value: sym, label: sym }))]}
            />
          </Field>
          <Field label="Delisting return" hint="Applied to the last close of a held symbol whose bars end.">
            <NumberField value={config.delistReturn ?? 0} onChange={(v) => setConfig({ delistReturn: v ?? 0 })} scale={100} suffix="%" min={-1} max={1} step={0.05} ariaLabel="Delisting return percent" />
          </Field>
          <p className="text-[11px] leading-snug text-bb-faint">Stops are not used in portfolios: exits come from the weights.</p>
        </Section>
      )}

      {!portfolio && (
      <Section
        title="Exits"
        open={open.exits}
        onToggle={toggle('exits')}
        summary={[config.stops.stopLossPct, config.stops.takeProfitPct, config.stops.trailingPct].every((x) => x == null) ? 'signal only' : `SL ${pctStr(config.stops.stopLossPct)} · TP ${pctStr(config.stops.takeProfitPct)}`}
      >
        <p className="text-[11px] leading-snug text-bb-faint">Empty = off. Checked on each bar after entry using the high/low; gaps fill at the open.</p>
        <Field label="Stop loss">
          <NumberField value={config.stops.stopLossPct} onChange={(v) => setStops({ stopLossPct: v })} nullable placeholder="off" scale={100} suffix="%" min={0.0001} max={1} step={0.005} ariaLabel="Stop loss percent" />
        </Field>
        <Field label="Take profit">
          <NumberField value={config.stops.takeProfitPct} onChange={(v) => setStops({ takeProfitPct: v })} nullable placeholder="off" scale={100} suffix="%" min={0.0001} max={100} step={0.005} ariaLabel="Take profit percent" />
        </Field>
        <Field label="Trailing stop">
          <NumberField value={config.stops.trailingPct} onChange={(v) => setStops({ trailingPct: v })} nullable placeholder="off" scale={100} suffix="%" min={0.0001} max={1} step={0.005} ariaLabel="Trailing stop percent" />
        </Field>
      </Section>
      )}

      <Section title="Fill" open={open.fill} onToggle={toggle('fill')} summary={config.fillAt === 'nextClose' ? 'next close' : 'next open'}>
        <Segmented
          ariaLabel="Fill price"
          value={config.fillAt}
          onChange={(fillAt) => setConfig({ fillAt })}
          options={[
            { value: 'nextOpen', label: 'Next open' },
            { value: 'nextClose', label: 'Next close' },
          ]}
        />
        <p className="text-[11px] leading-snug text-bb-faint">A signal on bar i's close fills on bar i+1. Never on the same bar.</p>
      </Section>

      <Section title="Risk-free rate" open={open.rf} onToggle={toggle('rf')} summary={pctStr(config.riskFreeAnnual)}>
        <Field label="Annual rate" hint="Used by Sharpe and Sortino.">
          <NumberField value={config.riskFreeAnnual} onChange={(v) => setConfig({ riskFreeAnnual: v ?? 0 })} scale={100} suffix="%" min={0} max={0.5} step={0.0025} ariaLabel="Risk-free rate percent per year" />
        </Field>
      </Section>
    </div>
  );
}
