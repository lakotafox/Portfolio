// Backtest Beast indicator library (CONTRACT.md section 4).
//
// Conventions
// - Pure functions over Float64Array; every output has the SAME length as the input, NaN during warm-up.
// - No look-ahead: output[i] depends only on inputs[0..i].
// - NaN in the input never poisons the rest of the series. Rolling-window indicators return NaN for any
//   window that contains a NaN. Recursive indicators (ema, rma, rsi, atr, adx, macd) restart their SMA seed
//   when a NaN interrupts seeding, and skip (output NaN, keep state) a NaN bar after seeding. So a leading
//   NaN block simply moves the start of the indicator to the first valid value.
// - ema/rma/rsi/atr/adx seed with the SMA of the first n valid values (TradingView convention).

/** @typedef {Float64Array} F64 */

const nanArray = (len) => new Float64Array(len).fill(NaN);

/** @param {number} n */
function checkN(n, name = 'n') {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be an integer >= 1, got ${n}`);
}

/** @param {...F64} arrs */
function checkSameLength(...arrs) {
  const len = arrs[0].length;
  for (const a of arrs) if (a.length !== len) throw new RangeError('input arrays must have the same length');
  return len;
}

/** Simple moving average over the last n values. */
export function sma(src, n) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  let sum = 0, bad = 0; // bad = NaN count inside the window
  for (let i = 0; i < len; i++) {
    const x = src[i];
    if (Number.isNaN(x)) bad++; else sum += x;
    if (i >= n) {
      const old = src[i - n];
      if (Number.isNaN(old)) bad--; else sum -= old;
    }
    // Recompute from scratch whenever the window is clean after NaNs, so no NaN residue or drift lingers.
    if (i >= n - 1 && bad === 0) out[i] = sum / n;
  }
  return out;
}

/**
 * Shared recursive smoother: seed = SMA of the first n valid values, then out = prev + alpha * (x - prev).
 * EMA uses alpha = 2/(n+1), Wilder's RMA uses alpha = 1/n.
 */
function recursiveMA(src, n, alpha) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  let seeded = false, prev = 0, cnt = 0, sum = 0;
  for (let i = 0; i < len; i++) {
    const x = src[i];
    if (Number.isNaN(x)) {
      if (!seeded) { cnt = 0; sum = 0; } // a gap before the seed completes restarts seeding
      continue; // after seeding: output stays NaN for this bar, state is kept
    }
    if (!seeded) {
      sum += x; cnt++;
      if (cnt === n) { prev = sum / n; out[i] = prev; seeded = true; }
    } else {
      prev = prev + alpha * (x - prev);
      out[i] = prev;
    }
  }
  return out;
}

/** Exponential moving average, alpha = 2/(n+1), seeded with the SMA of the first n values. */
export function ema(src, n) {
  checkN(n);
  return recursiveMA(src, n, 2 / (n + 1));
}

/** Wilder's running moving average (RMA / SMMA), alpha = 1/n, seeded with the SMA of the first n values. */
export function rma(src, n) {
  checkN(n);
  return recursiveMA(src, n, 1 / n);
}

/** Linearly weighted moving average: the newest value has weight n, the oldest weight 1. */
export function wma(src, n) {
  checkN(n);
  const len = src.length, out = nanArray(len), wSum = (n * (n + 1)) / 2;
  for (let i = n - 1; i < len; i++) {
    let num = 0, ok = true;
    for (let j = 0; j < n; j++) {
      const x = src[i - n + 1 + j];
      if (Number.isNaN(x)) { ok = false; break; }
      num += x * (j + 1);
    }
    if (ok) out[i] = num / wSum;
  }
  return out;
}

/** Rolling POPULATION standard deviation (divide by n). Two-pass per window for numerical accuracy. */
export function stdev(src, n) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  for (let i = n - 1; i < len; i++) {
    let s = 0, ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      if (Number.isNaN(src[j])) { ok = false; break; }
      s += src[j];
    }
    if (!ok) continue;
    const m = s / n;
    let v = 0;
    for (let j = i - n + 1; j <= i; j++) v += (src[j] - m) * (src[j] - m);
    out[i] = Math.sqrt(v / n);
  }
  return out;
}

/** Rolling max over n values. */
export function highest(src, n) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  for (let i = n - 1; i < len; i++) {
    let m = -Infinity, ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const x = src[j];
      if (Number.isNaN(x)) { ok = false; break; }
      if (x > m) m = x;
    }
    if (ok) out[i] = m;
  }
  return out;
}

/** Rolling min over n values. */
export function lowest(src, n) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  for (let i = n - 1; i < len; i++) {
    let m = Infinity, ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const x = src[j];
      if (Number.isNaN(x)) { ok = false; break; }
      if (x < m) m = x;
    }
    if (ok) out[i] = m;
  }
  return out;
}

/** Difference to n bars ago: src[i] - src[i-n]. */
export function change(src, n = 1) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  for (let i = n; i < len; i++) out[i] = src[i] - src[i - n];
  return out;
}

/** Simple return over n bars as a fraction: src[i] / src[i-n] - 1. */
export function returns(src, n = 1) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  for (let i = n; i < len; i++) out[i] = src[i] / src[i - n] - 1;
  return out;
}

/** Rate of change in PERCENT (TradingView convention): 100 * (src[i] / src[i-n] - 1). */
export function roc(src, n) {
  checkN(n);
  const len = src.length, out = nanArray(len);
  for (let i = n; i < len; i++) out[i] = (100 * (src[i] - src[i - n])) / src[i - n];
  return out;
}

/** Rolling z-score: (x - mean) / population stdev over the last n values. A flat window gives 0. */
export function zscore(src, n) {
  checkN(n);
  const m = sma(src, n), sd = stdev(src, n), len = src.length, out = nanArray(len);
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(m[i]) || Number.isNaN(sd[i])) continue;
    out[i] = sd[i] === 0 ? 0 : (src[i] - m[i]) / sd[i];
  }
  return out;
}

/** Wilder RSI. Seed = SMA of the first n gains/losses (needs n+1 prices). Zero average loss gives 100. */
export function rsi(src, n = 14) {
  checkN(n);
  const len = src.length, gain = nanArray(len), loss = nanArray(len), out = nanArray(len);
  for (let i = 1; i < len; i++) {
    const d = src[i] - src[i - 1]; // NaN if either price is NaN
    if (Number.isNaN(d)) continue;
    gain[i] = d > 0 ? d : 0;
    loss[i] = d < 0 ? -d : 0;
  }
  const ag = rma(gain, n), al = rma(loss, n);
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(ag[i]) || Number.isNaN(al[i])) continue;
    out[i] = al[i] === 0 ? 100 : ag[i] === 0 ? 0 : 100 - 100 / (1 + ag[i] / al[i]);
  }
  return out;
}

/** MACD line = ema(fast) - ema(slow); signal = ema(macd, signal); hist = macd - signal. */
export function macd(src, fast = 12, slow = 26, signal = 9) {
  checkN(fast, 'fast'); checkN(slow, 'slow'); checkN(signal, 'signal');
  const ef = ema(src, fast), es = ema(src, slow), len = src.length, line = nanArray(len), hist = nanArray(len);
  for (let i = 0; i < len; i++) line[i] = ef[i] - es[i]; // NaN while either is warming up
  const sig = ema(line, signal); // starts at the first valid macd value
  for (let i = 0; i < len; i++) hist[i] = line[i] - sig[i];
  return { macd: line, signal: sig, hist };
}

/** Bollinger bands: SMA mid, +/- k population standard deviations. */
export function bollinger(src, n = 20, k = 2) {
  const mid = sma(src, n), sd = stdev(src, n), len = src.length;
  const upper = nanArray(len), lower = nanArray(len);
  for (let i = 0; i < len; i++) {
    upper[i] = mid[i] + k * sd[i];
    lower[i] = mid[i] - k * sd[i];
  }
  return { mid, upper, lower };
}

/** True range. The first bar (or a bar after an invalid close) uses high - low. */
function trueRange(h, l, c, strict) {
  const len = h.length, tr = nanArray(len);
  for (let i = 0; i < len; i++) {
    const hl = h[i] - l[i];
    if (i === 0 || Number.isNaN(c[i - 1])) {
      if (!strict) tr[i] = hl; // strict (ADX) leaves it NaN so smoothing aligns with the directional movement
      continue;
    }
    tr[i] = Math.max(hl, Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); // NaN if any input is NaN
  }
  return tr;
}

/** Average true range, Wilder smoothing (rma of the true range). */
export function atr(h, l, c, n = 14) {
  checkN(n);
  checkSameLength(h, l, c);
  return rma(trueRange(h, l, c, false), n);
}

/** Donchian channel over n bars: highest high, lowest low, midpoint. */
export function donchian(h, l, n = 20) {
  checkN(n);
  checkSameLength(h, l);
  const upper = highest(h, n), lower = lowest(l, n), mid = nanArray(h.length);
  for (let i = 0; i < mid.length; i++) mid[i] = (upper[i] + lower[i]) / 2;
  return { upper, lower, mid };
}

/** Stochastic oscillator: %K over k bars (0..100), %D = SMA(%K, d). A flat range gives %K = 50. */
export function stoch(h, l, c, k = 14, d = 3) {
  checkN(k, 'k'); checkN(d, 'd');
  const len = checkSameLength(h, l, c), hh = highest(h, k), ll = lowest(l, k), kk = nanArray(len);
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(hh[i]) || Number.isNaN(ll[i]) || Number.isNaN(c[i])) continue;
    const range = hh[i] - ll[i];
    kk[i] = range === 0 ? 50 : (100 * (c[i] - ll[i])) / range;
  }
  return { k: kk, d: sma(kk, d) };
}

/**
 * Wilder ADX with +DI / -DI. DM, TR and DX are smoothed with the Wilder rma (SMA seed).
 * First +DI/-DI at index s+n, first ADX at s+2n-1 (s = first valid bar).
 */
export function adx(h, l, c, n = 14) {
  checkN(n);
  const len = checkSameLength(h, l, c);
  const plusDM = nanArray(len), minusDM = nanArray(len);
  for (let i = 1; i < len; i++) {
    const up = h[i] - h[i - 1], down = l[i - 1] - l[i];
    if (Number.isNaN(up) || Number.isNaN(down)) continue;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
  }
  const trS = rma(trueRange(h, l, c, true), n), pS = rma(plusDM, n), mS = rma(minusDM, n);
  const plusDi = nanArray(len), minusDi = nanArray(len), dx = nanArray(len);
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(trS[i]) || Number.isNaN(pS[i]) || Number.isNaN(mS[i])) continue;
    if (trS[i] === 0) { plusDi[i] = 0; minusDi[i] = 0; dx[i] = 0; continue; }
    plusDi[i] = (100 * pS[i]) / trS[i];
    minusDi[i] = (100 * mS[i]) / trS[i];
    const s = plusDi[i] + minusDi[i];
    dx[i] = s === 0 ? 0 : (100 * Math.abs(plusDi[i] - minusDi[i])) / s;
  }
  return { adx: rma(dx, n), plusDi, minusDi };
}

/** Rolling n-bar VWAP using the typical price (h+l+c)/3. NaN when the window has zero volume. */
export function vwap(h, l, c, v, n) {
  checkN(n);
  const len = checkSameLength(h, l, c, v), out = nanArray(len);
  for (let i = n - 1; i < len; i++) {
    let pv = 0, vol = 0, ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const tp = (h[j] + l[j] + c[j]) / 3;
      if (Number.isNaN(tp) || Number.isNaN(v[j])) { ok = false; break; }
      pv += tp * v[j];
      vol += v[j];
    }
    if (ok && vol > 0) out[i] = pv / vol;
  }
  return out;
}

/** On-balance volume, starting at 0 on the first valid bar. Unchanged close adds nothing. */
export function obv(c, v) {
  const len = checkSameLength(c, v), out = nanArray(len);
  let acc = 0, started = false;
  for (let i = 0; i < len; i++) {
    if (Number.isNaN(c[i]) || Number.isNaN(v[i])) continue;
    if (!started) { started = true; acc = 0; }
    else if (!Number.isNaN(c[i - 1])) acc += c[i] > c[i - 1] ? v[i] : c[i] < c[i - 1] ? -v[i] : 0;
    out[i] = acc;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Pairs helpers (CONTRACT.md section 12)

/**
 * Rolling OLS of y on x over the last n bars: y = alpha + beta * x + resid.
 * beta = cov(x, y) / var(x), alpha = mean(y) - beta * mean(x), resid[i] = y[i] - (alpha[i] + beta[i] * x[i]) (the
 * residual of bar i under the fit that includes bar i: no look-ahead). NaN while warming up, for any window that
 * contains a NaN, and where x does not vary in the window. Sums are taken around the window's first value
 * (shifted data), so large price levels do not cancel out.
 * @param {F64} x
 * @param {F64} y
 * @param {number} n  window, >= 2
 * @returns {{beta:F64, alpha:F64, resid:F64}}
 */
export function ols(x, y, n) {
  checkN(n);
  if (n < 2) throw new RangeError(`n must be an integer >= 2, got ${n}`);
  const len = checkSameLength(x, y);
  const beta = nanArray(len), alpha = nanArray(len), resid = nanArray(len);
  for (let i = n - 1; i < len; i++) {
    const x0 = x[i - n + 1], y0 = y[i - n + 1];
    let sx = 0, sy = 0, sxx = 0, sxy = 0, ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const a = x[j] - x0, b = y[j] - y0;
      if (a !== a || b !== b) { ok = false; break; }
      sx += a; sy += b; sxx += a * a; sxy += a * b;
    }
    if (!ok) continue;
    const vx = sxx - (sx * sx) / n;
    if (!(vx > 1e-12 * Math.max(1, sxx))) continue;
    const bt = (sxy - (sx * sy) / n) / vx;
    const al = y0 + sy / n - bt * (x0 + sx / n);
    beta[i] = bt; alpha[i] = al; resid[i] = y[i] - (al + bt * x[i]);
  }
  return { beta, alpha, resid };
}

/**
 * Hedged spread of a pair: spread[i] = y[i] - beta[i] * x[i] (beta an array, e.g. ols(x, y, n).beta, or a number).
 * @param {F64} x
 * @param {F64} y
 * @param {F64|number} beta
 * @returns {F64}
 */
export function spread(x, y, beta) {
  const len = checkSameLength(x, y), out = nanArray(len);
  const arr = typeof beta !== 'number';
  if (arr && beta.length !== len) throw new RangeError('input arrays must have the same length');
  for (let i = 0; i < len; i++) out[i] = y[i] - (arr ? beta[i] : beta) * x[i];
  return out;
}
