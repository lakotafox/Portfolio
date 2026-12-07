// Backtest Beast app: wires the data loaders, the engine worker and the ui/ components together.
//
// URL parameters (hash, or query string as a fallback), see ui/app-util.js:
//   src=binance|coinbase|yahoo  sym=BTCUSDT  int=1d  strat=<preset id>|custom  p=fast:20,slow:50  from/to=YYYY-MM-DD
//   adj=0  cfg=<engine config JSON>  code=<base64url custom code>
//   tab=overview|trades|code|optimize|walkforward|montecarlo|report
//   autorun=1    load the data and run the backtest on open; on the optimize / walkforward / montecarlo tabs it then
//                also runs that tool with its default form
//   lookahead=1  (with autorun, code tab) also run the look-ahead check
//   trade=<id>   (with autorun, trades tab) scroll the price chart to that trade
//   When the autorun sequence has finished, <html data-bb-autorun="done"> is set (for headless screenshots).
// The market / strategy / params part of the hash follows the settings, so the address bar is always a shareable run.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, Code2, Dice5, FileDown, FileUp, ListOrdered, SlidersHorizontal, Waypoints, ShieldCheck, ShieldAlert, Loader2, LineChart } from 'lucide-react';
import Shell from './ui/Shell.jsx';
import TopBar from './ui/TopBar.jsx';
import SettingsPanel, { CUSTOM_ID, paramDefaults } from './ui/SettingsPanel.jsx';
import KpiTiles from './ui/KpiTiles.jsx';
import EmptyState from './ui/EmptyState.jsx';
import CommandMenu from './ui/CommandMenu.jsx';
import PriceChart from './ui/PriceChart.jsx';
import EquityChart from './ui/EquityChart.jsx';
import MonthlyGrid from './ui/MonthlyGrid.jsx';
import TradesTable from './ui/TradesTable.jsx';
import CodeEditor from './ui/CodeEditor.jsx';
import CodeDocs from './ui/CodeDocs.jsx';
import OptimizePanel, { gridOf, normalizeOptForm } from './ui/OptimizePanel.jsx';
import WalkForwardPanel, { defaultWfForm } from './ui/WalkForwardPanel.jsx';
import MonteCarloPanel, { DEFAULT_MC_FORM } from './ui/MonteCarloPanel.jsx';
import { Notice, NeedsRun, Panel, ProgressLine } from './ui/panels.jsx';
import { Switch, buttonClass, cx, primaryButtonClass } from './ui/controls.jsx';
import { date, num } from './ui/format.js';
import { tradesToCsv } from './ui/trades-logic.js';
import {
  DEFAULT_SETTINGS, barsKey, download, equityCsv, jsonReport, loadStoredSettings, numericParams, presetOverlays, readUrlState,
  storeSettings, textSummary, toConfig, toHash,
} from './ui/app-util.js';
import { SOURCES, POPULAR, loadBars, searchSymbols } from './data/index.js';
import { PRESETS } from './presets/index.js';
import { runInWorker, cancel as cancelWorker } from './engine/client.js';
import { compileStrategy } from './engine/strategy-runtime.js';

const TABS = [
  { id: 'overview', label: 'Overview', icon: BarChart3 },
  { id: 'trades', label: 'Trades', icon: ListOrdered },
  { id: 'code', label: 'Code', icon: Code2 },
  { id: 'optimize', label: 'Optimize', icon: SlidersHorizontal },
  { id: 'walkforward', label: 'Walk-forward', icon: Waypoints },
  { id: 'montecarlo', label: 'Monte Carlo', icon: Dice5 },
  { id: 'report', label: 'Report', icon: FileDown },
];
const TAB_IDS = new Set(TABS.map((t) => t.id));
const presetById = (id) => PRESETS.find((p) => p.id === id) || null;
const safeCurrency = (c) => (typeof c === 'string' && /^[A-Z]{3}$/.test(c) ? c : 'USD');
const POPULAR_FLAT = Object.values(POPULAR).flat();

/** Build the starting settings: defaults < last session (localStorage) < URL. */
function initialSettings(urlSettings) {
  const stored = loadStoredSettings() || {};
  let s = { ...DEFAULT_SETTINGS, ...stored, ...urlSettings };
  if (urlSettings.symbol && !urlSettings.source) s.source = stored.source || DEFAULT_SETTINGS.source;
  if (!SOURCES[s.source] || s.source === 'csv') s = { ...s, source: DEFAULT_SETTINGS.source, symbol: DEFAULT_SETTINGS.symbol, interval: DEFAULT_SETTINGS.interval };
  const ivs = SOURCES[s.source].intervals || [];
  if (ivs.length && !ivs.includes(s.interval)) s.interval = ivs.includes('1d') ? '1d' : ivs[0];
  const preset = presetById(s.strategyId);
  if (preset) {
    const defs = paramDefaults(preset.params);
    const given = urlSettings.strategyId && !urlSettings.params ? {} : s.params || {};
    s.params = { ...defs, ...Object.fromEntries(Object.entries(given).filter(([k]) => k in defs)) };
    s.code = preset.code;
  } else {
    s.strategyId = CUSTOM_ID;
    if (!s.code) s.code = (presetById('sma-cross') || PRESETS[0]).code;
  }
  if (!s.config || typeof s.config !== 'object') s.config = {};
  return s;
}

/** Signature of what research results depend on (market + strategy code + config). */
const sigOf = (s) => `${barsKey(s)}|${s.code}|${JSON.stringify(toConfig(s))}`;

export default function App() {
  const url = useMemo(() => readUrlState(), []);
  const [settings, setSettings] = useState(() => initialSettings(url.settings));
  const [tab, setTab] = useState(() => (TAB_IDS.has(url.tab) ? url.tab : 'overview'));
  const [menu, setMenu] = useState(false);

  const [job, setJob] = useState(null); // 'load' | 'run' | 'optimize' | 'walkforward' | 'montecarlo' | 'lookahead'
  const [progress, setProgress] = useState(null);
  const [status, setStatus] = useState('Ready');
  const [error, setError] = useState(null);
  const [codeErrors, setCodeErrors] = useState([]);

  const [run, setRun] = useState(null); // { res, bars, settings, name, id }
  const [opt, setOpt] = useState(null); // { res, form, sig }
  const [wf, setWf] = useState(null); // { res, form, sig, bars }
  const [mc, setMc] = useState(null); // { res, form, source, runId }
  const [look, setLook] = useState(null); // { ok, detail, code }
  const [optForm, setOptForm] = useState(null);
  const [wfForm, setWfForm] = useState(null);
  const [mcForm, setMcForm] = useState(DEFAULT_MC_FORM);
  const [focus, setFocus] = useState(null);
  const [logPref, setLogPref] = useState(null); // null = automatic

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const barsCache = useRef({ key: null, bars: null });
  const csvInput = useRef(null);
  const runSeq = useRef(0);

  const onChange = useCallback((patch) => setSettings((s) => ({ ...s, ...patch })), []);

  // ---- persistence: hash + localStorage -------------------------------------------------------------------------
  useEffect(() => {
    storeSettings(settings);
    try {
      const h = toHash(settings, tab);
      if (location.hash.slice(1) !== h) history.replaceState(null, '', `${location.pathname}${location.search}#${h}`);
    } catch { /* sandboxed frames */ }
  }, [settings, tab]);

  // ---- strategy schema (custom code is compiled on the main thread only to read params / meta) ------------------
  const preset = presetById(settings.strategyId);
  const [compiled, setCompiled] = useState({ params: null, meta: null, error: null, code: null });
  useEffect(() => {
    if (preset) return undefined;
    const code = settings.code;
    const t = setTimeout(() => {
      try {
        const c = compileStrategy(code);
        setCompiled({ params: c.params, meta: c.meta, error: null, code });
      } catch (e) {
        setCompiled((prev) => ({ ...prev, error: { line: e.strategyLine ?? e.line ?? null, message: e.message }, code }));
      }
    }, 350);
    return () => clearTimeout(t);
  }, [settings.code, preset]);
  const schema = preset ? preset.params : compiled.params;
  const strategyName = preset ? preset.name : compiled.meta?.name || 'Custom strategy';
  const nparams = useMemo(() => numericParams(schema), [schema]);

  const editorErrors = useMemo(() => {
    if (codeErrors.length) return codeErrors;
    if (!preset && compiled.error && compiled.code === settings.code) return [{ line: compiled.error.line || 1, message: compiled.error.message }];
    return [];
  }, [codeErrors, compiled, preset, settings.code]);

  // ---- jobs ---------------------------------------------------------------------------------------------------
  const onProg = useCallback((done, total) => setProgress(total > 0 ? done / total : null), []);

  const ensureBars = useCallback(async (s) => {
    const key = barsKey(s);
    if (barsCache.current.key === key && barsCache.current.bars) return barsCache.current.bars;
    if (s.source === 'csv' && !s.file) throw new Error('Choose a CSV file in the Market section first.');
    setJob('load');
    setProgress(null);
    setStatus(`Loading ${s.source === 'csv' ? s.file?.name : s.symbol}…`);
    const bars = await loadBars(
      { source: s.source, symbol: s.symbol, interval: s.source === 'csv' ? undefined : s.interval, adjusted: s.adjusted !== false, file: s.file },
      (f, text) => { setProgress(Number.isFinite(f) ? f : null); if (text) setStatus(text); },
    );
    if (!bars?.t?.length || bars.t.length < 3) throw new Error(`No usable price data for ${s.symbol || 'this file'}${s.interval ? ` (${s.interval})` : ''}.`);
    barsCache.current = { key, bars };
    return bars;
  }, []);

  const fail = useCallback((e, what) => {
    if (e?.cancelled) { setStatus('Stopped'); return; }
    const msg = e?.message || String(e);
    setError(`${what}: ${msg}`);
    setStatus(`${what} failed`);
    if (e && (e.line != null || /syntax|strategy|params/i.test(msg))) {
      setCodeErrors([{ line: e.line ?? e.strategyLine ?? 1, message: msg }]);
    }
  }, []);

  const runBacktest = useCallback(async (override) => {
    const s = override ? { ...settingsRef.current, ...override } : settingsRef.current;
    if (override) setSettings(s);
    setError(null);
    setCodeErrors([]);
    try {
      const bars = await ensureBars(s);
      setJob('run');
      setProgress(null);
      setStatus(`Running ${bars.symbol} · ${num(bars.t.length, 0)} bars…`);
      const t0 = performance.now();
      const res = await runInWorker('run', { bars, code: s.code, params: s.params, config: toConfig(s) }, onProg);
      const ms = Math.round(performance.now() - t0);
      const id = ++runSeq.current;
      const p = presetById(s.strategyId);
      setRun({ res, bars, settings: s, name: p ? p.name : res.meta?.name || 'Custom strategy', id });
      setFocus(null);
      setStatus(`${num(res.endIndex - res.startIndex + 1, 0)} bars · ${num(res.trades.length, 0)} trades · ${ms} ms`);
      return res;
    } catch (e) {
      fail(e, 'Backtest');
      return null;
    } finally {
      setJob(null);
      setProgress(null);
    }
  }, [ensureBars, fail, onProg]);

  const research = useCallback(async (type, label, payloadFor, onDone) => {
    const s = settingsRef.current;
    setError(null);
    try {
      const bars = await ensureBars(s);
      setJob(type);
      setProgress(0);
      setStatus(`${label}…`);
      const t0 = performance.now();
      const payload = payloadFor(s, bars);
      const res = await runInWorker(type, { bars, code: s.code, params: s.params, config: toConfig(s), ...payload }, onProg);
      onDone(res, s, bars);
      setStatus(`${label} done in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    } catch (e) {
      fail(e, label);
    } finally {
      setJob(null);
      setProgress(null);
    }
  }, [ensureBars, fail, onProg]);

  const runOptimize = useCallback(() => {
    const f = normalizeOptForm(optFormRef.current, nparamsRef.current);
    setOptForm(f);
    return research('optimize', 'Optimizer', () => ({
      options: { grid: gridOf(f), objective: f.objective, minTrades: f.minTrades, isFraction: f.isFraction },
    }), (res, s) => setOpt({ res, form: f, sig: sigOf(s) }));
  }, [research]);

  const runWalkForward = useCallback(() => {
    const f = normalizeOptForm(optFormRef.current, nparamsRef.current);
    let w = null;
    return research('walkForward', 'Walk-forward', (s, bars) => {
      w = wfFormRef.current || defaultWfForm(rangeBars(bars, s));
      setWfForm(w);
      return { options: { grid: gridOf(f), trainBars: w.trainBars, testBars: w.testBars, anchored: w.anchored, objective: w.objective, minTrades: w.minTrades } };
    }, (res, s, bars) => setWf({ res, form: w, sig: sigOf(s), bars }));
  }, [research]);

  const runMonteCarlo = useCallback(async () => {
    const r = runRef.current;
    if (!r) return;
    const f = mcFormRef.current;
    const source = { trades: r.res.trades, config: r.res.config, equity: r.res.equity, startIndex: r.res.startIndex };
    setError(null);
    setJob('monteCarlo');
    setProgress(0);
    setStatus('Monte Carlo…');
    try {
      const res = await runInWorker('monteCarlo', { options: { result: { trades: r.res.trades, config: r.res.config }, runs: f.runs, method: f.method, ruinDrawdown: f.ruinDrawdown } }, onProg);
      setMc({ res, form: f, source, runId: r.id });
      setStatus(`Monte Carlo: ${num(res.runs, 0)} runs of ${num(res.trades, 0)} trades`);
    } catch (e) {
      fail(e, 'Monte Carlo');
    } finally {
      setJob(null);
      setProgress(null);
    }
  }, [fail, onProg]);

  const runLookAhead = useCallback(() => research('lookAhead', 'Look-ahead check', () => ({ options: { cuts: 12 } }), (res, s) => {
    setLook({ ...res, code: s.code });
  }), [research]);

  const stop = useCallback(() => cancelWorker('Stopped'), []);

  // refs so the callbacks above read the latest forms without re-creating
  const optFormRef = useRef(optForm); optFormRef.current = optForm;
  const wfFormRef = useRef(wfForm); wfFormRef.current = wfForm;
  const mcFormRef = useRef(mcForm); mcFormRef.current = mcForm;
  const nparamsRef = useRef(nparams); nparamsRef.current = nparams;
  const runRef = useRef(run); runRef.current = run;

  // default walk-forward windows once the range is known
  useEffect(() => {
    if (run && !wfForm) setWfForm(defaultWfForm(run.res.endIndex - run.res.startIndex + 1));
  }, [run, wfForm]);

  // ---- autorun from the URL -------------------------------------------------------------------------------------
  const autoDone = useRef(false);
  useEffect(() => {
    if (autoDone.current || !url.autorun) return;
    autoDone.current = true;
    const mark = (v) => { try { document.documentElement.dataset.bbAutorun = v; } catch { /* no DOM */ } };
    mark('running');
    (async () => {
      const res = await runBacktest();
      if (res && url.trade != null) {
        const t = res.trades.find((x) => x.id === url.trade) || res.trades[res.trades.length - 1];
        if (t) setFocus(focusFor(t));
      }
      if (res) {
        // give a custom strategy's params schema time to compile before a research run
        await new Promise((r) => setTimeout(r, 400));
        if (url.tab === 'optimize') await runOptimize();
        else if (url.tab === 'walkforward') await runWalkForward();
        else if (url.tab === 'montecarlo') await runMonteCarlo();
        if (url.lookahead) await runLookAhead();
      }
      // html[data-bb-autorun="done"] tells headless screenshot scripts that the page has settled
      mark('done');
    })();
  }, [url, runBacktest, runOptimize, runWalkForward, runMonteCarlo, runLookAhead]);

  // ---- derived view data ------------------------------------------------------------------------------------------
  const busy = job != null;
  const curSig = sigOf(settings);
  const res = run?.res || null;
  const bars = run?.bars || null;
  const currency = safeCurrency(bars?.currency);
  const times = useMemo(() => (res && bars ? bars.t.subarray(res.startIndex, res.endIndex + 1) : null), [res, bars]);
  const overlays = useMemo(
    () => (run ? presetOverlays(run.settings.strategyId, res.params || run.settings.params, bars) : []),
    [run, res, bars],
  );
  const warnings = useMemo(() => [...(bars?.warnings || []), ...(res?.warnings || [])], [bars, res]);
  // Log equity axis by default when strategy or buy & hold grew more than 10x (the early years flatten otherwise).
  const autoLog = useMemo(() => {
    if (!res) return false;
    const span = (a) => { let lo = Infinity, hi = -Infinity; for (const v of a || []) { if (v < lo) lo = v; if (v > hi) hi = v; } return lo > 0 ? hi / lo : 1; };
    return Math.max(span(res.equity), span(res.benchmark?.equity)) > 10;
  }, [res]);
  const logScale = logPref ?? autoLog;
  const runStale = run && sigOf(run.settings) + JSON.stringify(run.settings.params) !== curSig + JSON.stringify(settings.params);

  const popularName = useMemo(() => POPULAR_FLAT.find((p) => p.symbol === settings.symbol)?.name, [settings.symbol]);
  const sourceLabel = SOURCES[settings.source]?.label?.replace(/\s*\(.*\)$/, '');

  // ---- actions ----------------------------------------------------------------------------------------------------
  const pickStarter = (patch) => {
    const p = presetById(patch.strategyId);
    runBacktest({ ...patch, code: p.code, params: paramDefaults(p.params), from: null, to: null });
  };
  const starters = [
    {
      title: 'BTC daily, SMA crossover', body: 'Bitcoin since 2017 on Binance. Long while SMA 20 is above SMA 50, flat otherwise.', meta: 'Binance · 1d', icon: LineChart,
      onPick: () => pickStarter({ source: 'binance', symbol: 'BTCUSDT', interval: '1d', strategyId: 'sma-cross' }),
    },
    {
      title: 'SPY daily, RSI mean reversion', body: 'S&P 500 ETF since 1993, dividend adjusted. Buy RSI(14) under 30, exit over 55.', meta: 'Yahoo · 1d', icon: BarChart3,
      onPick: () => pickStarter({ source: 'yahoo', symbol: 'SPY', interval: '1d', adjusted: true, strategyId: 'rsi-reversion' }),
    },
    {
      title: 'Upload a CSV', body: 'Your own OHLC data: date/time, open, high, low, close and optional volume columns.', meta: 'CSV · any interval', icon: FileUp,
      onPick: () => csvInput.current?.click(),
    },
  ];

  const onCsvPicked = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    runBacktest({ source: 'csv', file, symbol: file.name.replace(/\.(csv|txt)$/i, ''), interval: '' });
  };

  const applyParams = (p) => {
    const s = settingsRef.current;
    runBacktest({ params: { ...s.params, ...p } });
    setTab('overview');
  };

  const onCodeChange = (code) => setSettings((s) => {
    const p = presetById(s.strategyId);
    return { ...s, code, strategyId: p && p.code !== code ? CUSTOM_ID : s.strategyId };
  });

  const selectTrade = (t) => setFocus(focusFor(t));

  const commands = [
    { id: 'run', label: 'Run backtest', group: 'Actions', shortcut: 'Ctrl Enter', run: () => runBacktest() },
    { id: 'opt', label: 'Run optimizer', group: 'Actions', run: () => { setTab('optimize'); runOptimize(); } },
    { id: 'wf', label: 'Run walk-forward', group: 'Actions', run: () => { setTab('walkforward'); runWalkForward(); } },
    { id: 'mc', label: 'Run Monte Carlo', group: 'Actions', run: () => { setTab('montecarlo'); runMonteCarlo(); } },
    { id: 'look', label: 'Check for look-ahead', group: 'Actions', run: () => { setTab('code'); runLookAhead(); } },
    { id: 'csv', label: 'Upload a CSV', group: 'Actions', run: () => csvInput.current?.click() },
    ...PRESETS.map((p) => ({ id: `strat-${p.id}`, label: `Strategy: ${p.name}`, group: 'Strategies', run: () => onChange({ strategyId: p.id, code: p.code, params: paramDefaults(p.params) }) })),
    ...TABS.map((t) => ({ id: `tab-${t.id}`, label: `Go to ${t.label}`, group: 'Views', run: () => setTab(t.id) })),
  ];

  // ---- tabs -------------------------------------------------------------------------------------------------------
  const loadingBlock = (
    <div className="flex min-h-[420px] flex-col items-center justify-center gap-3 p-6">
      <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin text-bb-accent motion-reduce:animate-none" />
      <p className="text-[12px] text-bb-text-2">{status}</p>
      <div className="w-[320px] max-w-full"><ProgressLine label="" progress={progress} /></div>
    </div>
  );

  const rangeText = res && bars ? `${date(bars.t[res.startIndex])} to ${date(bars.t[res.endIndex])}` : '';
  const legend = overlays.length > 0 && (
    <div className="flex flex-wrap items-center gap-3 text-[11px] text-bb-muted">
      {overlays.map((o) => (
        <span key={o.name} className="inline-flex items-center gap-1.5"><span className="h-[2px] w-3 rounded" style={{ background: o.color }} />{o.name}</span>
      ))}
    </div>
  );

  let content;
  if (tab === 'overview') {
    content = !run ? (
      busy ? loadingBlock : <EmptyState starters={starters} />
    ) : (
      <div className="flex flex-col gap-3 p-3">
        <KpiTiles metrics={res.metrics} benchmark={res.benchmark} currency={currency} />
        <Panel title="Price" sub={`${bars.symbol} · ${bars.interval || ''} · ${rangeText} · ${run.name}`} actions={legend} flush bodyClassName="p-1">
          <PriceChart bars={bars} startIndex={res.startIndex} endIndex={res.endIndex} trades={res.trades} overlays={overlays} height={400} />
        </Panel>
        <Panel
          title="Equity vs buy & hold"
          sub={`start ${num(res.config?.initialCapital, 0)} ${currency}`}
          actions={<label className="flex items-center gap-2 text-[11px] text-bb-muted">Log scale<Switch checked={logScale} onChange={setLogPref} label="Log scale" /></label>}
          flush
          bodyClassName="p-1"
        >
          <EquityChart times={times} equity={res.equity} benchmark={res.benchmark?.equity} drawdown={res.drawdown} logScale={logScale} height={340} />
        </Panel>
        <Panel title="Monthly returns" flush bodyClassName="p-1 overflow-x-auto">
          <MonthlyGrid monthly={res.monthly} />
        </Panel>
      </div>
    );
  } else if (tab === 'trades') {
    content = !run ? (
      busy ? loadingBlock : <div className="p-3"><NeedsRun action={<button type="button" className={primaryButtonClass} onClick={() => runBacktest()}>Run backtest</button>}>No trades yet. Run a backtest to list them here.</NeedsRun></div>
    ) : (
      <div className="flex h-full min-h-[720px] flex-col gap-3 p-3">
        <Panel title="Price" sub={focus ? 'click a trade to jump to it · double-click the chart to reset' : `${bars.symbol} · click a trade to jump to it`} actions={legend} flush bodyClassName="p-1" className="shrink-0">
          <PriceChart bars={bars} startIndex={res.startIndex} endIndex={res.endIndex} trades={res.trades} overlays={overlays} height={330} focus={focus} />
        </Panel>
        <div className="min-h-[320px] flex-1">
          <TradesTable trades={res.trades} bars={bars} currency={currency} onSelectTrade={selectTrade} />
        </div>
      </div>
    );
  } else if (tab === 'code') {
    const lookFresh = look && look.code === settings.code;
    content = (
      <div className="flex h-full min-h-[560px] flex-col gap-2 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] font-semibold text-bb-text">{strategyName}</span>
          <span className="text-[11px] text-bb-faint">{preset ? 'preset · editing makes it custom code' : 'custom code'}</span>
          <div className="ml-auto flex items-center gap-2">
            {lookFresh && (
              <span className={cx('inline-flex items-center gap-1.5 rounded-[5px] border px-2 py-1 text-[11px]', look.ok ? 'border-bb-up/40 text-bb-up' : 'border-bb-down/40 text-bb-down')}>
                {look.ok ? <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" /> : <ShieldAlert aria-hidden="true" className="h-3.5 w-3.5" />}
                {look.ok ? `No look-ahead found (${look.cutsChecked} cuts)` : `Look-ahead at bar ${look.firstBadIndex}`}
              </span>
            )}
            {preset && (
              <button type="button" className={buttonClass} onClick={() => onChange({ strategyId: preset.id, code: preset.code })} disabled={settings.code === preset.code}>Reset to preset</button>
            )}
            <button type="button" className={buttonClass} onClick={runLookAhead} disabled={busy}>
              {job === 'lookAhead' ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" />}
              Check for look-ahead
            </button>
          </div>
        </div>
        {lookFresh && !look.ok && <Notice kind="error">{look.detail}</Notice>}
        {lookFresh && look.ok && (
          <Notice kind="info">The targets did not change when the data was cut at {look.cutsChecked} points, so no bar reads later bars. This is a heuristic: it catches negative shifts and whole-series statistics, not every possible leak.</Notice>
        )}
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.45fr)_minmax(300px,1fr)]">
          <CodeEditor value={settings.code} onChange={onCodeChange} onRun={() => runBacktest()} errors={editorErrors} height="100%" running={busy} fileName={preset ? `${preset.id}.js` : 'strategy.js'} />
          <div className="min-h-[320px]"><CodeDocs /></div>
        </div>
      </div>
    );
  } else if (tab === 'optimize') {
    content = (
      <OptimizePanel
        nparams={nparams}
        form={optForm}
        setForm={setOptForm}
        opt={opt}
        stale={opt && opt.sig !== curSig}
        running={job === 'optimize'}
        busy={busy}
        progress={progress}
        hasRun={!!run}
        onRun={runOptimize}
        onCancel={stop}
        onApply={applyParams}
        currentParams={settings.params}
      />
    );
  } else if (tab === 'walkforward') {
    content = (
      <WalkForwardPanel
        form={wfForm || defaultWfForm(res ? res.endIndex - res.startIndex + 1 : 1000)}
        setForm={setWfForm}
        optForm={normalizeOptForm(optForm, nparams)}
        nparams={nparams}
        wf={wf}
        stale={wf && wf.sig !== curSig}
        bars={wf ? wf.bars : bars}
        running={job === 'walkForward'}
        busy={busy}
        progress={progress}
        onRun={runWalkForward}
        onCancel={stop}
        onGoOptimize={() => setTab('optimize')}
      />
    );
  } else if (tab === 'montecarlo') {
    content = (
      <MonteCarloPanel
        form={mcForm}
        setForm={setMcForm}
        mc={mc}
        stale={mc && run && mc.runId !== run.id}
        run={run}
        currency={currency}
        running={job === 'monteCarlo'}
        busy={busy}
        progress={progress}
        onRun={runMonteCarlo}
        onCancel={stop}
      />
    );
  } else if (tab === 'report') {
    content = <ReportTab run={run} settings={settings} />;
  }

  return (
    <>
      <Shell
        header={
          <TopBar
            symbol={settings.source === 'csv' ? settings.file?.name || 'CSV' : settings.symbol}
            name={settings.source === 'csv' ? '' : popularName}
            sourceLabel={sourceLabel}
            interval={settings.interval}
            onOpenSearch={() => setMenu(true)}
            onRun={() => runBacktest()}
            onCancel={stop}
            running={busy}
            progress={progress}
            status={status}
          />
        }
        left={<SettingsPanel state={settings} onChange={onChange} sources={SOURCES} popular={POPULAR} presets={PRESETS} paramSchema={preset ? undefined : compiled.params || undefined} onOpenCode={() => setTab('code')} />}
        tabs={TABS}
        activeTab={tab}
        onTab={setTab}
      >
        {(error || (run && runStale && !busy && tab === 'overview') || (warnings.length > 0 && tab === 'overview')) && (
          <div className="flex flex-col gap-2 px-3 pt-3">
            {error && <Notice kind="error" onClose={() => setError(null)}>{error}</Notice>}
            {run && runStale && !busy && tab === 'overview' && (
              <Notice kind="info">Settings changed since this run. Press Run to update the results.</Notice>
            )}
            {warnings.length > 0 && tab === 'overview' && (
              <Notice kind="warn">{warnings.slice(0, 3).join('\n')}{warnings.length > 3 ? `\n…and ${warnings.length - 3} more` : ''}</Notice>
            )}
          </div>
        )}
        {content}
      </Shell>
      <CommandMenu
        open={menu}
        onClose={() => setMenu(false)}
        commands={commands}
        searchSymbols={searchSymbols}
        onPickSymbol={(r) => {
          const source = r.source && SOURCES[r.source] ? r.source : 'yahoo';
          const ivs = SOURCES[source].intervals;
          onChange({ symbol: r.symbol, source, ...(ivs.includes(settingsRef.current.interval) ? {} : { interval: '1d' }) });
          setMenu(false);
        }}
      />
      <input ref={csvInput} type="file" accept=".csv,.txt,text/csv" className="hidden" onChange={onCsvPicked} aria-hidden="true" tabIndex={-1} />
    </>
  );
}

/** Price-chart window around a trade (with some context on both sides). */
function focusFor(t) {
  const span = Math.max(1, t.exitIndex - t.entryIndex);
  const pad = Math.max(25, Math.round(span * 0.8));
  return { from: t.entryIndex - pad, to: t.exitIndex + pad + 1, key: `${t.id}:${Date.now()}` };
}

/** Bars inside the configured range (for default walk-forward windows). */
function rangeBars(bars, s) {
  const t = bars.t;
  let a = 0, b = t.length - 1;
  if (Number.isFinite(s.from)) while (a < t.length && t[a] < s.from) a++;
  if (Number.isFinite(s.to)) while (b > 0 && t[b] > s.to) b--;
  return Math.max(0, b - a + 1);
}

function ReportTab({ run, settings }) {
  const [copied, setCopied] = useState('');
  if (!run) return <div className="p-3"><NeedsRun>Run a backtest to export its trades, equity curve and a JSON report.</NeedsRun></div>;
  const { res, bars, name } = run;
  const base = `${(bars.symbol || 'data').replace(/[^\w.-]+/g, '_')}-${bars.interval || 'csv'}-${(run.settings.strategyId || 'custom')}`;
  const summary = textSummary(res, bars, name);
  const link = typeof location !== 'undefined' ? location.href : '';
  const copy = async (what, text) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch { /* nothing else to try */ }
      ta.remove();
    }
    setCopied(what);
    setTimeout(() => setCopied(''), 1500);
  };
  return (
    <div className="flex flex-col gap-3 p-3">
      <Panel title="Export" sub={`${name} · ${bars.symbol} ${bars.interval || ''} · ${num(res.trades.length, 0)} trades`}>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} onClick={() => download(`${base}-trades.csv`, tradesToCsv(res.trades), 'text/csv')}><FileDown aria-hidden="true" className="h-3.5 w-3.5" />Trades CSV</button>
          <button type="button" className={buttonClass} onClick={() => download(`${base}-equity.csv`, equityCsv(res, bars), 'text/csv')}><FileDown aria-hidden="true" className="h-3.5 w-3.5" />Equity CSV</button>
          <button type="button" className={buttonClass} onClick={() => download(`${base}-report.json`, jsonReport(res, bars, run.settings, name), 'application/json')}><FileDown aria-hidden="true" className="h-3.5 w-3.5" />JSON report</button>
        </div>
        <p className="mt-2 text-[11px] text-bb-faint">The JSON report holds the market, strategy code, params, engine config, all metrics, monthly returns, warnings and every trade.</p>
      </Panel>
      <Panel title="Summary" actions={<button type="button" className={buttonClass} onClick={() => copy('summary', summary)}>{copied === 'summary' ? 'Copied' : 'Copy'}</button>}>
        <pre className="whitespace-pre-wrap break-words font-bb-mono text-[12px] leading-relaxed text-bb-text-2">{summary}</pre>
      </Panel>
      <Panel title="Share link" sub="market, strategy, params and settings are in the address" actions={<button type="button" className={buttonClass} onClick={() => copy('link', link)}>{copied === 'link' ? 'Copied' : 'Copy link'}</button>}>
        <p className="break-all font-bb-mono text-[11px] text-bb-muted">{link}</p>
        {settings.source === 'csv' && <p className="mt-1 text-[11px] text-bb-warn">CSV data is not part of the link: whoever opens it needs the same file.</p>}
      </Panel>
    </div>
  );
}
