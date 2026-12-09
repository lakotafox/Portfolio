// Backtest Beast engine server for BB (CONTRACT.md section 16). Deno 2.x, plain JS.
//
//   deno run --unstable-worker-options --allow-net --allow-sys --allow-read --allow-write=<root> --allow-run=<cloudflared> main.js [--root=DIR] [--port=8787] [--no-tunnel]
//
// HTTP on 127.0.0.1 only (cloudflared is the one way in):
//   GET  /status        { online, version, threads, poolSize, ramGB, freeRamGB, jobs, queued, cacheSize, tiingo, bulk, minute, forexM1, vx, tunnel }
//   POST /auth {pin}    { token, expires }  |  401 { error, attemptsLeft }  |  429 { error, retryAfterMs }
//   WS   /ws?token=[&wire=2]  section-7 protocol + portfolio, loadBars, loadPanel, searchSymbols, trades, cancel, status
// Wire format (src/backtest-beast/remote/bb.js): requests { id, type, token, ...payload } (loadBars { query },
// loadPanel { universe, summary? }, searchSymbols { q }, trades { key, offset, limit }, cancel { id: <job id> }; compute
// requests may name a panel kept here with panelRef { key, universe } instead of carrying it). Replies
// { id, type:'progress', done, total, text? } | { id, type:'result', result } | { id, type:'error', message, line?, cancelled? }.
// Text frames are JSON with typed arrays as { $f64: base64 } etc. (codec.js). With ?wire=2 every RESULT goes as binary
// frames (src/backtest-beast/remote/wire.js: raw typed-array bytes, 1 MiB frames, hard size guard) and requests may come
// as binary frames too. Results are bounded first (results.js). Any failure to send a reply becomes an error reply for
// that request id (sender.js). An invalid or expired token gets { type:'auth-error' } and close code 4001.

import { join } from 'node:path';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createAuth, clientIp } from './auth.js';
import { createPool, defaultPoolSize, denoWorkerFactory } from './pool.js';
import { createDataService } from './data-service.js';
import { startTunnel } from './tunnel.js';
import { encodeWire, decodeWire } from './codec.js';
import { loadSettings, parseArgs, VERSION } from './config.js';
import { createSender } from './sender.js';
import { createPanelStore, panelKey, panelSummary } from './panels.js';
import { shapeResult, createTradeStore } from './results.js';
import { createReassembler, unpackMessage, MAX_MESSAGE_BYTES } from '../src/backtest-beast/remote/wire.js';

export const COMPUTE_TYPES = new Set(['run', 'optimize', 'walkForward', 'monteCarlo', 'lookAhead', 'portfolio']);
const PROGRESS_MS = 100;
const MAX_FRAME = 512 * 1024 * 1024;

const GB = 1024 ** 3;
function memory() {
  try {
    const m = Deno.systemMemoryInfo();
    return { ramGB: +(m.total / GB).toFixed(1), freeRamGB: +((m.available ?? m.free) / GB).toFixed(1) };
  } catch { return { ramGB: null, freeRamGB: null }; }
}

/**
 * Start the server. Returns handles for tests and the smoke script.
 * @param {object} [args] parsed flags (see config.js)
 */
export async function startServer(args = {}, { log = (m) => console.log(`[bb ${new Date().toISOString()}] ${m}`), tunnelSpawn } = {}) {
  const s = await loadSettings(args);
  await mkdir(s.cacheDir, { recursive: true });
  // config/ is read-only for the service account on BB (install.ps1): never try to create it there
  try { await stat(s.configDir); } catch { try { await mkdir(s.configDir, { recursive: true }); } catch { /* no PIN yet; /auth answers 503 */ } }
  const threads = navigator.hardwareConcurrency || 1;
  const poolSize = s.poolSize ?? defaultPoolSize(threads);
  const pinFile = join(s.configDir, 'pin.json');

  const auth = createAuth({
    getRecord: async () => { try { return JSON.parse(await readFile(pinFile, 'utf8')); } catch { return null; } },
  });
  const pool = createPool({ size: poolSize, createWorker: denoWorkerFactory(), wallMs: s.wallMs });
  const data = await createDataService({ cacheDir: s.cacheDir, configDir: s.configDir, log });
  // big panels (point-in-time S&P 500: ~1 GB) stay here; the browser gets a summary and names them by key
  const panels = createPanelStore({ max: 2 });

  let cacheSize = 0;
  const refreshCache = async () => { try { cacheSize = await data.cacheBytes(); } catch { /* keep the old value */ } };
  refreshCache();
  const cacheTimer = setInterval(refreshCache, 60_000);

  let tunnel = null;
  function status() {
    const p = pool.status();
    return {
      online: true, version: VERSION, threads, poolSize, ...memory(), jobs: p.jobs, busyWorkers: p.busy, queued: p.queued,
      cacheSize, tiingo: data.tiingo, bulk: data.bulk, minute: data.minute, forexM1: data.forexM1, vx: data.vx, tunnel: tunnel ? tunnel.state().url : null, at: Date.now(),
      panels: panels.size, panelBytes: panels.bytes(),
    };
  }

  const allowed = new Set(s.allowedOrigins);
  const corsHeaders = (req) => {
    const o = req.headers.get('origin');
    if (!o || !allowed.has(o)) return {};
    return { 'access-control-allow-origin': o, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600', vary: 'origin' };
  };
  const json = (req, status, obj, extra = {}) => new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders(req), ...extra },
  });

  async function handler(req, info) {
    const url = new URL(req.url);
    const remote = info?.remoteAddr?.hostname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(req) });
    if (url.pathname === '/status' && req.method === 'GET') return json(req, 200, status());
    if (url.pathname === '/auth') {
      if (req.method !== 'POST') return json(req, 405, { error: 'POST only' });
      const origin = req.headers.get('origin');
      if (origin && !allowed.has(origin)) return json(req, 403, { error: 'origin not allowed' });
      let body = {};
      try {
        const text = await req.text();
        if (text.length > 1024) return json(req, 413, { error: 'body too large' });
        body = JSON.parse(text || '{}');
      } catch { return json(req, 400, { error: 'send JSON { pin }' }); }
      const pin = typeof body.pin === 'number' ? String(body.pin) : body.pin;
      if (typeof pin !== 'string' || !/^\d{4,12}$/.test(pin)) return json(req, 400, { error: 'The PIN is 4 digits' });
      const ip = clientIp(req, remote);
      const r = await auth.attempt(ip, pin);
      if (r.ok) { log(`auth ok from ${ip}`); return json(req, 200, { token: r.token, expires: r.expires }); }
      log(`auth failed from ${ip}: ${r.error}`);
      const extra = r.retryAfterMs ? { 'retry-after': String(Math.ceil(r.retryAfterMs / 1000)) } : {};
      return json(req, r.status, { error: r.error, retryAfterMs: r.retryAfterMs ?? null, attemptsLeft: r.attemptsLeft ?? null, locked: r.status === 429 }, extra);
    }
    if (url.pathname === '/ws') {
      const origin = req.headers.get('origin');
      if (origin && !allowed.has(origin)) return new Response('origin not allowed', { status: 403 });
      if ((req.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
      const token = url.searchParams.get('token') || '';
      const wire = Math.min(2, Math.max(1, Math.floor(Number(url.searchParams.get('wire')) || 1))); // 2 = binary results
      const ip = clientIp(req, remote); // read headers now: the request is closed after the upgrade
      // An unknown token still upgrades, then closes with 4001 so the browser can tell "log in again" from "offline".
      const { socket, response } = Deno.upgradeWebSocket(req, { idleTimeout: 120 });
      socket.binaryType = 'arraybuffer';
      const ok = !!auth.check(token);
      socket.onopen = () => {
        if (!ok) { sendRaw(socket, { type: 'auth-error', message: 'Not signed in (or the session expired)' }); socket.close(4001, 'auth'); return; }
        try { attachSession(socket, token, ip, wire); } catch (e) { log(`session setup failed: ${e.message}`); try { socket.close(1011, 'error'); } catch { /* closed */ } }
      };
      return response;
    }
    if (url.pathname === '/' && req.method === 'GET') return json(req, 200, { name: 'Backtest Beast engine', version: VERSION });
    return json(req, 404, { error: 'not found' });
  }

  function sendRaw(socket, obj) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    try { socket.send(encodeWire(obj)); return true; } catch (e) { log(`send failed: ${e.message}`); return false; }
  }

  function attachSession(socket, token, ip, wire = 1) {
    const jobs = new Map();
    let lastBars = null, lastPanel = null;
    const trades = createTradeStore();
    const asm = createReassembler({ maxBytes: MAX_MESSAGE_BYTES, maxMessages: 4 });
    log(`ws open from ${ip}${wire >= 2 ? ' (binary)' : ''}`);
    const send = createSender(socket, { wire, log });
    const failAuth = () => { send({ type: 'auth-error', message: 'The session expired; enter the PIN again' }); try { socket.close(4001, 'auth'); } catch { /* closed */ } };

    const progressSender = (id, kind) => {
      let last = 0, timer = null, pending = null;
      const flush = () => { timer = null; if (pending && jobs.has(id)) send(pending); pending = null; };
      return (a, b) => {
        pending = kind === 'data'
          ? { id, type: 'progress', done: a, total: 1, fraction: a, text: b }
          : { id, type: 'progress', done: a, total: b };
        const now = Date.now();
        if (now - last >= PROGRESS_MS) { last = now; if (timer) { clearTimeout(timer); timer = null; } flush(); }
        else if (!timer) timer = setTimeout(() => { last = Date.now(); flush(); }, PROGRESS_MS);
      };
    };

    /** Bounded result (+ correlation for portfolios); a cut trade list is kept for the paged 'trades' request. */
    function finishCompute(type, res, panel) {
      const { result, trades: full } = shapeResult(type, res, { panel });
      if (full && result.tradesCut) result.tradesCut.key = trades.put(full);
      return result;
    }

    /** Panel named by a compute request: kept here, or loaded again from its universe (after a restart). */
    function resolvePanel(ref, onFraction) {
      if (!ref || typeof ref !== 'object') return Promise.reject(new Error('panelRef must be { key, universe }'));
      const key = typeof ref.key === 'string' && ref.key ? ref.key : ref.universe ? panelKey(ref.universe) : null;
      if (!key) return Promise.reject(new Error('panelRef needs a key or a universe'));
      const hit = panels.get(key);
      if (hit) return Promise.resolve(hit);
      if (!ref.universe) return Promise.reject(new Error('That universe is no longer loaded on BB; run it again to reload it.'));
      return panels.load(key, () => data.loadPanel(ref.universe, (f) => onFraction(Number.isFinite(f) ? f : 0)));
    }

    function track(id, promise, cancel, finish) {
      if (jobs.has(id)) { send({ id, type: 'error', message: `Request id ${id} is already running` }); return; }
      const entry = { cancel };
      jobs.set(id, entry);
      const t0 = Date.now();
      promise.then(
        (result) => {
          if (jobs.get(id) !== entry) return;
          jobs.delete(id);
          let out = result;
          if (finish) {
            try { out = finish(result); } catch (e) { log(`job ${id} result shaping failed: ${e.stack || e.message}`); send({ id, type: 'error', message: `Could not prepare the result: ${e.message}` }); return; }
          }
          send({ id, type: 'result', result: out });
        },
        (err) => {
          if (jobs.get(id) !== entry) return;
          jobs.delete(id);
          const msg = { id, type: 'error', message: err && err.message ? err.message : String(err) };
          if (err && err.line != null) msg.line = err.line;
          if (err && err.cancelled) msg.cancelled = true;
          if (err && err.timeout) msg.timeout = true;
          send(msg);
        },
      ).finally(() => log(`job ${id} done in ${Date.now() - t0} ms`));
    }

    socket.onmessage = (ev) => {
      try { onMessage(ev); } catch (e) { log(`message failed: ${e.stack || e.message}`); send({ type: 'error', message: `Server error: ${e.message}` }); }
    };
    const onBinary = (u8) => {
      let r;
      try { r = asm.push(u8); } catch (e) { send({ ...(e.id != null ? { id: e.id } : {}), type: 'error', message: `Bad request frame: ${e.message}` }); return; }
      if (!r || !r.done) return;
      let msg;
      try { msg = unpackMessage(r.bytes); } catch (e) { send({ ...(r.id != null ? { id: r.id } : {}), type: 'error', message: `Bad request: ${e.message}` }); return; }
      try { handle(msg); } catch (e) { log(`message failed: ${e.stack || e.message}`); send({ ...(msg && msg.id != null ? { id: msg.id } : {}), type: 'error', message: `Server error: ${e.message}` }); }
    };
    const onMessage = (ev) => {
      const d = ev.data;
      if (typeof d !== 'string') {
        if (d instanceof ArrayBuffer) onBinary(new Uint8Array(d));
        else if (ArrayBuffer.isView(d)) onBinary(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
        else if (typeof Blob !== 'undefined' && d instanceof Blob) d.arrayBuffer().then((b) => onBinary(new Uint8Array(b)), () => {});
        else send({ type: 'error', message: 'unsupported frame' });
        return;
      }
      if (d.length > MAX_FRAME) { send({ type: 'error', message: 'message too large' }); return; }
      let msg;
      try { msg = decodeWire(d); } catch { send({ type: 'error', message: 'bad JSON' }); return; }
      handle(msg);
    };
    const handle = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      // every message needs a valid token: the connection's, still alive, and the same one if the message carries one
      if (!auth.check(token) || (msg.token != null && msg.token !== token)) { failAuth(); return; }
      const { id, type } = msg;
      if (type === 'cancel') {
        const target = msg.target ?? msg.jobId ?? id;
        const list = target != null ? [jobs.get(target)].filter(Boolean) : [...jobs.values()];
        for (const j of list) j.cancel('Cancelled');
        return;
      }
      if (id == null) { send({ type: 'error', message: 'missing id' }); return; }
      if (type === 'status') { send({ id, type: 'result', result: status() }); return; }
      if (type === 'loadBars') {
        const q = msg.query ?? msg.options?.query ?? msg;
        const { id: _i, type: _t, token: _k, ...query } = q;
        let stop = null;
        const p = new Promise((resolve, reject) => { stop = reject; data.loadBars(query, progressSender(id, 'data')).then(resolve, reject); });
        p.then(refreshCache, () => {});
        track(id, p, (r) => stop(Object.assign(new Error(r), { cancelled: true })));
        return;
      }
      if (type === 'loadPanel') {
        const u = msg.universe ?? msg.options?.universe;
        // summary: the panel stays here (server-wide cache) and the browser gets what its screens need (panels.js)
        const summary = !!(msg.summary ?? msg.options?.summary);
        const key = summary ? panelKey(u) : null;
        const prog = progressSender(id, 'data');
        let stop = null;
        const p = new Promise((resolve, reject) => {
          stop = reject;
          (summary ? panels.load(key, () => data.loadPanel(u, prog)) : data.loadPanel(u, prog)).then(resolve, reject);
        });
        p.then(refreshCache, () => {});
        track(id, p, (r) => stop(Object.assign(new Error(r), { cancelled: true })),
          summary ? (panel) => { lastPanel = panel; return panelSummary(panel, key); } : undefined);
        return;
      }
      if (type === 'trades') {
        try { send({ id, type: 'result', result: trades.page(msg.key, msg.offset, msg.limit) }); } catch (e) { send({ id, type: 'error', message: e.message }); }
        return;
      }
      if (type === 'searchSymbols') {
        track(id, data.searchSymbols(msg.q ?? msg.query ?? ''), () => {});
        return;
      }
      if (COMPUTE_TYPES.has(type)) {
        const { id: _i, type: _t, token: _k, panelRef, ...payload } = msg;
        // bars: null means "the bars of my previous request" (section 10); same for a portfolio's panel
        if (payload.bars) lastBars = payload.bars;
        else if ('bars' in payload && type !== 'monteCarlo') payload.bars = lastBars;
        if (payload.panel) lastPanel = payload.panel;
        else if ('panel' in payload) payload.panel = lastPanel;
        const progress = progressSender(id, 'compute');
        let job = null, stop = null, stopped = false;
        const p = new Promise((resolve, reject) => {
          stop = reject;
          const start = () => {
            if (stopped) return;
            job = pool.runJob(type, payload, progress);
            log(`job ${id} ${type} started (pool ${poolSize})`);
            job.then(resolve, reject);
          };
          if (!panelRef) { start(); return; }
          // a panel kept on BB (panels.js): never shipped by the browser
          resolvePanel(panelRef, (f) => progress(f, 1)).then((panel) => { payload.panel = panel; lastPanel = panel; start(); }, reject);
        });
        track(id, p, (r) => {
          stopped = true;
          if (job) job.cancel(r);
          stop(Object.assign(new Error(r), { cancelled: true }));
        }, (res) => finishCompute(type, res, payload.panel || null));
        return;
      }
      send({ id, type: 'error', message: `Unknown request type "${type}"` });
    };
    socket.onclose = () => {
      log(`ws closed from ${ip}`);
      asm.clear();
      for (const j of jobs.values()) { try { j.cancel('Disconnected'); } catch { /* done */ } }
      jobs.clear();
    };
    socket.onerror = () => {};
  }

  const server = Deno.serve({ hostname: '127.0.0.1', port: s.port, onListen: ({ hostname, port }) => log(`listening on http://${hostname}:${port} (pool ${poolSize} of ${threads} threads, root ${s.root})`) }, handler);

  if (s.tunnel) {
    let runnerKey = null;
    try { runnerKey = (await readFile(join(s.configDir, 'runner.key'), 'utf8')).trim() || null; } catch { /* none */ }
    if (!runnerKey) log('no config/runner.key: the tunnel runs but is not announced');
    tunnel = startTunnel({
      port: s.port, runnerKey, cloudflared: s.cloudflared, endpoint: s.announceUrl, log,
      info: () => ({ threads, ramGB: memory().ramGB, version: VERSION }),
      ...(tunnelSpawn ? { spawn: tunnelSpawn } : {}),
    });
  }

  async function shutdown() {
    clearInterval(cacheTimer);
    if (tunnel) tunnel.stop();
    pool.close();
    await server.shutdown();
  }

  return { server, pool, auth, data, settings: s, status, shutdown, tunnel: () => tunnel };
}

if (import.meta.main) {
  // one bad request must never take the server down: log and keep serving
  globalThis.addEventListener('error', (e) => { console.error(`[bb] uncaught: ${e.error?.stack || e.message}`); e.preventDefault(); });
  globalThis.addEventListener('unhandledrejection', (e) => { console.error(`[bb] unhandled rejection: ${e.reason?.stack || e.reason}`); e.preventDefault(); });
  const srv = await startServer(parseArgs(Deno.args));
  const stop = async () => { await srv.shutdown(); Deno.exit(0); };
  for (const sig of Deno.build.os === 'windows' ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']) {
    try { Deno.addSignalListener(sig, stop); } catch { /* not supported here */ }
  }
}
