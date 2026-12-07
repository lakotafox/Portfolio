// Look-ahead check (CONTRACT.md section 6). A HEURISTIC: it can prove look-ahead, never its absence.
//
// A strategy without look-ahead produces the same target at bar i whether or not bars after i exist. We run it on
// the full series and on copies truncated at many cut points; any target before a cut that differs from the full
// run means the code read data from after that bar (negative shift, whole-series normalization, peeking at
// data.c[i + 1], ...). Series under 300 bars are cut at EVERY bar; longer ones at `cuts` evenly spaced points plus
// `randomCuts` seeded random points (a peek that only happens on some bars is caught when a cut lands right after
// such a bar). Every run uses a fresh strategy instance (compileStrategy re-instantiates the code per run), so a
// value memoized at module level on the full series cannot hide the look-ahead from the truncated runs.

import { compileStrategy } from './strategy-runtime.js';

const FIELDS = ['t', 'o', 'h', 'l', 'c', 'v'];
export const EVERY_BAR_BELOW = 300;

/** Bars restricted to the first k rows (subarray views, no copying). */
export function truncateBars(bars, k) {
  const out = { ...bars };
  for (const f of FIELDS) if (bars[f]) out[f] = bars[f].subarray ? bars[f].subarray(0, k) : bars[f].slice(0, k);
  return out;
}

/** Same value? NaN equals NaN; tiny float noise (1e-9 relative) is tolerated. */
function same(a, b) {
  if (a === b) return true;
  const an = a !== a, bn = b !== b;
  if (an || bn) return an && bn;
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

/** mulberry32 */
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Cut points k (the truncated series keeps bars 0..k-1), ascending, each with 2 <= k < n.
 * @returns {number[]}
 */
export function cutPoints(n, { cuts = 6, randomCuts = 48, seed = 1 } = {}) {
  const set = new Set();
  if (n < EVERY_BAR_BELOW) { for (let k = 2; k < n; k++) set.add(k); }
  else {
    for (let j = 1; j <= cuts; j++) set.add(Math.round((n * j) / (cuts + 1)));
    const rand = rng(seed ^ n);
    for (let j = 0, tries = 0; j < randomCuts && tries < randomCuts * 20; tries++) {
      const k = 2 + Math.floor(rand() * (n - 2));
      if (!set.has(k)) { set.add(k); j++; }
    }
  }
  return [...set].filter((k) => k >= 2 && k < n).sort((a, b) => a - b);
}

/**
 * @param {object} bars
 * @param {string|object} code    strategy code or a compiled strategy (compileStrategy re-instantiates per run)
 * @param {object} params         parameter values (defaults fill the rest)
 * @param {{cuts?:number, randomCuts?:number, seed?:number, ind?:object}} [options]
 * @param {(done:number,total:number)=>void} [onProgress]
 * @returns {{ok:boolean, heuristic:true, firstBadIndex?:number, detail:string, cutsChecked:number}}
 */
export function lookAheadCheck(bars, code, params = {}, options = {}, onProgress) {
  const { ind } = options;
  const compiled = typeof code === 'string' ? compileStrategy(code, { ind }) : code;
  const n = bars.c.length;
  const full = compiled.run({ data: bars, params, ind });

  const points = cutPoints(n, options);
  let firstBad = -1, badCut = -1, badA = 0, badB = 0;
  for (let j = 0; j < points.length; j++) {
    const k = points[j];
    const part = compiled.run({ data: truncateBars(bars, k), params, ind });
    for (let i = 0; i < k; i++) {
      if (!same(part[i], full[i])) {
        if (firstBad < 0 || i < firstBad) { firstBad = i; badCut = k; badA = full[i]; badB = part[i]; }
        break;
      }
    }
    if (onProgress) onProgress(j + 1, points.length);
  }
  const how = n < EVERY_BAR_BELOW ? `the series cut at every bar (${points.length} cuts)` : `${points.length} cut points`;
  if (firstBad < 0) {
    return {
      ok: true, heuristic: true, cutsChecked: points.length,
      detail: `No look-ahead found with ${how}. This is a heuristic: it proves look-ahead when it finds it, but a pass is not a proof that there is none.`,
    };
  }
  return {
    ok: false, heuristic: true, firstBadIndex: firstBad, cutsChecked: points.length,
    detail: `The target at bar ${firstBad} is ${badA} on the full series but ${badB} when the data stops at bar ${badCut - 1}: ` +
      'the strategy reads bars from the future (e.g. a negative shift, data[i + 1], or statistics over the whole series). ' +
      `(Heuristic check, ${how}.)`,
  };
}
