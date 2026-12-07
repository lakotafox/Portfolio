// Form primitives for Backtest Beast, reworked from PUDDL3 settings-form-1 (Switch, Select, field row)
// and filtering-1 (RangeSlider). Dark terminal styling via the --bb-* tokens in backtest.css.
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

/** @param {...(string|false|null|undefined)} c */
export const cx = (...c) => c.filter(Boolean).join(' ');

export const fieldClass =
  'h-7 w-full rounded-[5px] border border-bb-border bg-bb-bg px-2 text-[12px] text-bb-text placeholder:text-bb-faint ' +
  'transition-colors duration-150 hover:border-bb-border-strong focus:border-bb-accent disabled:pointer-events-none disabled:opacity-50';

export const buttonClass =
  'inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[5px] border border-bb-border bg-bb-panel-2 px-2.5 ' +
  'text-[12px] font-medium text-bb-text-2 transition-[background-color,border-color,color,transform] duration-150 ' +
  'hover:border-bb-border-strong hover:bg-bb-panel-3 hover:text-bb-text active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50';

export const primaryButtonClass =
  'inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[5px] bg-bb-accent px-3 ' +
  'text-[12px] font-semibold text-bb-accent-fg transition-[filter,transform] duration-150 hover:brightness-110 active:scale-[0.97] ' +
  'disabled:pointer-events-none disabled:opacity-50';

/** Keyboard hint chip. */
export function Kbd({ children, className }) {
  return (
    <kbd
      className={cx(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-bb-border bg-bb-panel-2 px-1 font-bb-mono text-[10px] leading-none text-bb-muted',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/** True on Apple platforms (shows the Cmd glyph instead of Ctrl). */
export const isMac = () =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');

/**
 * On/off switch (role=switch).
 * @param {{ id?:string, checked:boolean, onChange:(v:boolean)=>void, disabled?:boolean, label?:string, labelledBy?:string, describedBy?:string }} p
 */
export function Switch({ id, checked, onChange, disabled, label, labelledBy, describedBy }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={!!checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-200 ease-out',
        'disabled:pointer-events-none disabled:opacity-50',
        checked ? 'bg-bb-accent' : 'bg-bb-panel-3 ring-1 ring-inset ring-bb-border-strong',
      )}
    >
      <span
        className={cx(
          'pointer-events-none inline-block h-3 w-3 rounded-full transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          checked ? 'translate-x-[14px] bg-white' : 'translate-x-0.5 bg-bb-muted',
        )}
      />
    </button>
  );
}

/**
 * Native select with a dark skin.
 * options: [{ value, label, disabled? }] or groups [{ group, options:[...] }].
 * @param {{ id?:string, value:string, onChange:(v:string)=>void, options:any[], disabled?:boolean, ariaLabel?:string, className?:string, placeholder?:string }} p
 */
export function Select({ id, value, onChange, options, disabled, ariaLabel, className, placeholder }) {
  const opt = (o) => (
    <option key={o.value} value={o.value} disabled={o.disabled}>
      {o.label}
    </option>
  );
  return (
    <div className={cx('relative min-w-0', className)}>
      <select
        id={id}
        value={value ?? ''}
        aria-label={ariaLabel}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={cx(fieldClass, 'cursor-pointer appearance-none truncate pr-6')}
      >
        {placeholder != null && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {options.map((o, i) =>
          o.group ? (
            <optgroup key={o.group + i} label={o.group}>
              {o.options.map(opt)}
            </optgroup>
          ) : (
            opt(o)
          ),
        )}
      </select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-1.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-bb-muted" />
    </div>
  );
}

/** Trim float noise to the step's decimals without moving the value onto a different grid. */
const fixTo = (x, step) => {
  const d = Math.max(0, Math.min(10, (String(step).split('.')[1] || '').length));
  return Number(x.toFixed(d));
};
const clean = (x) => (Number.isFinite(x) ? Number(x.toFixed(10)) : x);

/**
 * Number input that lets the user type freely and commits parsed values.
 * `scale` shows value * scale (e.g. 100 for fractions shown as %). Empty input commits null when `nullable`.
 * @param {{ id?:string, value:number|null, onChange:(v:number|null)=>void, min?:number, max?:number, step?:number,
 *   scale?:number, prefix?:string, suffix?:string, nullable?:boolean, placeholder?:string, ariaLabel?:string,
 *   disabled?:boolean, className?:string }} p
 */
export function NumberField({
  id, value, onChange, min, max, step, scale = 1, prefix, suffix, nullable = false, placeholder, ariaLabel, disabled, className,
}) {
  const shown = value == null || !Number.isFinite(value) ? '' : String(clean(value * scale));
  const [text, setText] = useState(shown);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(shown);
  }, [shown, focused]);

  const clamp = (x) => {
    let y = x;
    if (min != null) y = Math.max(min, y);
    if (max != null) y = Math.min(max, y);
    return y;
  };
  const parse = (t) => {
    const s = String(t).trim().replace(/,/g, '').replace(/%$/, '');
    if (s === '') return nullable ? null : undefined;
    const n = Number(s);
    return Number.isFinite(n) ? clean(n / scale) : undefined;
  };
  const commit = (t, final) => {
    const v = parse(t);
    if (v === undefined) {
      if (final) setText(shown);
      return;
    }
    if (v === null) return onChange(null);
    const c = final ? clamp(v) : v;
    if (final && min != null && max != null) setText(String(clean(c * scale)));
    // While typing, only report values inside the range so a half-typed number never reaches the engine.
    if (final || ((min == null || v >= min) && (max == null || v <= max))) onChange(c);
  };
  const bump = (dir) => {
    const s = step ?? 1 / scale;
    const base = value ?? min ?? 0;
    const next = clamp(fixTo(base + dir * s, s));
    onChange(next);
    setText(String(clean(next * scale)));
  };

  return (
    <div
      className={cx(
        'flex h-7 min-w-0 items-center gap-1 rounded-[5px] border border-bb-border bg-bb-bg px-2 text-[12px] transition-colors duration-150',
        'hover:border-bb-border-strong focus-within:border-bb-accent',
        disabled && 'pointer-events-none opacity-50',
        className,
      )}
    >
      {prefix && <span className="shrink-0 text-bb-muted">{prefix}</span>}
      <input
        id={id}
        type="text"
        inputMode="decimal"
        aria-label={ariaLabel}
        disabled={disabled}
        value={text}
        placeholder={placeholder}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit(text, true);
        }}
        onChange={(e) => {
          setText(e.target.value);
          commit(e.target.value, false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit(text, true);
          else if (e.key === 'ArrowUp') (e.preventDefault(), bump(1));
          else if (e.key === 'ArrowDown') (e.preventDefault(), bump(-1));
        }}
        className="min-w-0 flex-1 border-0 bg-transparent p-0 text-right text-bb-text tabular-nums outline-none placeholder:text-bb-faint focus-visible:outline-none"
      />
      {suffix && <span className="shrink-0 text-bb-muted">{suffix}</span>}
    </div>
  );
}

/**
 * Slider, reworked from filtering-1's RangeSlider. A number value gives one thumb; a [lo, hi] value gives two.
 * @param {{ min:number, max:number, step?:number, value:number|[number,number], onChange:(v:any)=>void,
 *   format?:(n:number)=>string, labels?:string|[string,string], disabled?:boolean }} p
 */
export function RangeSlider({ min, max, step = 1, value, onChange, format = String, labels = 'Value', disabled }) {
  const trackRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const dual = Array.isArray(value);
  const vals = dual ? value : [value];
  const names = Array.isArray(labels) ? labels : [labels, labels];
  const span = max - min || 1;

  const snap = (n) => Math.min(max, Math.max(min, fixTo(min + Math.round((n - min) / step) * step, step)));
  const pctOf = (n) => Math.min(100, Math.max(0, ((n - min) / span) * 100));
  const fromClientX = (clientX) => {
    const el = trackRef.current;
    if (!el) return min;
    const r = el.getBoundingClientRect();
    if (r.width === 0) return min;
    return snap(min + ((clientX - r.left) / r.width) * span);
  };
  const move = (index, next) => {
    if (!dual) return next !== value && onChange(next);
    const [lo, hi] = value;
    if (index === 0) onChange([Math.min(next, hi), hi]);
    else onChange([lo, Math.max(next, lo)]);
  };

  const thumb = (index) => ({
    key: index,
    role: 'slider',
    tabIndex: disabled ? -1 : 0,
    'aria-label': names[index],
    'aria-valuemin': min,
    'aria-valuemax': max,
    'aria-valuenow': vals[index],
    'aria-valuetext': format(vals[index]),
    style: { left: `${pctOf(vals[index])}%`, touchAction: 'none' },
    onPointerDown: (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus({ preventScroll: true });
      setDrag(index);
    },
    onPointerMove: (e) => {
      if (drag !== index) return;
      move(index, fromClientX(e.clientX));
    },
    onLostPointerCapture: () => setDrag(null),
    onPointerUp: (e) => {
      e.currentTarget.releasePointerCapture(e.pointerId);
      setDrag(null);
    },
    onKeyDown: (e) => {
      const page = Math.max(step, Math.round(span / 10 / step) * step);
      const cur = vals[index];
      let next = null;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = cur - step;
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = cur + step;
      else if (e.key === 'PageDown') next = cur - page;
      else if (e.key === 'PageUp') next = cur + page;
      else if (e.key === 'Home') next = min;
      else if (e.key === 'End') next = max;
      if (next === null) return;
      e.preventDefault();
      move(index, snap(next));
    },
    className: cx(
      'absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 cursor-grab rounded-full border-2 border-bb-accent bg-bb-bg',
      'transition-[box-shadow] duration-150 ease-out hover:shadow-[0_0_0_4px_var(--bb-accent-soft)] motion-reduce:transition-none',
      drag === index && 'cursor-grabbing shadow-[0_0_0_4px_var(--bb-accent-soft)]',
    ),
  });

  const lo = dual ? pctOf(vals[0]) : 0;
  const hi = pctOf(dual ? vals[1] : vals[0]);
  return (
    <div
      ref={trackRef}
      aria-disabled={disabled || undefined}
      onPointerDown={(e) => {
        if (disabled) return;
        const next = fromClientX(e.clientX);
        const idx = !dual ? 0 : Math.abs(next - vals[0]) <= Math.abs(next - vals[1]) ? 0 : 1;
        move(idx, next);
      }}
      className={cx('relative h-4 w-full cursor-pointer touch-none select-none', disabled && 'pointer-events-none opacity-50')}
    >
      <span className="absolute top-1/2 h-[3px] w-full -translate-y-1/2 rounded-full bg-bb-panel-3" />
      <span className="absolute top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-bb-accent" style={{ left: `${lo}%`, width: `${hi - lo}%` }} />
      {vals.map((_, i) => {
        const { key, ...rest } = thumb(i);
        return <div key={key} {...rest} />;
      })}
    </div>
  );
}

/**
 * Segmented control (radio group) for 2-4 short options.
 * @param {{ value:string, onChange:(v:string)=>void, options:{value:string,label:string,title?:string}[], ariaLabel?:string }} p
 */
export function Segmented({ value, onChange, options, ariaLabel }) {
  const refs = useRef([]);
  const idx = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex h-7 w-full rounded-[5px] border border-bb-border bg-bb-bg p-0.5">
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => (refs.current[i] = el)}
            type="button"
            role="radio"
            aria-checked={on}
            title={o.title}
            tabIndex={i === idx ? 0 : -1}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => {
              const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
              if (!d) return;
              e.preventDefault();
              const n = (i + d + options.length) % options.length;
              onChange(options[n].value);
              refs.current[n]?.focus();
            }}
            className={cx(
              'min-w-0 flex-1 cursor-pointer truncate rounded-[3px] px-1.5 text-[11px] font-medium transition-colors duration-150',
              on ? 'bg-bb-panel-3 text-bb-text shadow-[inset_0_0_0_1px_var(--bb-border-strong)]' : 'text-bb-muted hover:text-bb-text-2',
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Label + control row (from settings-form-1's SettingsRow, compacted).
 * `inline` puts the control on the right of the label; otherwise it goes below.
 * @param {{ label:string, hint?:string, htmlFor?:string, inline?:boolean, aside?:any, children:any }} p
 */
export function Field({ label, hint, htmlFor, inline = true, aside, children }) {
  const hintId = useId();
  return (
    <div className={cx(inline ? 'flex items-center justify-between gap-3' : 'flex flex-col gap-1.5')}>
      <div className={cx('min-w-0', inline && 'flex-1')}>
        <div className="flex items-center justify-between gap-2">
          {htmlFor ? (
            <label htmlFor={htmlFor} className="block truncate text-[12px] text-bb-text-2">
              {label}
            </label>
          ) : (
            <span className="block truncate text-[12px] text-bb-text-2">{label}</span>
          )}
          {aside}
        </div>
        {hint && (
          <p id={hintId} className="mt-0.5 text-[11px] leading-snug text-bb-faint">
            {hint}
          </p>
        )}
      </div>
      <div className={cx(inline ? 'w-[132px] shrink-0' : 'w-full')}>{children}</div>
    </div>
  );
}
