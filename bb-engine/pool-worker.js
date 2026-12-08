// One BB pool worker. pool.js creates it as
//   new Worker(new URL('./pool-worker.js', import.meta.url), { type: 'module', deno: { permissions: 'none' } })
// so strategy code here has no file, network, env, run, ffi or sys access (Deno enforces it), on top of the browser
// sandbox below. Same private-channel scheme as src/backtest-beast/engine/worker.js: the first message carries a
// MessagePort; requests and replies only travel through it, and installSandbox() blocks fetch / WebSocket / nested
// workers and turns the global postMessage into a no-op before any strategy can run.

import * as ind from '../src/backtest-beast/indicators/index.js';
import { installSandbox } from '../src/backtest-beast/engine/strategy-runtime.js';
import { createTaskHandler } from './worker-tasks.js';

const INIT_TYPE = 'bb-init';
const handle = createTaskHandler(ind);
const portPostMessage = MessagePort.prototype.postMessage;
let port = null;

function onInit(event) {
  if (port) return;
  const data = event.data;
  const p = (data && data.type === INIT_TYPE && data.port) || (event.ports && event.ports[0]);
  if (!p) return;
  port = p;
  self.removeEventListener('message', onInit);
  const post = portPostMessage.bind(p);
  p.onmessage = (ev) => {
    handle(ev.data, (msg, transfer) => {
      try { post(msg, transfer && transfer.length ? transfer : undefined); }
      catch { post(msg); }
    });
  };
}

self.addEventListener('message', onInit);
// A strategy that leaves a rejected promise or a throwing timer behind must not crash the worker (that would fail the
// NEXT request it runs). The request itself has already answered by then.
self.addEventListener('unhandledrejection', (e) => e.preventDefault());
self.addEventListener('error', (e) => e.preventDefault());
installSandbox(self, { worker: true });
