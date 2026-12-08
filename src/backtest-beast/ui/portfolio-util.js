// Pure helpers for multi-asset mode (CONTRACT.md sections 12 and 15): universe presets and normalisation,
// portfolio strategy detection, a fallback equal-weight strategy, member-return correlations, sampled weights
// for the stacked chart, exposure stats. No DOM, no React.

/** Categorical slots (dataviz reference palette, dark steps), fixed order; the 8th series folds into "Other". */
export const SERIES_COLORS = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#9085e9', '#e66767'];
export const OTHER_COLOR = '#5d636d';

const m = (symbol, source = 'yahoo', interval = '1d') => ({ source, symbol, interval });

/**
 * Built-in universes, used when data/universes.js does not exist (or adds nothing). Same shape as a Universe
 * (section 12) plus id / description / bbOnly for the picker.
 */
export const BUILTIN_UNIVERSES = [
  { id: 'sixty-forty', name: '60/40 stocks and bonds', description: 'SPY and TLT.', members: [m('SPY'), m('TLT')], align: 'intersection' },
  { id: 'dual-momentum', name: 'Dual momentum', description: 'US stocks, world ex-US stocks, T-bills.', members: [m('SPY'), m('VEU'), m('BIL')], align: 'union' },
  {
    id: 'asset-classes', name: 'Asset classes', description: 'Stocks, small caps, world, long bonds, gold, commodities, REITs.',
    members: ['SPY', 'IWM', 'EFA', 'EEM', 'TLT', 'IEF', 'GLD', 'DBC', 'VNQ'].map((s) => m(s)), align: 'union',
  },
  {
    id: 'sectors', name: 'US sectors (SPDR)', description: 'The original nine Select Sector SPDR ETFs.',
    members: ['XLB', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLU', 'XLV', 'XLY'].map((s) => m(s)), align: 'union',
  },
  {
    id: 'crypto-majors', name: 'Crypto majors', description: 'Binance spot, USDT pairs.',
    members: ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'ADAUSDT'].map((s) => m(s, 'binance')), align: 'union',
  },
  {
    id: 'sp500-pit', name: 'S&P 500, point-in-time', description: 'Members as they were on each date (1996 on). About 1,000 symbols, delisted names included where prices exist.',
    members: [], align: 'union', pointInTime: 'sp500', bbOnly: true,
  },
];

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** One universe-ish value -> a Universe with id/description/bbOnly, or null. */
export function normalizeUniverse(u, key) {
  if (!u || typeof u !== 'object') return null;
  const members = (Array.isArray(u.members) ? u.members : Array.isArray(u.symbols) ? u.symbols : [])
    .map((x) => (typeof x === 'string' ? m(x, u.source || 'yahoo', u.interval || '1d') : x && x.symbol ? { source: x.source || u.source || 'yahoo', symbol: x.symbol, interval: x.interval || u.interval || '1d' } : null))
    .filter(Boolean);
  const pointInTime = u.pointInTime || undefined;
  if (!members.length && !pointInTime) return null;
  const name = u.name || u.label || key || 'Universe';
  return {
    id: u.id || slug(key || name), name, description: u.description || '', members,
    align: u.align === 'intersection' ? 'intersection' : 'union',
    ...(pointInTime ? { pointInTime } : {}),
    ...(Array.isArray(u.pairs) ? { pairs: u.pairs } : {}),
    ...(u.benchmark ? { benchmark: u.benchmark } : {}),
    bbOnly: !!(u.bbOnly || pointInTime),
  };
}

/** Built-ins still offered next to a data/universes.js list (the others duplicate what such a list has). */
const ALWAYS_BUILTIN = new Set(['sixty-forty', 'dual-momentum']);

/**
 * Universe presets from a data/universes.js module (whatever it exports: UNIVERSES / PRESETS / default; an array or
 * an object map) merged with the built-ins (module entries win on the same id).
 */
export function universePresets(mod) {
  const raw = mod ? (mod.UNIVERSES ?? mod.UNIVERSE_PRESETS ?? mod.PRESET_UNIVERSES ?? mod.PRESETS ?? mod.default ?? null) : null;
  const list = [];
  if (Array.isArray(raw)) raw.forEach((u) => list.push(normalizeUniverse(u)));
  else if (raw && typeof raw === 'object') Object.entries(raw).forEach(([k, u]) => list.push(normalizeUniverse(u, k)));
  const out = list.filter(Boolean);
  const ids = new Set(out.map((u) => u.id));
  const hasPit = out.some((u) => u.pointInTime === 'sp500');
  const fromModule = out.length > 0;
  for (const b of BUILTIN_UNIVERSES) {
    if (ids.has(b.id) || (b.pointInTime && hasPit) || (fromModule && !ALWAYS_BUILTIN.has(b.id))) continue;
    out.push(b);
  }
  return out;
}

/** Universe for the loader: { name, members, align, pointInTime? } (UI-only fields dropped). */
export function toUniverse(u) {
  if (!u) return null;
  return {
    name: u.name || 'Custom', members: (u.members || []).map(({ source, symbol, interval }) => ({ source, symbol, interval })),
    align: u.align === 'intersection' ? 'intersection' : 'union', ...(u.pointInTime ? { pointInTime: u.pointInTime } : {}),
    ...(Array.isArray(u.pairs) ? { pairs: u.pairs } : {}),
  };
}

/** Stable cache key of a universe. */
export function universeKey(u) {
  if (!u) return 'none';
  return `${u.pointInTime || ''}|${u.align}|${(u.members || []).map((x) => `${x.source}:${x.symbol}:${x.interval}`).join(',')}`;
}

/** True when strategy code declares `export const kind = 'portfolio'`. */
export function isPortfolioCode(code) {
  return /export\s+const\s+kind\s*=\s*['"`]portfolio['"`]/.test(String(code || ''));
}

/** Kind of a preset (from its own `kind`, its meta, or its code). */
export function presetKind(p) {
  if (!p) return 'single';
  if (p.kind === 'portfolio' || p.meta?.kind === 'portfolio' || isPortfolioCode(p.code)) return 'portfolio';
  return 'single';
}

/** Used when no portfolio preset is loaded yet: equal weight across alive members, monthly. */
export const FALLBACK_PORTFOLIO_CODE = `// @name Equal weight
// @description Equal weight across the members that have a bar, rebalanced monthly. The baseline for any rotation.
export const kind = 'portfolio';
export const rebalance = 'monthly';
export function strategy({ panel }) {
  const n = panel.symbols.length, T = panel.t.length;
  const count = new Float64Array(T);
  for (let s = 0; s < n; s++) for (let i = 0; i < T; i++) if (panel.alive[s][i]) count[i]++;
  return panel.symbols.map((_, s) => {
    const w = new Float64Array(T);
    for (let i = 0; i < T; i++) w[i] = panel.alive[s][i] && count[i] ? 1 / count[i] : 0;
    return w;
  });
}
`;

// ---- correlations --------------------------------------------------------------------------------------------------
/**
 * Pearson correlation of close-to-close returns between panel members over bars [i0, i1]. A return at bar i exists
 * when both closes i-1 and i are real (alive and finite); each pair uses the bars where both have a return.
 * @param {{ symbols:string[], c:Float64Array[], alive?:Uint8Array[] }} panel
 * @param {{ i0?:number, i1?:number, pick?:number[], minOverlap?:number }} [o] pick = member indexes to include (default all)
 * @returns {{ labels:string[], values:(number|null)[][] }}
 */
export function correlationMatrix(panel, { i0 = 0, i1, pick, minOverlap = 20 } = {}) {
  const idx = pick || panel.symbols.map((_, j) => j);
  const T = panel.c[0]?.length ?? 0;
  const end = Math.min(i1 ?? T - 1, T - 1);
  const rets = idx.map((j) => {
    const c = panel.c[j], a = panel.alive?.[j];
    const r = new Float64Array(T).fill(NaN);
    let prev = NaN;
    for (let i = Math.max(0, i0); i <= end; i++) {
      const ok = Number.isFinite(c[i]) && (!a || a[i]);
      if (ok) { if (Number.isFinite(prev) && prev > 0) r[i] = c[i] / prev - 1; prev = c[i]; }
    }
    return r;
  });
  const n = idx.length;
  const values = Array.from({ length: n }, () => new Array(n).fill(null));
  for (let a = 0; a < n; a++) {
    values[a][a] = 1;
    for (let b = a + 1; b < n; b++) {
      const x = rets[a], y = rets[b];
      let k = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let i = Math.max(0, i0); i <= end; i++) {
        const u = x[i], v = y[i];
        if (u !== u || v !== v) continue;
        k++; sx += u; sy += v; sxx += u * u; syy += v * v; sxy += u * v;
      }
      if (k < minOverlap) continue;
      const cov = sxy - (sx * sy) / k, vx = sxx - (sx * sx) / k, vy = syy - (sy * sy) / k;
      const r = vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
      values[a][b] = values[b][a] = r == null ? null : Math.max(-1, Math.min(1, r));
    }
  }
  return { labels: idx.map((j) => panel.symbols[j]), values };
}

// ---- weights -------------------------------------------------------------------------------------------------------
const isArr = (a) => Array.isArray(a) || ArrayBuffer.isView(a);

/**
 * Normalise result.weights ("sampled for charts", section 12) into { times, series:Float64Array[] (one per symbol) }.
 * Accepts: { t|times, w|values|series|weights: per-symbol arrays } or { index|i: bar indexes, w... } or per-symbol
 * arrays aligned with the result range. Per-time rows ({ t, rows }) are transposed.
 * @param {any} weights @param {string[]} symbols @param {ArrayLike<number>} rangeTimes times of bars startIndex..endIndex
 * @param {ArrayLike<number>} [allTimes] the panel timeline (for bar-index sampling) @param {number} [startIndex]
 */
export function normalizeWeights(weights, symbols, rangeTimes, allTimes, startIndex = 0) {
  if (!weights) return null;
  let times = null, series = null;
  if (isArr(weights)) {
    series = weights;
  } else if (typeof weights === 'object') {
    series = weights.w ?? weights.values ?? weights.series ?? weights.weights ?? null;
    times = weights.t ?? weights.times ?? null;
    const index = weights.index ?? weights.i ?? null;
    if (!times && isArr(index) && allTimes) times = Array.from(index, (k) => allTimes[k]);
    if (!series && isArr(weights.rows)) {
      const rows = weights.rows;
      series = symbols.map((_, s) => Float64Array.from(rows, (r) => r?.[s] ?? NaN));
    }
  }
  if (!isArr(series) || !series.length || !isArr(series[0])) return null;
  const len = series[0].length;
  if (!times) {
    if (rangeTimes && rangeTimes.length === len) times = rangeTimes;
    else if (allTimes && allTimes.length === len) times = allTimes;
    else if (rangeTimes && rangeTimes.length > 1) {
      // evenly sampled over the range
      times = Array.from({ length: len }, (_, k) => rangeTimes[Math.round((k / Math.max(1, len - 1)) * (rangeTimes.length - 1))]);
    } else return null;
  }
  return { times, series: series.map((a) => (a instanceof Float64Array ? a : Float64Array.from(a, (v) => (v == null ? NaN : v)))) };
}

/**
 * Group series for the stacked chart: the `max` largest by mean |w| keep a colour (fixed order by that size), the rest
 * are summed into "Other". `extra` = weights BB already folded ({ values, count }: result.weights.others /
 * othersCount, section 16) joins "Other". Returns [{ name, color, values }].
 */
export function groupSeries(symbols, series, max = SERIES_COLORS.length, extra = null) {
  const score = series.map((a, s) => {
    let sum = 0, k = 0;
    for (let i = 0; i < a.length; i++) if (a[i] === a[i]) { sum += Math.abs(a[i]); k++; }
    return { s, v: k ? sum / k : 0 };
  }).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const keep = score.slice(0, score.length > max ? max - 1 : max);
  const rest = score.slice(keep.length);
  const out = keep.map((x, j) => ({ name: symbols[x.s] ?? `#${x.s}`, color: SERIES_COLORS[j], values: series[x.s] }));
  const ex = extra && isArr(extra.values) && extra.values.length === (series[0]?.length ?? -1) && (extra.count ?? 1) > 0 ? extra : null;
  if (rest.length || ex) {
    const len = series[0].length;
    const o = new Float64Array(len);
    for (const x of rest) { const a = series[x.s]; for (let i = 0; i < len; i++) if (a[i] === a[i]) o[i] += a[i]; }
    if (ex) for (let i = 0; i < len; i++) { const v = ex.values[i]; if (v === v && v != null) o[i] += v; }
    out.push({ name: `Other (${rest.length + (ex ? ex.count ?? 0 : 0)})`, color: OTHER_COLOR, values: o });
  }
  return out;
}

// ---- panels that stay on BB (section 16) ----------------------------------------------------------------------------
/** Universes bigger than this (or point-in-time ones) are loaded and kept on BB; the browser gets a summary. */
export const REMOTE_PANEL_MIN = 60;

/** True when a universe's panel should stay on BB (while connected): point-in-time, or more than REMOTE_PANEL_MIN members. */
export function panelStaysOnBB(u) {
  return !!u && (!!u.pointInTime || (u.members || []).length > REMOTE_PANEL_MIN);
}

/** Request fields that carry a panel: the panel itself, or a reference to the one BB keeps. */
export function panelPayload(panel) {
  return panel && panel.remote && panel.remote.key ? { panelRef: { key: panel.remote.key, universe: panel.remote.universe } } : { panel };
}

/** Average of a sampled count series (e.g. summary.counts.members), or null. */
export function averageCount(a) {
  if (!isArr(a) || !a.length) return null;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i];
  return s / a.length;
}

/** { avg, max, last } of a per-bar series (finite values only). */
export function seriesStats(a) {
  if (!isArr(a) || !a.length) return null;
  let sum = 0, k = 0, max = -Infinity, last = NaN;
  for (let i = 0; i < a.length; i++) { const v = a[i]; if (v === v && v != null) { sum += v; k++; if (v > max) max = v; last = v; } }
  return k ? { avg: sum / k, max, last } : null;
}

/** Members to show in the correlation heatmap: the most-weighted ones (by contrib avgWeight), at most `cap`. */
export function correlationPick(symbols, contrib, cap = 30) {
  if (symbols.length <= cap) return symbols.map((_, j) => j);
  const w = new Map((contrib || []).map((c) => [c.symbol, Math.abs(c.avgWeight || 0)]));
  return symbols.map((s, j) => [j, w.get(s) || 0]).sort((a, b) => b[1] - a[1]).slice(0, cap).map((x) => x[0]).sort((a, b) => a - b);
}
