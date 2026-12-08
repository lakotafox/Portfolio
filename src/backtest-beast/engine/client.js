// Promise wrapper around the engine worker (CONTRACT.md section 7).
//
//   const p = runInWorker('run', { bars, code, params, config }, (done, total) => ...);
//   p.cancel();             // or cancel() for everything in flight
//   const result = await p;
//
// Channel: at spawn the client creates a MessageChannel and hands port2 to the worker in its first message
// ({ type: 'bb-init', port }). Requests go out and replies come back ONLY through that private port; anything the
// worker posts on its global channel (worker.onmessage) is ignored, so strategy code cannot forge a result or a
// progress message even if it reached the worker's own postMessage.
//
// Time limits:
// - silence: a request is stopped when its port stays silent for 10 s. Progress (from the private port only)
//   re-arms this timer, so an optimizer that keeps finishing combinations may run longer, but a single strategy
//   evaluation (one grid combination, one walk-forward window, one look-ahead cut) that hangs for 10 s is stopped.
// - hard: 'run', 'portfolio' and 'lookAhead' also have a total limit that progress never resets (run / portfolio: 10 s,
//   lookAhead: 60 s).
// Bars and Panels already sent to the current worker are not cloned again (bars: null / panel: null = reuse).
// Stopping = terminate the worker (the only way to interrupt a busy loop) and spawn a fresh one; every request in
// flight on that worker is rejected.

export const DEFAULT_TIMEOUT_MS = 10000;
const INIT_TYPE = 'bb-init'; // same string in worker.js

/** Total time limits (ms) per request type, derived from the silence limit; progress cannot extend these. */
export function hardLimits(timeoutMs) {
  return { run: timeoutMs, portfolio: timeoutMs, lookAhead: timeoutMs * 6 };
}

const defaultFactory = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

/**
 * @param {{createWorker?:() => Worker, timeoutMs?:number}} [opts]
 * @returns {{runInWorker:(type:string, payload?:object, onProgress?:(done:number,total:number)=>void)=>Promise<any>&{cancel:()=>void},
 *            cancel:(reason?:string)=>void, terminate:()=>void}}
 */
export function createClient({ createWorker = defaultFactory, timeoutMs = DEFAULT_TIMEOUT_MS, hardLimitMs = hardLimits(timeoutMs) } = {}) {
  let worker = null;
  let port = null;     // our end of the private channel to the current worker
  let nextId = 1;
  let sentBars = null; // the Bars object the current worker already holds
  let sentPanel = null; // the Panel object the current worker already holds
  const pending = new Map();

  function spawn() {
    worker = createWorker();
    sentBars = null;
    sentPanel = null;
    const channel = new MessageChannel();
    port = channel.port1;
    worker.onmessage = null; // the worker's global channel is untrusted: strategy code may write to it
    port.onmessage = (ev) => {
      const msg = ev.data;
      const p = msg && pending.get(msg.id);
      if (!p) return;
      if (msg.type === 'progress') { p.arm(); if (p.onProgress) p.onProgress(msg.done, msg.total); return; }
      pending.delete(msg.id);
      p.clear();
      if (msg.type === 'result') p.resolve(msg.result);
      else {
        const err = new Error(msg.message || 'Worker error');
        if (msg.line != null) err.line = msg.line;
        p.reject(err);
      }
    };
    worker.onerror = (ev) => {
      // an uncaught error inside the worker (e.g. module failed to load): nothing in flight can complete
      if (ev && ev.preventDefault) ev.preventDefault();
      restart(`Worker crashed: ${(ev && ev.message) || 'unknown error'}`);
    };
    worker.postMessage({ type: INIT_TYPE, port: channel.port2 }, [channel.port2]);
  }

  function closePort() {
    if (port) { port.onmessage = null; try { port.close(); } catch { /* already closed */ } }
    port = null;
  }

  function rejectAll(message, extra = {}) {
    for (const p of pending.values()) { p.clear(); p.reject(Object.assign(new Error(message), extra)); }
    pending.clear();
  }

  function restart(message, extra) {
    if (worker) worker.terminate();
    worker = null;
    closePort();
    rejectAll(message, extra);
    spawn(); // ready for the next request
  }

  /** Stop everything in flight: terminate + respawn. */
  function cancel(reason = 'Cancelled') {
    if (!worker && !pending.size) return;
    restart(reason, { cancelled: true });
  }

  function terminate() {
    if (worker) worker.terminate();
    worker = null;
    closePort();
    rejectAll('Worker terminated', { cancelled: true });
  }

  function runInWorker(type, payload = {}, onProgress) {
    if (!worker) spawn();
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      const stop = (ms) => restart(`Stopped: the strategy ran for more than ${+(ms / 1000).toFixed(1)} s without finishing`, { timeout: true });
      const entry = {
        resolve, reject, onProgress, timer: null, hard: null,
        arm() {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => stop(timeoutMs), timeoutMs);
        },
        clear() { clearTimeout(entry.timer); clearTimeout(entry.hard); },
      };
      pending.set(id, entry);
      entry.arm();
      const hardMs = hardLimitMs && hardLimitMs[type];
      if (hardMs > 0) entry.hard = setTimeout(() => stop(hardMs), hardMs); // never re-armed
    });
    let bars = payload.bars;
    if (bars && bars === sentBars) bars = null;        // the worker still has it
    else if (bars) sentBars = bars;
    let panel = payload.panel;
    if (panel && panel === sentPanel) panel = null;   // same for a portfolio Panel
    else if (panel) sentPanel = panel;
    port.postMessage({ ...payload, id, type, bars, panel });
    promise.cancel = () => { if (pending.has(id)) cancel(); };
    return promise;
  }

  return { runInWorker, cancel, terminate };
}

let shared = null;
const client = () => (shared ||= createClient());

/** Run a request on the shared worker. Returns a Promise with a cancel() method. */
export function runInWorker(type, payload, onProgress) { return client().runInWorker(type, payload, onProgress); }

/** Cancel everything running on the shared worker (terminate + respawn). */
export function cancel(reason) { if (shared) shared.cancel(reason); }
