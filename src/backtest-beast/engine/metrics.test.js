import { describe, expect, test } from 'bun:test';
import { computeMetrics, periodsPerYear, medianBarsPerDay, tradingDaysPerYear, deflatedSharpe, probabilisticSharpe, normCdf, normInv, quantile, monthlyReturns } from './metrics.js';
import { DAY, T0 } from './test-helpers.js';

const close = (a, b, d = 9) => expect(a).toBeCloseTo(b, d);
const barsOf = (n, extra = {}) => ({ interval: '1d', assetClass: 'crypto', t: Float64Array.from({ length: n }, (_, i) => T0 + i * DAY), ...extra });

describe('periodsPerYear', () => {
  test('crypto trades 365 days, fx 260 weekdays (24 h), everything else 252', () => {
    expect(periodsPerYear({ interval: '1d', assetClass: 'crypto', t: new Float64Array(2) })).toBe(365);
    expect(periodsPerYear({ interval: '1d', assetClass: 'fx', t: new Float64Array(2) })).toBe(260);
    expect(periodsPerYear({ interval: '1h', assetClass: 'fx', t: new Float64Array(2) })).toBe(260 * 24);
    expect(periodsPerYear({ interval: '1m', assetClass: 'fx', t: new Float64Array(2) })).toBe(260 * 1440);
    expect(periodsPerYear({ interval: '4h', assetClass: 'fx', t: new Float64Array(2) })).toBe(260 * 6);
    expect(periodsPerYear({ interval: '1w', assetClass: 'fx', t: new Float64Array(2) })).toBe(52);
    expect(periodsPerYear({ interval: '1w', assetClass: 'crypto', t: new Float64Array(2) })).toBeCloseTo(365 / 7, 12);
    expect(periodsPerYear({ interval: '1d', assetClass: 'equity', t: new Float64Array(2) })).toBe(252);
    expect(periodsPerYear({ interval: '1h', assetClass: 'crypto', t: new Float64Array(2) })).toBe(365 * 24);
    // 6.5 h session: 1h -> 6.5 -> 7 bars/day; 5m -> 78; 30m -> 13
    expect(periodsPerYear({ interval: '1h', assetClass: 'equity', t: new Float64Array(2) })).toBe(252 * 7);
    expect(periodsPerYear({ interval: '5m', assetClass: 'etf', t: new Float64Array(2) })).toBe(252 * 78);
    expect(periodsPerYear({ interval: '30m', assetClass: 'equity', t: new Float64Array(2) })).toBe(252 * 13);
    expect(periodsPerYear({ interval: '1w', assetClass: 'equity', t: new Float64Array(2) })).toBe(52);
    expect(periodsPerYear({ interval: '1M', assetClass: 'crypto', t: new Float64Array(2) })).toBe(12);
  });
  test('US stocks: regular session = 390 one-minute bars a day; extended hours = the median bars per day present', () => {
    expect(periodsPerYear({ interval: '1m', assetClass: 'equity', session: 'regular', t: new Float64Array(2) })).toBe(252 * 390);
    expect(periodsPerYear({ interval: '5m', assetClass: 'equity', session: 'regular', t: new Float64Array(2) })).toBe(252 * 78);
    // extended 1m bars, New York 04:00-20:00 (summer and winter days), with a thin day and a half day: median = 900
    const t = [];
    const nyDay = (y, mo, d, dst, n, from = 240) => { for (let i = 0; i < n; i++) t.push(Date.UTC(y, mo, d) + (from + i - (dst ? -240 : -300)) * 60000); };
    nyDay(2024, 6, 1, true, 900); nyDay(2024, 6, 2, true, 950); nyDay(2024, 6, 3, true, 300); nyDay(2024, 11, 2, false, 900); nyDay(2024, 11, 3, false, 880);
    const ext = { interval: '1m', assetClass: 'equity', session: 'extended', tz: 'America/New_York', t: Float64Array.from(t) };
    expect(medianBarsPerDay(ext.t, -300)).toBe(900);
    expect(periodsPerYear(ext)).toBe(252 * 900);
    // a whole 04:00-20:00 day (960 bars) stays one New York day in summer (08:00 UTC to 00:00 UTC next day)
    expect(medianBarsPerDay(Float64Array.from([0, 1, 2].flatMap((k) => Array.from({ length: 960 }, (_, i) => Date.UTC(2024, 6, 1 + k) + (240 + i + 240) * 60000))), -300)).toBe(960);
    // too little data to measure: the regular-session count
    expect(periodsPerYear({ interval: '1m', assetClass: 'equity', session: 'extended', t: new Float64Array(5) })).toBe(252 * 390);
    expect(tradingDaysPerYear('etf')).toBe(252);
  });
  test('unknown interval falls back to the median bar spacing', () => {
    const t = Float64Array.from([0, 4, 8, 12, 16].map((h) => h * 3600000)); // 4h bars
    expect(periodsPerYear({ interval: '??', assetClass: 'crypto', t })).toBe(365 * 6);
  });
});

describe('return / risk metrics on a hand-worked curve', () => {
  // E0 = 10000, equity = [11000, 9900, 10890, 11979] on daily crypto bars (365 / yr)
  // r = [+0.1, -0.1, +0.1, +0.1], mean 0.05, deviations [.05, -.15, .05, .05], sum sq 0.03
  //   sample std = sqrt(0.03 / 3) = 0.1          -> per-bar Sharpe 0.5, annual 0.5 sqrt(365) = 9.55248658727
  //   annualVol = 0.1 sqrt(365) = 1.91049731745
  //   downside deviation = sqrt((0.1^2) / 4) = 0.05 -> Sortino = 0.05/0.05 x sqrt(365) = 19.1049731745
  //   population m2 = .0075, m3 = -.00075, m4 = .00013125 -> skew = -1.1547005, raw kurt 2.3333 (excess -0.6667)
  //   PSR = Phi(0.5 sqrt(3) / sqrt(1 + 1.1547 x 0.5 + (2.3333 - 1)/4 x 0.25)) = Phi(0.672028) = 0.749217
  // drawdown: peak 11000 (bar 0) -> trough 9900 (bar 1) = -10 %, recovered at bar 3 -> 3 bars peak-to-recovery
  //   dd series [0, -.1, -.01, 0] -> ulcer = sqrt((.01 + .0001)/4) = 0.0502493781
  // VaR95 (type-7 quantile of r): sorted [-.1, .1, .1, .1], pos .15 -> -.1 + .15 x .2 = -0.07; CVaR = -0.1
  const eq = Float64Array.from([11000, 9900, 10890, 11979]);
  const m = computeMetrics(eq, [], barsOf(4), 0, { initialCapital: 10000 });

  test('Sharpe, Sortino, vol', () => {
    close(m.totalReturn, 0.1979);
    close(m.sharpe, 9.5524865872714);
    close(m.annualVol, 1.91049731745428);
    close(m.sortino, 19.1049731745428);
    close(m.sharpePerBar, 0.5);
  });
  test('skew, kurtosis, PSR', () => {
    close(m.skew, -1.154700538379252);
    close(m.kurtosis, -0.6666666666666661);
    close(m.psr, 0.7492169731438866, 6);
  });
  test('max drawdown, dates, duration, ulcer', () => {
    close(m.maxDrawdown, -0.1);
    expect(m.maxDrawdownStart).toBe(T0);
    expect(m.maxDrawdownEnd).toBe(T0 + DAY);
    expect(m.maxDrawdownRecoveryTime).toBe(T0 + 3 * DAY);
    expect(m.maxDrawdownBars).toBe(3);
    expect(m.longestDrawdownBars).toBe(3);
    close(m.ulcerIndex, 0.05024937810560445);
  });
  test('VaR / CVaR', () => {
    close(m.var95, -0.07);
    close(m.cvar95, -0.1);
  });
  test('CAGR over calendar days and Calmar', () => {
    // 4 daily bars span 4 days: (1.1979)^(365.25/4) - 1 (huge, but exact)
    close(m.cagr / (Math.pow(1.1979, 365.25 / 4) - 1), 1);
    close(m.calmar / (m.cagr / 0.1), 1);
  });
  test('CAGR over two years: 731 daily bars, +21 % -> 1.21^(365.25/731) - 1 = 9.9928 %', () => {
    const n = 731, e = new Float64Array(n).fill(10000);
    e[n - 1] = 12100;
    const mm = computeMetrics(e, [], barsOf(n), 0, { initialCapital: 10000 });
    close(mm.cagr, 0.09992829153182337, 9);
  });
  test('risk-free rate lowers Sharpe: rf per bar = (1 + rfA)^(1/ppy) - 1', () => {
    const rf = Math.pow(1.05, 1 / 365) - 1;
    const mm = computeMetrics(eq, [], barsOf(4), 0, { initialCapital: 10000, riskFreeAnnual: 0.05 });
    close(mm.sharpe, ((0.05 - rf) / 0.1) * Math.sqrt(365));
  });
  test('drawdown still open at the end: no recovery, duration to the last bar', () => {
    const mm = computeMetrics(Float64Array.from([10500, 9000, 9500, 9800]), [], barsOf(4), 0, { initialCapital: 10000 });
    close(mm.maxDrawdown, 9000 / 10500 - 1);
    expect(mm.maxDrawdownRecoveryTime).toBeNull();
    expect(mm.maxDrawdownBars).toBe(3);
    expect(mm.longestDrawdownBars).toBe(3);
  });
  test('first bar below the initial capital counts as a drawdown from E0', () => {
    const mm = computeMetrics(Float64Array.from([9000, 10000, 10100]), [], barsOf(3), 0, { initialCapital: 10000 });
    close(mm.maxDrawdown, -0.1);
    expect(mm.maxDrawdownStart).toBe(T0); // the "before the first bar" peak is stamped with the first bar's time
    expect(mm.maxDrawdownRecoveryTime).toBe(T0 + DAY);
    expect(mm.maxDrawdownBars).toBe(2);
  });
});

describe('trade metrics', () => {
  // pnl [100, 200, -50, -25, -10], pnlPct [.1, .2, -.05, -.025, -.01]
  //   winRate 2/5, profitFactor 300 / 85 = 3.5294, expectancy 215/5 = 43, expectancyPct 0.043
  //   avgWinPct .15, avgLossPct -0.028333, payoff 5.2941, maxConsecWins 2, maxConsecLosses 3
  //   SQN = sqrt(5) x 0.043 / 0.104857045543 = 0.916971506632
  const pct = [0.1, 0.2, -0.05, -0.025, -0.01], pnl = [100, 200, -50, -25, -10];
  const trades = pct.map((p, i) => ({ pnl: pnl[i], pnlPct: p, barsHeld: i + 1, costs: 1, units: 1, entryPrice: 100, exitPrice: 100 }));
  const m = computeMetrics(Float64Array.from([10000, 10000, 10000, 10000, 10215]), trades, barsOf(5), 0, { initialCapital: 10000 });

  test('win rate, profit factor, expectancy, payoff', () => {
    close(m.winRate, 0.4);
    close(m.profitFactor, 300 / 85);
    close(m.expectancy, 43);
    close(m.expectancyPct, 0.043);
    close(m.avgWinPct, 0.15);
    close(m.avgLossPct, -0.085 / 3);
    close(m.payoffRatio, 0.15 / (0.085 / 3));
    close(m.bestTradePct, 0.2);
    close(m.worstTradePct, -0.05);
    expect(m.maxConsecWins).toBe(2);
    expect(m.maxConsecLosses).toBe(3);
    close(m.avgBarsHeld, 3);
    close(m.totalCosts, 5);
  });
  test('SQN', () => close(m.sqn, 0.9169715066317676));
  test('SQN caps n at 100', () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ pnl: 1, pnlPct: i % 2 ? 0.02 : 0, barsHeld: 1, units: 1, entryPrice: 1, exitPrice: 1 }));
    const mm = computeMetrics(Float64Array.from([10000]), many, barsOf(1), 0, { initialCapital: 10000 });
    // mean .01, sample std = sqrt(400 x .0001 / 399)
    close(mm.sqn, (10 * 0.01) / Math.sqrt((400 * 0.0001) / 399));
  });
  test('profit factor is Infinity without losses, 0 without trades', () => {
    const w = computeMetrics(Float64Array.from([10100]), [{ pnl: 100, pnlPct: 0.01, barsHeld: 1, units: 1, entryPrice: 1, exitPrice: 1 }], barsOf(1), 0, { initialCapital: 10000 });
    expect(w.profitFactor).toBe(Infinity);
    const none = computeMetrics(Float64Array.from([10000]), [], barsOf(1), 0, { initialCapital: 10000 });
    expect(none.profitFactor).toBe(0);
    expect(none.trades).toBe(0);
  });
  test('exposure and turnover from engine extras', () => {
    const mm = computeMetrics(Float64Array.from([10000, 10000, 10000, 10000]), [], barsOf(4), 0, { initialCapital: 10000 },
      { exposure: Float64Array.from([0, 1, 1, 0]), tradedNotional: 20000 });
    close(mm.exposurePct, 0.5);
    // 20000 traded / mean equity 10000 / (4 days / 365.25)
    close(mm.turnover, 2 / (4 / 365.25));
  });
});

describe('benchmark-relative', () => {
  test('beta, alpha, correlation, information ratio', () => {
    // benchmark returns b = [.1, -.1, .1, -.1]; strategy r = 2b exactly -> beta 2, correlation 1, alpha 0
    const be = Float64Array.from([11000, 9900, 10890, 9801]);
    const r = [0.2, -0.2, 0.2, -0.2];
    const eq = new Float64Array(4); let e = 10000;
    r.forEach((x, i) => { e *= 1 + x; eq[i] = e; });
    const m = computeMetrics(eq, [], barsOf(4), 0, { initialCapital: 10000 }, { benchmarkEquity: be });
    close(m.beta, 2);
    close(m.correlation, 1);
    close(m.alpha, 0);
    // r - b = [.1, -.1, .1, -.1]: mean 0 -> IR 0
    close(m.informationRatio, 0);
  });
});

describe('PSR and deflated Sharpe', () => {
  test('normal CDF / inverse', () => {
    close(normCdf(0), 0.5, 7);
    close(normCdf(1.959963984540054), 0.975, 7);
    close(normInv(0.99), 2.3263478740408408, 7);
    close(normInv(0.025), -1.959963984540054, 7);
  });
  test('PSR vs 0 for normal returns: Phi(SR sqrt(n-1) / sqrt(1 + SR^2/2))', () => {
    // SR .1, n 101, skew 0, excess kurt 0 -> z = .1 x 10 / sqrt(1.005) = 0.997509 -> 0.840733
    close(probabilisticSharpe(0.1, 0, 101, 0, 0), normCdf(1 / Math.sqrt(1.005)), 9);
  });
  test('deflated Sharpe (Bailey & Lopez de Prado 2014)', () => {
    // SR .1 per bar, 100 trials, variance of trial SRs .0025, n 1000, normal returns:
    // SR0 = .05 x ((1 - .5772) PhiInv(.99) + .5772 PhiInv(1 - 1/(100 e))) = 0.126530145
    // DSR = Phi((.1 - .126530) sqrt(999) / sqrt(1 + .5 x .01)) = 0.201451 (computed with Python statistics.NormalDist)
    close(deflatedSharpe(0.1, 100, 0.0025, 1000, 0, 0), 0.20145125133174965, 5);
    // with skew -.5, excess kurt 2: denominator 1 + .05 + (5 - 1)/4 x .01 = 1.06 -> 0.207691
    close(deflatedSharpe(0.1, 100, 0.0025, 1000, -0.5, 2), 0.20769091655036545, 5);
    // one trial: no deflation -> equals PSR vs 0
    close(deflatedSharpe(0.1, 1, 0.0025, 1000, 0, 0), probabilisticSharpe(0.1, 0, 1000, 0, 0), 12);
  });
});

describe('helpers', () => {
  test('quantile (type 7)', () => {
    close(quantile([1, 2, 3, 4, 5], 0.05), 1.2);
    close(quantile([5, 1, 4, 2, 3], 0.5), 3);
    close(quantile([3, 1, 2], 1), 3);
  });
  test('monthlyReturns', () => {
    const t = Float64Array.from([Date.UTC(2024, 0, 31), Date.UTC(2024, 1, 15), Date.UTC(2024, 4, 2)]);
    const rows = monthlyReturns(Float64Array.from([10200, 10404, 10000]), t, 0, 10000);
    close(rows[0].months[0], 0.02);
    close(rows[0].months[1], 0.02);
    expect(rows[0].months[2]).toBeNull(); // no bars in March / April
    close(rows[0].months[4], 10000 / 10404 - 1);
    close(rows[0].total, 0);
  });
});
