// Ctrl/Cmd+K palette, reworked from PUDDL3 command-menu-1: controlled (`open`/`onClose`; TopBar owns the hotkey),
// commands come from props, and typing also searches symbols through `searchSymbols(q)`.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Loader2, Search, TrendingUp, Zap } from 'lucide-react';
import { Kbd, cx } from './controls.jsx';

const EXIT_MS = 140;
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

const matches = (c, q) => !q || `${c.label} ${c.group ?? ''}`.toLowerCase().includes(q);

/**
 * @param {{ open:boolean, onClose:()=>void,
 *   commands?:{id:string,label:string,group?:string,shortcut?:string,run:()=>void}[],
 *   searchSymbols?:(q:string)=>Promise<{symbol:string,name?:string,exchange?:string,type?:string,source?:string}[]>,
 *   onPickSymbol?:(r:object)=>void }} props
 */
export default function CommandMenu({ open, onClose, commands = [], searchSymbols, onPickSymbol }) {
  const uid = useId();
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const dialogRef = useRef(null);
  const returnFocus = useRef(null);
  const reqId = useRef(0);

  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [symbols, setSymbols] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Mount / unmount with a short exit animation.
  useEffect(() => {
    if (open) {
      returnFocus.current = document.activeElement;
      setMounted(true);
      const f = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(f);
    }
    setShown(false);
    const t = setTimeout(() => {
      setMounted(false);
      setQuery('');
      setSymbols([]);
      setError('');
      setActive(0);
      if (returnFocus.current?.isConnected) returnFocus.current.focus?.({ preventScroll: true });
    }, EXIT_MS);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (mounted && open) inputRef.current?.focus({ preventScroll: true });
  }, [mounted, open]);

  // Debounced symbol search; stale replies are dropped.
  useEffect(() => {
    const q = query.trim();
    if (!open || !searchSymbols || q.length < 1) {
      reqId.current++;
      setSymbols([]);
      setLoading(false);
      setError('');
      return;
    }
    const id = ++reqId.current;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const res = await searchSymbols(q);
        if (id !== reqId.current) return;
        setSymbols(Array.isArray(res) ? res.slice(0, 20) : []);
        setError('');
      } catch (e) {
        if (id !== reqId.current) return;
        setSymbols([]);
        setError(e?.message || 'Symbol search failed');
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    }, 180);
    return () => clearTimeout(t);
  }, [query, open, searchSymbols]);

  // One flat list of rows, grouped for display: Symbols first (when searching), then command groups in given order.
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out = symbols.map((s, i) => ({
      kind: 'symbol',
      id: `sym-${s.source ?? ''}-${s.symbol}-${i}`,
      group: 'Symbols',
      label: s.symbol,
      detail: [s.name, s.exchange, s.type].filter(Boolean).join(' · '),
      data: s,
    }));
    const groups = [];
    for (const c of commands) if (!groups.includes(c.group ?? 'Commands')) groups.push(c.group ?? 'Commands');
    for (const g of groups) {
      for (const c of commands) {
        if ((c.group ?? 'Commands') === g && matches(c, q)) out.push({ kind: 'command', id: `cmd-${c.id}`, group: g, label: c.label, shortcut: c.shortcut, data: c });
      }
    }
    return out;
  }, [symbols, commands, query]);

  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  // Keep the active row in view.
  useEffect(() => {
    const scroller = listRef.current;
    const row = scroller?.querySelector('[data-active="true"]');
    if (!scroller || !row) return;
    const a = scroller.getBoundingClientRect(), b = row.getBoundingClientRect();
    if (b.top < a.top) scroller.scrollTop -= a.top - b.top;
    else if (b.bottom > a.bottom) scroller.scrollTop += b.bottom - a.bottom;
  }, [active, rows]);

  const pick = useCallback(
    (row) => {
      if (!row) return;
      onClose?.();
      if (row.kind === 'symbol') onPickSymbol?.(row.data);
      else row.data.run?.();
    },
    [onClose, onPickSymbol],
  );

  if (!mounted) return null;

  const activeRow = rows[active];
  const onInputKey = (e) => {
    const n = rows.length;
    if (e.key === 'ArrowDown') (e.preventDefault(), n && setActive((i) => (i + 1) % n));
    else if (e.key === 'ArrowUp') (e.preventDefault(), n && setActive((i) => (i - 1 + n) % n));
    else if (e.key === 'Home' && !query) (e.preventDefault(), setActive(0));
    else if (e.key === 'End' && !query) (e.preventDefault(), setActive(Math.max(0, n - 1)));
    else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      pick(activeRow);
    }
  };
  const onDialogKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose?.();
      return;
    }
    if (e.key !== 'Tab') return;
    const nodes = Array.from(dialogRef.current?.querySelectorAll(FOCUSABLE) ?? []);
    if (!nodes.length) return;
    const first = nodes[0], last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
    else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
  };

  let lastGroup = null;
  return (
    <div className="dark fixed inset-0 z-50">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close menu"
        onClick={onClose}
        className={cx(
          'absolute inset-0 cursor-default bg-black/55 backdrop-blur-[2px] transition-opacity ease-[cubic-bezier(0.23,1,0.32,1)]',
          shown ? 'opacity-100 duration-200' : 'opacity-0 duration-[140ms]',
        )}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-title`}
        onKeyDown={onDialogKey}
        className={cx(
          'absolute left-1/2 top-[12%] flex max-h-[72%] w-[calc(100%-2rem)] max-w-[600px] -translate-x-1/2 flex-col overflow-hidden rounded-[10px] border border-bb-border-strong bg-bb-panel',
          'shadow-[0_24px_64px_-16px_rgba(0,0,0,0.7)] transition-[opacity,transform] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:scale-100 motion-reduce:transition-opacity',
          shown ? 'scale-100 opacity-100 duration-200' : 'scale-[0.97] opacity-0 duration-[140ms]',
        )}
      >
        <h2 id={`${uid}-title`} className="sr-only">
          Search symbols or run a command
        </h2>
        <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-bb-border px-3.5">
          {loading ? (
            <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin text-bb-muted motion-reduce:animate-none" />
          ) : (
            <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-bb-muted" />
          )}
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls={`${uid}-list`}
            aria-activedescendant={activeRow ? `${uid}-${activeRow.id}` : undefined}
            aria-autocomplete="list"
            aria-label="Search symbols or run a command"
            value={query}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKey}
            placeholder="Search a symbol (AAPL, BTCUSDT, ^GSPC, EURUSD=X) or a command"
            className="h-9 min-w-0 flex-1 bg-transparent text-[13px] text-bb-text placeholder:text-bb-faint focus:outline-none focus-visible:outline-none"
          />
          <Kbd>esc</Kbd>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {rows.length > 0 ? (
            <div id={`${uid}-list`} role="listbox" aria-label="Results">
              {rows.map((row, index) => {
                const head = row.group !== lastGroup ? row.group : null;
                lastGroup = row.group;
                const on = index === active;
                const Icon = row.kind === 'symbol' ? TrendingUp : Zap;
                return (
                  <div key={row.id}>
                    {head && (
                      <p className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-bb-faint first:pt-1">{head}</p>
                    )}
                    <button
                      id={`${uid}-${row.id}`}
                      role="option"
                      aria-selected={on}
                      data-active={on}
                      type="button"
                      tabIndex={-1}
                      onPointerMove={() => active !== index && setActive(index)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        pick(row);
                      }}
                      className={cx(
                        'flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-[6px] px-2 text-left transition-colors duration-100',
                        on ? 'bg-bb-panel-3' : 'bg-transparent',
                      )}
                    >
                      <Icon aria-hidden="true" className={cx('h-3.5 w-3.5 shrink-0', on ? 'text-bb-accent' : 'text-bb-faint')} />
                      <span className={cx('shrink-0 text-[12px] font-medium text-bb-text', row.kind === 'symbol' && 'font-bb-mono')}>{row.label}</span>
                      {row.detail && <span className="min-w-0 flex-1 truncate text-[11px] text-bb-muted">{row.detail}</span>}
                      {!row.detail && <span className="flex-1" />}
                      {row.data?.source && row.kind === 'symbol' && (
                        <span className="shrink-0 rounded-[3px] bg-bb-panel-2 px-1 py-px text-[10px] text-bb-muted">{row.data.source}</span>
                      )}
                      {row.shortcut && <Kbd>{row.shortcut}</Kbd>}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center px-3 py-8 text-center">
              <p className="text-[12px] font-medium text-bb-text-2">
                {loading ? 'Searching…' : query.trim() ? `Nothing matches "${query.trim()}"` : 'Type to search symbols'}
              </p>
              {error ? (
                <p className="mt-1 max-w-sm text-[11px] text-bb-down">{error}</p>
              ) : (
                !loading && (
                  <p className="mt-1 max-w-sm text-[11px] text-bb-faint">
                    Stocks, ETFs and indices come from Yahoo; crypto pairs from Binance. A CSV file can be loaded from the settings.
                  </p>
                )
              )}
            </div>
          )}
          {error && rows.length > 0 && <p className="px-2 py-1.5 text-[11px] text-bb-down">{error}</p>}
        </div>

        <div className="flex h-8 shrink-0 items-center gap-3 border-t border-bb-border bg-bb-bg/60 px-3.5 text-[10px] text-bb-faint">
          <span className="hidden items-center gap-1 sm:inline-flex">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            move
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>
              <CornerDownLeft aria-hidden="true" className="h-2.5 w-2.5" />
            </Kbd>
            select
          </span>
          <span className="ml-auto tabular-nums">
            {rows.length} {rows.length === 1 ? 'result' : 'results'}
          </span>
        </div>
      </div>
    </div>
  );
}
