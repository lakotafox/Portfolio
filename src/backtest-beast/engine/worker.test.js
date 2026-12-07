import { describe, expect, test } from 'bun:test';
import { createHandler, transferables } from './handlers.js';
import { createClient } from './client.js';
import { randomBars, indStub } from './test-helpers.js';

const SMA = `export const params = { n: { default: 10 } };
export function strategy({ data, ind, params, util }) { return util.where(util.gt(data.c, ind.sma(data.c, params.n)), 1, 0); }`;
const bars = randomBars(200);

describe('worker handler (protocol)', () => {
  test('run -> result; bars reused when omitted', () => {
    const handle = createHandler(indStub);
    const out = [];
    handle({ id: 1, type: 'run', bars, code: SMA, params: { n: 5 }, config: {} }, (m, tr) => out.push([m, tr]));
    expect(out).toHaveLength(1);
    const [msg, transfer] = out[0];
    expect(msg.type).toBe('result');
    expect(msg.id).toBe(1);
    expect(msg.result.params).toEqual({ n: 5 });
    expect(msg.result.equity).toHaveLength(200);
    expect(transfer).toContain(msg.result.equity.buffer);
    // same bars, not re-sent
    handle({ id: 2, type: 'run', bars: null, code: SMA, params: {}, config: {} }, (m) => out.push([m]));
    expect(out[1][0].type).toBe('result');
    expect(out[1][0].result.params.n).toBe(10);
  });

  test('errors carry message and user-code line', () => {
    const handle = createHandler(indStub);
    const out = [];
    handle({ id: 3, type: 'run', bars, code: 'export function strategy({ data }) {\n  undefinedThing();\n  return data.c;\n}' }, (m) => out.push(m));
    expect(out[0].type).toBe('error');
    expect(out[0].message).toMatch(/undefinedThing/);
    expect(out[0].line).toBe(2);
    handle({ id: 4, type: 'bogus', bars }, (m) => out.push(m));
    expect(out[1].message).toMatch(/Unknown request type/);
  });

  test('optimize reports progress then result; monteCarlo and lookAhead dispatch', () => {
    const handle = createHandler(indStub);
    const out = [];
    handle({ id: 5, type: 'optimize', bars, code: SMA, config: {}, options: { grid: { n: { from: 5, to: 20, step: 5 } } } }, (m) => out.push(m));
    const prog = out.filter((m) => m.type === 'progress');
    expect(prog.length).toBeGreaterThan(0);
    expect(prog[prog.length - 1]).toEqual({ id: 5, type: 'progress', done: 4, total: 4 });
    const res = out[out.length - 1];
    expect(res.type).toBe('result');
    expect(res.result.trials).toBe(4);

    const out2 = [];
    const fake = { config: { initialCapital: 100 }, trades: [{ pnlPct: 0.1 }, { pnlPct: -0.05 }] };
    handle({ id: 6, type: 'monteCarlo', options: { result: fake, runs: 10 } }, (m) => out2.push(m));
    expect(out2[out2.length - 1].type).toBe('result');
    handle({ id: 7, type: 'lookAhead', code: SMA, params: {} }, (m) => out2.push(m));
    expect(out2[out2.length - 1].result.ok).toBe(true);
  });

  test('transferables only takes whole-buffer views', () => {
    const whole = new Float64Array(4), view = new Float64Array(8).subarray(2);
    expect(transferables({ a: whole, b: { c: view } })).toEqual([whole.buffer]);
  });
});

/** In-process fake Worker driven by the real handler (async like a real worker), speaking the private-port protocol. */
function fakeWorkerFactory(log) {
  return () => {
    const handle = createHandler(indStub);
    const w = {
      terminated: false, onmessage: null, onerror: null, received: [], port: null,
      postMessage(data) {
        if (!data || data.type !== 'bb-init') return; // the client sends nothing else on the global channel
        w.port = data.port;
        w.port.onmessage = (ev) => {
          const req = ev.data;
          w.received.push(req);
          log.push(w);
          if (req.type === 'hang') return; // never answers: simulates an infinite loop
          setTimeout(() => { if (!w.terminated) handle(req, (m) => w.port.postMessage(m)); }, 0);
        };
      },
      terminate() { w.terminated = true; if (w.port) w.port.close(); },
    };
    log.spawned = (log.spawned || 0) + 1;
    return w;
  };
}

describe('client', () => {
  test('resolves results, forwards progress, does not resend the same bars', async () => {
    const log = [];
    const client = createClient({ createWorker: fakeWorkerFactory(log) });
    const r1 = await client.runInWorker('run', { bars, code: SMA, config: {} });
    expect(r1.equity).toHaveLength(200);
    const prog = [];
    const r2 = await client.runInWorker('optimize', { bars, code: SMA, config: {}, options: { grid: { n: { from: 5, to: 10, step: 5 } } } }, (d, t) => prog.push([d, t]));
    expect(r2.trials).toBe(2);
    expect(prog[prog.length - 1]).toEqual([2, 2]);
    const w = log[0];
    expect(w.received[0].bars.c).toEqual(bars.c); // sent (a structured clone through the port)
    expect(w.received[1].bars).toBeNull();
  });

  test('errors reject with message and line', async () => {
    const client = createClient({ createWorker: fakeWorkerFactory([]) });
    await expect(client.runInWorker('run', { bars, code: 'nope(' })).rejects.toThrow(/Syntax error/);
  });

  test('time limit terminates and respawns the worker; bars are sent again', async () => {
    const log = [];
    const client = createClient({ createWorker: fakeWorkerFactory(log), timeoutMs: 30 });
    const p = client.runInWorker('hang', { bars });
    await expect(p).rejects.toThrow(/Stopped/);
    expect(log[0].terminated).toBe(true);
    expect(log.spawned).toBe(2);
    const r = await client.runInWorker('run', { bars, code: SMA });
    expect(r.equity).toHaveLength(200);
    const w2 = log[log.length - 1];
    expect(w2.received[0].bars.c).toEqual(bars.c);
  });

  test('cancel() rejects in-flight requests', async () => {
    const client = createClient({ createWorker: fakeWorkerFactory([]) });
    const p = client.runInWorker('hang', { bars });
    p.cancel();
    await expect(p).rejects.toThrow(/Cancelled/);
  });
});
