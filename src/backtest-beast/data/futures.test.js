// Futures: contract calendar, roll rules, adjusted continuous series (difference and ratio), loader fallbacks. No network.
import { describe, expect, test } from 'bun:test';
import { buildContinuous, contractExpiry, contractRoll, contractStart, contractSymbol, FUTURES_ROOTS, listContracts, loadFutures, multiplierOf, parseContractSymbol, previousContract, rootOf } from './futures.js';
import { loadBars } from './index.js';

const DAY = 86400000;
const D = (y, m, d) => Date.UTC(y, m - 1, d);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const weekdays = (from, to) => { const o = []; for (let t = from; t <= to; t += DAY) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) o.push(t); } return o; };
/** Daily bars at 05:00 UTC (like Yahoo's midnight New York) with close = f(t). */
const mk = (symbol, days, f, extra = {}) => {
  const t = Float64Array.from(days, (d) => d + 5 * 3600e3);
  const c = Float64Array.from(days, f);
  return { symbol, source: 'yahoo', interval: '1d', adjusted: false, assetClass: 'future', t, o: c.slice(), h: c.map((x) => x + 1), l: c.map((x) => x - 1), c, v: new Float64Array(days.length).fill(1000), ...extra };
};
const idx = (d) => Math.round((d - D(2026, 1, 1)) / DAY);
const under = (d) => 5000 + 2 * idx(d); // the "true" underlying path

describe('calendar', () => {
  test('ES: third Friday expiry, roll 8 days before', () => {
    expect(iso(contractExpiry('ES', 2026, 11))).toBe('2026-12-18');
    expect(iso(contractRoll('ES', 2026, 11))).toBe('2026-12-10');
    expect(iso(contractExpiry('NQ', 2027, 2))).toBe('2027-03-19');
    expect(iso(contractStart('ES', 2027, 2))).toBe('2026-12-10'); // ESH27 starts when ESZ26 rolls
  });
  test('CL: 3 business days before the 25th of the previous month, roll 3 business days earlier', () => {
    expect(iso(contractExpiry('CL', 2026, 11))).toBe('2026-11-20'); // the Yahoo CLZ26 stray bar date
    expect(iso(contractRoll('CL', 2026, 11))).toBe('2026-11-17');
    expect(iso(contractExpiry('CL', 2026, 5))).toBe('2026-05-20'); // June contract: 25 May 2026 is a Monday -> 3 business days before = Wed 20 May
  });
  test('GC/SI/ZN/ZC: roll before the first notice day (last business day of the previous month)', () => {
    expect(iso(contractRoll('GC', 2027, 1))).toBe('2027-01-26'); // FND Fri 2027-01-29 minus 3 bd
    expect(iso(contractRoll('ZN', 2027, 2))).toBe('2027-02-19'); // FND Fri 2027-02-26 minus 5 bd
    expect(iso(contractExpiry('GC', 2027, 1))).toBe('2027-02-24');
    expect(iso(contractExpiry('ZC', 2027, 2))).toBe('2027-03-12');
    expect(iso(contractExpiry('NG', 2027, 0))).toBe('2026-12-29');
    expect(iso(contractExpiry('6E', 2026, 11))).toBe('2026-12-14'); // third Wednesday 16 Dec minus 2 bd
  });
  test('symbols', () => {
    expect(contractSymbol('ES', 2026, 11)).toBe('ESZ26.CME');
    expect(contractSymbol('CL', 2027, 0)).toBe('CLF27.NYM');
    expect(contractSymbol('GC', 2027, 1)).toBe('GCG27.CMX');
    expect(contractSymbol('ZN', 2027, 2)).toBe('ZNH27.CBT');
    expect(contractSymbol('6E', 2026, 11)).toBe('6EZ26.CME');
    expect(parseContractSymbol('ESZ26.CME')).toMatchObject({ root: 'ES', month0: 11, year: 2026 });
    expect(parseContractSymbol('6EH27.CME')).toMatchObject({ root: '6E', month0: 2, year: 2027 });
    expect(parseContractSymbol('SPY')).toBeNull();
    expect(rootOf('ES=F')).toBe('ES');
    expect(rootOf('esz26.cme')).toBe('ES');
    expect(rootOf('6E')).toBe('6E');
    expect(rootOf('AAPL')).toBeNull();
  });
  test('table: ten roots with suffixes and multipliers', () => {
    expect(Object.keys(FUTURES_ROOTS).sort()).toEqual(['6E', 'CL', 'ES', 'GC', 'NG', 'NQ', 'SI', 'ZB', 'ZC', 'ZN']);
    expect(FUTURES_ROOTS.ES.multiplier).toBe(50);
    expect(FUTURES_ROOTS.NQ.multiplier).toBe(20);
    expect(FUTURES_ROOTS.CL.multiplier).toBe(1000);
    expect(FUTURES_ROOTS.GC.multiplier).toBe(100);
    expect(multiplierOf('ESZ26.CME')).toBe(50);
    expect(multiplierOf('GC=F')).toBe(100);
    expect(multiplierOf('XYZ')).toBeNull();
    expect(new Set(Object.values(FUTURES_ROOTS).map((r) => r.suffix))).toEqual(new Set(['.CME', '.NYM', '.CMX', '.CBT']));
  });
  test('cycle navigation', () => {
    expect(previousContract('ES', 2027, 2)).toEqual({ year: 2026, month0: 11 });
    expect(previousContract('GC', 2027, 1)).toEqual({ year: 2026, month0: 11 });
    const l = listContracts('ES', D(2026, 12, 1), D(2027, 7, 1));
    expect(l.map((c) => c.symbol)).toEqual(['ESZ26.CME', 'ESH27.CME', 'ESM27.CME']);
  });
});

describe('buildContinuous', () => {
  const NOW = D(2026, 12, 21);
  const days = weekdays(D(2026, 1, 1), D(2026, 12, 31));
  const mkSet = (zOff, hOff, fOff, mul = false) => {
    const f = (off) => (d) => (mul ? under(d) * off : under(d) + off);
    const zDays = days.filter((d) => d <= D(2026, 12, 18)); // ESZ26 stops trading at expiry
    return {
      contracts: [
        { symbol: 'ESZ26.CME', root: 'ES', year: 2026, month0: 11, bars: mk('ESZ26.CME', zDays.filter((d) => d >= D(2026, 8, 1)), f(zOff)) },
        { symbol: 'ESH27.CME', root: 'ES', year: 2027, month0: 2, bars: mk('ESH27.CME', days.filter((d) => d >= D(2026, 6, 1)), f(hOff)) },
      ],
      front: mk('ES=F', days.filter((d) => d < D(2026, 9, 10) || d > D(2026, 12, 9)), (d) => (d < D(2026, 9, 10) ? f(fOff)(d) : f(zOff)(d))),
    };
  };

  test('difference: every segment lands on the newest contract; rolls and gaps are right', () => {
    const { contracts, front } = mkSet(10, 25, 5);
    const b = buildContinuous({ root: 'ES', contracts, front, adjust: 'difference', now: NOW });
    expect(b.adjusted).toBe('difference');
    expect(b.symbol).toBe('ES=F');
    expect(b.multiplier).toBe(50);
    expect(b.assetClass).toBe('future');
    expect(b.t).toBeInstanceOf(Float64Array);
    // all adjusted closes equal the newest contract's price path
    for (let i = 0; i < b.t.length; i++) expect(b.c[i] - under(Math.floor(b.t[i] / DAY) * DAY)).toBeCloseTo(25, 9);
    expect(b.rolls.map((r) => [r.from, r.to, r.gap])).toEqual([['ES=F', 'ESZ26.CME', 5], ['ESZ26.CME', 'ESH27.CME', 15]]);
    expect(iso(b.rolls[0].time)).toBe('2026-09-10');
    expect(iso(b.rolls[1].time)).toBe('2026-12-10');
    expect(iso(b.adjustedFrom)).toBe('2026-09-10');
    expect(b.contracts).toEqual(['ESZ26.CME', 'ESH27.CME']);
    // sorted, unique, ends at the last bar of the newest contract
    for (let i = 1; i < b.t.length; i++) expect(b.t[i]).toBeGreaterThan(b.t[i - 1]);
    expect(iso(b.t.at(-1))).toBe('2026-12-31');
    expect(b.pendingRoll).toBeUndefined(); // no later contract given
    expect(b.warnings.some((w) => /unadjusted front-month/.test(w))).toBe(true);
    // the roll day uses the new contract: 2026-12-10 close is ESH27's
    const i = Array.from(b.t).findIndex((t) => iso(t) === '2026-12-10');
    expect(b.c[i]).toBe(under(D(2026, 12, 10)) + 25);
  });
  test('ratio: multiplicative gaps', () => {
    const { contracts, front } = mkSet(1.002, 1.005, 1, true);
    const b = buildContinuous({ root: 'ES', contracts, front, adjust: 'ratio', now: NOW });
    expect(b.adjusted).toBe('ratio');
    for (let i = 0; i < b.t.length; i++) expect(b.c[i] / under(Math.floor(b.t[i] / DAY) * DAY)).toBeCloseTo(1.005, 9);
    expect(b.rolls[1].gap).toBeCloseTo(1.005 / 1.002, 12);
    expect(b.rolls[1].gapPct).toBeCloseTo(1.005 / 1.002 - 1, 12);
  });
  test('without a front series the chain starts at the first contract window', () => {
    const { contracts } = mkSet(10, 25, 5);
    const b = buildContinuous({ root: 'ES', contracts, front: null, adjust: 'difference', now: NOW });
    expect(iso(b.t[0])).toBe('2026-09-10');
    expect(b.rolls.length).toBe(1);
  });
  test('a pending roll is reported when the next contract has not started yet', () => {
    const { contracts, front } = mkSet(10, 25, 5);
    const early = D(2026, 12, 7);
    const cut = (bars) => { const n = bars.t.filter((t) => t <= early + DAY).length; const o = { ...bars }; for (const k of ['t', 'o', 'h', 'l', 'c', 'v']) o[k] = bars[k].slice(0, n); return o; };
    const cs = contracts.map((c) => ({ ...c, bars: cut(c.bars) }));
    const b = buildContinuous({ root: 'ES', contracts: cs, front: cut(front), adjust: 'difference', now: early });
    expect(b.rolls.map((r) => r.to)).toEqual(['ESZ26.CME']);
    expect(b.pendingRoll).toMatchObject({ from: 'ESZ26.CME', to: 'ESH27.CME', gap: 15 });
    expect(iso(b.pendingRoll.time)).toBe('2026-12-10');
    // the newest contract kept its true prices
    expect(b.c.at(-1) - under(early)).toBeCloseTo(10, 9);
  });
  test('no data -> null; bad adjust -> error', () => {
    expect(buildContinuous({ root: 'ES', contracts: [], adjust: 'difference' })).toBeNull();
    expect(() => buildContinuous({ root: 'ES', contracts: [], adjust: 'none' })).toThrow(/adjust/);
  });
});

describe('loadFutures', () => {
  const NOW = D(2026, 12, 7) + 20 * 3600e3;
  const days = weekdays(D(2025, 1, 1), D(2026, 12, 4));
  const calls = [];
  const loadYahoo = async (symbol, interval) => {
    calls.push(`${symbol}|${interval}`);
    if (symbol === 'ES=F') return mk('ES=F', days, (d) => (d < D(2026, 9, 10) ? under(d) + 5 : under(d) + 10), { name: 'E-Mini S&P 500', warnings: [] });
    if (symbol === 'ESZ26.CME') return mk(symbol, days.filter((d) => d >= D(2025, 6, 1)), (d) => under(d) + 10);
    if (symbol === 'ESH27.CME') return mk(symbol, days.filter((d) => d >= D(2025, 6, 1)), (d) => under(d) + 25);
    throw new Error('Yahoo: symbol not found'); // e.g. ESM27, expired months
  };
  test('requests only the live months through the first that has not started, builds the series with a pending roll', async () => {
    calls.length = 0;
    const b = await loadFutures({ symbol: 'ES', interval: '1d' }, undefined, { loadYahoo, now: () => NOW });
    expect(calls.sort()).toEqual(['ES=F|1d', 'ESH27.CME|1d', 'ESZ26.CME|1d']);
    expect(b.source).toBe('futures');
    expect(b.adjusted).toBe('difference');
    expect(b.rolls.map((r) => r.to)).toEqual(['ESZ26.CME']);
    expect(b.pendingRoll).toMatchObject({ from: 'ESZ26.CME', to: 'ESH27.CME', gap: 15 });
    expect(iso(b.pendingRoll.time)).toBe('2026-12-10');
    expect(b.rolls[0].gap).toBe(5);
    expect(b.multiplier).toBe(50);
    expect(b.root).toBe('ES');
  });
  test("adjust 'none' returns the front month only, labelled unadjusted", async () => {
    calls.length = 0;
    const b = await loadFutures({ symbol: 'ES=F', interval: '1d', adjust: 'none' }, undefined, { loadYahoo, now: () => NOW });
    expect(calls).toEqual(['ES=F|1d']);
    expect(b.adjusted).toBe('none');
    expect(b.rolls).toEqual([]);
    expect(b.warnings.join(' ')).toMatch(/unadjusted/i);
  });
  test('intraday intervals fall back to the unadjusted front month with a warning', async () => {
    const b = await loadFutures({ symbol: 'ES', interval: '1h' }, undefined, { loadYahoo, now: () => NOW });
    expect(b.adjusted).toBe('none');
    expect(b.warnings.join(' ')).toMatch(/daily bars/);
  });
  test('no live contract months at all -> unadjusted front month with a warning, not an error', async () => {
    const onlyFront = async (s, i) => { if (s === 'ES=F') return loadYahoo(s, i); throw new Error('Yahoo: symbol not found'); };
    const b = await loadFutures({ symbol: 'ES', interval: '1d' }, undefined, { loadYahoo: onlyFront, now: () => NOW });
    expect(b.adjusted).toBe('none');
    expect(b.warnings.join(' ')).toMatch(/No live contract months/);
  });
  test('a stray single bar from an expired month is ignored', async () => {
    const stray = async (s, i) => (s === 'ESZ26.CME' ? mk(s, [D(2026, 11, 20)], () => 5000) : loadYahoo(s, i));
    const b = await loadFutures({ symbol: 'ES', interval: '1d' }, undefined, { loadYahoo: stray, now: () => NOW });
    // ESH27 only starts on 2026-12-10, after the last bar: nothing to build from, so the unadjusted front month is returned
    expect(b.adjusted).toBe('none');
    expect(b.warnings.join(' ')).toMatch(/No live contract months/);
  });
  test('other errors (rate limit) are reported as warnings, 404s are silent', async () => {
    const limited = async (s, i) => { if (s === 'ESH27.CME') throw new Error('Yahoo: upstream rate limited'); return loadYahoo(s, i); };
    const b = await loadFutures({ symbol: 'ES', interval: '1d' }, undefined, { loadYahoo: limited, now: () => NOW });
    expect(b.warnings.some((w) => /ESH27.CME: .*rate limited/.test(w))).toBe(true);
  });
  test('unknown root and bad adjust', async () => {
    await expect(loadFutures({ symbol: 'AAPL', interval: '1d' }, undefined, { loadYahoo })).rejects.toThrow(/Unknown futures root/);
    await expect(loadFutures({ symbol: 'ES', interval: '1d', adjust: 'x' }, undefined, { loadYahoo })).rejects.toThrow(/adjust/);
  });
  test('loadBars routes source futures; from/to slice', async () => {
    const b = await loadBars({ source: 'futures', symbol: 'ES', interval: '1d', from: D(2026, 11, 1) }, undefined, { loadYahoo, now: () => NOW });
    expect(b.t[0]).toBeGreaterThanOrEqual(D(2026, 11, 1));
    expect(b.adjusted).toBe('difference');
  });
});
