// Ready-made strategies in the exact format users write in the editor (CONTRACT.md section 2).
// Every preset uses only `ind.*` and `util.*`, reads bar i and earlier at bar i (no look-ahead), and is described
// honestly: these are textbook rules, not recommendations, and none is tuned to any market.
import { compileStrategy } from '../engine/strategy-runtime.js';
import { PORTFOLIO_SOURCES } from './portfolio.js';

const SOURCES = [
  {
    id: 'buy-hold',
    code: `// @name Buy & hold
// @description Fully long from the first bar to the last. The baseline every other strategy has to beat after costs.
export function strategy({ data }) {
  return new Float64Array(data.c.length).fill(1);
}
`,
  },
  {
    id: 'sma-cross',
    code: `// @name SMA crossover
// @description Long when the fast SMA is above the slow SMA, flat otherwise. Classic trend following: few trades, many small whipsaw losses in ranges.
export const params = {
  fast: { default: 20, min: 2, max: 200, step: 1, label: 'Fast SMA' },
  slow: { default: 50, min: 5, max: 400, step: 1, label: 'Slow SMA' },
};
export function strategy({ data, ind, params, util }) {
  const f = ind.sma(data.c, params.fast), s = ind.sma(data.c, params.slow);
  return util.where(util.gt(f, s), 1, 0);
}
`,
  },
  {
    id: 'ema-cross',
    code: `// @name EMA crossover (long/short)
// @description Long when the fast EMA is above the slow EMA, short when below. Always in the market once warmed up, so it pays costs on every flip.
export const params = {
  fast: { default: 12, min: 2, max: 100, step: 1, label: 'Fast EMA' },
  slow: { default: 26, min: 5, max: 300, step: 1, label: 'Slow EMA' },
};
export function strategy({ data, ind, params }) {
  const f = ind.ema(data.c, params.fast), s = ind.ema(data.c, params.slow);
  const out = new Float64Array(data.c.length).fill(NaN);
  for (let i = 0; i < out.length; i++) {
    if (f[i] === f[i] && s[i] === s[i]) out[i] = f[i] > s[i] ? 1 : -1;
  }
  return out;
}
`,
  },
  {
    id: 'rsi-reversion',
    code: `// @name RSI mean reversion
// @description Buy when RSI falls below the low level, sell when it rises above the high level. Bets on short-term snap-backs; loses in persistent downtrends.
export const params = {
  period: { default: 14, min: 2, max: 50, step: 1, label: 'RSI period' },
  low: { default: 30, min: 5, max: 50, step: 1, label: 'Buy below' },
  high: { default: 55, min: 50, max: 95, step: 1, label: 'Exit above' },
};
export function strategy({ data, ind, params, util }) {
  const r = ind.rsi(data.c, params.period);
  return util.hold(util.lt(r, params.low), util.gt(r, params.high), 1);
}
`,
  },
  {
    id: 'bollinger-reversion',
    code: `// @name Bollinger band reversion
// @description Buy when the close drops below the lower band, exit when it returns to the middle band (the SMA). Long only; assumes price reverts to its mean.
export const params = {
  period: { default: 20, min: 5, max: 200, step: 1, label: 'Band period' },
  k: { default: 2, min: 0.5, max: 4, step: 0.1, label: 'Band width (stdev)' },
};
export function strategy({ data, ind, params, util }) {
  const bb = ind.bollinger(data.c, params.period, params.k);
  return util.hold(util.lt(data.c, bb.lower), util.gt(data.c, bb.mid), 1);
}
`,
  },
  {
    id: 'donchian-turtle',
    code: `// @name Donchian breakout (Turtle 20/10)
// @description Long on a close above the prior 20-bar high, exit on a close below the prior 10-bar low; short is the mirror image. Channels exclude the current bar. Rare big winners, many false breakouts.
export const params = {
  entry: { default: 20, min: 5, max: 200, step: 1, label: 'Entry channel' },
  exit: { default: 10, min: 2, max: 100, step: 1, label: 'Exit channel' },
};
export function strategy({ data, ind, params, util }) {
  const hiIn = util.shift(ind.highest(data.h, params.entry), 1), loIn = util.shift(ind.lowest(data.l, params.entry), 1);
  const hiOut = util.shift(ind.highest(data.h, params.exit), 1), loOut = util.shift(ind.lowest(data.l, params.exit), 1);
  const long = util.hold(util.gt(data.c, hiIn), util.lt(data.c, loOut), 1);
  const short = util.hold(util.lt(data.c, loIn), util.gt(data.c, hiOut), 1);
  const out = new Float64Array(data.c.length);
  for (let i = 0; i < out.length; i++) out[i] = long[i] - short[i];
  return out;
}
`,
  },
  {
    id: 'macd-cross',
    code: `// @name MACD signal cross
// @description Long when the MACD line crosses above its signal line, flat when it crosses back below. A lagging momentum filter; trades often in sideways markets.
export const params = {
  fast: { default: 12, min: 2, max: 60, step: 1, label: 'Fast EMA' },
  slow: { default: 26, min: 5, max: 200, step: 1, label: 'Slow EMA' },
  signal: { default: 9, min: 2, max: 50, step: 1, label: 'Signal EMA' },
};
export function strategy({ data, ind, params, util }) {
  const m = ind.macd(data.c, params.fast, params.slow, params.signal);
  return util.hold(util.crossOver(m.macd, m.signal), util.crossUnder(m.macd, m.signal), 1);
}
`,
  },
  {
    id: 'dual-momentum',
    code: `// @name Dual momentum (absolute)
// @description Long while the N-bar return is positive, flat otherwise (the absolute-momentum leg of dual momentum; no cross-asset ranking). Moves to cash in prolonged declines.
export const params = {
  lookback: { default: 252, min: 10, max: 500, step: 1, label: 'Lookback bars' },
};
export function strategy({ data, ind, params, util }) {
  const mom = ind.roc(data.c, params.lookback);
  return util.where(util.gt(mom, 0), 1, 0);
}
`,
  },
  {
    id: 'atr-breakout',
    code: `// @name Volatility breakout (ATR)
// @description Long when the close exceeds the moving average by k ATRs, exit when it falls back below the average. Enters only on moves that are large relative to recent volatility.
export const params = {
  period: { default: 20, min: 5, max: 200, step: 1, label: 'Average and ATR period' },
  k: { default: 1.5, min: 0.2, max: 6, step: 0.1, label: 'ATR multiple' },
};
export function strategy({ data, ind, params, util }) {
  const mid = ind.ema(data.c, params.period), a = ind.atr(data.h, data.l, data.c, params.period);
  const trigger = new Float64Array(data.c.length);
  for (let i = 0; i < trigger.length; i++) trigger[i] = mid[i] + params.k * a[i];
  return util.hold(util.gt(data.c, trigger), util.lt(data.c, mid), 1);
}
`,
  },
  {
    id: 'trend-pullback',
    code: `// @name Trend + pullback (RSI 2)
// @description In an uptrend (close above the 200 SMA) buy sharp dips (RSI(2) below the entry level), exit when RSI(2) recovers or the trend breaks. Short holding periods; the edge is thin after costs.
export const params = {
  trend: { default: 200, min: 50, max: 400, step: 1, label: 'Trend SMA' },
  entry: { default: 10, min: 1, max: 40, step: 1, label: 'Buy RSI(2) below' },
  exit: { default: 70, min: 50, max: 95, step: 1, label: 'Exit RSI(2) above' },
};
export function strategy({ data, ind, params, util }) {
  const trend = ind.sma(data.c, params.trend), r = ind.rsi(data.c, 2);
  const up = util.gt(data.c, trend);
  const entries = util.and(up, util.lt(r, params.entry));
  const exits = util.or(util.gt(r, params.exit), util.not(up));
  return util.hold(entries, exits, 1);
}
`,
  },
];

// The ten single-asset presets first, then the portfolio ones (presets/portfolio.js, `export const kind = 'portfolio'`):
// Portfolio mode lists only the latter, single mode only the former.
/** @type {{ id:string, name:string, description:string, code:string, params:object }[]} */
export const PRESETS = [...SOURCES, ...PORTFOLIO_SOURCES].map(({ id, code }) => {
  const c = compileStrategy(code);
  return { id, name: c.meta.name, description: c.meta.description, code, params: c.params };
});
