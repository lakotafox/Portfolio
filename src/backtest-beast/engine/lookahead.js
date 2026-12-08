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
import { isPanel } from './portfolio.js';

const FIELDS = ['t', 'o', 'h', 'l', 'c', 'v'];
const PANEL_FIELDS = ['o', 'h', 'l', 'c', 'v', 'alive', 'member'];
export const EVERY_BAR_BELOW = 300;

const head = (a, k) => (a.subarray ? a.subarray(0, k) : a.slice(0, k));

/** Bars restricted to the first k rows (subarray views, no copying). Funding events after the last kept bar are dropped. */
export function truncateBars(bars, k) {
  const out = { ...bars };
  for (const f of FIELDS) if (bars[f]) out[f] = head(bars[f], k);
  if (bars.funding && bars.funding.t && k > 0) {
    const last = bars.t[k - 1];
    let m = 0;
    while (m < bars.funding.t.length && bars.funding.t[m] <= last) m++;
    out.funding = { ...bars.funding, t: head(bars.funding.t, m), rate: head(bars.funding.rate, m) };
  }
  return out;
}

/** Panel restricted to the first k rows of the timeline (every per-symbol array cut the same way). */
export function truncatePanel(panel, k) {
  const out = { ...panel, t: head(panel.t, k) };
  for (const f of PANEL_FIELDS) if (Array.isArray(panel[f])) out[f] = panel[f].map((a) => (a ? head(a, k) : a));
  return out;
}

/** The comparable series of a strategy output: targets, order prices, or one weight series per symbol. */
function outputSeries(out, symbols) {
  if (ArrayBuffer.isView(out)) return [['target', out]];
  if (Array.isArray(out)) return out.map((w, k) => [symbols ? `weight of ${symbols[k]}` : `weight #${k}`, w]);
  const list = [['target', out.target]];
  if (out.limit) list.push(['limit price', out.limit]);
  if (out.stop) list.push(['stop price', out.stop]);
  if (out.tif && ArrayBuffer.isView(out.tif)) list.push(['tif', out.tif]);
  return list;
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
  const panel = isPanel(bars);
  const n = bars.t.length;
  const full = outputSeries(compiled.run({ data: bars, params, ind }), panel ? bars.symbols : null);

  const points = cutPoints(n, options);
  let firstBad = -1, badCut = -1, badA = 0, badB = 0, badName = 'target';
  for (let j = 0; j < points.length; j++) {
    const k = points[j];
    const part = outputSeries(compiled.run({ data: panel ? truncatePanel(bars, k) : truncateBars(bars, k), params, ind }), panel ? bars.symbols : null);
    for (let m = 0; m < full.length; m++) {
      const name = full[m][0], fa = full[m][1];
      const hit = part.find((x) => x[0] === name);
      const pa = hit ? hit[1] : null;
      for (let i = 0; i < k; i++) {
        const pv = pa ? pa[i] : NaN;
        if (!same(pv, fa[i])) {
          if (firstBad < 0 || i < firstBad) { firstBad = i; badCut = k; badA = fa[i]; badB = pv; badName = name; }
          break;
        }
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
    detail: `The ${badName} at bar ${firstBad} is ${badA} on the full series but ${badB} when the data stops at bar ${badCut - 1}: ` +
      'the strategy reads bars from the future (e.g. a negative shift, data[i + 1], or statistics over the whole series). ' +
      `(Heuristic check, ${how}.)`,
  };
}
