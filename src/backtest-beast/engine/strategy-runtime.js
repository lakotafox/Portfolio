// Strategy runtime (CONTRACT.md section 2): compile user / preset strategy code and run it once over a series.
//
// Code format:
//   // @name ...            // @description ...
//   export const params = { key: { default, min, max, step, label } };   (optional)
//   export function strategy({ data, ind, params, util }) { return targets; }
//
// Compilation strips `export` and evaluates the code with `new Function`. That is NOT a security boundary on its own.
// The layers, outermost first:
//   1. the Content-Security-Policy on the worker script (public/_headers: connect-src 'none', worker-src 'none'): the
//      browser itself refuses network and nested workers, whatever the code reaches;
//   2. the worker (no DOM; installSandbox() makes the network / worker globals throw and self.postMessage a silent
//      no-op; replies travel over a private MessagePort that strategy code cannot reach, see worker.js);
//   3. inside the compiled function the same names are shadowed by throwing stubs, `import(` is rewritten to a
//      rejecting stub, and while user code runs those globals are swapped out on globalThis as well (so
//      `globalThis.postMessage` or the Function-constructor global `(() => {}).constructor('return this')()` find
//      the stub, also outside a worker);
//   4. every run gets COPIES of the bars and a FRESH module scope (the code is re-instantiated per run), so a strategy
//      can neither corrupt the prices the engine fills at nor carry state from one run into the next.

// ---------------------------------------------------------------------------------------------------------------
// util helpers. Boolean results are Uint8Array of 0/1 (truthy/falsy like booleans, 8x smaller, fast).
// Numeric results are Float64Array. Any argument may be an array or a plain number (broadcast).

const isArr = (a) => a != null && typeof a === 'object' && typeof a.length === 'number';
const at = (a, i) => (isArr(a) ? a[i] : a);
function lenOf(...args) {
  for (const a of args) if (isArr(a)) return a.length;
  throw new Error('util: at least one argument must be an array');
}

/** a > b per bar (false when either side is NaN). */
export function gt(a, b) {
  const n = lenOf(a, b), out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = at(a, i) > at(b, i) ? 1 : 0;
  return out;
}
/** a < b per bar (false when either side is NaN). */
export function lt(a, b) {
  const n = lenOf(a, b), out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = at(a, i) < at(b, i) ? 1 : 0;
  return out;
}
/** a crosses above b at bar i: a[i] > b[i] and a[i-1] <= b[i-1] (all four values must be numbers). */
export function crossOver(a, b) {
  const n = lenOf(a, b), out = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    const a0 = at(a, i - 1), b0 = at(b, i - 1), a1 = at(a, i), b1 = at(b, i);
    out[i] = a1 > b1 && a0 <= b0 ? 1 : 0;
  }
  return out;
}
/** a crosses below b at bar i: a[i] < b[i] and a[i-1] >= b[i-1]. */
export function crossUnder(a, b) {
  const n = lenOf(a, b), out = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    const a0 = at(a, i - 1), b0 = at(b, i - 1), a1 = at(a, i), b1 = at(b, i);
    out[i] = a1 < b1 && a0 >= b0 ? 1 : 0;
  }
  return out;
}
/** cond ? x : y per bar. */
export function where(cond, x, y) {
  const n = lenOf(cond, x, y), out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = at(cond, i) ? at(x, i) : at(y, i);
  return out;
}
/**
 * Stateful position from entry / exit signals: flat -> `side` on an entry, back to 0 on an exit. While flat, a bar
 * with BOTH an entry and an exit does nothing (conflicting signals). Returns Float64Array of 0 / side.
 */
export function hold(entries, exits, side = 1) {
  const n = lenOf(entries, exits), out = new Float64Array(n);
  let st = 0;
  for (let i = 0; i < n; i++) {
    const en = at(entries, i), ex = at(exits, i);
    if (st !== 0) { if (ex) st = 0; }
    else if (en && !ex) st = side;
    out[i] = st;
  }
  return out;
}
/** Lag by n bars (out[i] = a[i - n]); the first n values are NaN. A negative n reads the future (look-ahead!). */
export function shift(a, n = 1) {
  const len = a.length, out = new Float64Array(len).fill(NaN);
  for (let i = 0; i < len; i++) { const k = i - n; if (k >= 0 && k < len) out[i] = a[k]; }
  return out;
}
/** Forward-fill NaN / null / undefined with the last valid value (leading gaps stay NaN). */
export function fill(a) {
  const n = a.length, out = new Float64Array(n);
  let prev = NaN;
  for (let i = 0; i < n; i++) { const x = a[i]; if (x == null || x !== x) out[i] = prev; else { out[i] = +x; prev = +x; } }
  return out;
}
export function and(a, b) {
  const n = lenOf(a, b), out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = at(a, i) && at(b, i) ? 1 : 0;
  return out;
}
export function or(a, b) {
  const n = lenOf(a, b), out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = at(a, i) || at(b, i) ? 1 : 0;
  return out;
}
export function not(a) {
  const n = a.length, out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = a[i] ? 0 : 1;
  return out;
}

/**
 * Ranks of every symbol at bar i (section 12): values = one series per symbol; returns a Float64Array (one per
 * symbol) with 1 = the HIGHEST value, ties sharing their average rank, NaN for a NaN / missing value.
 * @param {ArrayLike<number>[]} values
 * @param {number} i
 */
export function rank(values, i) {
  const S = values.length, out = new Float64Array(S).fill(NaN);
  const idx = [];
  for (let k = 0; k < S; k++) { const x = values[k] ? values[k][i] : NaN; if (typeof x === 'number' && x === x) idx.push(k); }
  idx.sort((a, b) => values[b][i] - values[a][i] || a - b);
  for (let p = 0; p < idx.length;) {
    let q = p;
    while (q + 1 < idx.length && values[idx[q + 1]][i] === values[idx[p]][i]) q++;
    const r = (p + q) / 2 + 1;
    for (let m = p; m <= q; m++) out[idx[m]] = r;
    p = q + 1;
  }
  return out;
}

/**
 * Indexes of the k symbols with the highest score at bar i, best first (NaN ignored, ties to the lower index).
 * @param {ArrayLike<number>[]} scores
 * @param {number} k
 * @param {number} i
 * @returns {number[]}
 */
export function topK(scores, k, i) {
  const idx = [];
  for (let m = 0; m < scores.length; m++) { const x = scores[m] ? scores[m][i] : NaN; if (typeof x === 'number' && x === x) idx.push(m); }
  idx.sort((a, b) => scores[b][i] - scores[a][i] || a - b);
  return idx.slice(0, Math.max(0, Math.floor(k)));
}

export const util = Object.freeze({ gt, lt, crossOver, crossUnder, where, hold, shift, fill, and, or, not, rank, topK });

// ---------------------------------------------------------------------------------------------------------------
// Sandbox

const BLOCKED = ['fetch', 'XMLHttpRequest', 'importScripts', 'WebSocket', 'Worker', 'SharedWorker', 'EventSource', 'WebTransport', 'BroadcastChannel'];

const blockedFn = (name) => function () { throw new Error(`${name} is not available inside a strategy (no network access)`); };
/** Silent stand-in for the worker's own postMessage: dropping (not throwing) keeps a strategy that calls it running. */
const droppedPostMessage = function postMessage() {};

/** Define `name` on `obj` as a fixed value (non-writable, non-configurable when possible). */
function pin(obj, name, value) {
  try { Object.defineProperty(obj, name, { value, writable: false, configurable: false }); return; } catch { /* fall through */ }
  try { obj[name] = value; } catch { /* non-writable in this host: nothing else we can do */ }
}

/**
 * Replace the network / worker globals of a scope with functions that throw. With `{ worker: true }` (worker.js) it
 * also makes the scope's own postMessage a silent no-op and onmessage a dead property, on the scope AND on every
 * prototype that defines them (so Object.getPrototypeOf(self).postMessage.call(self, ...) is dead too). Call once at
 * worker start, before any user code can run.
 * @param {object} [scope]
 * @param {{worker?:boolean}} [opts]
 */
export function installSandbox(scope = globalThis, { worker = false } = {}) {
  for (const name of BLOCKED) pin(scope, name, blockedFn(name));
  if (!worker) return;
  const deadHandler = { get() { return null; }, set() {}, configurable: false };
  for (let o = Object.getPrototypeOf(scope); o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of [...BLOCKED, 'postMessage', 'onmessage', 'onmessageerror']) {
      const d = Object.getOwnPropertyDescriptor(o, name);
      if (!d || !d.configurable) continue;
      try {
        if (name === 'postMessage') Object.defineProperty(o, name, { value: droppedPostMessage, writable: false, configurable: false });
        else if (name.startsWith('on')) Object.defineProperty(o, name, deadHandler);
        else Object.defineProperty(o, name, { value: blockedFn(name), writable: false, configurable: false });
      } catch { /* host refused: the own-property overrides below still shadow it */ }
    }
  }
  pin(scope, 'postMessage', droppedPostMessage);
  for (const name of ['onmessage', 'onmessageerror']) {
    try { Object.defineProperty(scope, name, deadHandler); } catch { try { scope[name] = null; } catch { /* ignore */ } }
  }
}

const IMPORT_STUB = '__bbBlockedImport__';
const SHADOWED = [...BLOCKED, 'postMessage'];
const shadowStubs = SHADOWED.map((name) => function () { throw new Error(`${name} is not available inside a strategy`); });
const importStub = () => Promise.reject(new Error('import() is not available inside a strategy'));

/**
 * Run `fn` with the shadowed globals swapped for the stubs on globalThis itself, restoring them afterwards. Covers
 * `globalThis.fetch(...)`, `self.postMessage(...)` and the Function-constructor global outside a sandboxed worker;
 * inside the worker those globals are already pinned (non-configurable) and are left alone.
 */
function withGuardedGlobals(fn) {
  const g = globalThis;
  const restore = [];
  for (let i = 0; i < SHADOWED.length; i++) {
    const name = SHADOWED[i];
    if (!(name in g)) continue;
    const own = Object.getOwnPropertyDescriptor(g, name);
    const stub = shadowStubs[i];
    try {
      if (!own) { Object.defineProperty(g, name, { value: stub, writable: true, configurable: true }); restore.push(() => { delete g[name]; }); }
      else if (own.configurable) { Object.defineProperty(g, name, { value: stub, writable: true, configurable: true }); restore.push(() => Object.defineProperty(g, name, own)); }
      else if (own.writable) { g[name] = stub; restore.push(() => { g[name] = own.value; }); }
    } catch { /* leave it: the shadow parameter still covers the bare name */ }
  }
  try { return fn(); }
  finally { for (let i = restore.length - 1; i >= 0; i--) { try { restore[i](); } catch { /* ignore */ } } }
}

// ---------------------------------------------------------------------------------------------------------------
// Compilation

/** Read `// @name` and `// @description` header comments. */
export function readMeta(code) {
  const pick = (tag) => {
    const m = new RegExp(`^\\s*//\\s*@${tag}[ \\t]+(.+?)\\s*$`, 'm').exec(code);
    return m ? m[1] : '';
  };
  return { name: pick('name') || 'Untitled strategy', description: pick('description') };
}

/** Strip `export` / `export default` in front of declarations (keeps line numbers unchanged). */
function stripExports(code) {
  return code.replace(/^([ \t]*)export[ \t]+(default[ \t]+)?(?=(async[ \t]+)?(function|const|let|var|class)\b)/gm, '$1');
}

/** Rewrite dynamic `import(` (a module load = network access in a browser) to a rejecting stub. Keeps line numbers. */
function blockImports(code) {
  return code.replace(/(?<![\w$.])import(\s*)\(/g, `${IMPORT_STUB}$1(`);
}

const FIELDS = ['t', 'o', 'h', 'l', 'c', 'v'];
/** Copy of a Bars object for user code: fresh typed arrays, so in-place writes (data.o.set, data.c.sort()) stay local. */
export function copyBars(bars) {
  const out = { ...bars };
  for (const f of FIELDS) {
    const a = bars[f];
    if (a && typeof a.slice === 'function') out[f] = a.slice();
  }
  if (Array.isArray(bars.warnings)) out.warnings = bars.warnings.slice();
  if (bars.funding && typeof bars.funding === 'object') {
    out.funding = { ...bars.funding };
    for (const f of ['t', 'rate']) if (bars.funding[f] && typeof bars.funding[f].slice === 'function') out.funding[f] = bars.funding[f].slice();
  }
  if (bars.contract && typeof bars.contract === 'object') out.contract = { ...bars.contract };
  if (Array.isArray(bars.rolls)) out.rolls = bars.rolls.map((r) => ({ ...r }));
  return out;
}

/** Copy of a Panel for user code: every per-symbol array, the timeline, masks and meta are fresh copies. */
export function copyPanel(panel) {
  const out = { ...panel };
  if (panel.t && typeof panel.t.slice === 'function') out.t = panel.t.slice();
  for (const f of [...FIELDS.slice(1), 'alive', 'member']) {
    const a = panel[f];
    if (Array.isArray(a)) out[f] = a.map((x) => (x && typeof x.slice === 'function' ? x.slice() : x));
  }
  if (Array.isArray(panel.symbols)) out.symbols = panel.symbols.slice();
  if (Array.isArray(panel.meta)) out.meta = panel.meta.map((m) => (m && typeof m === 'object' ? { ...m } : m));
  if (Array.isArray(panel.warnings)) out.warnings = panel.warnings.slice();
  return out;
}

const REBALANCE = ['bar', 'weekly', 'monthly'];

// Strategy code is compiled with a `//# sourceURL=` directive so that stack frames of user code are named
// "bb-strategy.js:LINE:COL" in V8, JavaScriptCore and SpiderMonkey alike. LINE counts from the start of the
// generated function source, whose header ("function anonymous(...) {") takes a different number of lines per
// engine: that offset is measured once with a probe.
const SOURCE_URL = 'bb-strategy.js';
const SOURCE_TAG = `\n//# sourceURL=${SOURCE_URL}`;
const FRAME_RE = new RegExp(`${SOURCE_URL.replace('.', '\\.')}:(\\d+):\\d+`);

let lineOffset = null;
function measureLineOffset() {
  if (lineOffset != null) return lineOffset;
  try {
    new Function('throw new Error("probe")' + SOURCE_TAG)(); // the throw is on body line 1
  } catch (err) {
    const ln = rawLine(err);
    lineOffset = ln != null ? ln - 1 : 0;
  }
  return lineOffset;
}

/** Line (in generated-function coordinates) of the first user-code frame, or of a syntax error. */
function rawLine(err) {
  const stack = String((err && err.stack) || '');
  const m = FRAME_RE.exec(stack);
  if (m) return +m[1];
  // JavaScriptCore puts the parse position of a SyntaxError in a "<parse> (:LINE)" frame (its `err.line` is the
  // CALLER's line, not ours). V8 gives no position for a new Function syntax error.
  const p = err instanceof SyntaxError ? /<parse> \(:(\d+)\)/.exec(stack) : null;
  return p ? +p[1] : null;
}

/**
 * Best-effort 1-based line in the user's code of an error thrown while compiling or running a strategy
 * (null when it cannot be known: a V8 syntax error, or an error inside a helper reached through a strict-mode tail
 * call in JavaScriptCore, which drops the strategy's frame).
 * @param {unknown} err
 */
export function errorLine(err) {
  if (err && typeof err.strategyLine === 'number') return err.strategyLine;
  return null;
}

/** Body line -> user line: the generated body starts with one extra line ("use strict"). */
function userLine(err) {
  const ln = rawLine(err);
  if (ln == null) return null;
  const line = ln - measureLineOffset() - 1;
  return line >= 1 ? line : null;
}

/**
 * Resolve parameter values: schema defaults, overridden by `values`, coerced to numbers (booleans/strings kept when
 * the schema default is not a number).
 */
export function resolveParams(schema = {}, values = {}) {
  const out = {};
  for (const key of Object.keys(schema)) {
    const def = schema[key] && typeof schema[key] === 'object' ? schema[key].default : schema[key];
    const v = values && values[key] !== undefined ? values[key] : def;
    out[key] = typeof def === 'number' && v !== null && v !== '' ? Number(v) : v;
  }
  if (values) for (const key of Object.keys(values)) if (!(key in out)) out[key] = values[key];
  return out;
}

/**
 * Compile strategy code.
 *
 * Every run() re-instantiates the code (a fresh module scope: top-level `let cache` starts over) and hands the
 * strategy a copy of the bars. A strategy is a function of (data, params) only: nothing carries over between runs,
 * which keeps the look-ahead check, the optimizer and walk-forward honest.
 * @param {string} code
 * @param {{ind?:object}} [options]  ind = indicator library passed to every run unless run() is given its own
 * A portfolio strategy (`export const kind = 'portfolio'`, section 12) is run with a Panel (`run({ panel })`, or the
 * panel passed as `data`) and returns its weights: one Float64Array per symbol (NaN = keep). A single-asset strategy
 * returns a Float64Array of targets, or `{ target, limit, stop, tif }` (section 13) with Float64Array target / limit /
 * stop (NaN = market) and tif a number or a Float64Array.
 * @returns {{ meta:{name:string, description:string}, params:object, kind:'single'|'portfolio',
 *             rebalance:'bar'|'weekly'|'monthly'|number, band:number,
 *             run:(args:{data?:object, panel?:object, params?:object, ind?:object}) => Float64Array|Float64Array[]|object }}
 */
export function compileStrategy(code, options = {}) {
  if (typeof code !== 'string' || !code.trim()) throw new Error('Strategy code is empty');
  const meta = readMeta(code);
  const body = `"use strict";\n${blockImports(stripExports(code))}\n;return { strategy: typeof strategy === 'function' ? strategy : undefined, params: typeof params === 'undefined' ? undefined : params, kind: typeof kind === 'undefined' ? undefined : kind, rebalance: typeof rebalance === 'undefined' ? undefined : rebalance, band: typeof band === 'undefined' ? undefined : band };${SOURCE_TAG}`;
  let factory;
  try {
    factory = new Function(...SHADOWED, IMPORT_STUB, body);
  } catch (err) {
    const e = new SyntaxError(`Syntax error: ${err.message}`);
    const ln = userLine(err);
    if (ln != null) e.strategyLine = ln;
    throw e;
  }
  /** A fresh instance of the module (top-level code runs again). */
  const instantiate = () => {
    let mod;
    try { mod = withGuardedGlobals(() => factory(...shadowStubs, importStub)); }
    catch (err) { throw annotate(err); }
    if (!mod || !mod.strategy) throw new Error('The code must define `export function strategy({ data, ind, params, util })`');
    return mod;
  };
  const first = instantiate();
  const schema = first.params && typeof first.params === 'object' ? first.params : {};
  const defaultInd = options.ind || {};
  const { kind, rebalance, band } = readExports(first);

  return {
    meta,
    params: schema,
    kind, rebalance, band,
    run({ data, panel, params, ind } = {}) {
      const resolved = resolveParams(schema, params);
      if (kind === 'portfolio') {
        const p = panel || data;
        if (!p || !Array.isArray(p.symbols) || !Array.isArray(p.c) || !p.t) throw new Error('A portfolio strategy needs a panel: run({ panel })');
        const mod = instantiate();
        const copy = copyPanel(p);
        let out;
        try { out = withGuardedGlobals(() => mod.strategy({ panel: copy, data: copy, ind: ind || defaultInd, params: resolved, util })); }
        catch (err) { throw annotate(err); }
        return toWeights(out, p.symbols.length, p.t.length);
      }
      if (!data || !data.c) throw new Error('run() needs { data: Bars }');
      const mod = instantiate();
      const copy = copyBars(data);
      let out;
      try { out = withGuardedGlobals(() => mod.strategy({ data: copy, ind: ind || defaultInd, params: resolved, util })); }
      catch (err) { throw annotate(err); }
      return toSignal(out, data.c.length);
    },
  };
}

/** kind / rebalance / band exports, validated. */
function readExports(mod) {
  const kind = mod.kind == null ? 'single' : mod.kind;
  if (kind !== 'single' && kind !== 'portfolio') throw new Error(`Unknown strategy kind "${kind}" (use 'portfolio' or leave it out)`);
  let rebalance = mod.rebalance == null ? 'bar' : mod.rebalance;
  if (!(REBALANCE.includes(rebalance) || (typeof rebalance === 'number' && rebalance >= 1 && Number.isFinite(rebalance)))) {
    throw new Error(`Unknown rebalance "${rebalance}" (use 'bar', 'weekly', 'monthly' or a number of bars)`);
  }
  if (typeof rebalance === 'number') rebalance = Math.floor(rebalance);
  const band = mod.band == null ? 0 : +mod.band;
  if (!(band >= 0)) throw new Error(`band must be a number >= 0, got ${mod.band}`);
  return { kind, rebalance, band };
}

/** Attach the user-code line (if any frame points into the strategy) to an error. */
function annotate(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  if (typeof e.strategyLine !== 'number') {
    const ln = userLine(e);
    if (ln != null) e.strategyLine = ln;
  }
  return e;
}

/** Order prices (limit / stop) as a Float64Array, null/undefined/junk -> NaN (market). */
function toPrices(a, n, name) {
  if (a == null) return undefined;
  if (!isArr(a)) throw new Error(`strategy(): ${name} must be an array with one price per bar`);
  if (a.length !== n) throw new Error(`strategy() returned ${a.length} ${name} prices for ${n} bars`);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) { const x = a[i]; out[i] = x == null || typeof x === 'boolean' ? NaN : +x; }
  return out;
}

/**
 * A single-asset strategy's return value: a target array -> Float64Array; `{ target, limit?, stop?, tif? }`
 * (section 13) -> the same object shape with Float64Arrays (tif: number or Float64Array, default 1).
 */
export function toSignal(out, n) {
  if (out != null && typeof out === 'object' && !isArr(out) && 'target' in out) {
    const res = { target: toTargets(out.target, n) };
    const limit = toPrices(out.limit, n, 'limit'), stop = toPrices(out.stop, n, 'stop');
    if (limit) res.limit = limit;
    if (stop) res.stop = stop;
    if (out.tif != null) {
      if (isArr(out.tif)) {
        if (out.tif.length !== n) throw new Error(`strategy() returned ${out.tif.length} tif values for ${n} bars`);
        res.tif = Float64Array.from(out.tif, (x) => +x);
      } else res.tif = +out.tif;
    }
    return res;
  }
  return toTargets(out, n);
}

/** A portfolio strategy's weights: one Float64Array per symbol, each with one value per bar (NaN = keep). */
export function toWeights(out, nSym, n) {
  if (!isArr(out)) throw new Error('A portfolio strategy must return an array with one weight series per symbol');
  if (out.length !== nSym) throw new Error(`strategy() returned ${out.length} weight series for ${nSym} symbols`);
  const res = new Array(nSym);
  for (let k = 0; k < nSym; k++) {
    const w = out[k];
    if (!isArr(w)) throw new Error(`strategy(): weights for symbol #${k} must be an array with one value per bar`);
    if (w.length !== n) throw new Error(`strategy() returned ${w.length} weights for symbol #${k} (${n} bars)`);
    res[k] = toTargets(w, n);
    if (res[k] === w) res[k] = w.slice();                  // never hand back the strategy's own buffer twice
  }
  return res;
}

/** Validate and convert a strategy's return value to a Float64Array (NaN = keep previous target). */
export function toTargets(out, n) {
  if (!isArr(out)) throw new Error('strategy() must return an array with one target per bar');
  if (out.length !== n) throw new Error(`strategy() returned ${out.length} values for ${n} bars`);
  if (out instanceof Float64Array) return out;
  const res = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = out[i];
    res[i] = x === true ? 1 : x === false ? 0 : x == null ? NaN : +x;
  }
  return res;
}
