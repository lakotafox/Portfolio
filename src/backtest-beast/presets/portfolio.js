// Portfolio presets (CONTRACT.md section 12): the strategies Portfolio mode offers in its Strategy dropdown.
// Same file shape as the single-asset presets plus `export const kind = 'portfolio'` and a rebalance schedule;
// `strategy({ panel, ind, params, util })` returns one Float64Array of weights per symbol (signed fraction of equity).
//
// Rules every preset here follows:
//  - weights at bar i use closes up to and including bar i (rolling windows, util.shift, util.fill: all causal);
//  - a symbol with no real bar at bar i (not listed yet, delisted, a holiday of its own market) or that is not an index
//    member at bar i gets weight 0, so the engine never gets a weight on something it cannot trade or hold;
//  - gross exposure never exceeds 1 (long-only presets sum to at most 1, the pairs preset is +0.5 / -0.5);
//  - textbook rules, not recommendations: nothing is tuned to any market, and the descriptions say where each one hurts.
//
// Each code string is self-contained (the editor shows exactly what runs), so the small `usable` helper is pasted
// into every preset that needs it.

/** Per-symbol 0/1 masks: 1 when the symbol has a real positive close at bar i AND is an index member at bar i. */
const USABLE = `// usable[k][i] = 1 when symbol k has a real bar at bar i and is an index member there (everything else gets weight 0)
function usable(panel) {
  return panel.symbols.map((_, k) => {
    const c = panel.c[k], out = new Uint8Array(panel.t.length);
    for (let i = 0; i < out.length; i++) {
      const real = panel.alive ? panel.alive[k][i] : c[i] === c[i];
      const inIndex = !panel.member || !panel.member[k] || panel.member[k][i];
      out[i] = real && inIndex && c[i] > 0 ? 1 : 0;
    }
    return out;
  });
}`;

export const PORTFOLIO_SOURCES = [
  {
    id: 'momentum-rotation',
    code: `// @name Momentum rotation (12-1, top K)
// @description Ranks the universe by its 12-month return skipping the latest month (the classic 12-1 momentum, 252 and 21 daily bars), holds the top K names at 1/K each, rebalances monthly. Fewer than K names with enough history means the rest stays in cash. Long only; it buys what already rose, so it lags at trend reversals and pays turnover costs every month.
export const kind = 'portfolio';
export const rebalance = 'monthly';
export const params = {
  lookback: { default: 252, min: 40, max: 756, step: 1, label: 'Lookback bars (12 months)' },
  skip: { default: 21, min: 0, max: 126, step: 1, label: 'Skip latest bars (1 month)' },
  topK: { default: 3, min: 1, max: 30, step: 1, label: 'Names to hold (K)' },
};
${USABLE}
export function strategy({ panel, ind, params, util }) {
  const n = panel.t.length;
  const L = Math.max(2, Math.round(params.lookback));
  const skip = Math.min(Math.max(0, Math.round(params.skip)), L - 1);
  const K = Math.max(1, Math.floor(params.topK));
  const ok = usable(panel);
  // score = close[i - skip] / close[i - lookback] - 1 (forward-filled closes, so a gap in one market does not blank the score)
  const score = panel.c.map((c, k) => {
    const r = ind.returns(util.shift(util.fill(c), skip), L - skip);
    for (let i = 0; i < n; i++) if (!ok[k][i] || !isFinite(r[i])) r[i] = NaN;
    return r;
  });
  const w = panel.symbols.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    for (const k of util.topK(score, K, i)) w[k][i] = 1 / K;
  }
  return w;
}
`,
  },
  {
    id: 'dual-momentum-rotation',
    code: `// @name Dual momentum (absolute + relative)
// @description Relative leg: pick the risk asset with the best lookback return. Absolute leg: hold it only if that return beats the safe asset's own lookback return (0% if the safe asset has no history yet), otherwise hold the safe asset (cash if it has no bars). The safe asset is the last symbol of the universe unless set (SPY, VEU, BIL style). 100% in one asset at a time, monthly; whipsaws in sideways markets.
export const kind = 'portfolio';
export const rebalance = 'monthly';
export const params = {
  lookback: { default: 252, min: 20, max: 756, step: 1, label: 'Lookback bars (12 months)' },
  safe: { default: 0, min: 0, max: 50, step: 1, label: 'Safe asset position (0 = last symbol, 1 = first, 2 = second ...)' },
};
${USABLE}
export function strategy({ panel, ind, params, util }) {
  const S = panel.symbols.length, n = panel.t.length;
  const L = Math.max(2, Math.round(params.lookback));
  const safeK = params.safe >= 1 ? Math.min(Math.round(params.safe), S) - 1 : S - 1;
  const ok = usable(panel);
  const ret = panel.c.map((c, k) => {
    const r = ind.returns(util.fill(c), L);
    for (let i = 0; i < n; i++) if (!ok[k][i] || !isFinite(r[i])) r[i] = NaN;
    return r;
  });
  const w = panel.symbols.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    let best = -1;
    for (let k = 0; k < S; k++) {
      if (k === safeK || ret[k][i] !== ret[k][i]) continue;
      if (best < 0 || ret[k][i] > ret[best][i]) best = k;
    }
    if (best < 0) continue;                                   // no risk asset has a lookback return yet: stay in cash
    const hurdle = ret[safeK][i] === ret[safeK][i] ? ret[safeK][i] : 0;
    if (ret[best][i] > hurdle) w[best][i] = 1;
    else if (ok[safeK][i]) w[safeK][i] = 1;
  }
  return w;
}
`,
  },
  {
    id: 'inverse-vol-parity',
    code: `// @name Inverse-volatility risk parity
// @description Each name gets a weight proportional to 1 / its realized volatility (stdev of daily returns over the lookback), so calmer assets carry more capital and every name contributes a similar amount of risk. Weights sum to 1 over the names with a full lookback; monthly rebalance. Long only, unlevered: it ignores correlations and in a bond-heavy universe it is mostly bonds.
export const kind = 'portfolio';
export const rebalance = 'monthly';
export const params = {
  lookback: { default: 60, min: 10, max: 500, step: 1, label: 'Volatility lookback (bars)' },
};
${USABLE}
export function strategy({ panel, ind, params, util }) {
  const S = panel.symbols.length, n = panel.t.length;
  const L = Math.max(2, Math.round(params.lookback));
  const ok = usable(panel);
  const vol = panel.c.map((c) => ind.stdev(ind.returns(util.fill(c), 1), L));
  const w = panel.symbols.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < S; k++) if (ok[k][i] && vol[k][i] > 0) sum += 1 / vol[k][i];
    if (!(sum > 0)) continue;
    for (let k = 0; k < S; k++) if (ok[k][i] && vol[k][i] > 0) w[k][i] = 1 / vol[k][i] / sum;
  }
  return w;
}
`,
  },
  {
    id: 'sixty-forty',
    code: `// @name 60/40 fixed weights
// @description Two symbols: the first at 60%, the second at 40% (the first-symbol weight is a parameter), rebalanced back to those weights every month. With any other number of symbols it holds them all at equal weight instead. If a symbol has no bars yet (or was delisted) the others are scaled up to 100%. Long only; the classic stock/bond mix, so it falls with stocks and with bonds when both fall together.
export const kind = 'portfolio';
export const rebalance = 'monthly';
export const params = {
  first: { default: 0.6, min: 0, max: 1, step: 0.05, label: 'Weight of the first symbol (the second gets the rest)' },
};
${USABLE}
export function strategy({ panel, params }) {
  const S = panel.symbols.length, n = panel.t.length;
  const first = Math.min(1, Math.max(0, params.first));
  const target = panel.symbols.map((_, k) => (S === 2 ? (k === 0 ? first : 1 - first) : 1));
  const ok = usable(panel);
  const w = panel.symbols.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < S; k++) if (ok[k][i]) sum += target[k];
    if (!(sum > 0)) continue;
    for (let k = 0; k < S; k++) if (ok[k][i]) w[k][i] = target[k] / sum;
  }
  return w;
}
`,
  },
  {
    id: 'pairs-zscore',
    code: `// @name Pairs z-score mean reversion
// @description For a universe of EXACTLY 2 symbols (any other size: weight 0, no trades). Regress log(symbol 2) on log(symbol 1) over a rolling window (ind.ols), take the z-score of the hedged spread, enter when |z| > entry (spread rich: short symbol 2, long symbol 1; cheap: the reverse), exit when |z| < exit. Legs are +0.5 / -0.5 of equity (dollar-neutral, not beta-neutral); needs short selling on. No stop: a pair whose link breaks keeps losing.
export const kind = 'portfolio';
export const rebalance = 'bar';
export const band = 0.1;
export const params = {
  hedge: { default: 120, min: 20, max: 500, step: 1, label: 'Hedge-ratio window (bars)' },
  zWindow: { default: 60, min: 10, max: 500, step: 1, label: 'Z-score window (bars)' },
  entry: { default: 2, min: 0.5, max: 5, step: 0.1, label: 'Enter when |z| above' },
  exit: { default: 0.5, min: 0, max: 3, step: 0.1, label: 'Exit when |z| below' },
};
${USABLE}
export function strategy({ panel, ind, params, util }) {
  const S = panel.symbols.length, n = panel.t.length;
  const w = panel.symbols.map(() => new Float64Array(n));
  if (S !== 2) return w;                                      // pairs trading needs exactly two symbols
  const ok = usable(panel);
  const logs = panel.c.map((c) => util.fill(c).map((x) => (x > 0 ? Math.log(x) : NaN)));
  const beta = ind.ols(logs[0], logs[1], Math.max(2, Math.round(params.hedge))).beta;
  const z = ind.zscore(ind.spread(logs[0], logs[1], beta), Math.max(2, Math.round(params.zWindow)));
  const exitZ = Math.min(params.exit, params.entry);
  let pos = 0;                                                // +1 = long symbol 2 / short symbol 1, -1 = the reverse
  for (let i = 0; i < n; i++) {
    if (!ok[0][i] || !ok[1][i] || z[i] !== z[i]) pos = 0;     // a leg is missing or the spread is not defined yet: flat
    else if (pos === 0) { if (z[i] < -params.entry) pos = 1; else if (z[i] > params.entry) pos = -1; }
    else if (Math.abs(z[i]) < exitZ) pos = 0;
    if (pos !== 0) { w[0][i] = -0.5 * pos; w[1][i] = 0.5 * pos; }
  }
  return w;
}
`,
  },
  {
    id: 'equal-weight',
    code: `// @name Equal weight (monthly rebalance)
// @description The baseline: 1/N of equity in every symbol that has a bar (and is an index member) that day, rebalanced back to equal weights every month. Long only, no signals, nothing to tune: any rotation or parity rule has to beat this after costs.
export const kind = 'portfolio';
export const rebalance = 'monthly';
${USABLE}
export function strategy({ panel }) {
  const S = panel.symbols.length, n = panel.t.length;
  const ok = usable(panel);
  const w = panel.symbols.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    let count = 0;
    for (let k = 0; k < S; k++) count += ok[k][i];
    if (!count) continue;
    for (let k = 0; k < S; k++) if (ok[k][i]) w[k][i] = 1 / count;
  }
  return w;
}
`,
  },
];
