// Non-React helpers for App.jsx: URL hash / localStorage state, engine config mapping, optimizer grid defaults,
// indicator overlays for presets, Monte Carlo samples for the histograms, downloads and the text summary.
import * as ind from '../indicators/index.js';
import { date, money, num, pct } from './format.js';

export const STORAGE_KEY = 'bb:settings:v1';

export const DEFAULT_SETTINGS = Object.freeze({
  source: 'binance', symbol: 'BTCUSDT', interval: '1d', from: null, to: null, adjusted: true,
  strategyId: 'sma-cross', params: {}, code: '', config: {},
  mode: 'single', universe: null, adjust: null,
});

// ---------------------------------------------------------------------------------------------------------------
// URL state. Keys (hash, or the query string as a fallback):
//   src, sym, int, strat, p (k:v,k:v), from, to (YYYY-MM-DD), adj (0|1), cfg (JSON of engine config overrides),
//   code (base64url, custom code only), tab, autorun (1 = load + run on open), lookahead (1 = run the check on open)

const b64e = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64d = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, '+').replace(/_/g, '/'))));
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const parseDay = (s, end) => {
  if (!s) return null;
  const t = Date.parse(s + (end ? 'T23:59:59.999Z' : 'T00:00:00Z'));
  return Number.isFinite(t) ? t : null;
};

/** Read state from location (hash wins over query). Returns { settings: patch, tab, autorun, lookahead }. */
export function readUrlState(loc = typeof location !== 'undefined' ? location : null) {
  if (!loc) return { settings: {}, tab: null, autorun: false, lookahead: false, trade: null };
  const q = new URLSearchParams(loc.search || '');
  const h = new URLSearchParams((loc.hash || '').replace(/^#/, ''));
  const get = (k) => h.get(k) ?? q.get(k);
  const s = {};
  if (get('src')) s.source = get('src');
  if (get('sym')) s.symbol = get('sym');
  if (get('int')) s.interval = get('int');
  if (get('strat')) s.strategyId = get('strat');
  if (get('p') != null) {
    const params = {};
    for (const kv of get('p').split(',')) {
      const [k, v] = kv.split(':');
      if (!k) continue;
      const n = Number(v);
      params[k] = v === 'true' ? true : v === 'false' ? false : Number.isFinite(n) ? n : v;
    }
    s.params = params;
  }
  if (get('from') != null) s.from = parseDay(get('from'), false);
  if (get('to') != null) s.to = parseDay(get('to'), true);
  if (get('adj') != null) s.adjusted = get('adj') !== '0';
  if (get('cfg')) { try { s.config = JSON.parse(get('cfg')); } catch { /* ignore a broken cfg */ } }
  if (get('code')) { try { s.code = b64d(get('code')); s.strategyId = 'custom'; } catch { /* ignore */ } }
  if (get('mode') === 'portfolio' || get('mode') === 'single') s.mode = get('mode');
  if (get('adj2')) s.adjust = ['none', 'difference', 'ratio'].includes(get('adj2')) ? get('adj2') : 'none';
  if (get('sess') === 'ext') s.session = 'extended';
  if (get('uni') || get('u') != null) {
    // uni=<preset id> (resolved by App), u=SPY,TLT,binance:BTCUSDT (members), al=i (intersection), uint=1w
    const iv = get('uint') || '1d';
    const members = (get('u') || '').split(',').filter(Boolean).map((x) => {
      const [a, b] = x.includes(':') ? x.split(':') : ['yahoo', x];
      return { source: a, symbol: b.toUpperCase(), interval: iv };
    });
    s.universe = { id: get('uni') || 'custom', name: get('uni') ? '' : 'Custom', members, align: get('al') === 'i' ? 'intersection' : 'union', ...(get('pit') ? { pointInTime: get('pit') } : {}) };
  }
  const flag = (k) => ['1', 'true', 'yes'].includes(String(get(k) || '').toLowerCase());
  const trade = get('trade') != null && Number.isFinite(Number(get('trade'))) ? Number(get('trade')) : null;
  return {
    settings: s, tab: get('tab'), autorun: flag('autorun'), lookahead: flag('lookahead'), trade,
    connect: flag('connect'), logPrice: flag('log'), mock: get('mock') || null, mockbb: get('mockbb') || null,
  };
}

/** Hash string for the shareable part of the state (market, strategy, params, config, tab). */
export function toHash(s, tab) {
  const h = new URLSearchParams();
  h.set('src', s.source);
  if (s.source !== 'csv') h.set('sym', s.symbol || '');
  if (s.interval) h.set('int', s.interval);
  h.set('strat', s.strategyId || 'custom');
  const p = Object.entries(s.params || {}).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => `${k}:${v}`).join(',');
  if (p) h.set('p', p);
  if (Number.isFinite(s.from)) h.set('from', day(s.from));
  if (Number.isFinite(s.to)) h.set('to', day(s.to));
  if (s.source === 'yahoo' && s.adjusted === false) h.set('adj', '0');
  if (s.config && Object.keys(s.config).length) h.set('cfg', JSON.stringify(s.config));
  if (s.strategyId === 'custom' && s.code) h.set('code', b64e(s.code));
  if (s.mode === 'portfolio') {
    h.set('mode', 'portfolio');
    const u = s.universe;
    if (u) {
      if (u.id && !String(u.id).endsWith('*') && u.id !== 'custom') h.set('uni', u.id);
      else h.set('u', (u.members || []).map((m) => (m.source === 'yahoo' ? m.symbol : `${m.source}:${m.symbol}`)).join(','));
      if (u.align === 'intersection') h.set('al', 'i');
      const iv = u.members?.[0]?.interval;
      if (iv && iv !== '1d') h.set('uint', iv);
      if (u.pointInTime) h.set('pit', u.pointInTime);
    }
  } else {
    if ((s.source === 'futures' || s.source === 'cboe-vx') && s.adjust) h.set('adj2', s.adjust);
    if (s.source === 'minute' && s.session === 'extended') h.set('sess', 'ext');
  }
  if (tab && tab !== 'overview') h.set('tab', tab);
  return h.toString().replace(/%3A/g, ':').replace(/%2C/g, ',');
}

export function loadStoredSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    return s && typeof s === 'object' ? s : null;
  } catch {
    return null;
  }
}

export function storeSettings(s) {
  try {
    const { file, ...rest } = s; // a File cannot be stored
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rest));
  } catch { /* private mode, quota: settings simply do not persist */ }
}

// ---------------------------------------------------------------------------------------------------------------

/** Engine config for a settings object: the stored overrides plus the From/To range. */
export function toConfig(s) {
  return { ...(s.config || {}), range: { from: Number.isFinite(s.from) ? s.from : null, to: Number.isFinite(s.to) ? s.to : null } };
}

/** Cache key for loaded bars. */
/** Sources that load only the From-To window (BB minute stores, CONTRACT 18): the window is part of the data key. */
export const RANGE_LOAD_SOURCES = new Set(['minute', 'forex-m1']);
/** Warm-up bars loaded before From for those sources (indicators need history before the first traded bar). */
export const RANGE_WARMUP_BARS = 2000;
/** Roll adjustment sent to the loader: 'futures' (default difference) and the continuous VIX futures (default ratio). */
export function sourceAdjust(s) {
  if (s.source === 'futures') return s.adjust || 'difference';
  if (s.source === 'cboe-vx') return ['ratio', 'difference', 'none'].includes(s.adjust) ? s.adjust : 'ratio';
  return null;
}

export function barsKey(s) {
  if (s.source === 'csv') return `csv|${s.file ? `${s.file.name}|${s.file.size}|${s.file.lastModified}` : 'none'}`;
  const range = RANGE_LOAD_SOURCES.has(s.source) ? `|${s.from ?? ''}|${s.to ?? ''}|${s.source === 'minute' ? (s.session === 'extended' ? 'extended' : 'regular') : ''}` : '';
  return `${s.source}|${s.symbol}|${s.interval}|${s.source === 'yahoo' ? s.adjusted !== false : ''}|${sourceAdjust(s) ?? ''}${range}`;
}

/** Numeric params of a schema: [{ key, label, def, min, max, step }]. */
export function numericParams(schema) {
  return Object.entries(schema || {})
    .filter(([, s]) => s && typeof s === 'object' && typeof s.default === 'number')
    .map(([key, s]) => ({ key, label: s.label || key, def: s.default, min: s.min, max: s.max, step: s.step }));
}

const roundTo = (x, step) => Number((Math.round(x / step) * step).toFixed(10));

/** A sensible sweep around the default: half to double the default in about 8-10 round steps, inside min..max. */
export function defaultRange(p) {
  const min = Number.isFinite(p.min) ? p.min : -Infinity, max = Number.isFinite(p.max) ? p.max : Infinity;
  const base = p.def || 1;
  let from = Math.max(min, base * 0.5), to = Math.min(max, base * 2);
  if (!(to > from)) { from = Number.isFinite(p.min) ? p.min : base - 1; to = Number.isFinite(p.max) ? p.max : base + 1; }
  const unit = Number.isFinite(p.step) && p.step > 0 ? p.step : 1;
  // 1-2-2.5-5 x 10^k step, never finer than the parameter's own step
  const raw = (to - from) / 9;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const m = raw / mag;
  let step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * mag;
  step = Math.max(unit, roundTo(step, unit) || unit);
  from = Math.max(min, Math.floor(from / step) * step);
  if (from < min) from += step;
  to = Math.min(max, Math.ceil(to / step - 1e-9) * step);
  from = roundTo(from, unit);
  to = roundTo(from + Math.floor((to - from) / step + 1e-9) * step, unit);
  return { from, to, step };
}

/** Values of a from/to/step range (capped). */
export function rangeValues({ from, to, step }, cap = 400) {
  const out = [];
  if (!(step > 0) || !(to >= from)) return out;
  for (let k = 0; out.length < cap; k++) {
    const v = Number((from + k * step).toFixed(10));
    if (v > to + 1e-9) break;
    out.push(v);
  }
  return out;
}

export const OBJECTIVES = [
  { value: 'sharpe', label: 'Sharpe' },
  { value: 'sortino', label: 'Sortino' },
  { value: 'cagr', label: 'CAGR' },
  { value: 'calmar', label: 'Calmar' },
  { value: 'returnOverMaxDD', label: 'Return / max DD' },
  { value: 'profitFactor', label: 'Profit factor' },
  { value: 'totalReturn', label: 'Total return' },
];
export const objectiveLabel = (o) => OBJECTIVES.find((x) => x.value === o)?.label || o;
export const objectiveFormat = (o) => (['cagr', 'totalReturn'].includes(o) ? (v) => pct(v, 1) : (v) => num(v, 2));

// ---------------------------------------------------------------------------------------------------------------
// Indicator overlays for the presets (what the strategy looks at), drawn on the price chart.

const C1 = '#e5a33b', C2 = '#a78bfa', C3 = '#5fb3d9';

export function presetOverlays(strategyId, params, bars) {
  if (!bars || !bars.c?.length) return [];
  const p = params || {};
  const { h, l, c } = bars;
  try {
    switch (strategyId) {
      case 'sma-cross':
        return [{ name: `SMA ${p.fast}`, values: ind.sma(c, p.fast), color: C1 }, { name: `SMA ${p.slow}`, values: ind.sma(c, p.slow), color: C2 }];
      case 'ema-cross':
        return [{ name: `EMA ${p.fast}`, values: ind.ema(c, p.fast), color: C1 }, { name: `EMA ${p.slow}`, values: ind.ema(c, p.slow), color: C2 }];
      case 'bollinger-reversion': {
        const b = ind.bollinger(c, p.period, p.k);
        return [{ name: 'Upper', values: b.upper, color: C3 }, { name: `SMA ${p.period}`, values: b.mid, color: C1 }, { name: 'Lower', values: b.lower, color: C3 }];
      }
      case 'donchian-turtle': {
        const sh = (a) => { const o = new Float64Array(a.length).fill(NaN); for (let i = 1; i < a.length; i++) o[i] = a[i - 1]; return o; };
        return [{ name: `High ${p.entry}`, values: sh(ind.highest(h, p.entry)), color: C1 }, { name: `Low ${p.entry}`, values: sh(ind.lowest(l, p.entry)), color: C2 }];
      }
      case 'atr-breakout': {
        const mid = ind.ema(c, p.period), a = ind.atr(h, l, c, p.period);
        const trig = new Float64Array(c.length);
        for (let i = 0; i < c.length; i++) trig[i] = mid[i] + p.k * a[i];
        return [{ name: `EMA ${p.period}`, values: mid, color: C1 }, { name: `+${p.k} ATR`, values: trig, color: C2 }];
      }
      case 'trend-pullback':
        return [{ name: `SMA ${p.trend}`, values: ind.sma(c, p.trend), color: C1 }];
      default:
        return [];
    }
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Monte Carlo samples for the histograms. The engine returns percentiles only; this re-draws the runs with the same
// seeded PRNG and the same per-trade returns (return on equity at entry when the equity curve allows it, else pnlPct).

/** mulberry32, the same seeded PRNG as engine/montecarlo.js (copied so the engine can change freely). */
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function tradeReturns(result) {
  const trades = result?.trades || [];
  const eq = result?.equity, s = result?.startIndex ?? 0, E0 = result?.config?.initialCapital ?? 10000;
  return Float64Array.from(trades.map((t) => {
    if (eq && Number.isFinite(t.pnl)) {
      const k = t.entryIndex - s - 1;
      const base = k >= 0 && k < eq.length ? eq[k] : E0;
      if (base > 0) return t.pnl / base;
    }
    return t.pnlPct;
  }));
}

export function mcSamples(result, { runs = 1000, method = 'bootstrap', seed = 12345, rets } = {}) {
  const r = rets || tradeReturns(result);
  const n = r.length;
  const E0 = result?.config?.initialCapital ?? 10000;
  const R = Math.max(1, Math.floor(runs));
  const finals = new Float64Array(R), dds = new Float64Array(R);
  if (!n) return { finals, dds };
  const rand = rng(seed);
  const perm = new Float64Array(r);
  for (let k = 0; k < R; k++) {
    if (method === 'shuffle') {
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const x = perm[i]; perm[i] = perm[j]; perm[j] = x; }
    }
    let eq = E0, peak = E0, mdd = 0;
    for (let i = 1; i <= n; i++) {
      const x = method === 'shuffle' ? perm[i - 1] : r[Math.floor(rand() * n)];
      eq *= 1 + x;
      if (eq < 0) eq = 0;
      if (eq > peak) peak = eq;
      const d = peak > 0 ? eq / peak - 1 : -1;
      if (d < mdd) mdd = d;
    }
    finals[k] = eq; dds[k] = mdd;
  }
  return { finals, dds };
}

// ---------------------------------------------------------------------------------------------------------------
// Downloads and report

export function download(name, text, type = 'text/plain') {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function equityCsv(result, bars) {
  const { equity, drawdown, exposure, startIndex } = result;
  const bench = result.benchmark?.equity;
  const lines = ['time,date,close,equity,benchmark,drawdown,exposure'];
  // a panel (portfolio) has one close per symbol, or none at all when it stays on BB: the close column is left empty
  const close = bars.c && !Array.isArray(bars.symbols) ? bars.c : null;
  for (let i = 0; i < equity.length; i++) {
    const b = startIndex + i;
    lines.push([bars.t[b], new Date(bars.t[b]).toISOString(), close ? close[b] : '', equity[i], bench ? bench[i] : '', drawdown ? drawdown[i] : '', exposure ? exposure[i] : ''].join(','));
  }
  return lines.join('\n');
}

const plainMetrics = (m) => {
  if (!m) return null;
  const out = {};
  for (const [k, v] of Object.entries(m)) out[k] = typeof v === 'number' && !Number.isFinite(v) ? String(v) : v;
  return out;
};

export function jsonReport(result, bars, settings, strategyName) {
  return JSON.stringify({
    app: 'Backtest Beast',
    generated: new Date().toISOString(),
    market: { source: bars.source, symbol: bars.symbol, name: bars.name, interval: bars.interval, adjusted: bars.adjusted, assetClass: bars.assetClass,
      bars: bars.t.length, from: date(bars.t[result.startIndex]), to: date(bars.t[result.endIndex]) },
    strategy: { id: settings.strategyId, name: strategyName, params: result.params, code: settings.code },
    config: result.config,
    metrics: plainMetrics(result.metrics),
    benchmark: plainMetrics(result.benchmark?.metrics),
    monthly: result.monthly,
    warnings: [...(bars.warnings || []), ...(result.warnings || [])],
    trades: result.trades,
  }, null, 2);
}

export function textSummary(result, bars, strategyName) {
  const m = result.metrics, b = result.benchmark?.metrics || {};
  const cur = bars.currency || 'USD';
  const ps = Object.entries(result.params || {}).map(([k, v]) => `${k}=${v}`).join(', ');
  const c = result.config || {};
  return [
    `${strategyName}${ps ? ` (${ps})` : ''} on ${bars.symbol} ${bars.interval}, ${date(bars.t[result.startIndex])} to ${date(bars.t[result.endIndex])} (${num(m.years, 1)} years, ${num(result.endIndex - result.startIndex + 1, 0)} bars)`,
    `Net return ${pct(m.totalReturn, 1, true)} vs buy & hold ${pct(b.totalReturn, 1, true)}. CAGR ${pct(m.cagr, 2)} (B&H ${pct(b.cagr, 2)}).`,
    `Sharpe ${num(m.sharpe, 2)}, Sortino ${num(m.sortino, 2)}, max drawdown ${pct(m.maxDrawdown, 1)} (B&H ${pct(b.maxDrawdown, 1)}), Calmar ${num(m.calmar, 2)}.`,
    `${num(m.trades, 0)} trades, win rate ${pct(m.winRate, 1)}, profit factor ${num(m.profitFactor, 2)}, exposure ${pct(m.exposurePct, 0)}, costs ${money(m.totalCosts, cur, 0)}.`,
    `Costs: ${pct(c.commissionPct, 2)} commission + ${pct(c.slippagePct, 2)} slippage per fill, fills at ${c.fillAt === 'nextClose' ? 'next close' : 'next open'}. Probabilistic Sharpe ${pct(m.psr, 1)}.`,
  ].join('\n');
}
