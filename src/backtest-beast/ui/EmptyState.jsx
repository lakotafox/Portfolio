// "Nothing run yet" panel, reworked from PUDDL3 empty-state-1: ghost preview (here a faint price chart),
// short headline, starter cards. Props per CONTRACT 11 (+ optional title/body/icon per starter).
import { createElement, isValidElement } from 'react';
import { ArrowRight, LineChart } from 'lucide-react';
import { cx } from './controls.jsx';

// Deterministic ghost candles (no randomness: same picture every render).
const GHOST = Array.from({ length: 48 }, (_, i) => {
  const base = 50 + Math.sin(i / 5) * 14 + i * 0.55 + Math.sin(i * 1.7) * 3;
  const o = base + Math.sin(i * 2.3) * 3;
  const c = base + Math.cos(i * 1.9) * 3;
  return { o, c, h: Math.max(o, c) + 2 + Math.abs(Math.sin(i * 3.1)) * 3, l: Math.min(o, c) - 2 - Math.abs(Math.cos(i * 2.7)) * 3 };
});

function GhostChart() {
  const W = 480, H = 120, lo = 20, hi = 100;
  const y = (v) => H - ((v - lo) / (hi - lo)) * H;
  const step = W / GHOST.length;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-[120px] w-full" preserveAspectRatio="none" aria-hidden="true">
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1="0" x2={W} y1={H * f} y2={H * f} stroke="var(--bb-grid)" strokeWidth="1" />
      ))}
      {GHOST.map((b, i) => {
        const x = i * step + step / 2;
        const up = b.c >= b.o;
        const col = up ? 'var(--bb-up)' : 'var(--bb-down)';
        return (
          <g key={i} opacity={0.18 + (i / GHOST.length) * 0.22}>
            <line x1={x} x2={x} y1={y(b.h)} y2={y(b.l)} stroke={col} strokeWidth="1" />
            <rect x={x - step * 0.3} width={step * 0.6} y={y(Math.max(b.o, b.c))} height={Math.max(1, Math.abs(y(b.o) - y(b.c)))} fill={col} />
          </g>
        );
      })}
    </svg>
  );
}

/**
 * @param {{ starters?:{title:string, body?:string, meta?:string, icon?:any, onPick:()=>void}[], title?:string, body?:string }} props
 */
export default function EmptyState({
  starters = [],
  title = 'No backtest yet',
  body = 'Pick a market and a strategy on the left, then press Run. Or start from one of these.',
}) {
  return (
    <div className="flex h-full min-h-[420px] w-full flex-col overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto flex w-full max-w-[760px] flex-1 flex-col justify-center">
        <div className="relative">
          <div className="pointer-events-none select-none rounded-[8px] border border-bb-border bg-bb-panel p-2">
            <GhostChart />
          </div>
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-b from-transparent to-bb-bg" />
        </div>

        <div className="mt-4 text-center">
          <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-bb-text">{title}</h2>
          <p className="mx-auto mt-1 max-w-[440px] text-[12px] leading-relaxed text-bb-muted">{body}</p>
        </div>

        {starters.length > 0 && (
          <div
            className={cx(
              'mt-4 grid gap-px overflow-hidden rounded-[8px] border border-bb-border bg-bb-border',
              starters.length >= 3 ? 'sm:grid-cols-3' : starters.length === 2 ? 'sm:grid-cols-2' : '',
            )}
          >
            {starters.map((s, i) => (
              <button
                key={s.title + i}
                type="button"
                onClick={s.onPick}
                className="group flex cursor-pointer flex-col justify-start bg-bb-panel p-3 text-left transition-colors duration-150 [outline-offset:-2px] hover:bg-bb-panel-2"
              >
                <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center rounded-[5px] border border-bb-border bg-bb-bg text-bb-text-2">
                  {s.icon ? (isValidElement(s.icon) ? s.icon : createElement(s.icon, { className: 'h-3.5 w-3.5' })) : <LineChart className="h-3.5 w-3.5" />}
                </span>
                <span className="mt-2.5 flex items-center gap-1 text-[12px] font-semibold text-bb-text">
                  {s.title}
                  <ArrowRight
                    aria-hidden="true"
                    className="h-3 w-3 -translate-x-1 text-bb-accent opacity-0 transition-[opacity,transform] duration-150 ease-out group-hover:translate-x-0 group-hover:opacity-100"
                  />
                </span>
                {s.body && <span className="mt-1 block text-[11px] leading-relaxed text-bb-muted">{s.body}</span>}
                {s.meta && <span className="mt-2 block font-bb-mono text-[10px] uppercase tracking-[0.06em] text-bb-faint">{s.meta}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
