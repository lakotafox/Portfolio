// v2 strategy runtime (portfolio kind, entry-order returns, util.rank/topK, panel copies) and worker protocol.
import { describe, expect, test } from 'bun:test';
import { compileStrategy, util, copyPanel, toSignal } from './strategy-runtime.js';
import { createHandler } from './handlers.js';
import { createClient, hardLimits } from './client.js';
import { lookAheadCheck, truncatePanel } from './lookahead.js';
import { optimize } from './optimize.js';
import { walkForward } from './walkforward.js';
import { mkPanel, randomBars, indStub, NO_COSTS, DAY, T0 } from './test-helpers.js';

const F = (a) => Float64Array.from(a);

function randomPanel(S, n, seed = 5) {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const c = [];
  for (let k = 0; k < S; k++) { let p = 50 + k * 10; c.push(Array.from({ length: n }, () => (p *= 1 + (rnd() - 0.5) * 0.04))); }
  return mkPanel({ symbols: Array.from({ length: S }, (_, k) => 'S' + k), c });
}

const ROTATION = `// @name Top-1 momentum
export const kind = 'portfolio';
export const rebalance = 'weekly';
export const band = 0.02;
export const params = { n: { default: 5, min: 2, max: 30 } };
export function strategy({ panel, ind, params, util }) {
  const n = panel.t.length, S = panel.symbols.length;
  const mom = panel.c.map((c) => { const r = new Float64Array(n).fill(NaN); for (let i = params.n; i < n; i++) r[i] = c[i] / c[i - params.n] - 1; return r; });
  const w = panel.c.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) for (const k of util.topK(mom, 1, i)) w[k][i] = 1;
  return w;
}`;

describe('compileStrategy v2', () => {
  test('kind / rebalance / band exports', () => {
    const c = compileStrategy(ROTATION);
    expect(c.kind).toBe('portfolio');
    expect(c.rebalance).toBe('weekly');
    expect(c.band).toBe(0.02);
    const s = compileStrategy('export function strategy({ data }) { return data.c; }');
    expect(s.kind).toBe('single');
    expect(s.rebalance).toBe('bar');
    expect(s.band).toBe(0);
    expect(compileStrategy("export const kind = 'portfolio';\nexport const rebalance = 5;\nexport function strategy(){ return []; }").rebalance).toBe(5);
    expect(() => compileStrategy("export const kind = 'basket';\nexport function strategy(){}")).toThrow(/kind/);
    expect(() => compileStrategy("export const kind = 'portfolio';\nexport const rebalance = 'daily';\nexport function strategy(){}")).toThrow(/rebalance/);
    expect(() => compileStrategy("export const kind = 'portfolio';\nexport const band = -1;\nexport function strategy(){}")).toThrow(/band/);
  });

  test('portfolio run returns one Float64Array of weights per symbol', () => {
    const p = randomPanel(3, 40);
    const w = compileStrategy(ROTATION).run({ panel: p, params: {} });
    expect(w).toHaveLength(3);
    for (const x of w) { expect(x).toBeInstanceOf(Float64Array); expect(x).toHaveLength(40); }
    for (let i = 6; i < 40; i++) expect(w[0][i] + w[1][i] + w[2][i]).toBe(1);
    // the panel may also be passed as data
    expect(compileStrategy(ROTATION).run({ data: p })).toHaveLength(3);
    expect(() => compileStrategy(ROTATION).run({ data: randomBars(10) })).toThrow(/panel/);
  });

  test('portfolio output validation', () => {
    const p = randomPanel(2, 10);
    const bad1 = "export const kind='portfolio';\nexport function strategy({ panel }) { return [panel.c[0]]; }";
    expect(() => compileStrategy(bad1).run({ panel: p })).toThrow(/1 weight series for 2 symbols/);
    const bad2 = "export const kind='portfolio';\nexport function strategy({ panel }) { return [[1], [1]]; }";
    expect(() => compileStrategy(bad2).run({ panel: p })).toThrow(/1 weights/);
    const ok = "export const kind='portfolio';\nexport function strategy({ panel }) { return panel.c.map(() => new Array(10).fill(null)); }";
    expect(Number.isNaN(compileStrategy(ok).run({ panel: p })[0][3])).toBe(true);
  });

  test('the strategy gets a COPY of the panel', () => {
    const p = randomPanel(2, 10);
    const before = [...p.c[0]], t = [...p.t];
    const code = `export const kind='portfolio';
export function strategy({ panel }) {
  panel.c[0].fill(0); panel.o[1][0] = -1; panel.t[0] = 0; panel.alive[0][0] = 0; panel.symbols[0] = 'X'; panel.meta[0].symbol = 'X';
  return panel.c.map(() => new Float64Array(panel.t.length));
}`;
    compileStrategy(code).run({ panel: p });
    expect([...p.c[0]]).toEqual(before);
    expect([...p.t]).toEqual(t);
    expect(p.o[1][0]).not.toBe(-1);
    expect(p.alive[0][0]).toBe(1);
    expect(p.symbols[0]).toBe('S0');
    expect(p.meta[0].symbol).toBe('S0');
    const cp = copyPanel(p);
    expect(cp.c[0]).not.toBe(p.c[0]);
    expect(cp.member).toBe(null);
  });

  test('single-asset order objects are normalized to Float64Arrays', () => {
    const b = randomBars(5);
    const code = `export function strategy({ data }) {
  return { target: [1, 1, null, 0, 0], limit: [99, null, undefined, NaN, 5], stop: new Array(5).fill(NaN), tif: 3 };
}`;
    const out = compileStrategy(code).run({ data: b });
    expect(out.target).toBeInstanceOf(Float64Array);
    expect(Number.isNaN(out.target[2])).toBe(true);
    expect(out.limit).toBeInstanceOf(Float64Array);
    expect([...out.limit].map((x) => (Number.isNaN(x) ? null : x))).toEqual([99, null, null, null, 5]);
    expect(out.stop).toBeInstanceOf(Float64Array);
    expect(out.tif).toBe(3);
    expect(toSignal({ target: [1, 0], tif: [1, 2] }, 2).tif).toBeInstanceOf(Float64Array);
    expect(() => toSignal({ target: [1, 0], limit: [1] }, 2)).toThrow(/limit/);
    // bare arrays stay bare
    expect(compileStrategy('export function strategy({ data }) { return data.c; }').run({ data: b })).toBeInstanceOf(Float64Array);
  });

  test('bars copies keep funding / contract fields and protect them', () => {
    const b = { ...randomBars(5), funding: { t: F([1, 2]), rate: F([0.1, 0.2]) }, contract: { multiplier: 50 } };
    const code = 'export function strategy({ data }) { data.funding.rate[0] = 9; data.contract.multiplier = 1; return new Array(data.c.length).fill(data.funding.t.length); }';
    const out = compileStrategy(code).run({ data: b });
    expect(out[0]).toBe(2);
    expect(b.funding.rate[0]).toBe(0.1);
    expect(b.contract.multiplier).toBe(50);
  });
});

describe('util.rank / util.topK', () => {
  const v = [F([3, NaN]), F([1, 2]), F([3, 5]), F([NaN, 1])];
  test('rank: 1 = highest, ties averaged, NaN stays NaN', () => {
    expect([...util.rank(v, 0)].map((x) => (Number.isNaN(x) ? null : x))).toEqual([1.5, 3, 1.5, null]);
    expect([...util.rank(v, 1)].map((x) => (Number.isNaN(x) ? null : x))).toEqual([null, 2, 1, 3]);
  });
  test('topK: best first, NaN ignored, ties to the lower index, k larger than the count', () => {
    expect(util.topK(v, 2, 0)).toEqual([0, 2]);
    expect(util.topK(v, 2, 1)).toEqual([2, 1]);
    expect(util.topK(v, 10, 1)).toEqual([2, 1, 3]);
    expect(util.topK(v, 0, 1)).toEqual([]);
  });
});

describe('research tools on portfolios', () => {
  const p = randomPanel(4, 120, 9);

  test('lookAhead passes an honest rotation and catches a peeking one', () => {
    expect(lookAheadCheck(p, ROTATION, {}).ok).toBe(true);
    const peek = `export const kind='portfolio';
export function strategy({ panel, util }) {
  const n = panel.t.length;
  return panel.c.map((c) => { const w = new Float64Array(n); for (let i = 0; i + 1 < n; i++) w[i] = c[i + 1] > c[i] ? 0.25 : 0; return w; });
}`;
    const r = lookAheadCheck(p, peek, {});
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/weight of S\d/);
    const tp = truncatePanel(p, 10);
    expect(tp.t).toHaveLength(10);
    expect(tp.c[3]).toHaveLength(10);
    expect(tp.alive[0]).toHaveLength(10);
  });

  test('lookAhead compares limit prices of order strategies', () => {
    const b = randomBars(80);
    const peek = 'export function strategy({ data }) { const n = data.c.length; const lim = new Float64Array(n).fill(NaN); for (let i = 0; i + 1 < n; i++) lim[i] = data.l[i + 1]; return { target: new Float64Array(n).fill(1), limit: lim }; }';
    const r = lookAheadCheck(b, peek, {});
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/limit price/);
  });

  test('optimize and walkForward run portfolio strategies on a panel', () => {
    const o = optimize(p, ROTATION, { n: { from: 3, to: 9, step: 3 } }, NO_COSTS, { isFraction: 0.7 });
    expect(o.trials).toBe(3);
    expect(o.best).not.toBe(null);
    expect(o.oos.contrib).toHaveLength(4);
    const w = walkForward(p, ROTATION, { n: { from: 3, to: 6, step: 3 } }, NO_COSTS, { trainBars: 50, testBars: 20 });
    // test windows start at bars 50, 70, 90, 110 (the last one cut at 119)
    expect(w.windows.length).toBe(4);
    expect(w.equity).toHaveLength(70);
    expect(Number.isFinite(w.metrics.sharpe)).toBe(true);
    expect(w.benchmark.equity).toHaveLength(70);
  });
});

describe('worker protocol: portfolio', () => {
  test("'portfolio' request runs runPortfolio with the strategy's rebalance / band; panel reused when omitted", () => {
    const p = randomPanel(3, 60);
    const handle = createHandler(indStub);
    const out = [];
    handle({ id: 1, type: 'portfolio', panel: p, code: ROTATION, params: { n: 4 }, config: NO_COSTS }, (m) => out.push(m));
    const res = out[0];
    expect(res.type).toBe('result');
    expect(res.result.contrib).toHaveLength(3);
    expect(res.result.config.rebalance).toBe('weekly');
    expect(res.result.config.band).toBe(0.02);
    expect(res.result.meta.kind).toBe('portfolio');
    expect(res.result.params.n).toBe(4);
    handle({ id: 2, type: 'portfolio', panel: null, code: ROTATION, config: { rebalance: 'monthly' } }, (m) => out.push(m));
    expect(out[1].type).toBe('result');
    expect(out[1].result.config.rebalance).toBe('monthly');
    // lookAhead / optimize with the reused panel
    handle({ id: 3, type: 'lookAhead', code: ROTATION, params: {} }, (m) => out.push(m));
    expect(out[out.length - 1].result.ok).toBe(true);
    handle({ id: 4, type: 'optimize', code: ROTATION, config: NO_COSTS, options: { grid: { n: { from: 3, to: 5, step: 1 } } } }, (m) => out.push(m));
    expect(out[out.length - 1].result.trials).toBe(3);
  });

  test('errors: single strategy on a portfolio request, no panel loaded', () => {
    const handle = createHandler(indStub);
    const out = [];
    handle({ id: 1, type: 'portfolio', bars: randomBars(10), code: 'export function strategy({ data }) { return data.c; }' }, (m) => out.push(m));
    expect(out[0].message).toMatch(/portfolio strategy/);
    handle({ id: 2, type: 'portfolio', code: ROTATION }, (m) => out.push(m));
    expect(out[1].message).toMatch(/No portfolio data/);
  });

  test("'run' with an order strategy reports entry orders", () => {
    const b = randomBars(100);
    const code = 'export function strategy({ data }) { const n = data.c.length; return { target: Array.from({ length: n }, (_, i) => Math.floor(i / 10) % 2), limit: Array.from(data.c, (c) => c * 0.995), tif: 2 }; }';
    const handle = createHandler(indStub);
    const out = [];
    handle({ id: 1, type: 'run', bars: b, code, config: {} }, (m) => out.push(m));
    expect(out[0].type).toBe('result');
    expect(out[0].result.trades.length).toBeGreaterThan(0);
    expect(out[0].result.trades.every((t) => ['limit', 'market'].includes(t.entryOrder))).toBe(true);
  });

  test('client sends the panel once per worker', () => {
    const sent = [];
    const fakeWorker = () => ({
      postMessage(msg) { if (msg.port) msg.port.onmessage = (ev) => { sent.push(ev.data); msg.port.postMessage({ id: ev.data.id, type: 'result', result: 1 }); }; },
      terminate() {}, onmessage: null, onerror: null,
    });
    const client = createClient({ createWorker: fakeWorker });
    const p = randomPanel(2, 5);
    client.runInWorker('portfolio', { panel: p, code: 'x' });
    client.runInWorker('portfolio', { panel: p, code: 'x' });
    return new Promise((r) => setTimeout(r, 20)).then(() => {
      expect(sent[0].panel.symbols).toEqual(['S0', 'S1']);
      expect(sent[1].panel).toBe(null);
      expect(hardLimits(1000).portfolio).toBe(1000);
      client.terminate();
    });
  });
});

test('helpers: T0 / DAY still line up with mkPanel', () => {
  expect(mkPanel({ symbols: ['A'], c: [[1, 2]] }).t[1]).toBe(T0 + DAY);
});
