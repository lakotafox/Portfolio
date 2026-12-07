// App frame, reworked from PUDDL3 app-shell-7 (header / sidebar / main with scroll fades, mobile drawer)
// and app-sidebar-4 (dense nav items). Props per CONTRACT 11.
import { createElement, isValidElement, useCallback, useEffect, useRef, useState } from 'react';
import { PanelLeft, X } from 'lucide-react';
import { cx } from './controls.jsx';

function useScrollFade() {
  const ref = useRef(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { scrollTop, scrollHeight, clientHeight } = el;
    setEdges({ start: scrollTop > 1, end: Math.ceil(scrollTop + clientHeight) < scrollHeight - 1 });
  }, []);
  useEffect(() => {
    update();
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [update]);
  return { ref, edges, onScroll: update };
}

/** Renders a tab icon given as a component (lucide) or as an element. */
function TabIcon({ icon }) {
  if (!icon) return null;
  if (isValidElement(icon)) return icon;
  return createElement(icon, { 'aria-hidden': true, className: 'h-3.5 w-3.5 shrink-0' });
}

const Fade = ({ show, side }) => (
  <div
    aria-hidden="true"
    className={cx(
      'pointer-events-none absolute inset-x-0 h-6 transition-opacity duration-200 ease-out',
      side === 'top' ? 'top-0 bg-gradient-to-b from-bb-panel to-transparent' : 'bottom-0 bg-gradient-to-t from-bb-panel to-transparent',
      show ? 'opacity-100' : 'opacity-0',
    )}
  />
);

/**
 * @param {{ header?:any, left?:any, tabs?:{id:string,label:string,icon?:any}[], activeTab?:string,
 *   onTab?:(id:string)=>void, children?:any }} props
 */
export default function Shell({ header, left, tabs = [], activeTab, onTab, children }) {
  const side = useScrollFade();
  const [drawer, setDrawer] = useState(false);
  const [drawerShown, setDrawerShown] = useState(false);
  const drawerRef = useRef(null);
  const triggerRef = useRef(null);
  const tabRefs = useRef({});

  const closeDrawer = useCallback(() => {
    setDrawerShown(false);
    setTimeout(() => setDrawer(false), 180);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!drawer) return;
    const f = requestAnimationFrame(() => setDrawerShown(true));
    const onKey = (e) => {
      if (e.key === 'Escape') closeDrawer();
    };
    document.addEventListener('keydown', onKey);
    drawerRef.current?.querySelector('button, input, select, [tabindex]:not([tabindex="-1"])')?.focus({ preventScroll: true });
    return () => {
      cancelAnimationFrame(f);
      document.removeEventListener('keydown', onKey);
    };
  }, [drawer, closeDrawer]);

  const onTabKey = (e, i) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    let n = null;
    if (d) n = (i + d + tabs.length) % tabs.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = tabs.length - 1;
    if (n === null) return;
    e.preventDefault();
    onTab?.(tabs[n].id);
    tabRefs.current[tabs[n].id]?.focus();
  };

  const active = activeTab ?? tabs[0]?.id;

  return (
    <div className="dark relative flex h-dvh w-full flex-col overflow-hidden bg-bb-bg font-bb text-[13px] text-bb-text">
      <header className="relative z-20 flex h-12 shrink-0 items-center gap-2 border-b border-bb-border bg-bb-panel pl-2 pr-3">
        {left && (
          <button
            ref={triggerRef}
            type="button"
            aria-label="Open settings"
            aria-expanded={drawer}
            onClick={() => setDrawer(true)}
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-bb-muted hover:bg-bb-panel-2 hover:text-bb-text lg:hidden"
          >
            <PanelLeft aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
        <div className="flex h-full min-w-0 flex-1 items-center">{header}</div>
      </header>

      <div className="flex min-h-0 flex-1">
        {left && (
          <aside aria-label="Backtest settings" className="relative hidden w-[320px] shrink-0 flex-col border-r border-bb-border bg-bb-panel lg:flex">
            <div ref={side.ref} onScroll={side.onScroll} className="h-full overflow-y-auto overscroll-contain">
              <div>{left}</div>
            </div>
            <Fade show={side.edges.start} side="top" />
            <Fade show={side.edges.end} side="bottom" />
          </aside>
        )}

        <main className="flex min-w-0 flex-1 flex-col">
          {tabs.length > 0 && (
            <div className="flex h-9 shrink-0 items-stretch border-b border-bb-border bg-bb-panel">
              <div role="tablist" aria-label="Views" className="flex min-w-0 flex-1 items-stretch overflow-x-auto px-1.5 [scrollbar-width:none]">
                {tabs.map((t, i) => {
                  const on = t.id === active;
                  return (
                    <button
                      key={t.id}
                      ref={(el) => (tabRefs.current[t.id] = el)}
                      id={`bb-tab-${t.id}`}
                      type="button"
                      role="tab"
                      aria-selected={on}
                      aria-controls="bb-tabpanel"
                      tabIndex={on ? 0 : -1}
                      onClick={() => onTab?.(t.id)}
                      onKeyDown={(e) => onTabKey(e, i)}
                      className={cx(
                        'relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-3 text-[12px] font-medium whitespace-nowrap transition-colors duration-150 [outline-offset:-2px]',
                        on ? 'text-bb-text' : 'text-bb-muted hover:text-bb-text-2',
                      )}
                    >
                      <TabIcon icon={t.icon} />
                      {t.label}
                      <span
                        aria-hidden="true"
                        className={cx(
                          'absolute inset-x-2 bottom-0 h-[2px] rounded-t-full transition-opacity duration-150',
                          on ? 'bg-bb-accent opacity-100' : 'opacity-0',
                        )}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div
            id="bb-tabpanel"
            role={tabs.length ? 'tabpanel' : undefined}
            aria-labelledby={tabs.length ? `bb-tab-${active}` : undefined}
            className="relative min-h-0 flex-1 overflow-auto"
          >
            {children}
          </div>
        </main>
      </div>

      {left && drawer && (
        <div className="lg:hidden">
          <button
            type="button"
            tabIndex={-1}
            aria-label="Close settings overlay"
            onClick={closeDrawer}
            className={cx(
              'absolute inset-0 z-30 cursor-default bg-black/50 backdrop-blur-[2px] transition-opacity duration-200 ease-out motion-reduce:transition-none',
              drawerShown ? 'opacity-100' : 'opacity-0',
            )}
          />
          <aside
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Backtest settings"
            className={cx(
              'absolute inset-y-0 left-0 z-40 flex w-[320px] max-w-[88%] flex-col border-r border-bb-border bg-bb-panel shadow-[0_16px_48px_-12px_rgba(0,0,0,0.6)]',
              'transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
              drawerShown ? 'translate-x-0' : '-translate-x-full',
            )}
          >
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-bb-border pl-3 pr-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-bb-muted">Settings</span>
              <button
                type="button"
                aria-label="Close settings"
                onClick={closeDrawer}
                className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[5px] text-bb-muted hover:bg-bb-panel-2 hover:text-bb-text"
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{left}</div>
          </aside>
        </div>
      )}
    </div>
  );
}
