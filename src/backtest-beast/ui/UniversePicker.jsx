// Universe picker for portfolio mode (CONTRACT.md section 12): a preset select (data/universes.js when present,
// plus the built-ins in portfolio-util.js), the member list with remove buttons, an add box (several symbols at once,
// comma or space separated), timeline alignment and bar interval. Point-in-time S&P 500 is marked "BB only".
import { useId, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Field, Segmented, Select, buttonClass, cx, fieldClass } from './controls.jsx';
import { num } from './format.js';

const INTERVALS = [{ value: '1d', label: '1d' }, { value: '1w', label: '1w' }, { value: '1M', label: '1M' }];
const SOURCES = [{ value: 'yahoo', label: 'Yahoo' }, { value: 'binance', label: 'Binance' }];
const guessSource = (sym) => (/^[A-Z0-9]{2,}(USDT|USDC|FDUSD|BTC)$/.test(sym) ? 'binance' : 'yahoo');

/**
 * @param {{ universe:{ id?:string, name:string, members:{source:string,symbol:string,interval:string}[], align:string, pointInTime?:string, bbOnly?:boolean },
 *   presets:object[], onChange:(u:object)=>void, bbConnected?:boolean }} props
 */
export default function UniversePicker({ universe, presets = [], onChange, bbConnected = false }) {
  const ids = { preset: useId(), add: useId() };
  const [text, setText] = useState('');
  const [src, setSrc] = useState('auto');
  const u = universe || { name: 'Custom', members: [], align: 'union' };
  const members = u.members || [];
  const pit = !!u.pointInTime;
  const interval = members[0]?.interval || u.interval || '1d';
  const preset = presets.find((p) => p.id === u.id) || null;
  const edited = preset && !pit && (preset.members.length !== members.length || preset.members.some((m, i) => m.symbol !== members[i]?.symbol));

  const pick = (id) => {
    const p = presets.find((x) => x.id === id);
    if (p) onChange({ ...p, members: p.members.map((m) => ({ ...m })) });
  };
  const setMembers = (list) => onChange({ ...u, id: preset && !pit ? `${preset.id}*` : u.id, name: preset ? `${preset.name} (edited)` : u.name || 'Custom', members: list });
  const add = () => {
    const syms = text.toUpperCase().split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    if (!syms.length) return;
    const have = new Set(members.map((m) => `${m.source}|${m.symbol}`));
    const next = [...members];
    for (const symbol of syms) {
      const source = src === 'auto' ? guessSource(symbol) : src;
      if (!have.has(`${source}|${symbol}`)) { next.push({ source, symbol, interval }); have.add(`${source}|${symbol}`); }
    }
    setText('');
    if (pit) onChange({ id: 'custom', name: 'Custom', members: next, align: u.align || 'union' });
    else setMembers(next);
  };
  const remove = (i) => setMembers(members.filter((_, k) => k !== i));
  const setInterval = (iv) => onChange({ ...u, interval: iv, members: members.map((m) => ({ ...m, interval: iv })) });

  const presetValue = preset && !edited ? preset.id : '';
  const options = presets.map((p) => ({ value: p.id, label: `${p.name}${p.bbOnly ? '  (BB only)' : ''}` }));

  return (
    <div className="space-y-2.5">
      <Field label="Universe" htmlFor={ids.preset} inline={false} aside={pit && <BbOnly connected={bbConnected} />}>
        <Select id={ids.preset} value={presetValue} placeholder={edited || !preset ? `${u.name || 'Custom'}` : undefined} onChange={pick} options={options} />
      </Field>
      {(preset?.description || u.description) && <p className="text-[11px] leading-snug text-bb-muted">{preset?.description || u.description}</p>}
      {pit && !bbConnected && (
        <p className="rounded-[5px] border border-bb-warn/40 bg-bb-warn/10 px-2 py-1.5 text-[11px] leading-snug text-bb-text-2">
          Needs about 1,000 symbols with point-in-time membership: this runs on BB only. Connect with your PIN (BB chip, top right).
        </p>
      )}

      {!pit && (
        <div className="rounded-[6px] border border-bb-border bg-bb-panel-2/50 p-2">
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-bb-muted">
            <span>{num(members.length, 0)} {members.length === 1 ? 'member' : 'members'}</span>
            {members.length > 0 && <button type="button" className="cursor-pointer text-bb-faint hover:text-bb-text-2" onClick={() => setMembers([])}>Clear</button>}
          </div>
          <ul className="flex max-h-[148px] flex-wrap gap-1 overflow-y-auto" aria-label="Universe members">
            {members.map((m, i) => (
              <li key={`${m.source}|${m.symbol}`} className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-bb-border bg-bb-bg pl-1.5 pr-0.5">
                <span className="font-bb-mono text-[11px] text-bb-text">{m.symbol}</span>
                {m.source !== 'yahoo' && <span className="text-[9px] uppercase tracking-wide text-bb-faint">{m.source}</span>}
                <button type="button" aria-label={`Remove ${m.symbol}`} onClick={() => remove(i)} className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[3px] text-bb-faint hover:bg-bb-panel-3 hover:text-bb-text">
                  <X aria-hidden="true" className="h-3 w-3" />
                </button>
              </li>
            ))}
            {!members.length && <li className="text-[11px] text-bb-faint">Add symbols below or pick a preset.</li>}
          </ul>
        </div>
      )}

      {!pit && (
        <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <label htmlFor={ids.add} className="sr-only">Add symbols</label>
          <input
            id={ids.add}
            className={cx(fieldClass, 'min-w-0 flex-1 font-bb-mono uppercase')}
            value={text}
            placeholder="AAPL, MSFT, BTCUSDT"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setText(e.target.value)}
          />
          <Select className="w-[84px] shrink-0" ariaLabel="Source for added symbols" value={src} onChange={setSrc} options={[{ value: 'auto', label: 'Auto' }, ...SOURCES]} />
          <button type="submit" className={buttonClass} disabled={!text.trim()} aria-label="Add symbols"><Plus aria-hidden="true" className="h-3.5 w-3.5" /></button>
        </form>
      )}

      <Field label="Interval">
        <Select ariaLabel="Bar interval for all members" value={interval} onChange={setInterval} options={INTERVALS} />
      </Field>
      <Field label="Timeline" hint={u.align === 'intersection' ? 'Only dates where every member trades.' : 'Every date any member trades; missing bars stay empty.'} inline={false}>
        <Segmented
          ariaLabel="Timeline alignment"
          value={u.align === 'intersection' ? 'intersection' : 'union'}
          onChange={(align) => onChange({ ...u, align })}
          options={[{ value: 'union', label: 'Union' }, { value: 'intersection', label: 'Intersection' }]}
        />
      </Field>
    </div>
  );
}

function BbOnly({ connected }) {
  return (
    <span className={cx('rounded-[3px] px-1 py-px text-[9px] font-semibold uppercase tracking-[0.08em]', connected ? 'bg-[var(--bb-up-soft)] text-bb-up' : 'bg-bb-warn/15 text-bb-warn')}>
      BB only
    </span>
  );
}
