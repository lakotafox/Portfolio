import { describe, expect, test } from 'bun:test';
import * as ind from './index.js';

// ---- deterministic 40-bar dataset (LCG) -------------------------------------------------------------
let seed = 12345;
const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const N = 40;
const C = new Float64Array(N), H = new Float64Array(N), L = new Float64Array(N), V = new Float64Array(N);
{
  let p = 100;
  for (let i = 0; i < N; i++) {
    p += (rnd() - 0.48) * 4;
    C[i] = Math.round(p * 100) / 100;
    H[i] = Math.round((C[i] + rnd() * 2) * 100) / 100;
    L[i] = Math.round((C[i] - rnd() * 2) * 100) / 100;
    V[i] = Math.round(1000 + rnd() * 5000);
  }
}
const f64 = (a) => Float64Array.from(a);

// ---- naive reference implementations (array slices, no shared code with index.js) --------------------
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const refSma = (x, n) => x.map((_, i) => (i < n - 1 ? NaN : mean(Array.from(x).slice(i - n + 1, i + 1))));
function refEma(x, n) {
  const k = 2 / (n + 1), out = [];
  for (let i = 0; i < x.length; i++) {
    if (i < n - 1) out.push(NaN);
    else if (i === n - 1) out.push(mean(Array.from(x).slice(0, n)));
    else out.push(x[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}
// Wilder smoothing written as avg = (prev*(n-1) + x)/n
function refWilder(x, n, first = 0) {
  const out = x.map(() => NaN);
  out[first + n - 1] = mean(Array.from(x).slice(first, first + n));
  for (let i = first + n; i < x.length; i++) out[i] = (out[i - 1] * (n - 1) + x[i]) / n;
  return out;
}
const close = (got, want, eps = 1e-9) => {
  expect(got.length).toBe(want.length);
  for (let i = 0; i < want.length; i++) {
    if (Number.isNaN(want[i])) expect(Number.isNaN(got[i])).toBe(true);
    else expect(Math.abs(got[i] - want[i])).toBeLessThan(eps);
  }
};

describe('basic shape', () => {
  test('output is Float64Array of equal length with NaN warm-up', () => {
    const o = ind.sma(C, 5);
    expect(o).toBeInstanceOf(Float64Array);
    expect(o.length).toBe(N);
    for (let i = 0; i < 4; i++) expect(o[i]).toBeNaN();
    expect(o[4]).not.toBeNaN();
  });
  test('invalid n throws', () => {
    expect(() => ind.sma(C, 0)).toThrow();
    expect(() => ind.ema(C, 2.5)).toThrow();
  });
});

describe('moving averages', () => {
  test('sma', () => close(ind.sma(C, 7), refSma(C, 7)));
  test('sma hand value', () => expect(ind.sma(f64([1, 2, 3, 4, 5]), 3)[4]).toBe(4));
  test('ema seeded with SMA', () => {
    close(ind.ema(C, 10), refEma(C, 10));
    expect(ind.ema(f64([1, 2, 3, 4]), 3)[2]).toBe(2); // seed = (1+2+3)/3
    expect(ind.ema(f64([1, 2, 3, 4]), 3)[3]).toBeCloseTo(3, 12); // 4*0.5 + 2*0.5
  });
  test('wma', () => {
    const o = ind.wma(f64([1, 2, 3, 4, 5]), 3);
    expect(o[2]).toBeCloseTo((1 * 1 + 2 * 2 + 3 * 3) / 6, 12);
    expect(o[4]).toBeCloseTo((3 + 8 + 15) / 6, 12);
  });
  test('rma (Wilder)', () => close(ind.rma(C, 9), refWilder(C, 9)));
});

describe('stdev, zscore, bollinger', () => {
  test('population stdev', () => {
    const o = ind.stdev(f64([2, 4, 4, 4, 5, 5, 7, 9]), 8);
    expect(o[7]).toBeCloseTo(2, 12); // textbook example: population sigma = 2
    const n = 6, ref = C.map((_, i) => {
      if (i < n - 1) return NaN;
      const w = Array.from(C).slice(i - n + 1, i + 1), m = mean(w);
      return Math.sqrt(mean(w.map((x) => (x - m) ** 2)));
    });
    close(ind.stdev(C, n), ref);
  });
  test('zscore', () => {
    const m = refSma(C, 8), sd = ind.stdev(C, 8);
    const ref = C.map((x, i) => (Number.isNaN(m[i]) ? NaN : (x - m[i]) / sd[i]));
    close(ind.zscore(C, 8), ref);
    expect(ind.zscore(f64([5, 5, 5]), 3)[2]).toBe(0);
  });
  test('bollinger', () => {
    const b = ind.bollinger(C, 20, 2), m = refSma(C, 20), sd = ind.stdev(C, 20);
    close(b.mid, m);
    close(b.upper, m.map((x, i) => x + 2 * sd[i]));
    close(b.lower, m.map((x, i) => x - 2 * sd[i]));
  });
});

describe('rsi', () => {
  // Wilder / StockCharts textbook closes; published RSI(14) values 70.53, 66.32, 66.55, 69.41, 66.36, 57.97.
  // The published sheet rounds its intermediate averages, so it sits ~0.07 above the exact value (70.46 ...);
  // the exact recursion is pinned by the independent loop test below, here we allow 0.1.
  const book = f64([
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28,
    46.0, 46.03, 46.41, 46.22, 45.64, 46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03, 44.18, 44.22, 44.57,
    43.42, 42.66, 43.13,
  ]);
  test('matches the textbook example', () => {
    const r = ind.rsi(book, 14);
    for (let i = 0; i < 14; i++) expect(r[i]).toBeNaN();
    [70.53, 66.32, 66.55, 69.41, 66.36, 57.97].forEach((w, k) => expect(Math.abs(r[14 + k] - w)).toBeLessThan(0.1));
    expect(r[14]).toBeCloseTo(70.46, 2);
  });
  test('matches an independent Wilder loop on the dataset', () => {
    const n = 14, d = Array.from(C).map((x, i) => (i ? x - C[i - 1] : NaN));
    const up = d.map((x) => (x > 0 ? x : 0)), dn = d.map((x) => (x < 0 ? -x : 0));
    let au = mean(up.slice(1, n + 1)), ad = mean(dn.slice(1, n + 1));
    const ref = C.map(() => NaN);
    ref[n] = 100 - 100 / (1 + au / ad);
    for (let i = n + 1; i < N; i++) {
      au = (au * (n - 1) + up[i]) / n;
      ad = (ad * (n - 1) + dn[i]) / n;
      ref[i] = 100 - 100 / (1 + au / ad);
    }
    close(ind.rsi(C), ref);
  });
  test('monotone rise gives 100, fall gives 0', () => {
    expect(ind.rsi(f64([1, 2, 3, 4, 5, 6]), 3)[5]).toBe(100);
    expect(ind.rsi(f64([6, 5, 4, 3, 2, 1]), 3)[5]).toBe(0);
  });
});

describe('macd', () => {
  test('lines', () => {
    const m = ind.macd(C, 5, 12, 4);
    const ef = refEma(C, 5), es = refEma(C, 12);
    const line = C.map((_, i) => ef[i] - es[i]);
    close(m.macd, line);
    const first = 11, sig = refEma(line.slice(first), 4);
    const refSig = C.map((_, i) => (i < first ? NaN : sig[i - first]));
    close(m.signal, refSig);
    close(m.hist, line.map((x, i) => x - refSig[i]));
    expect(m.signal[first + 2]).toBeNaN();
    expect(m.signal[first + 3]).not.toBeNaN();
  });
});

describe('range indicators', () => {
  test('highest / lowest', () => {
    const hi = C.map((_, i) => (i < 4 ? NaN : Math.max(...Array.from(C).slice(i - 4, i + 1))));
    const lo = C.map((_, i) => (i < 4 ? NaN : Math.min(...Array.from(C).slice(i - 4, i + 1))));
    close(ind.highest(C, 5), hi);
    close(ind.lowest(C, 5), lo);
  });
  test('donchian', () => {
    const d = ind.donchian(H, L, 10);
    close(d.upper, ind.highest(H, 10));
    close(d.lower, ind.lowest(L, 10));
    for (let i = 9; i < N; i++) expect(d.mid[i]).toBeCloseTo((d.upper[i] + d.lower[i]) / 2, 12);
  });
  test('stoch', () => {
    const s = ind.stoch(H, L, C, 14, 3);
    const k = C.map((x, i) => {
      if (i < 13) return NaN;
      const hh = Math.max(...Array.from(H).slice(i - 13, i + 1)), ll = Math.min(...Array.from(L).slice(i - 13, i + 1));
      return (100 * (x - ll)) / (hh - ll);
    });
    close(s.k, k);
    close(s.d, refSma(k.map((x) => x), 3).map((x, i) => (i < 15 ? NaN : x)));
  });
});

describe('atr and adx', () => {
  const tr = Array.from(C).map((_, i) =>
    i === 0 ? H[0] - L[0] : Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1])));
  test('atr', () => close(ind.atr(H, L, C, 14), refWilder(tr, 14)));
  test('adx', () => {
    const n = 7, pdm = [NaN], mdm = [NaN];
    for (let i = 1; i < N; i++) {
      const up = H[i] - H[i - 1], dn = L[i - 1] - L[i];
      pdm.push(up > dn && up > 0 ? up : 0);
      mdm.push(dn > up && dn > 0 ? dn : 0);
    }
    const trs = [NaN, ...tr.slice(1)];
    // Wilder sums: seed = sum of first n, then sum = sum - sum/n + x (the original book formulation)
    const wsum = (x) => {
      const o = x.map(() => NaN);
      o[n] = x.slice(1, n + 1).reduce((a, b) => a + b, 0);
      for (let i = n + 1; i < N; i++) o[i] = o[i - 1] - o[i - 1] / n + x[i];
      return o;
    };
    const T = wsum(trs), P = wsum(pdm), M = wsum(mdm);
    const pdi = T.map((t, i) => (100 * P[i]) / t), mdi = T.map((t, i) => (100 * M[i]) / t);
    const dx = pdi.map((p, i) => (100 * Math.abs(p - mdi[i])) / (p + mdi[i]));
    const adxRef = dx.map(() => NaN);
    adxRef[2 * n - 1] = mean(dx.slice(n, 2 * n));
    for (let i = 2 * n; i < N; i++) adxRef[i] = (adxRef[i - 1] * (n - 1) + dx[i]) / n;
    const a = ind.adx(H, L, C, n);
    close(a.plusDi, pdi);
    close(a.minusDi, mdi);
    close(a.adx, adxRef);
  });
});

describe('simple transforms', () => {
  test('roc is percent, change and returns', () => {
    const x = f64([100, 110, 99]);
    expect(ind.roc(x, 1)[1]).toBeCloseTo(10, 12);
    expect(ind.roc(x, 2)[2]).toBeCloseTo(-1, 12);
    expect(ind.change(x)[2]).toBeCloseTo(-11, 12);
    expect(ind.returns(x)[1]).toBeCloseTo(0.1, 12);
    expect(ind.returns(x, 2)[2]).toBeCloseTo(-0.01, 12);
    expect(ind.change(x)[0]).toBeNaN();
  });
  test('vwap rolling', () => {
    const n = 5, o = ind.vwap(H, L, C, V, n);
    const ref = C.map((_, i) => {
      if (i < n - 1) return NaN;
      let a = 0, b = 0;
      for (let j = i - n + 1; j <= i; j++) { a += ((H[j] + L[j] + C[j]) / 3) * V[j]; b += V[j]; }
      return a / b;
    });
    close(o, ref);
  });
  test('obv', () => {
    const o = ind.obv(f64([10, 11, 11, 10, 12]), f64([5, 3, 4, 2, 7]));
    expect(Array.from(o)).toEqual([0, 3, 3, 1, 8]);
  });
});

// ---- NaN handling and causality ----------------------------------------------------------------------
const withNaN = (a, k = 5) => { const o = Float64Array.from(a); o.fill(NaN, 0, k); return o; };

describe('leading NaN does not poison the series', () => {
  const k = 5, sh = (a) => Array.from(a).slice(k);
  // Output of the NaN-prefixed input must equal the output on the trimmed input, shifted by k.
  const same = (full, trimmed) => close(full, [...new Array(k).fill(NaN), ...trimmed]);
  const cN = withNaN(C, k), hN = withNaN(H, k), lN = withNaN(L, k), vN = withNaN(V, k);
  const c = f64(sh(C)), h = f64(sh(H)), l = f64(sh(L)), v = f64(sh(V));
  test('single-source indicators', () => {
    same(ind.sma(cN, 5), ind.sma(c, 5));
    same(ind.ema(cN, 5), ind.ema(c, 5));
    same(ind.wma(cN, 5), ind.wma(c, 5));
    same(ind.rma(cN, 5), ind.rma(c, 5));
    same(ind.stdev(cN, 5), ind.stdev(c, 5));
    same(ind.rsi(cN, 7), ind.rsi(c, 7));
    same(ind.zscore(cN, 5), ind.zscore(c, 5));
    same(ind.highest(cN, 5), ind.highest(c, 5));
    same(ind.lowest(cN, 5), ind.lowest(c, 5));
    same(ind.roc(cN, 3), ind.roc(c, 3));
    same(ind.change(cN, 2), ind.change(c, 2));
    same(ind.returns(cN, 2), ind.returns(c, 2));
    const m = ind.macd(cN, 5, 10, 4), mt = ind.macd(c, 5, 10, 4);
    same(m.macd, mt.macd); same(m.signal, mt.signal); same(m.hist, mt.hist);
    const b = ind.bollinger(cN, 5), bt = ind.bollinger(c, 5);
    same(b.upper, bt.upper); same(b.lower, bt.lower); same(b.mid, bt.mid);
  });
  test('multi-source indicators', () => {
    same(ind.atr(hN, lN, cN, 5), ind.atr(h, l, c, 5));
    const a = ind.adx(hN, lN, cN, 5), at = ind.adx(h, l, c, 5);
    same(a.adx, at.adx); same(a.plusDi, at.plusDi); same(a.minusDi, at.minusDi);
    const s = ind.stoch(hN, lN, cN, 5, 3), st = ind.stoch(h, l, c, 5, 3);
    same(s.k, st.k); same(s.d, st.d);
    const d = ind.donchian(hN, lN, 5), dt = ind.donchian(h, l, 5);
    same(d.upper, dt.upper); same(d.mid, dt.mid);
    same(ind.vwap(hN, lN, cN, vN, 5), ind.vwap(h, l, c, v, 5));
    same(ind.obv(cN, vN), ind.obv(c, v));
  });
  test('a NaN in the middle only affects bars that use it', () => {
    const x = Float64Array.from(C); x[20] = NaN;
    const s = ind.sma(x, 5), e = ind.ema(x, 5);
    for (let i = 20; i < 25; i++) expect(s[i]).toBeNaN();
    expect(s[25]).not.toBeNaN();
    expect(s[25]).toBeCloseTo(mean(Array.from(x).slice(21, 26)), 9);
    expect(e[20]).toBeNaN();
    expect(e[21]).not.toBeNaN(); // recursive state survives the gap
  });
});

describe('no look-ahead: earlier outputs never depend on later inputs', () => {
  const flat = (o) => (o instanceof Float64Array ? [Array.from(o)] : Object.values(o).map((a) => Array.from(a)));
  const calls = {
    sma: (c) => ind.sma(c.c, 5), ema: (c) => ind.ema(c.c, 5), wma: (c) => ind.wma(c.c, 5), rma: (c) => ind.rma(c.c, 5),
    stdev: (c) => ind.stdev(c.c, 5), rsi: (c) => ind.rsi(c.c, 7), macd: (c) => ind.macd(c.c, 5, 10, 4),
    bollinger: (c) => ind.bollinger(c.c, 10), atr: (c) => ind.atr(c.h, c.l, c.c, 7), donchian: (c) => ind.donchian(c.h, c.l, 7),
    stoch: (c) => ind.stoch(c.h, c.l, c.c, 7, 3), adx: (c) => ind.adx(c.h, c.l, c.c, 7), roc: (c) => ind.roc(c.c, 3),
    zscore: (c) => ind.zscore(c.c, 6), highest: (c) => ind.highest(c.c, 6), lowest: (c) => ind.lowest(c.c, 6),
    vwap: (c) => ind.vwap(c.h, c.l, c.c, c.v, 6), obv: (c) => ind.obv(c.c, c.v), change: (c) => ind.change(c.c, 2),
    returns: (c) => ind.returns(c.c, 2),
  };
  for (const [name, fn] of Object.entries(calls)) {
    test(name, () => {
      const base = { c: Float64Array.from(C), h: Float64Array.from(H), l: Float64Array.from(L), v: Float64Array.from(V) };
      const edit = { c: Float64Array.from(C), h: Float64Array.from(H), l: Float64Array.from(L), v: Float64Array.from(V) };
      for (const key of ['c', 'h', 'l', 'v']) edit[key][N - 1] *= 1.37; // change the LAST bar everywhere
      const a = flat(fn(base)), b = flat(fn(edit));
      for (let s = 0; s < a.length; s++) {
        for (let i = 0; i < N - 1; i++) {
          if (Number.isNaN(a[s][i])) expect(Number.isNaN(b[s][i])).toBe(true);
          else expect(b[s][i]).toBe(a[s][i]); // bit-identical
        }
      }
    });
  }
});
