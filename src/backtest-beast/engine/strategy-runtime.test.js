import { describe, expect, test } from 'bun:test';
import { compileStrategy, util, readMeta, resolveParams, installSandbox, errorLine } from './strategy-runtime.js';
import { mkBars, indStub } from './test-helpers.js';

const SMA_CROSS = `// @name SMA crossover
// @description Long when the fast SMA is above the slow SMA, flat otherwise.
export const params = {
  fast: { default: 2, min: 2, max: 200, step: 1, label: 'Fast SMA' },
  slow: { default: 3, min: 3, max: 400, step: 1, label: 'Slow SMA' },
};
export function strategy({ data, ind, params, util }) {
  const f = ind.sma(data.c, params.fast), s = ind.sma(data.c, params.slow);
  return util.where(util.gt(f, s), 1, 0);
}
`;

const bars = mkBars({ o: [1, 2, 3, 4, 5, 4, 3, 2], c: [1, 2, 3, 4, 5, 4, 3, 2] });

describe('compileStrategy', () => {
  test('meta, params schema, run', () => {
    const s = compileStrategy(SMA_CROSS, { ind: indStub });
    expect(s.meta).toEqual({ name: 'SMA crossover', description: 'Long when the fast SMA is above the slow SMA, flat otherwise.' });
    expect(s.params.fast.default).toBe(2);
    const out = s.run({ data: bars });
    // sma2: [NaN,1.5,2.5,3.5,4.5,4.5,3.5,2.5]  sma3: [NaN,NaN,2,3,4,4.333,4,3]
    expect([...out]).toEqual([0, 0, 1, 1, 1, 1, 0, 0]);
    expect(out).toBeInstanceOf(Float64Array);
    // params override; ind passed per run
    expect([...s.run({ data: bars, params: { fast: 3, slow: 3 }, ind: indStub })]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  test('params is optional; plain arrays and booleans are accepted', () => {
    const s = compileStrategy('export function strategy({ data }) { return Array.from(data.c, (x) => x > 3 ? true : null); }');
    expect(s.params).toEqual({});
    const out = s.run({ data: bars });
    expect(out[4]).toBe(1);
    expect(Number.isNaN(out[0])).toBe(true);
  });

  test('export default function works', () => {
    const s = compileStrategy('export default function strategy({ data }) { return new Float64Array(data.c.length); }');
    expect(s.run({ data: bars })).toHaveLength(8);
  });

  test('errors: missing strategy, wrong length, syntax error with line', () => {
    expect(() => compileStrategy('const x = 1;')).toThrow(/strategy/);
    const s = compileStrategy('export function strategy() { return [1, 2]; }');
    expect(() => s.run({ data: bars })).toThrow(/2 values for 8 bars/);
    let err;
    try { compileStrategy('// line 1\nexport function strategy() {\n  return [;\n}'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SyntaxError);
    if (typeof Bun !== 'undefined') expect(errorLine(err)).toBe(3); // JavaScriptCore reports parse positions; V8 does not
  });

  test('runtime error reports the user-code line', () => {
    const code = '// @name boom\nexport function strategy({ data }) {\n  const x = 1;\n  null.foo;\n  return data.c;\n}';
    const s = compileStrategy(code);
    let err;
    try { s.run({ data: bars }); } catch (e) { err = e; }
    expect(err).toBeDefined();
    expect(errorLine(err)).toBe(4);
  });

  test('network names are shadowed inside strategy code', () => {
    const s = compileStrategy('export function strategy({ data }) { fetch("https://example.com"); return data.c; }');
    expect(() => s.run({ data: bars })).toThrow(/not available/);
    const p = compileStrategy('export function strategy({ data }) { postMessage({ id: 1, type: "result" }); return data.c; }');
    expect(() => p.run({ data: bars })).toThrow(/not available/);
  });

  test('installSandbox makes network globals throw', () => {
    const scope = { fetch: () => 'real' };
    installSandbox(scope);
    for (const k of ['fetch', 'XMLHttpRequest', 'importScripts', 'WebSocket']) expect(() => scope[k]()).toThrow(/not available/);
  });

  test('readMeta / resolveParams', () => {
    expect(readMeta('export function strategy(){}').name).toBe('Untitled strategy');
    expect(resolveParams({ a: { default: 5 }, b: { default: 1 } }, { a: '7' })).toEqual({ a: 7, b: 1 });
  });
});

describe('util', () => {
  const a = [1, 3, 2, NaN, 5], b = [2, 2, 2, 2, 2];
  test('gt / lt with arrays and scalars (NaN is false)', () => {
    expect([...util.gt(a, b)]).toEqual([0, 1, 0, 0, 1]);
    expect([...util.lt(a, 2)]).toEqual([1, 0, 0, 0, 0]);
  });
  test('crossOver / crossUnder', () => {
    // a vs 2: 1 -> 3 crosses over at 1, 3 -> 2 (not under: 2 is not < 2), NaN breaks, NaN -> 5 no cross
    expect([...util.crossOver(a, 2)]).toEqual([0, 1, 0, 0, 0]);
    expect([...util.crossUnder([3, 1, 1, 3, 1], 2)]).toEqual([0, 1, 0, 0, 1]);
  });
  test('where / and / or / not', () => {
    expect([...util.where([1, 0, 1], [7, 8, 9], -1)]).toEqual([7, -1, 9]);
    expect([...util.and([1, 1, 0], [1, 0, 0])]).toEqual([1, 0, 0]);
    expect([...util.or([1, 0, 0], [0, 0, 1])]).toEqual([1, 0, 1]);
    expect([...util.not([1, 0])]).toEqual([0, 1]);
  });
  test('hold: stateful position from entries / exits', () => {
    const en = [0, 1, 0, 1, 0, 0, 1];
    const ex = [0, 0, 0, 0, 1, 0, 1];
    expect([...util.hold(en, ex)]).toEqual([0, 1, 1, 1, 0, 0, 0]); // last bar: entry+exit while flat -> nothing
    expect([...util.hold(en, ex, -1)]).toEqual([0, -1, -1, -1, 0, 0, 0]);
  });
  test('shift / fill', () => {
    const s = util.shift([1, 2, 3], 1);
    expect(Number.isNaN(s[0])).toBe(true);
    expect([...s.slice(1)]).toEqual([1, 2]);
    const f = util.fill([NaN, 1, NaN, null, 4, undefined]);
    expect(Number.isNaN(f[0])).toBe(true);
    expect([...f.slice(1)]).toEqual([1, 1, 1, 4, 4]);
  });
});
