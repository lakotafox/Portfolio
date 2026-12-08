// Website transport to the Backtest Beast engine on BB (CONTRACT.md section 16).
//
//   const bb = await connectBB('1234');           // /api/bb/where -> POST <url>/auth -> WS <url>/ws?token=
//   const bars = await bb.loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d' }, (f, text) => ...);
//   const res = await bb.runInWorker('run', { bars, code, params, config }, (done, total) => ...);
//   bb.cancel();                                  // stop everything in flight
//   const s = await bb.status();                  // { online, version, threads, ramGB, freeRamGB, jobs, cacheSize }
//   const again = await reconnectBB();            // after a reload: reuses the token kept in sessionStorage (or null)
//
// The promise API matches engine/client.js (runInWorker(type, payload, onProgress) with .cancel(), cancel(reason)),
// so App.jsx can swap one for the other. Errors are BBError with a `code`:
//   'offline'   BB has not announced itself / is not reachable          'wrong-pin'  attemptsLeft = tries left (or null)
//   'locked'    too many wrong PINs, retryAfterMs = wait (or null)     'bad-pin'    not 4 digits
//   'expired'   the token is no longer valid (BB restarted or 12 h)    'closed'     the connection dropped mid-job
//   'remote'    the job failed on BB (message from the engine, `line` when the strategy code is at fault)
//
// Wire format. Requests: { id, type, token, ...payload }, payload as in section 7, plus
//   loadBars: { query }   loadPanel: { universe, summary? }   searchSymbols: { q }   trades: { key, offset, limit }
//   cancel: { id: <job id> }; compute requests may carry panelRef: { key, universe } (a panel kept on BB) instead of panel.
// Replies: { id, type: 'progress', done, total, text? } | { id, type: 'result', result } | { id, type: 'error', message, line? }.
// The socket opens with ?wire=2: BB sends every RESULT as binary frames (remote/wire.js: raw typed-array bytes in 1 MiB
// frames, reassembled here, no giant strings), progress and errors as JSON text. Requests whose typed arrays exceed
// 64 KiB go as binary frames too; smaller ones as JSON text with typed arrays as { $f64: base64 } (Float64Array),
// { $u8: base64 } (Uint8Array), { $i32: base64 } (Int32Array), little-endian; non-finite plain numbers as
// { $num: 'NaN'|'Infinity'|'-Infinity' } (same as bb-engine/codec.js; decodeTyped also accepts other spellings, see below).
// A reply that cannot be read (bad frame, over the size guard) fails its request with a BBError instead of hanging.

import { createReassembler, frameMessage, typedBytes, unpackMessage, MAX_MESSAGE_BYTES } from './wire.js';

export const SESSION_KEY = 'bb:engine:session';
export const WHERE_PATH = '/api/bb/where';
const CONNECT_TIMEOUT_MS = 12000;
/** Wire version asked for in the WS URL: 2 = binary results (remote/wire.js). */
export const WIRE_VERSION = 2;
/** Requests whose typed arrays exceed this many bytes go as binary frames instead of base64 JSON. */
export const BINARY_REQUEST_BYTES = 64 * 1024;

export class BBError extends Error {
  /** @param {string} code @param {string} message @param {object} [extra] */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'BBError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---- typed array codec ----------------------------------------------------------------------------------------------
const TYPED = [
  ['$f64', Float64Array], ['$f32', Float32Array], ['$u8', Uint8Array], ['$i32', Int32Array], ['$u32', Uint32Array],
];

function toBase64(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function fromBase64(b64) {
  const s = atob(b64);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}
function bytesOf(ta) {
  return new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength);
}
function typedFrom(Ctor, b64) {
  const u8 = fromBase64(b64);
  // copy into an aligned buffer (the decoded bytes start at offset 0, so a direct view is aligned)
  return new Ctor(u8.buffer, 0, u8.byteLength / Ctor.BYTES_PER_ELEMENT);
}

/** Replace typed arrays with { $f64: base64 } style objects (deep). Plain arrays, numbers, strings pass through. */
export function encodeTyped(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : { $num: x !== x ? 'NaN' : x > 0 ? 'Infinity' : '-Infinity' };
  if (x == null || typeof x !== 'object') return x;
  if (ArrayBuffer.isView(x)) {
    for (const [tag, Ctor] of TYPED) if (x instanceof Ctor) return { [tag]: toBase64(bytesOf(x)) };
    return Array.from(x);
  }
  if (Array.isArray(x)) return x.map(encodeTyped);
  if (typeof File !== 'undefined' && x instanceof File) return undefined; // files never leave the browser
  const out = {};
  for (const k of Object.keys(x)) {
    const v = encodeTyped(x[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Inverse of encodeTyped (deep). Also accepts { __f64 }, { f64 }, { type:'Float64Array', data|b64 } spellings. */
export function decodeTyped(x) {
  if (x == null || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(decodeTyped);
  const keys = Object.keys(x);
  if (keys.length === 1 && typeof x.$num === 'string') return x.$num === 'Infinity' ? Infinity : x.$num === '-Infinity' ? -Infinity : NaN;
  if (keys.length === 2 && typeof x.$ta === 'string' && typeof x.b64 === 'string' && /^(Float64|Float32|Uint8|Int32|Uint32)Array$/.test(x.$ta)) {
    return typedFrom(globalThis[x.$ta], x.b64);
  }
  if (keys.length === 1) {
    for (const [tag, Ctor] of TYPED) {
      const b = x[tag] ?? x[`__${tag.slice(1)}`];
      if (typeof b === 'string') return typedFrom(Ctor, b);
    }
  }
  if (typeof x.type === 'string' && /^(Float64|Float32|Uint8|Int32|Uint32)Array$/.test(x.type) && typeof (x.b64 ?? x.data) === 'string' && keys.length <= 3) {
    const Ctor = globalThis[x.type];
    return typedFrom(Ctor, x.b64 ?? x.data);
  }
  const out = {};
  for (const k of keys) out[k] = decodeTyped(x[k]);
  return out;
}

// ---- session storage ---------------------------------------------------------------------------------------------------
const storageOf = (deps) => {
  if (deps && 'storage' in deps) return deps.storage;
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { return null; }
};

/** Parse an expiry given as ms, seconds, or an ISO string. */
export function parseExpiry(e, now = Date.now()) {
  if (e == null) return now + 12 * 3600_000;
  if (typeof e === 'number') return e < 1e11 ? e * 1000 : e;
  const t = Date.parse(e);
  return Number.isFinite(t) ? t : now + 12 * 3600_000;
}

/** The saved { url, token, expires } or null (expired sessions are dropped). */
export function savedSession(deps = {}) {
  const st = storageOf(deps);
  if (!st) return null;
  try {
    const s = JSON.parse(st.getItem(SESSION_KEY) || 'null');
    const now = (deps.now || Date.now)();
    if (!s || typeof s.token !== 'string' || typeof s.url !== 'string') return null;
    if (!(s.expires > now + 30_000)) { st.removeItem(SESSION_KEY); return null; }
    return s;
  } catch { return null; }
}
function saveSession(deps, s) {
  const st = storageOf(deps);
  try { st?.setItem(SESSION_KEY, JSON.stringify(s)); } catch { /* private mode: log in again after a reload */ }
}
/** Forget the saved token (log out). */
export function clearSession(deps = {}) {
  const st = storageOf(deps);
  try { st?.removeItem(SESSION_KEY); } catch { /* nothing stored */ }
}

// ---- where / auth ------------------------------------------------------------------------------------------------------
const fetchOf = (deps) => deps.fetch || globalThis.fetch.bind(globalThis);
const trimSlash = (u) => String(u || '').replace(/\/+$/, '');

async function readJson(res) {
  try { return await res.json(); } catch { return {}; }
}

/**
 * Where is BB? GET /api/bb/where -> { url, threads, ramGB, version, at, online }. Never throws for "offline":
 * returns the record with online false (or { online:false } when the site function is missing).
 * @param {{ fetch?:Function, base?:string }} [deps]
 */
export async function whereBB(deps = {}) {
  let res;
  try {
    res = await fetchOf(deps)(`${deps.base || ''}${WHERE_PATH}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
  } catch {
    return { online: false, reason: 'The website could not be reached.' };
  }
  if (!res.ok) return { online: false, reason: res.status === 404 ? 'Backtest Beast has never checked in.' : `where: HTTP ${res.status}` };
  const w = await readJson(res);
  return { ...w, online: !!w.online && typeof w.url === 'string' && /^https:\/\//.test(w.url) };
}

const pickNum = (...xs) => { for (const x of xs) { const n = Number(x); if (x != null && x !== '' && Number.isFinite(n)) return n; } return null; };

/** Turn an auth failure response into a BBError. */
export async function authError(res) {
  const body = await readJson(res);
  const msg = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : '';
  const retrySec = pickNum(body.retryAfter, body.retryAfterSec, body.waitSec, body.retry_after, res.headers?.get?.('retry-after'));
  const retryMs = pickNum(body.retryAfterMs) ?? (retrySec != null ? retrySec * 1000 : null);
  const untilMs = pickNum(body.lockedUntil, body.until);
  const left = pickNum(body.attemptsLeft, body.remaining, body.attempts_left, body.left);
  const locked = res.status === 429 || res.status === 423 || body.locked === true || left === 0;
  if (locked) {
    const wait = retryMs ?? (untilMs ? Math.max(0, untilMs - Date.now()) : null);
    const mins = wait != null ? Math.max(1, Math.ceil(wait / 60000)) : null;
    return new BBError('locked', `Too many wrong PINs. ${mins ? `Try again in ${mins} min.` : 'Try again later.'}`, { retryAfterMs: wait, attemptsLeft: 0 });
  }
  if (res.status === 401 || res.status === 403) {
    return new BBError('wrong-pin', left != null ? `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Wrong PIN.', { attemptsLeft: left });
  }
  if (res.status === 400) return new BBError('bad-pin', msg || 'The PIN is 4 digits.');
  return new BBError('offline', `Backtest Beast answered HTTP ${res.status}${msg ? `: ${msg}` : ''}.`);
}

/**
 * Log in with the 4-digit PIN and open the connection.
 * @param {string} pin
 * @param {{ fetch?:Function, WebSocket?:Function, storage?:Storage|null, now?:()=>number, base?:string, where?:object }} [deps]
 * @returns {Promise<BBClient>}
 */
export async function connectBB(pin, deps = {}) {
  const p = String(pin ?? '').replace(/\D/g, '');
  if (p.length !== 4) throw new BBError('bad-pin', 'The PIN is 4 digits.');
  const where = deps.where || await whereBB(deps);
  if (!where.online) throw new BBError('offline', `Backtest Beast is offline. ${where.reason || lastSeen(where, deps)}`.trim(), { where });
  const url = trimSlash(where.url);
  let res;
  try {
    res = await fetchOf(deps)(`${url}/auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: p }) });
  } catch {
    throw new BBError('offline', 'Backtest Beast did not answer. The PC may be asleep or its tunnel restarting; try again in a minute.', { where });
  }
  if (!res.ok) throw await authError(res);
  const body = await readJson(res);
  if (typeof body.token !== 'string' || !body.token) throw new BBError('offline', 'Backtest Beast sent no token.');
  const now = (deps.now || Date.now)();
  const session = { url, token: body.token, expires: parseExpiry(body.expires, now) };
  const client = createBBClient(session, { ...deps, where });
  await client.ready;
  saveSession(deps, session);
  return client;
}

/**
 * Reconnect with the token saved in sessionStorage (after a page reload). Returns null when there is no usable
 * session (none saved, expired, BB moved to a new tunnel URL or restarted); the saved token is then forgotten.
 */
export async function reconnectBB(deps = {}) {
  const s = savedSession(deps);
  if (!s) return null;
  const where = deps.where || await whereBB(deps);
  if (!where.online || trimSlash(where.url) !== s.url) {
    // A new tunnel URL means BB restarted, and tokens live only in its memory.
    if (where.online) clearSession(deps);
    return null;
  }
  const client = createBBClient(s, { ...deps, where });
  try {
    await client.ready;
    return client;
  } catch {
    clearSession(deps);
    return null;
  }
}

function lastSeen(where, deps) {
  if (!where || !Number.isFinite(Date.parse(where.at ?? '')) && !Number.isFinite(where.at)) return '';
  const at = typeof where.at === 'number' ? where.at : Date.parse(where.at);
  const mins = Math.round(((deps.now || Date.now)() - at) / 60000);
  return mins > 0 ? `Last seen ${mins < 120 ? `${mins} min` : `${Math.round(mins / 60)} h`} ago.` : '';
}

// ---- the client --------------------------------------------------------------------------------------------------------
/**
 * @typedef {{ runInWorker:(type:string, payload?:object, onProgress?:(done:number,total:number)=>void)=>Promise<any>&{cancel:()=>void},
 *   cancel:(reason?:string)=>void, loadBars:(q:object, onProgress?:(fraction:number,text?:string)=>void)=>Promise<object>,
 *   loadPanel:(universe:object, onProgress?:(fraction:number,text?:string)=>void, opts?:{summary?:boolean})=>Promise<object>,
 *   trades:(key:string, offset?:number, limit?:number)=>Promise<{key:string,total:number,offset:number,trades:object[]}>,
 *   searchSymbols:(q:string)=>Promise<object[]>, status:()=>Promise<object>, close:()=>void, logout:()=>void,
 *   onChange:(fn:(state:{connected:boolean, error?:BBError})=>void)=>()=>void, ready:Promise<void>,
 *   readonly connected:boolean, url:string, where:object, expires:number, jobs:number }} BBClient
 */

/**
 * Open the WebSocket for a session. `ready` resolves when it is open (rejects with BBError 'expired' / 'offline').
 * @param {{ url:string, token:string, expires:number }} session
 * @param {{ WebSocket?:Function, fetch?:Function, storage?:Storage|null, where?:object, connectTimeoutMs?:number, maxMessageBytes?:number }} [deps]
 * @returns {BBClient}
 */
export function createBBClient(session, deps = {}) {
  const WS = deps.WebSocket || globalThis.WebSocket;
  const url = trimSlash(session.url);
  const token = session.token;
  const wsUrl = `${url.replace(/^http/i, 'ws')}/ws?token=${encodeURIComponent(token)}&wire=${WIRE_VERSION}`;
  const maxBytes = deps.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const asm = createReassembler({ maxBytes });
  let sendSeq = 0;
  const listeners = new Set();
  const pending = new Map(); // id -> { resolve, reject, onProgress, type, kind }
  let nextId = 1;
  let connected = false;
  let closedByUs = false;
  let sentBars = null;  // Bars object the BB session already holds (bars: null reuses it, section 10)
  let sentPanel = null; // same for a Panel (panel: null reuses it, engine/handlers.js)

  const emit = (state) => { for (const fn of listeners) { try { fn(state); } catch { /* a listener failing is not ours */ } } };
  const rejectAll = (err) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  const ws = new WS(wsUrl);
  try { ws.binaryType = 'arraybuffer'; } catch { /* a socket without binaryType hands us bytes anyway */ }
  let readyResolve, readyReject;
  const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
  ready.catch(() => {}); // callers that never await it should not see an unhandled rejection
  const timer = setTimeout(() => {
    readyReject(new BBError('offline', 'Backtest Beast did not open the connection in time.'));
    try { ws.close(); } catch { /* already closed */ }
  }, deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);

  ws.onopen = () => {
    clearTimeout(timer);
    connected = true;
    readyResolve();
    emit({ connected: true });
  };
  ws.onerror = () => { /* onclose follows with the details */ };
  ws.onclose = (ev) => {
    clearTimeout(timer);
    const wasConnected = connected;
    connected = false;
    sentBars = null;
    sentPanel = null;
    asm.clear();
    const authFail = ev && (ev.code === 4001 || ev.code === 4401 || ev.code === 1008 || ev.code === 4003);
    const err = authFail
      ? new BBError('expired', 'Your Backtest Beast session ended (BB restarted or the 12 h login expired). Enter the PIN again.')
      : closedByUs
        ? Object.assign(new BBError('closed', 'Disconnected from Backtest Beast.'), { cancelled: true })
        : new BBError('closed', 'Lost the connection to Backtest Beast. The job may still be running there; connect again to continue.');
    if (authFail) clearSession(deps);
    if (!wasConnected) readyReject(authFail ? err : new BBError('offline', 'Could not connect to Backtest Beast.'));
    rejectAll(err);
    emit({ connected: false, error: closedByUs ? undefined : err });
  };
  /** A reply that could not be read fails its request (when the frame named one) instead of leaving it waiting. */
  const failRead = (id, e) => {
    const p = id != null ? pending.get(id) : null;
    if (id != null) asm.dropId(id);
    if (!p) return;
    pending.delete(id);
    p.reject(new BBError('remote', `Could not read the reply from Backtest Beast: ${e && e.message ? e.message : e}`, { readFailed: true }));
  };
  const onBinary = (u8) => {
    let r;
    try { r = asm.push(u8); } catch (e) { failRead(e.id, e); return; }
    if (!r) return;
    if (!r.done) {
      // big data replies: show the download (compute jobs keep their own progress)
      const p = r.id != null ? pending.get(r.id) : null;
      if (p && p.kind === 'data' && p.onProgress && r.total > 4 * 1048576) {
        p.onProgress(r.received / r.total, `Receiving ${(r.received / 1048576).toFixed(0)} of ${(r.total / 1048576).toFixed(0)} MB from BB`);
      }
      return;
    }
    let msg;
    try { msg = unpackMessage(r.bytes); } catch (e) { failRead(r.id, e); return; }
    dispatch(msg, false);
  };
  ws.onmessage = (ev) => {
    const d = ev.data;
    if (typeof d === 'string') {
      let msg;
      try { msg = JSON.parse(d); } catch { return; }
      dispatch(msg, true);
      return;
    }
    if (d instanceof ArrayBuffer) onBinary(new Uint8Array(d));
    else if (ArrayBuffer.isView(d)) onBinary(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
    else if (d && typeof d.arrayBuffer === 'function') d.arrayBuffer().then((b) => onBinary(new Uint8Array(b)), () => {});
  };
  function dispatch(msg, fromText) {
    if (!msg || msg.id == null) {
      if (msg && msg.type === 'auth-error') { try { ws.close(4001, 'auth'); } catch { /* closed */ } }
      return;
    }
    const p = pending.get(msg.id);
    if (!p) { if (msg.type !== 'progress') asm.dropId(msg.id); return; }
    if (msg.type === 'progress') {
      if (p.onProgress) {
        if (p.kind === 'data') {
          const f = Number.isFinite(msg.fraction) ? msg.fraction : msg.total > 0 ? msg.done / msg.total : NaN;
          p.onProgress(f, msg.text);
        } else p.onProgress(msg.done, msg.total);
      }
      return;
    }
    pending.delete(msg.id);
    if (msg.type === 'result') p.resolve(fromText ? decodeTyped(msg.result) : msg.result);
    else {
      asm.dropId(msg.id); // a reply that failed halfway: forget its frames
      const err = new BBError('remote', msg.message || 'Backtest Beast error');
      if (msg.line != null) err.line = msg.line;
      if (msg.cancelled) err.cancelled = true;
      if (msg.sendFailed) err.sendFailed = true;
      p.reject(err);
    }
  }

  function send(obj) {
    if (typedBytes(obj) >= BINARY_REQUEST_BYTES) {
      sendSeq = (sendSeq + 1) >>> 0;
      const { frames } = frameMessage({ ...obj, token }, { seq: sendSeq, id: typeof obj.id === 'number' ? obj.id : NaN, maxBytes });
      for (const f of frames) ws.send(f);
      return;
    }
    ws.send(JSON.stringify({ ...encodeTyped(obj), token }));
  }

  function request(type, payload, onProgress, kind) {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      if (!connected) {
        reject(new BBError('closed', 'Not connected to Backtest Beast.'));
        return;
      }
      pending.set(id, { resolve, reject, onProgress, type, kind });
      try { send({ ...payload, id, type }); } catch (e) {
        pending.delete(id);
        sentBars = null; sentPanel = null; // BB may not hold what we think it holds now
        reject(new BBError(e && e.tooLarge ? 'remote' : 'closed', `Could not send to Backtest Beast: ${e.message || e}`, e && e.tooLarge ? { tooLarge: true } : {}));
      }
    });
    promise.cancel = () => cancelOne(id);
    return promise;
  }

  function cancelOne(id, reason = 'Cancelled') {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    try { if (connected) send({ id, type: 'cancel' }); } catch { /* closing anyway */ }
    p.reject(Object.assign(new BBError('remote', reason), { cancelled: true }));
  }

  /** Same contract as engine/client.js runInWorker. */
  function runInWorker(type, payload = {}, onProgress) {
    let bars = payload.bars;
    if (bars && bars === sentBars) bars = null;
    else if (bars) sentBars = bars;
    let panel = payload.panel;
    if (panel && panel === sentPanel) panel = null;
    else if (panel) sentPanel = panel;
    const out = { ...payload };
    if ('bars' in payload) out.bars = bars;
    if ('panel' in payload) out.panel = panel;
    return request(type, out, onProgress, 'compute');
  }

  function cancel(reason = 'Cancelled') {
    for (const id of [...pending.keys()]) cancelOne(id, reason);
  }

  async function loadBars(q, onProgress) {
    if (q?.source === 'csv') throw new BBError('remote', 'CSV files are read in the browser.');
    const { file, ...query } = q || {};
    const bars = await request('loadBars', { query }, onProgress, 'data');
    return bars;
  }

  /**
   * Load a universe on BB. { summary: true } keeps the panel on BB and returns a summary instead (panels.js on BB:
   * symbols, t, meta, warnings, coverage, counts, remote: { key, bytes }); compute requests then pass
   * panelRef: { key: summary.remote.key, universe }.
   */
  const loadPanel = (universe, onProgress, opts = {}) => request('loadPanel', { universe, ...(opts.summary ? { summary: true } : {}) }, onProgress, 'data');
  /** One page of a cut trade list ({ key } from result.tradesCut): { key, total, offset, trades }. */
  const trades = (key, offset = 0, limit) => request('trades', { key, offset, ...(limit ? { limit } : {}) }, null, 'data');
  const searchSymbols = async (q) => {
    const r = await request('searchSymbols', { q: String(q ?? '') }, null, 'data');
    return Array.isArray(r) ? r : Array.isArray(r?.results) ? r.results : [];
  };

  async function status() {
    const res = await fetchOf(deps)(`${url}/status`, { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw new BBError('offline', `status: HTTP ${res.status}`);
    return readJson(res);
  }

  function close() {
    closedByUs = true;
    try { ws.close(1000, 'bye'); } catch { /* already closed */ }
  }

  function logout() {
    clearSession(deps);
    close();
  }

  return {
    runInWorker, cancel, loadBars, loadPanel, trades, searchSymbols, status, close, logout, ready,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get connected() { return connected; },
    get jobs() { return pending.size; },
    url, expires: session.expires, where: deps.where || null,
  };
}
