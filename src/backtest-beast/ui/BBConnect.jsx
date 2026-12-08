// Backtest Beast engine connect flow (CONTRACT.md section 16): the TopBar chip and the 4-digit PIN dialog.
// The PIN boxes are reworked from PUDDL3 auth-6 (one-character inputs, auto-advance, Backspace/arrow moves,
// paste of the whole code); dark terminal styling, auto-submit on the 4th digit, tries-left and lockout lines.
import { useEffect, useId, useRef, useState } from 'react';
import { Cpu, Loader2, LogOut, MonitorSmartphone, X } from 'lucide-react';
import { buttonClass, cx, primaryButtonClass } from './controls.jsx';
import { num } from './format.js';

const LEN = 4;
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** "24 threads · 128 GB · 2 jobs" from a /status or /where record. */
export function machineLine(info, { jobs } = {}) {
  if (!info) return '';
  const parts = [];
  if (Number.isFinite(info.threads)) parts.push(`${info.threads} threads`);
  if (Number.isFinite(info.ramGB)) parts.push(`${num(info.ramGB, 0)} GB`);
  const j = Number.isFinite(jobs) ? jobs : Number.isFinite(info.jobs) ? info.jobs : Number.isFinite(info.jobsRunning) ? info.jobsRunning : null;
  if (j != null) parts.push(`${j} ${j === 1 ? 'job' : 'jobs'}`);
  return parts.join(' · ');
}

/**
 * TopBar chip. phase: 'checking' | 'offline' | 'online' (BB up, not logged in) | 'connecting' | 'connected'.
 * @param {{ phase:string, info?:object|null, jobs?:number, onClick:()=>void }} props
 */
export function BBChip({ phase, info, jobs, onClick }) {
  const connected = phase === 'connected';
  const dot = connected ? 'bg-bb-up' : phase === 'online' ? 'bg-bb-accent' : phase === 'connecting' || phase === 'checking' ? 'bg-bb-warn' : 'bg-bb-faint';
  const detail = connected
    ? machineLine(info, { jobs })
    : phase === 'online' ? 'online · enter PIN'
      : phase === 'connecting' ? 'connecting…'
        : phase === 'checking' ? 'checking…'
          : 'offline · in browser';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="dialog"
      aria-label={`Backtest Beast engine: ${connected ? `connected, ${detail}` : detail}`}
      title={connected ? 'Running on BB. Click for details or to disconnect.' : 'Run everything on BB with your PIN.'}
      className={cx(
        'inline-flex h-8 min-w-0 shrink items-center gap-2 rounded-[6px] border px-2.5 text-[11px] transition-colors duration-150',
        connected ? 'border-bb-up/40 bg-[var(--bb-up-soft)] hover:border-bb-up/70' : 'border-bb-border bg-bb-bg hover:border-bb-border-strong hover:bg-bb-panel-2',
      )}
    >
      <span className="relative flex h-2 w-2 shrink-0">
        {connected && <span className="absolute inset-0 animate-ping rounded-full bg-bb-up opacity-40 motion-reduce:animate-none" />}
        <span className={cx('relative h-2 w-2 rounded-full', dot)} />
      </span>
      <span className="shrink-0 font-semibold text-bb-text">BB</span>
      <span className="hidden min-w-0 truncate tabular-nums text-bb-muted lg:inline">{detail}</span>
    </button>
  );
}

function useCountdown(ms) {
  const [left, setLeft] = useState(ms);
  useEffect(() => {
    setLeft(ms);
    if (!(ms > 0)) return undefined;
    const end = Date.now() + ms;
    const t = setInterval(() => {
      const l = Math.max(0, end - Date.now());
      setLeft(l);
      if (!l) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [ms]);
  return left;
}

const mmss = (ms) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * PIN dialog (or, when connected, the engine details with a Disconnect button).
 * @param {{ open:boolean, onClose:()=>void, onSubmit:(pin:string)=>void, busy?:boolean, error?:{code?:string, message:string, attemptsLeft?:number|null, retryAfterMs?:number|null}|null,
 *   phase:string, info?:object|null, jobs?:number, onDisconnect?:()=>void }} props
 */
export default function PinDialog({ open, onClose, onSubmit, busy = false, error = null, phase, info, jobs, onDisconnect }) {
  const uid = useId();
  const [code, setCode] = useState(() => Array(LEN).fill(''));
  const inputs = useRef([]);
  const dialogRef = useRef(null);
  const connected = phase === 'connected';
  const locked = error?.code === 'locked';
  const lockLeft = useCountdown(locked ? error.retryAfterMs ?? 0 : 0);
  const lockedNow = locked && (error.retryAfterMs == null || lockLeft > 0);
  const offline = phase === 'offline';

  // fresh boxes each time it opens, and after a wrong PIN
  useEffect(() => {
    if (!open) return;
    setCode(Array(LEN).fill(''));
    const t = setTimeout(() => inputs.current[0]?.focus(), 30);
    return () => clearTimeout(t);
  }, [open, error]);

  if (!open) return null;

  const focusAt = (i) => inputs.current[Math.max(0, Math.min(LEN - 1, i))]?.focus();
  const submitIf = (next) => {
    if (next.every(Boolean) && !busy && !lockedNow) onSubmit(next.join(''));
  };
  const setAt = (i, v) => {
    const next = [...code];
    next[i] = v;
    setCode(next);
    return next;
  };
  const onInput = (i, e) => {
    let digits = e.target.value.replace(/\D/g, '');
    if (!digits) { setAt(i, ''); return; }
    if (digits.length === 2 && code[i]) digits = digits.replace(code[i], ''); // typed into a filled box: keep the new digit
    if (digits.length > 1) { fill(digits, i); return; } // autofill / IME put several digits in one box
    const next = setAt(i, digits);
    if (i < LEN - 1) focusAt(i + 1);
    submitIf(next);
  };
  const fill = (digits, from = 0) => {
    const next = [...code];
    for (let k = 0; k < digits.length && from + k < LEN; k++) next[from + k] = digits[k];
    setCode(next);
    focusAt(Math.min(from + digits.length, LEN - 1));
    submitIf(next);
  };
  const onKey = (i, e) => {
    if (e.key === 'Backspace' && !code[i] && i > 0) { e.preventDefault(); setAt(i - 1, ''); focusAt(i - 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); focusAt(i - 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); focusAt(i + 1); }
    else if (e.key === 'Enter') { e.preventDefault(); submitIf(code); }
  };
  const onPaste = (e) => {
    const digits = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, LEN);
    e.preventDefault();
    if (digits) fill(digits, 0);
  };
  const onDialogKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key !== 'Tab') return;
    const nodes = Array.from(dialogRef.current?.querySelectorAll(FOCUSABLE) ?? []);
    if (!nodes.length) return;
    const first = nodes[0], last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const errLine = !error ? null
    : locked ? (lockedNow && error.retryAfterMs != null ? `Too many wrong PINs. Try again in ${mmss(lockLeft)}.` : lockedNow ? error.message : 'You can try again now.')
      : error.message;
  const tries = error?.code === 'wrong-pin' && Number.isFinite(error.attemptsLeft) ? error.attemptsLeft : null;

  return (
    <div className="dark fixed inset-0 z-50">
      <button type="button" tabIndex={-1} aria-label="Close" onClick={onClose} className="absolute inset-0 cursor-default bg-black/55 backdrop-blur-[2px]" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${uid}-t`}
        aria-describedby={`${uid}-d`}
        onKeyDown={onDialogKey}
        className="absolute left-1/2 top-[16%] w-[calc(100%-2rem)] max-w-[400px] -translate-x-1/2 overflow-hidden rounded-[10px] border border-bb-border-strong bg-bb-panel shadow-[0_24px_64px_-16px_rgba(0,0,0,0.7)]"
      >
        <div className="flex items-center gap-2.5 border-b border-bb-border px-4 py-3">
          <span aria-hidden="true" className={cx('flex h-7 w-7 items-center justify-center rounded-[6px] ring-1 ring-inset', connected ? 'bg-[var(--bb-up-soft)] ring-bb-up/40' : 'bg-bb-panel-3 ring-bb-border-strong')}>
            <Cpu className={cx('h-4 w-4', connected ? 'text-bb-up' : 'text-bb-accent')} />
          </span>
          <div className="min-w-0">
            <h2 id={`${uid}-t`} className="text-[13px] font-semibold text-bb-text">Backtest Beast engine</h2>
            <p className="truncate text-[11px] tabular-nums text-bb-muted">
              {connected ? `Connected · ${machineLine(info, { jobs }) || 'BB'}` : offline ? 'BB is offline' : info?.online ? `BB online · ${machineLine(info)}` : 'Checking BB…'}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="ml-auto inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[5px] text-bb-muted hover:bg-bb-panel-2 hover:text-bb-text">
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>

        {connected ? (
          <div className="space-y-3 px-4 py-4 text-[12px]">
            <p id={`${uid}-d`} className="leading-snug text-bb-text-2">
              Data loads, backtests, optimizer runs, walk-forward and Monte Carlo now run on BB. Close the tab or disconnect to go back to the browser engine.
            </p>
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[6px] border border-bb-border bg-bb-border text-[11px] tabular-nums">
              {[
                ['Threads', info?.threads ?? '—'],
                ['RAM', Number.isFinite(info?.ramGB) ? `${num(info.ramGB, 0)} GB${Number.isFinite(info?.freeRamGB) ? ` (${num(info.freeRamGB, 0)} free)` : ''}` : '—'],
                ['Jobs running', Number.isFinite(jobs) ? jobs : info?.jobs ?? '—'],
                ['Version', info?.version || '—'],
              ].map(([k, v]) => (
                <div key={k} className="bg-bb-panel px-3 py-2">
                  <dt className="text-bb-muted">{k}</dt>
                  <dd className="mt-0.5 text-[13px] font-semibold text-bb-text">{v}</dd>
                </div>
              ))}
            </dl>
            <div className="flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={onDisconnect}><LogOut aria-hidden="true" className="h-3.5 w-3.5" />Disconnect</button>
              <button type="button" className={primaryButtonClass} onClick={onClose}>Done</button>
            </div>
          </div>
        ) : (
          <form className="px-4 pb-4 pt-4" onSubmit={(e) => { e.preventDefault(); submitIf(code); }}>
            <p id={`${uid}-d`} className="text-[12px] leading-snug text-bb-text-2">
              Enter the 4-digit PIN to run everything on BB (24 threads, 128 GB). Without it, Backtest Beast runs in this browser.
            </p>
            <fieldset className="mt-4" disabled={busy || lockedNow}>
              <legend className="sr-only">4-digit PIN</legend>
              <div className="flex justify-center gap-2.5" onPaste={onPaste}>
                {code.map((d, i) => (
                  <input
                    key={i}
                    ref={(el) => { inputs.current[i] = el; }}
                    type="password"
                    inputMode="numeric"
                    autoComplete={i === 0 ? 'one-time-code' : 'off'}
                    pattern="[0-9]*"
                    maxLength={LEN}
                    value={d}
                    aria-label={`PIN digit ${i + 1} of ${LEN}`}
                    aria-invalid={error && !locked ? true : undefined}
                    onChange={(e) => onInput(i, e)}
                    onKeyDown={(e) => onKey(i, e)}
                    onFocus={(e) => e.target.select()}
                    className={cx(
                      'h-14 w-12 rounded-[8px] border bg-bb-bg text-center font-bb-mono text-[22px] font-semibold text-bb-text outline-none transition-colors',
                      'focus:border-bb-accent focus:ring-4 focus:ring-[var(--bb-accent-soft)] disabled:opacity-50',
                      error && !locked && !d ? 'border-bb-down/60' : d ? 'border-bb-border-strong' : 'border-bb-border',
                    )}
                  />
                ))}
              </div>
            </fieldset>
            <div className="mt-3 min-h-[34px] text-center text-[12px] leading-snug" aria-live="polite">
              {busy && <span className="inline-flex items-center gap-1.5 text-bb-muted"><Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />Checking the PIN…</span>}
              {!busy && errLine && (
                <p role={locked ? 'status' : 'alert'} className={locked ? 'text-bb-warn' : 'text-bb-down'}>
                  {errLine}
                  {tries != null && tries <= 2 && <span className="block text-[11px] text-bb-muted">After {tries === 0 ? 'this' : `${tries} more`} wrong {tries === 1 ? 'try' : 'tries'} BB locks logins from here for 15 minutes.</span>}
                </p>
              )}
              {!busy && !errLine && offline && <p className="text-bb-muted">BB has not checked in for a while. You can still try, or keep using the browser engine.</p>}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] text-bb-faint"><MonitorSmartphone aria-hidden="true" className="h-3.5 w-3.5" />Paste works too</span>
              <button type="button" className={cx(buttonClass, 'ml-auto')} onClick={onClose}>Use browser</button>
              <button type="submit" className={primaryButtonClass} disabled={busy || lockedNow || !code.every(Boolean)}>Connect</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
