// Portfolio presets (presets/portfolio.js): contract format, masks (no data yet / dead / non-member -> weight 0),
// gross <= leverage, trades through runPortfolio, no look-ahead, and the hand-checkable rule of each preset.
import { describe, expect, test } from 'bun:test';
import { PRESETS } from './index.js';
import { compileStrategy } from '../engine/strategy-runtime.js';
import { runPortfolio, strategyConfig } from '../engine/portfolio.js';
import { lookAheadCheck } from '../engine/lookahead.js';
import { mkPanel, NO_COSTS } from '../engine/test-helpers.js';
import { presetKind } from '../ui/portfolio-util.js';
import * as ind from '../indicators/index.js';

const PORTFOLIO = PRESETS.filter((p) => presetKind(p) === 'portfolio');
const byId = (id) => PORTFOLIO.find((p) => p.id === id);
const build = (id, params = {}) => {
  const c = compileStrategy(byId(id).code, { ind });
  return (panel) => c.run({ panel, ind, params });
};

/** Each value of `got` is within 1e-12 of the same position in `want`. */
const near = (got, want) => {
  expect(got.length).toBe(want.length);
  got.forEach((x, k) => expect(x).toBeCloseTo(want[k], 12));
};

/** Park-Miller LCG in (0, 1). */
function rng(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/**
 * Close series as a random walk: per-bar drift and uniform shocks of +-vol (a plain mix of seeds and vols).
 * Bars before `from` and from `to` on are NaN (not listed yet / delisted).
 */
function walk(n, { seed, vol = 0.01, drift = 0, from = 0, to = n, p0 = 100 }) {
  const r = rng(seed), c = new Array(n).fill(NaN);
  let p = p0;
  for (let i = 0; i < n; i++) {
    p *= 1 + drift + (r() - 0.5) * 2 * vol;
    if (i >= from && i < to) c[i] = p;
  }
  return c;
}

/** Panel from close series with opens = the previous close (no gaps), NaN wherever the close is NaN. */
function panelOf(symbols, c, member = null) {
  const o = c.map((s) => s.map((x, i) => (x === x ? (i > 0 && s[i - 1] === s[i - 1] ? s[i - 1] : x) : NaN)));
  return mkPanel({ symbols, c, o, member });
}

const N = 1500;
// 5 symbols: B lists late (bar 400), D dies early (after bar 899), E has the strongest uptrend
const CLOSES = [
  walk(N, { seed: 11, vol: 0.012, drift: 0.0003 }),
  walk(N, { seed: 22, vol: 0.02, drift: 0.0004, from: 400 }),
  walk(N, { seed: 33, vol: 0.006, drift: 0.0002 }),
  walk(N, { seed: 44, vol: 0.015, drift: 0.0003, to: 900 }),
  walk(N, { seed: 55, vol: 0.018, drift: 0.0008 }),
];
const SYMS = ['AAA', 'BBB', 'CCC', 'DDD', 'EEE'];
const PLAIN = panelOf(SYMS, CLOSES);
// the same panel with a point-in-time membership mask: CCC is out of the index for bars 300-699, EEE until bar 100
const MEMBER = CLOSES.map((_, k) => Uint8Array.from({ length: N }, (_, i) => (k === 2 && i >= 300 && i < 700) || (k === 4 && i < 100) ? 0 : 1));
const PIT = panelOf(SYMS, CLOSES, MEMBER);

// two cointegrated symbols: log Y = 0.5 + 0.8 log X + an AR(1) deviation (phi 0.9)
function cointegrated(n, seed = 5) {
  const r = rng(seed), x = [], y = [];
  let lx = Math.log(50), dev = 0;
  for (let i = 0; i < n; i++) {
    lx += (r() - 0.5) * 0.03;
    dev = 0.9 * dev + (r() - 0.5) * 0.05;
    x.push(Math.exp(lx)); y.push(Math.exp(0.5 + 0.8 * lx + dev));
  }
  return panelOf(['X', 'Y'], [x, y]);
}
const PAIR = cointegrated(N);

describe('portfolio presets', () => {
  test('six portfolio presets with unique ids, headers and the portfolio kind', () => {
    expect(PORTFOLIO.map((p) => p.id)).toEqual(['momentum-rotation', 'dual-momentum-rotation', 'inverse-vol-parity', 'sixty-forty', 'pairs-zscore', 'equal-weight']);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
    expect(PRESETS.slice(0, 10).every((p) => presetKind(p) === 'single')).toBe(true);   // the ten single-asset ones come first, unchanged
    for (const p of PORTFOLIO) {
      expect(p.name).not.toBe('Untitled strategy');
      expect(p.description.length).toBeGreaterThan(40);
      const c = compileStrategy(p.code, { ind });
      expect(c.kind).toBe('portfolio');
      expect(['monthly', 'bar']).toContain(c.rebalance);
      expect(p.params).toEqual(c.params);
      for (const [key, def] of Object.entries(p.params)) {
        expect(typeof def.default).toBe('number');
        expect(def.default).toBeGreaterThanOrEqual(def.min);
        expect(def.default).toBeLessThanOrEqual(def.max);
        expect(def.step).toBeGreaterThan(0);
        expect(typeof def.label).toBe('string');
        expect(key.length).toBeGreaterThan(0);
      }
    }
  });

  for (const p of PORTFOLIO) {
    describe(p.id, () => {
      const compiled = compileStrategy(p.code, { ind });
      const isPairs = p.id === 'pairs-zscore';

      for (const [label, panel] of [['plain panel', PLAIN], ['point-in-time panel', PIT]]) {
        test(`weights on the 5-symbol ${label}: finite where alive, 0 for dead / not listed / non-member, gross <= 1`, () => {
          const w = compiled.run({ panel, ind });
          expect(w.length).toBe(5);
          for (let i = 0; i < N; i++) {
            let gross = 0;
            for (let k = 0; k < 5; k++) {
              const x = w[k][i];
              expect(w[k].length).toBe(N);
              expect(Number.isFinite(x)).toBe(true);                    // never NaN: nothing is left to "keep"
              if (!panel.alive[k][i] || (panel.member && !panel.member[k][i])) expect(x).toBe(0);
              gross += Math.abs(x);
            }
            expect(gross).toBeLessThanOrEqual(1 + 1e-12);
          }
        });

        test(`runs through runPortfolio on the ${label}${isPairs ? ' (5 symbols: pairs stays flat)' : ' and trades'}`, () => {
          const cfg = strategyConfig(compiled, {});
          const r = runPortfolio(panel, compiled.run({ panel, ind }), cfg);
          expect(Number.isFinite(r.equity[r.equity.length - 1])).toBe(true);
          expect(r.equity.every((x) => Number.isFinite(x) && x > 0)).toBe(true);
          if (isPairs) expect(r.trades.length).toBe(0);
          else expect(r.trades.length).toBeGreaterThanOrEqual(3);
          // the strategy never put weight on a non-member (the engine would warn) and never exceeded the leverage limit
          expect(r.warnings.some((x) => /not index members/.test(x))).toBe(false);
          expect(r.warnings.some((x) => /exceeded the leverage limit/.test(x))).toBe(false);
          // no costs and no gaps: the invested fraction cannot exceed the leverage limit of 1 (up to float noise)
          const free = runPortfolio(panel, compiled.run({ panel, ind }), strategyConfig(compiled, NO_COSTS));
          for (const g of free.grossExposure) expect(g).toBeLessThanOrEqual(1 + 1e-9);
          expect(Math.max(...r.grossExposure)).toBeLessThanOrEqual(1.02);                 // with costs the cash dips a hair below 0 (commission is paid out of the invested money)
        });
      }

      test('no look-ahead on the 5-symbol panel (late listing, a delisting, a membership mask)', () => {
        const r = lookAheadCheck(PIT, p.code, {}, { ind });
        expect(r.ok).toBe(true);
        expect(r.cutsChecked).toBeGreaterThan(20);
      });
    });
  }

  test('a held symbol that dies is closed by the engine (delisting) and the weights give it 0 from then on', () => {
    for (const id of ['equal-weight', 'inverse-vol-parity', 'sixty-forty']) {
      const run = build(id);
      const w = run(PLAIN);
      expect(w[3].slice(900).every((x) => x === 0)).toBe(true);
      expect(w[3][899]).toBeGreaterThan(0);
      const r = runPortfolio(PLAIN, w, strategyConfig(compileStrategy(byId(id).code, { ind }), {}));
      expect(r.trades.some((t) => t.symbol === 'DDD' && t.exitReason === 'delisted')).toBe(true);
    }
  });
});

describe('momentum-rotation', () => {
  // four constant-growth symbols: G1 > G2 > G3 > G4 (per bar), 400 bars
  const rates = [0.002, 0.0015, 0.001, -0.001];
  const grow = (r) => Array.from({ length: 400 }, (_, i) => 100 * (1 + r) ** i);
  const P = panelOf(['G1', 'G2', 'G3', 'G4'], rates.map(grow));

  test('holds the top K by 12-1 return at 1/K each, nothing before the lookback exists', () => {
    const w = build('momentum-rotation')(P);
    for (let k = 0; k < 4; k++) expect(w[k][251]).toBe(0);                  // 252 bars of history are needed (close[i-21]/close[i-252])
    near(w.map((s) => s[300]), [1 / 3, 1 / 3, 1 / 3, 0]);
    const w1 = build('momentum-rotation', { topK: 1 })(P);
    expect(w1.map((s) => s[300])).toEqual([1, 0, 0, 0]);
  });

  test('skips the latest month: a symbol that crashes in the last 21 bars still ranks by its earlier return', () => {
    const base = grow(0.001);
    const crash = base.map((x, i) => (i > 379 ? x * 0.5 : x));              // -50% in the last 20 bars of the 400
    const calm = grow(0.0005);
    const P2 = panelOf(['CRASH', 'CALM'], [crash, calm]);
    const w = build('momentum-rotation', { topK: 1 })(P2);
    expect(w[0][399]).toBe(1);                                              // the crash is inside the skipped month
    expect(w[1][399]).toBe(0);
    const noSkip = build('momentum-rotation', { topK: 1, skip: 0 })(P2);
    expect(noSkip[1][399]).toBe(1);                                         // without the skip the crash counts
  });

  test('a symbol with no data yet is never picked and fewer than K scored names leave cash', () => {
    const late = grow(0.01).map((x, i) => (i < 300 ? NaN : x));
    const P3 = panelOf(['OLD', 'NEW'], [grow(0.001), late]);
    const w = build('momentum-rotation', { topK: 2 })(P3);
    expect(w[1][350]).toBe(0);                                              // NEW has only 50 bars
    expect(w[0][350]).toBe(0.5);                                            // 1/K, the other half stays in cash
  });
});

describe('dual-momentum-rotation', () => {
  const n = 400;
  const line = (r) => Array.from({ length: n }, (_, i) => 100 * (1 + r) ** i);
  test('holds the best risk asset while it beats the safe asset, the safe asset when it does not', () => {
    // risk assets A (+0.1%/bar) and B (+0.2%/bar), safe S (+0.02%/bar): A, B beat S, so B
    const up = panelOf(['A', 'B', 'S'], [line(0.001), line(0.002), line(0.0002)]);
    const w = build('dual-momentum-rotation')(up);
    expect(w.map((s) => s[300])).toEqual([0, 1, 0]);
    // both risk assets fall: S wins
    const down = panelOf(['A', 'B', 'S'], [line(-0.001), line(-0.002), line(0.0002)]);
    expect(build('dual-momentum-rotation')(down).map((s) => s[300])).toEqual([0, 0, 1]);
    // before the lookback is available: cash
    expect(w.map((s) => s[100])).toEqual([0, 0, 0]);
  });
  test('the safe asset can be picked by position, and a missing safe asset means cash', () => {
    const P = panelOf(['S', 'A', 'B'], [line(0.0002), line(-0.001), line(-0.002)]);
    expect(build('dual-momentum-rotation', { safe: 1 })(P).map((s) => s[300])).toEqual([1, 0, 0]);
    const late = line(0.0002).map((x, i) => (i < 350 ? NaN : x));
    const Q = panelOf(['A', 'B', 'S'], [line(-0.001), line(-0.002), late]);
    expect(build('dual-momentum-rotation')(Q).map((s) => s[300])).toEqual([0, 0, 0]);   // fails the 0% hurdle, safe not listed
    const R = panelOf(['A', 'B', 'S'], [line(0.001), line(0.002), late]);
    expect(build('dual-momentum-rotation')(R).map((s) => s[300])).toEqual([0, 1, 0]);   // hurdle 0%: B's return is positive
  });
});

describe('inverse-vol-parity', () => {
  test('weights are proportional to 1 / realized volatility and sum to 1', () => {
    const n = 300;
    // alternating +1% / -1% vs +2% / -2% returns: volatility ratio 1 : 2 -> weights 2/3 and 1/3
    const make = (amp) => { let p = 100; return Array.from({ length: n }, (_, i) => (p *= 1 + (i % 2 ? amp : -amp))); };
    const P = panelOf(['LOW', 'HIGH'], [make(0.01), make(0.02)]);
    const w = build('inverse-vol-parity')(P);
    expect(w[0][200] + w[1][200]).toBeCloseTo(1, 12);
    expect(w[0][200] / w[1][200]).toBeCloseTo(2, 1);
    expect(w[0][10]).toBe(0);                                               // not enough history for 60 returns
  });
});

describe('sixty-forty', () => {
  const n = 120;
  const flatLine = (p) => new Array(n).fill(p);
  test('two symbols 60/40 (parameter for the first weight), other sizes equal weight', () => {
    const two = panelOf(['STK', 'BND'], [flatLine(100), flatLine(50)]);
    near(build('sixty-forty')(two).map((s) => s[50]), [0.6, 0.4]);
    near(build('sixty-forty', { first: 0.7 })(two).map((s) => s[50]), [0.7, 0.3]);
    const three = panelOf(['A', 'B', 'C'], [flatLine(1), flatLine(2), flatLine(3)]);
    near(build('sixty-forty')(three).map((s) => s[50]), [1 / 3, 1 / 3, 1 / 3]);
  });
  test('a symbol with no bars yet: the other takes 100% (weights sum to 1 over what exists)', () => {
    const late = flatLine(50).map((x, i) => (i < 60 ? NaN : x));
    const P = panelOf(['STK', 'BND'], [flatLine(100), late]);
    const w = build('sixty-forty')(P);
    expect(w.map((s) => s[30])).toEqual([1, 0]);
    near(w.map((s) => s[90]), [0.6, 0.4]);
  });
});

describe('equal-weight', () => {
  test('1/N over the symbols alive at the bar', () => {
    const w = build('equal-weight')(PLAIN);
    near(w.map((s) => s[100]), [1 / 4, 0, 1 / 4, 1 / 4, 1 / 4]);   // BBB lists at bar 400
    near(w.map((s) => s[500]), [1 / 5, 1 / 5, 1 / 5, 1 / 5, 1 / 5]);
    near(w.map((s) => s[1000]), [1 / 4, 1 / 4, 1 / 4, 0, 1 / 4]);  // DDD died at bar 900
    const m = build('equal-weight')(PIT);
    near(m.map((s) => s[50]), [1 / 3, 0, 1 / 3, 1 / 3, 0]);        // EEE is not a member yet
  });
});

describe('pairs-zscore', () => {
  const run = (panel, params) => build('pairs-zscore', params)(panel);

  test('trades a cointegrated pair: dollar-neutral +-0.5 legs, entering past |z| 2 and leaving inside 0.5', () => {
    const w = run(PAIR);
    const cfg = strategyConfig(compileStrategy(byId('pairs-zscore').code, { ind }), {});
    expect(cfg.rebalance).toBe('bar');
    let on = 0, long = 0, short = 0;
    for (let i = 0; i < N; i++) {
      expect(w[0][i] + w[1][i]).toBe(0);                                    // dollar-neutral
      expect([0, 0.5, -0.5]).toContain(w[1][i]);
      if (w[1][i] !== 0) on++;
      if (w[1][i] > 0) long++; else if (w[1][i] < 0) short++;
    }
    expect(on).toBeGreaterThan(100);
    expect(long).toBeGreaterThan(0);
    expect(short).toBeGreaterThan(0);
    // the first 120 + 60 - 2 bars cannot have a z-score yet
    expect(w[1].slice(0, 178).every((x) => x === 0)).toBe(true);
    // every entry bar has |z| above the entry level, every exit bar |z| below the exit level
    const lx = PAIR.c[0].map(Math.log), ly = PAIR.c[1].map(Math.log);
    const z = ind.zscore(ind.spread(lx, ly, ind.ols(lx, ly, 120).beta), 60);
    for (let i = 1; i < N; i++) {
      if (w[1][i - 1] === 0 && w[1][i] !== 0) expect(Math.abs(z[i])).toBeGreaterThan(2);
      if (w[1][i - 1] !== 0 && w[1][i] === 0) expect(Math.abs(z[i])).toBeLessThan(0.5);
      if (w[1][i] > 0) expect(z[i]).toBeLessThan(0.5);                      // long symbol 2 only while the spread is not rich
      if (w[1][i] < 0) expect(z[i]).toBeGreaterThan(-0.5);
    }
  });

  test('makes trades through runPortfolio (both legs, long and short), finite equity, gross <= 1 on entry', () => {
    const compiled = compileStrategy(byId('pairs-zscore').code, { ind });
    const r = runPortfolio(PAIR, compiled.run({ panel: PAIR, ind }), strategyConfig(compiled, {}));
    expect(r.trades.length).toBeGreaterThanOrEqual(4);
    expect(new Set(r.trades.map((t) => t.symbol))).toEqual(new Set(['X', 'Y']));
    expect(r.trades.some((t) => t.side > 0) && r.trades.some((t) => t.side < 0)).toBe(true);
    expect(r.equity.every((x) => Number.isFinite(x) && x > 0)).toBe(true);
    expect(r.warnings.some((x) => /leverage limit/.test(x))).toBe(false);
    // a spread that really mean-reverts should pay before costs
    const free = runPortfolio(PAIR, compiled.run({ panel: PAIR, ind }), strategyConfig(compiled, NO_COSTS));
    expect(free.equity[free.equity.length - 1]).toBeGreaterThan(10000);
  });

  test('look-ahead check passes on the pair panel', () => {
    expect(lookAheadCheck(PAIR, byId('pairs-zscore').code, {}, { ind }).ok).toBe(true);
  });

  test('weight 0 when the universe is not exactly 2 symbols (1, 3 or 5)', () => {
    const one = panelOf(['X'], [PAIR.c[0]]);
    const three = panelOf(['X', 'Y', 'Z'], [PAIR.c[0], PAIR.c[1], PAIR.c[0]]);
    for (const P of [one, three, PLAIN]) for (const s of run(P)) expect(s.every((x) => x === 0)).toBe(true);
  });

  test('flat while a leg is missing: a leg that dies closes the pair, a leg that lists late waits', () => {
    const c0 = PAIR.c[0], c1 = PAIR.c[1];
    const dies = panelOf(['X', 'Y'], [c0, Array.from(c1, (x, i) => (i < 700 ? x : NaN))]);
    const w = run(dies);
    expect(w[0].slice(700).every((x) => x === 0) && w[1].slice(700).every((x) => x === 0)).toBe(true);
    expect(w[1].slice(0, 700).some((x) => x !== 0)).toBe(true);
    const late = panelOf(['X', 'Y'], [c0, Array.from(c1, (x, i) => (i < 600 ? NaN : x))]);
    const wl = run(late);
    expect(wl[1].slice(0, 600 + 178).every((x) => x === 0)).toBe(true);     // 600 listing + hedge + z-score windows
    expect(wl[1].slice(778).some((x) => x !== 0)).toBe(true);
    const r = runPortfolio(dies, run(dies), strategyConfig(compileStrategy(byId('pairs-zscore').code, { ind }), {}));
    expect(r.equity.every((x) => Number.isFinite(x))).toBe(true);
  });

  test('non-members get 0', () => {
    const member = [new Uint8Array(N).fill(1), Uint8Array.from({ length: N }, (_, i) => (i >= 500 && i < 900 ? 0 : 1))];
    const P = panelOf(['X', 'Y'], PAIR.c, member);
    const w = run(P);
    for (let i = 500; i < 900; i++) { expect(w[0][i]).toBe(0); expect(w[1][i]).toBe(0); }
    expect(w[1].some((x) => x !== 0)).toBe(true);
  });
});
