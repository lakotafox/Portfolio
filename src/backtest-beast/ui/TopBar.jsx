// Top bar content (sits inside Shell's 48 px header). Symbol/search trigger from command-menu-1's trigger button,
// brand mark from app-shell-7. Ctrl/Cmd+K opens search, Ctrl/Cmd+Enter runs. Props per CONTRACT 11
// plus an optional `onCancel` (shows a Stop button while running).
import { useEffect, useRef } from 'react';
import { Loader2, Play, Search, Square } from 'lucide-react';
import { Kbd, cx, isMac, primaryButtonClass, buttonClass } from './controls.jsx';
import { pct } from './format.js';

/**
 * @param {{ symbol?:string, name?:string, sourceLabel?:string, interval?:string, onOpenSearch?:()=>void,
 *   onRun?:()=>void, onCancel?:()=>void, running?:boolean, progress?:number|null, status?:string, engine?:any }} props
 *   engine: the Backtest Beast engine chip (ui/BBConnect.jsx BBChip), shown left of Run.
 */
export default function TopBar({ symbol, name, sourceLabel, interval, onOpenSearch, onRun, onCancel, running = false, progress = null, status, engine = null }) {
  const mod = isMac() ? '⌘' : 'Ctrl';
  const latest = useRef({ onOpenSearch, onRun, running });
  latest.current = { onOpenSearch, onRun, running };

  useEffect(() => {
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const { onOpenSearch: open, onRun: run, running: busy } = latest.current;
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        open?.();
      } else if (e.key === 'Enter') {
        // The code editor binds the same keys and calls preventDefault when it handled them: don't run twice.
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (!busy) run?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const hasProgress = running && typeof progress === 'number' && Number.isFinite(progress);
  const p = hasProgress ? Math.min(1, Math.max(0, progress)) : 0;

  return (
    <div className="relative flex h-full min-w-0 flex-1 items-center gap-3">
      <div className="flex shrink-0 items-center gap-2">
        <span aria-hidden="true" className="flex h-6 w-6 items-center justify-center rounded-[5px] bg-bb-panel-3 ring-1 ring-inset ring-bb-border-strong">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="var(--bb-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2 11.5l3.5-4 3 2.5L14 4" />
          </svg>
        </span>
        <span className="hidden text-[13px] font-semibold tracking-[-0.01em] text-bb-text sm:inline">Backtest Beast</span>
      </div>

      <span aria-hidden="true" className="hidden h-5 w-px bg-bb-border sm:block" />

      <button
        type="button"
        onClick={() => onOpenSearch?.()}
        aria-haspopup="dialog"
        aria-label={`Change symbol (${mod}+K). Current: ${symbol || 'none'}`}
        className="group inline-flex h-8 min-w-0 max-w-[460px] shrink cursor-pointer items-center gap-2 rounded-[6px] border border-bb-border bg-bb-bg px-2.5 transition-colors duration-150 hover:border-bb-border-strong hover:bg-bb-panel-2"
      >
        <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-bb-muted group-hover:text-bb-text-2" />
        {symbol ? (
          <>
            <span className="shrink-0 font-bb-mono text-[13px] font-semibold text-bb-text">{symbol}</span>
            {name && <span className="hidden min-w-0 truncate text-[12px] text-bb-muted md:inline">{name}</span>}
          </>
        ) : (
          <span className="text-[12px] text-bb-muted">Search a symbol</span>
        )}
        {(interval || sourceLabel) && (
          <span className="hidden shrink-0 items-center gap-1 sm:inline-flex">
            {interval && (
              <span className="rounded-[3px] bg-bb-panel-3 px-1 py-px font-bb-mono text-[10px] font-medium text-bb-text-2">{interval}</span>
            )}
            {sourceLabel && <span className="rounded-[3px] bg-bb-panel-3 px-1 py-px text-[10px] text-bb-muted">{sourceLabel}</span>}
          </span>
        )}
        <Kbd className="ml-1 hidden md:inline-flex">{mod}K</Kbd>
      </button>

      <div className="min-w-0 flex-1 truncate text-right text-[12px] text-bb-muted" role="status" aria-live="polite">
        {status}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {engine}
        {running && onCancel && (
          <button type="button" onClick={onCancel} className={buttonClass}>
            <Square aria-hidden="true" className="h-3 w-3" />
            Stop
          </button>
        )}
        <button
          type="button"
          onClick={() => onRun?.()}
          disabled={running}
          aria-label={running ? 'Running backtest' : `Run backtest (${mod}+Enter)`}
          className={cx(primaryButtonClass, 'h-8 min-w-[92px] px-3 disabled:opacity-80')}
        >
          {running ? (
            <>
              <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
              <span className="tabular-nums">{hasProgress ? pct(p, 0) : 'Running'}</span>
            </>
          ) : (
            <>
              <Play aria-hidden="true" className="h-3.5 w-3.5 fill-current" />
              Run
              <span className="hidden text-[10px] font-normal opacity-70 md:inline">{mod}↵</span>
            </>
          )}
        </button>
      </div>

      {running && (
        <div
          className="pointer-events-none absolute bottom-[-1px] left-[-8px] right-[-12px] h-[2px] overflow-hidden"
          role="progressbar"
          aria-label="Backtest progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={hasProgress ? Math.round(p * 100) : undefined}
        >
          {hasProgress ? (
            <div className="h-full bg-bb-accent transition-[width] duration-200 ease-out" style={{ width: `${p * 100}%` }} />
          ) : (
            <div className="bb-indeterminate h-full w-2/5 bg-bb-accent" />
          )}
        </div>
      )}
    </div>
  );
}
