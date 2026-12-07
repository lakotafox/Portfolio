// Backtest Beast worker (CONTRACT.md section 7). Created by client.js with
//   new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
// Strategy code runs here, never on the UI thread.
//
// Channel: the client's FIRST message is { type: INIT_TYPE, port } with a MessagePort transferred. Every request
// arrives on that port and every reply leaves through it; the port and its bound postMessage live only in this
// module's scope, which strategy code cannot reach. Before any request can arrive, installSandbox() blocks the
// network / worker globals and turns self.postMessage into a silent no-op and self.onmessage into a dead property,
// so a strategy cannot forge results or progress, nor listen in on requests. The client ignores anything that does
// not come through its port. In production the worker script is also served with a strict Content-Security-Policy
// (public/_headers), which is the browser-enforced boundary for network access and nested workers.

import * as ind from '../indicators/index.js';
import { installSandbox } from './strategy-runtime.js';
import { createHandler } from './handlers.js';

const INIT_TYPE = 'bb-init'; // same string in client.js

const handle = createHandler(ind);
const portPostMessage = MessagePort.prototype.postMessage; // captured before user code can patch the prototype
let port = null;

function onInit(event) {
  if (port) return;
  const data = event.data;
  const p = (data && data.type === INIT_TYPE && data.port) || (event.ports && event.ports[0]);
  if (!p) return;
  port = p;
  self.removeEventListener('message', onInit);
  const post = portPostMessage.bind(p); // bound now: a later patch of Function.prototype.call cannot intercept it
  p.onmessage = (ev) => {
    handle(ev.data, (msg, transfer) => {
      try { post(msg, transfer && transfer.length ? transfer : undefined); }
      catch { post(msg); } // e.g. a buffer that cannot be transferred: fall back to a copy
    });
  };
}

self.addEventListener('message', onInit);
installSandbox(self, { worker: true });
