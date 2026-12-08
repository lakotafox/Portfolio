// Panels that stay on BB (CONTRACT.md section 16). A point-in-time S&P 500 panel over the full history is 1,743
// symbols x 14,831 daily bars, about 1.1 GB of Float64 columns: it is loaded, kept and computed on BB, and the browser
// gets a summary (symbols, timeline, meta, coverage, sampled member counts). Portfolio / optimize / walk-forward /
// look-ahead requests then name the panel with `panelRef: { key, universe }` instead of carrying it.

/** Stable key of a universe (members in order, align, point-in-time flag, range). */
export function panelKey(universe) {
  const u = universe || {};
  const members = (u.members || []).map((m) => `${m.source}:${m.symbol}:${m.interval}`).join(',');
  return `${u.pointInTime || ''}|${u.align === 'intersection' ? 'intersection' : 'union'}|${u.from ?? ''}|${u.to ?? ''}|${members}`;
}

/** Bytes held by a panel's columns (shared columns counted once). */
export function panelBytes(panel) {
  const seen = new Set();
  let sum = panel && panel.t ? panel.t.byteLength : 0;
  for (const f of ['o', 'h', 'l', 'c', 'v', 'alive', 'member']) {
    for (const a of (panel && panel[f]) || []) { if (a && !seen.has(a)) { seen.add(a); sum += a.byteLength; } }
  }
  return sum;
}

/**
 * What the browser needs from a panel that stays on BB.
 * counts: sampled (<= `samples` dates, last bar included) { t, alive, members, priced } = symbols with a real bar,
 * index members (null without membership masks) and members with a real bar at each sampled date.
 */
export function panelSummary(panel, key, { samples = 500 } = {}) {
  const n = panel.t.length, S = panel.symbols.length;
  const step = Math.max(1, Math.ceil(n / samples));
  const idx = [];
  for (let i = 0; i < n; i += step) idx.push(i);
  if (n && idx[idx.length - 1] !== n - 1) idx.push(n - 1);
  const m = idx.length;
  const ct = new Float64Array(m), alive = new Int32Array(m), priced = new Int32Array(m);
  const members = panel.member ? new Int32Array(m) : null;
  for (let j = 0; j < m; j++) {
    const i = idx[j];
    ct[j] = panel.t[i];
    let a = 0, me = 0, pr = 0;
    for (let k = 0; k < S; k++) {
      const al = panel.alive && panel.alive[k] ? panel.alive[k][i] : panel.c[k][i] === panel.c[k][i] ? 1 : 0;
      const mem = panel.member && panel.member[k] ? panel.member[k][i] : 1;
      if (al) a++;
      if (mem) me++;
      if (al && mem) pr++;
    }
    alive[j] = a; priced[j] = pr;
    if (members) members[j] = me;
  }
  return {
    remote: { key, bytes: panelBytes(panel) },
    symbols: panel.symbols.slice(),
    t: panel.t,
    meta: panel.meta,
    warnings: panel.warnings || [],
    coverage: panel.coverage ?? null,
    align: panel.align,
    interval: panel.interval,
    counts: { t: ct, alive, members, priced },
  };
}

/**
 * Server-wide panel cache: the last `max` panels, each reused for `maxAgeMs`; concurrent loads of the same key share
 * one promise.
 */
export function createPanelStore({ max = 2, maxAgeMs = 6 * 3600_000, now = () => Date.now() } = {}) {
  const entries = new Map(); // key -> { panel, at }
  const inflight = new Map();
  const get = (key) => {
    const e = entries.get(key);
    if (!e) return null;
    if (now() - e.at > maxAgeMs) { entries.delete(key); return null; }
    entries.delete(key); entries.set(key, e); // most recently used last
    return e.panel;
  };
  const set = (key, panel) => {
    entries.delete(key);
    entries.set(key, { panel, at: now() });
    while (entries.size > max) entries.delete(entries.keys().next().value);
  };
  return {
    get,
    set,
    /** The cached panel, or loader() once (shared by concurrent callers), stored on success. */
    load(key, loader) {
      const hit = get(key);
      if (hit) return Promise.resolve(hit);
      if (inflight.has(key)) return inflight.get(key);
      const p = Promise.resolve().then(loader).then((panel) => { set(key, panel); return panel; }).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
    get size() { return entries.size; },
    bytes() { let s = 0; for (const e of entries.values()) s += panelBytes(e.panel); return s; },
  };
}
