// Shared helpers for the engine tests (not used by the app).

export const DAY = 86400000;
export const T0 = Date.UTC(2024, 0, 1);

/**
 * Build Bars from plain arrays. Missing h/l default to max/min of o and c. Daily crypto bars unless overridden.
 * @param {{o:number[], c:number[], h?:number[], l?:number[], t?:number[]}} cols
 */
export function mkBars({ o, c, h, l, t }, extra = {}) {
  const n = c.length;
  const F = (a) => Float64Array.from(a);
  return {
    symbol: 'TEST', source: 'csv', interval: '1d', adjusted: false, assetClass: 'crypto',
    t: F(t || Array.from({ length: n }, (_, i) => T0 + i * DAY)),
    o: F(o), c: F(c),
    h: F(h || o.map((x, i) => Math.max(x, c[i]))),
    l: F(l || o.map((x, i) => Math.min(x, c[i]))),
    v: new Float64Array(n).fill(1),
    ...extra,
  };
}

/** Flat price series (every o/h/l/c = p). */
export function flat(n, p = 100) {
  const a = new Array(n).fill(p);
  return mkBars({ o: a, c: a });
}

/** Zero-cost config to isolate the mechanics under test. */
export const NO_COSTS = { commissionPct: 0, commissionPerTrade: 0, slippagePct: 0 };

/** Deterministic random-walk bars (Park-Miller LCG). */
export function randomBars(n, { seed = 7, interval = '1d', assetClass = 'crypto', stepMs = DAY, vol = 0.01 } = {}) {
  const t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
  let s = seed, p = 100;
  const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) {
    t[i] = T0 + i * stepMs;
    o[i] = p;
    p *= 1 + (r() - 0.5) * 2 * vol;
    c[i] = p;
    h[i] = Math.max(o[i], c[i]) * (1 + r() * vol * 0.5);
    l[i] = Math.min(o[i], c[i]) * (1 - r() * vol * 0.5);
  }
  return { symbol: 'RND', source: 'csv', interval, adjusted: false, assetClass, t, o, h, l, c, v: new Float64Array(n).fill(1) };
}

/** Minimal indicator stub (the real library lives in ../indicators): SMA with NaN warm-up. */
export const indStub = {
  sma(src, n) {
    const out = new Float64Array(src.length).fill(NaN);
    let s = 0;
    for (let i = 0; i < src.length; i++) {
      s += src[i];
      if (i >= n) s -= src[i - n];
      if (i >= n - 1) out[i] = s / n;
    }
    return out;
  },
};
