// Performance metrics for Backtest Beast (CONTRACT.md section 5).
//
// Conventions used everywhere in this file:
// - Per-bar simple returns are taken from the equity curve with the INITIAL CAPITAL as the base of the first
//   return: r[0] = equity[0] / E0 - 1, r[k] = equity[k] / equity[k-1] - 1. So totalReturn = Eend / E0 - 1 and the
//   first bar's move counts (a position entered at the first bar's open earns or loses on that bar).
// - Drawdowns are measured against the running peak, which also starts at E0. They are negative fractions.
// - Sample standard deviation (n - 1) for volatility / Sharpe / SQN, population moments for skew and kurtosis
//   (the moments that the Bailey & Lopez de Prado PSR formula expects).
// - All "Pct" values are fractions (0.05 = 5 %), not percent numbers.

const DAY_MS = 86400000;
const EULER_GAMMA = 0.5772156649015329;

// ---------------------------------------------------------------------------------------------------------------
// Bar timing

const INTERVAL_MINUTES = {
  '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '2h': 120, '4h': 240, '6h': 360, '8h': 480, '12h': 720,
  '1d': 1440, '3d': 4320, '1w': 10080, '1M': 43830, // 1M = 30.4375 days (average month)
};

/** Median spacing (ms) of the first bars, used when the interval string is unknown. */
function medianSpacing(t) {
  const m = Math.min(t.length - 1, 2000);
  if (m < 1) return DAY_MS;
  const d = new Float64Array(m);
  for (let i = 0; i < m; i++) d[i] = t[i + 1] - t[i];
  d.sort();
  return d[m >> 1] || DAY_MS;
}

/** Length of one bar in minutes (from the interval string, else the data's median spacing). */
function barMinutes(bars) {
  const m = INTERVAL_MINUTES[bars.interval];
  if (m) return m;
  return medianSpacing(bars.t) / 60000;
}

/** Length of one bar in ms, for calendar-day spans (CAGR). Weekend gaps in daily equity data do not matter: the span
 * is measured from the first bar's open time to the last bar's open time plus one bar. */
export function barDurationMs(bars) {
  return barMinutes(bars) * 60000;
}

/** Trading days per year by asset class: crypto every day, fx (and the fx-clock CFDs: metals, index and commodity CFDs
 * of the forex source) 24 h on weekdays, everything else (stocks, ETFs, futures, csv) the 252 exchange days. */
export function tradingDaysPerYear(assetClass) {
  if (assetClass === 'crypto') return 365;
  if (assetClass === 'fx') return 260;
  return 252;
}

/**
 * Median number of bars per trading day, days split at local midnight of `offsetMin` (New York for US stocks, where
 * the 04:00-20:00 extended session fits in one day). Days with a single bar are ignored. NaN with fewer than 3 days.
 */
export function medianBarsPerDay(t, offsetMin = 0) {
  const counts = [];
  let day = NaN, n = 0;
  for (let i = 0; i < t.length; i++) {
    const d = Math.floor((t[i] + offsetMin * 60000) / DAY_MS);
    if (d !== day) { if (n > 1) counts.push(n); day = d; n = 0; }
    n++;
  }
  if (n > 1) counts.push(n);
  if (counts.length < 3) return NaN;
  counts.sort((a, b) => a - b);
  const h = counts.length >> 1;
  return counts.length % 2 ? counts[h] : (counts[h - 1] + counts[h]) / 2;
}

/**
 * Bars per year, from the data's calendar (tradingDaysPerYear: crypto 365, fx 260, else 252) and, for intraday bars,
 * its session: crypto and fx trade 24 h; other intraday bars hold the 6.5 h exchange session (390 one-minute bars,
 * 1h -> 6.5 -> 7 bars a day) unless the data says `session: 'extended'` (US stocks with pre-market and after-hours):
 * then the median number of bars per trading day actually present is used.
 * @param {{interval?:string, assetClass?:string, session?:string, tz?:string, t:Float64Array}} bars
 */
export function periodsPerYear(bars) {
  const allDay = bars.assetClass === 'crypto' || bars.assetClass === 'fx';
  const days = tradingDaysPerYear(bars.assetClass);
  const minutes = barMinutes(bars);
  if (minutes >= 43000) return 12;                      // monthly
  if (minutes >= 10080) return bars.assetClass === 'crypto' ? 365 / 7 : 52; // weekly (also covers odd multi-day spacing)
  if (minutes >= 1440) return days / (minutes / 1440);  // daily or multi-day
  if (allDay) return days * (1440 / minutes);
  const regular = Math.max(1, Math.round(390 / minutes));
  if (bars.session === 'extended' && bars.t && bars.t.length) {
    const perDay = medianBarsPerDay(bars.t, bars.tz === 'America/New_York' || !bars.tz ? -300 : 0);
    if (perDay > 0) return days * perDay;
  }
  return days * regular;
}

// ---------------------------------------------------------------------------------------------------------------
// Normal distribution helpers (PSR, deflated Sharpe)

/** Standard normal CDF. erfc by the Numerical Recipes Chebyshev fit, relative error < 1.2e-7 everywhere. */
export function normCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const erfc = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - erfc / 2 : erfc / 2;
}

/** Inverse standard normal CDF (Acklam's rational approximation, relative error ~1e-9). */
export function normInv(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425, hi = 1 - lo;
  let q, r;
  if (p < lo) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > hi) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * Probabilistic Sharpe ratio: P(true SR > benchmarkSR) given an observed per-bar SR over n returns with the given
 * skew and EXCESS kurtosis (Bailey & Lopez de Prado 2012):
 *   PSR = Phi( (SR - SR*) * sqrt(n - 1) / sqrt(1 - skew * SR + (kurt - 1) / 4 * SR^2) ),  kurt = raw kurtosis = excess + 3.
 */
export function probabilisticSharpe(srPerBar, benchmarkSrPerBar, n, skew, excessKurt) {
  if (!(n > 1) || !Number.isFinite(srPerBar)) return null;
  const rawKurt = excessKurt + 3;
  const denom = 1 - skew * srPerBar + ((rawKurt - 1) / 4) * srPerBar * srPerBar;
  if (!(denom > 0)) return null;
  return normCdf(((srPerBar - benchmarkSrPerBar) * Math.sqrt(n - 1)) / Math.sqrt(denom));
}

/**
 * Deflated Sharpe ratio (Bailey & Lopez de Prado 2014): the PSR of the best trial against the Sharpe ratio expected
 * from the maximum of nTrials unskilled trials,
 *   SR0 = sqrt(V) * ((1 - g) * PhiInv(1 - 1/N) + g * PhiInv(1 - 1/(N e))),  g = Euler-Mascheroni constant.
 * All Sharpe inputs are PER BAR (not annualized). `kurt` is EXCESS kurtosis (as reported by computeMetrics).
 * @returns {number|null} probability in [0, 1]
 */
export function deflatedSharpe(sharpePerBar, nTrials, sharpeVarianceAcrossTrials, n, skew, kurt) {
  const N = Math.max(1, Math.floor(nTrials));
  const V = Math.max(0, sharpeVarianceAcrossTrials || 0);
  const sr0 = N > 1 ? Math.sqrt(V) * ((1 - EULER_GAMMA) * normInv(1 - 1 / N) + EULER_GAMMA * normInv(1 - 1 / (N * Math.E))) : 0;
  return probabilisticSharpe(sharpePerBar, sr0, n, skew || 0, kurt || 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Small numeric helpers

/** k-th smallest value (0-based) of a Float64Array, in place (Hoare quickselect, O(n) on average). */
function quickselect(a, k) {
  let lo = 0, hi = a.length - 1;
  while (hi > lo) {
    const pivot = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) { const x = a[i]; a[i] = a[j]; a[j] = x; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else return a[k];
  }
  return a[k];
}

/** Linear-interpolated quantile (type 7, as numpy's default). Copies the input. */
export function quantile(values, q) {
  const n = values.length;
  if (n === 0) return NaN;
  const a = Float64Array.from(values);
  const pos = q * (n - 1), k = Math.floor(pos), frac = pos - k;
  const lo = quickselect(a, k);
  if (frac === 0 || k + 1 >= n) return lo;
  // after quickselect everything above index k is >= a[k]; the next order statistic is the min of that part
  let next = Infinity;
  for (let i = k + 1; i < n; i++) if (a[i] < next) next = a[i];
  return lo + frac * (next - lo);
}

function mean(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : NaN; }
function sampleStd(a) {
  const n = a.length; if (n < 2) return NaN;
  const m = mean(a); let s = 0;
  for (let i = 0; i < n; i++) { const d = a[i] - m; s += d * d; }
  return Math.sqrt(s / (n - 1));
}

/** Per-bar simple returns of an equity curve, the first one against `base` (the initial capital). */
export function equityReturns(equity, base) {
  const n = equity.length, r = new Float64Array(n);
  let prev = base;
  for (let i = 0; i < n; i++) { const e = equity[i]; r[i] = prev !== 0 ? e / prev - 1 : 0; prev = e; }
  return r;
}

/**
 * Drawdown statistics of an equity curve whose running peak starts at `base`.
 * Index -1 stands for "before the first bar" (the initial capital).
 */
export function drawdownStats(equity, base) {
  const n = equity.length;
  const dd = new Float64Array(n);
  let peak = base, peakIdx = -1;
  let maxDD = 0, ddPeakIdx = -1, ddTroughIdx = -1;
  let longest = 0, sumSq = 0;
  for (let i = 0; i < n; i++) {
    const e = equity[i];
    if (e >= peak) {
      // back at (or above) the peak: an underwater stretch ended at bar i
      // (duration = bars from the peak bar to the recovery bar)
      const len = i - peakIdx;
      if (peakIdx < i - 1 && len > longest) longest = len;
      peak = e; peakIdx = i;
      dd[i] = 0;
    } else {
      const d = e / peak - 1;
      dd[i] = d; sumSq += d * d;
      if (d < maxDD) { maxDD = d; ddPeakIdx = peakIdx; ddTroughIdx = i; }
    }
  }
  // a drawdown still open at the end lasts until the last bar
  if (peakIdx < n - 1 && n - 1 - peakIdx > longest) longest = n - 1 - peakIdx;
  // recovery of the deepest drawdown: first bar after the trough back at its peak
  let recIdx = -1;
  if (ddTroughIdx >= 0) {
    const pk = ddPeakIdx >= 0 ? equity[ddPeakIdx] : base;
    for (let i = ddTroughIdx + 1; i < n; i++) if (equity[i] >= pk) { recIdx = i; break; }
  }
  return { dd, maxDD, ddPeakIdx, ddTroughIdx, recIdx, longest, ulcer: n ? Math.sqrt(sumSq / n) : 0 };
}

// ---------------------------------------------------------------------------------------------------------------

/** @typedef {Record<string, number|null>} Metrics */

/**
 * Compute every metric of CONTRACT section 5.
 * @param {Float64Array} equity  equity at each bar close of the traded range
 * @param {object[]} trades      Trade objects (section 3)
 * @param {object} bars          Bars (section 1)
 * @param {number} startIndex    bar index of equity[0]
 * @param {object} config        engine config (initialCapital, riskFreeAnnual are read)
 * @param {{benchmarkEquity?:Float64Array, exposure?:Float64Array, tradedNotional?:number, totalCosts?:number}} [extra]
 *        optional extras the engine passes: benchmark curve (alpha/beta/correlation/IR), per-bar exposure (exposurePct),
 *        total traded notional including resizes (turnover). Without them alpha/beta are null and exposure/turnover are
 *        estimated from the trades.
 * @returns {Metrics}
 */
export function computeMetrics(equity, trades, bars, startIndex, config = {}, extra = {}) {
  const n = equity.length;
  const E0 = config.initialCapital ?? (n ? equity[0] : 1);
  const ppy = periodsPerYear(bars);
  const rfAnnual = config.riskFreeAnnual || 0;
  const rf = Math.pow(1 + rfAnnual, 1 / ppy) - 1;
  const Eend = n ? equity[n - 1] : E0;

  const r = equityReturns(equity, E0);

  // moments in one pass over r - rf (std of r equals std of r - rf because rf is constant)
  let sum = 0;
  for (let i = 0; i < n; i++) sum += r[i] - rf;
  const mu = n ? sum / n : 0;
  let m2 = 0, m3 = 0, m4 = 0, down2 = 0;
  for (let i = 0; i < n; i++) {
    const x = r[i] - rf, d = x - mu, d2 = d * d;
    m2 += d2; m3 += d2 * d; m4 += d2 * d2;
    if (x < 0) down2 += x * x;
  }
  const varPop = n ? m2 / n : 0;
  const std = n > 1 ? Math.sqrt(m2 / (n - 1)) : 0;
  const skew = varPop > 0 ? (m3 / n) / Math.pow(varPop, 1.5) : 0;
  const kurtosis = varPop > 0 ? (m4 / n) / (varPop * varPop) - 3 : 0;
  const downDev = n ? Math.sqrt(down2 / n) : 0;
  const srBar = std > 0 ? mu / std : 0;
  const sqrtP = Math.sqrt(ppy);

  const t = bars.t;
  const endIndex = startIndex + n - 1;
  const days = n ? (t[endIndex] - t[startIndex] + barDurationMs(bars)) / DAY_MS : 0;
  const years = days / 365.25;
  const growth = Eend / E0;
  const cagr = n === 0 ? 0 : growth <= 0 ? -1 : Math.pow(growth, 365.25 / days) - 1;

  const dds = drawdownStats(equity, E0);
  const maxDD = dds.maxDD;
  const timeAt = (idx) => (idx < 0 ? t[startIndex] : t[startIndex + idx]);
  const hasDD = dds.ddTroughIdx >= 0;

  // historical VaR / CVaR of per-bar returns (raw r, as returns: negative = loss)
  const var95 = n ? quantile(r, 0.05) : 0;
  let cv = 0, cvn = 0;
  for (let i = 0; i < n; i++) if (r[i] <= var95) { cv += r[i]; cvn++; }

  // ------------------------------------------------------------- trades
  const nt = trades.length;
  let wins = 0, losses = 0, grossWin = 0, grossLoss = 0, pnlSum = 0, pctSum = 0, winPct = 0, lossPct = 0;
  let best = nt ? -Infinity : 0, worst = nt ? Infinity : 0, consW = 0, consL = 0, maxW = 0, maxL = 0, held = 0, costs = 0, notional = 0;
  const pcts = new Float64Array(nt);
  for (let i = 0; i < nt; i++) {
    const tr = trades[i];
    pcts[i] = tr.pnlPct;
    pnlSum += tr.pnl; pctSum += tr.pnlPct; held += tr.barsHeld; costs += tr.costs || 0;
    notional += Math.abs(tr.units) * (tr.entryPrice + tr.exitPrice);
    if (tr.pnlPct > best) best = tr.pnlPct;
    if (tr.pnlPct < worst) worst = tr.pnlPct;
    if (tr.pnl > 0) { wins++; grossWin += tr.pnl; winPct += tr.pnlPct; consW++; consL = 0; if (consW > maxW) maxW = consW; }
    else if (tr.pnl < 0) { losses++; grossLoss += tr.pnl; lossPct += tr.pnlPct; consL++; consW = 0; if (consL > maxL) maxL = consL; }
    else { consW = 0; consL = 0; } // a scratch trade breaks both streaks
  }
  const avgWinPct = wins ? winPct / wins : 0;
  const avgLossPct = losses ? lossPct / losses : 0;
  const pctStd = sampleStd(pcts);
  const sqn = nt >= 2 && pctStd > 0 ? Math.sqrt(Math.min(nt, 100)) * (pctSum / nt) / pctStd : 0;

  let exposurePct;
  if (extra.exposure) {
    let k = 0; for (let i = 0; i < extra.exposure.length; i++) if (extra.exposure[i] !== 0) k++;
    exposurePct = extra.exposure.length ? k / extra.exposure.length : 0;
  } else exposurePct = n ? Math.min(1, held / n) : 0;

  const meanEquity = n ? mean(equity) : E0;
  const traded = extra.tradedNotional ?? notional;
  const turnover = years > 0 && meanEquity > 0 ? traded / meanEquity / years : 0;

  // ------------------------------------------------------------- vs benchmark
  let alpha = null, beta = null, correlation = null, informationRatio = null;
  const be = extra.benchmarkEquity;
  if (be && be.length === n && n > 1) {
    const b = equityReturns(be, E0);
    let mr = 0, mb = 0;
    for (let i = 0; i < n; i++) { mr += r[i]; mb += b[i]; }
    mr /= n; mb /= n;
    let cov = 0, vb = 0, vr = 0, ad = 0;
    for (let i = 0; i < n; i++) { const x = r[i] - mr, y = b[i] - mb; cov += x * y; vb += y * y; vr += x * x; ad += r[i] - b[i]; }
    const mdiff = ad / n;
    let vd = 0;
    for (let i = 0; i < n; i++) { const d = r[i] - b[i] - mdiff; vd += d * d; }
    beta = vb > 0 ? cov / vb : 0;
    correlation = vb > 0 && vr > 0 ? cov / Math.sqrt(vb * vr) : 0;
    alpha = ((mr - rf) - beta * (mb - rf)) * ppy; // Jensen's alpha, annualized arithmetically
    const sd = Math.sqrt(vd / (n - 1));
    informationRatio = sd > 0 ? (mdiff / sd) * sqrtP : 0;
  }

  return {
    totalReturn: growth - 1,
    cagr,
    annualVol: std * sqrtP,
    sharpe: srBar * sqrtP,
    sortino: downDev > 0 ? (mu / downDev) * sqrtP : mu > 0 ? Infinity : 0,
    maxDrawdown: maxDD,
    maxDrawdownStart: hasDD ? timeAt(dds.ddPeakIdx) : null,
    maxDrawdownEnd: hasDD ? timeAt(dds.ddTroughIdx) : null,
    maxDrawdownRecoveryTime: hasDD && dds.recIdx >= 0 ? timeAt(dds.recIdx) : null,
    // duration of the deepest drawdown: peak -> recovery (or -> last bar if never recovered)
    maxDrawdownBars: hasDD ? (dds.recIdx >= 0 ? dds.recIdx : n - 1) - dds.ddPeakIdx : 0,
    longestDrawdownBars: dds.longest,
    calmar: maxDD < 0 ? cagr / -maxDD : cagr > 0 ? Infinity : 0,
    ulcerIndex: dds.ulcer,
    skew, kurtosis,
    var95, cvar95: cvn ? cv / cvn : 0,
    psr: probabilisticSharpe(srBar, 0, n, skew, kurtosis),
    sharpePerBar: srBar,
    trades: nt,
    winRate: nt ? wins / nt : 0,
    profitFactor: grossLoss < 0 ? grossWin / -grossLoss : grossWin > 0 ? Infinity : 0,
    expectancy: nt ? pnlSum / nt : 0,
    expectancyPct: nt ? pctSum / nt : 0,
    avgWinPct, avgLossPct,
    payoffRatio: avgLossPct < 0 ? avgWinPct / -avgLossPct : avgWinPct > 0 ? Infinity : 0,
    bestTradePct: best, worstTradePct: worst,
    maxConsecWins: maxW, maxConsecLosses: maxL,
    avgBarsHeld: nt ? held / nt : 0,
    exposurePct,
    sqn,
    totalCosts: extra.totalCosts ?? costs,
    turnover,
    alpha, beta, correlation, informationRatio,
    bars: n, years,
  };
}

/**
 * Monthly returns table from an equity curve (UTC calendar months). Each month's return is its last close over the
 * previous month's last close (the first month is measured against the initial capital). `total` is the year's
 * compounded return over the months present.
 * @returns {{year:number, months:(number|null)[], total:number}[]}
 */
export function monthlyReturns(equity, t, startIndex, base) {
  const out = [];
  let row = null, prevMonthEnd = base, yearStart = base;
  let curY = -1, curM = -1, lastE = base, nextBoundary = -Infinity;
  const n = equity.length;
  const flush = () => { if (row) row.months[curM] = lastE / prevMonthEnd - 1; };
  for (let i = 0; i < n; i++) {
    const ts = t[startIndex + i];
    if (ts >= nextBoundary) {
      // only construct a Date when we cross into a new month (keeps 1M-bar curves fast)
      const d = new Date(ts), y = d.getUTCFullYear(), m = d.getUTCMonth();
      if (y !== curY || m !== curM) {
        if (row) { flush(); prevMonthEnd = lastE; }
        if (y !== curY) {
          if (row) row.total = lastE / yearStart - 1;
          yearStart = lastE;
          row = { year: y, months: new Array(12).fill(null), total: 0 };
          out.push(row);
        }
        curY = y; curM = m;
        nextBoundary = Date.UTC(y, m + 1, 1);
      }
    }
    lastE = equity[i];
  }
  if (row) { flush(); row.total = lastE / yearStart - 1; }
  return out;
}
