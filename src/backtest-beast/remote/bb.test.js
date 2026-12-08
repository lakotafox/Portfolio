import { test, expect } from 'bun:test';
import { BBError, connectBB, reconnectBB, encodeTyped, decodeTyped, whereBB, savedSession, SESSION_KEY, authError } from './bb.js';

const URL0 = 'https://abc.trycloudflare.com';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

const json = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
});

/** Fake BB: where + auth + a WebSocket that answers requests through `handler`. */
function fakeBB({ online = true, pin = '1234', authStatus, authBody, handler, closeCode } = {}) {
  const sockets = [];
  const fetch = async (u, init = {}) => {
    if (u.endsWith('/api/bb/where')) return json(200, { url: URL0, threads: 24, ramGB: 128, version: '2.0.0', at: Date.now(), online });
    if (u === `${URL0}/auth`) {
      if (authStatus) return json(authStatus, authBody || {});
      const { pin: p } = JSON.parse(init.body);
      return p === pin ? json(200, { token: 'tok123', expires: Date.now() + 3600_000 }) : json(401, { error: 'wrong pin', attemptsLeft: 3 });
    }
    if (u === `${URL0}/status`) return json(200, { online: true, threads: 24, ramGB: 128, jobs: 0 });
    return json(404, {});
  };
  class WS {
    constructor(u) {
      this.url = u; this.sent = [];
      sockets.push(this);
      setTimeout(() => {
        if (closeCode) { this.onclose?.({ code: closeCode }); return; }
        this.onopen?.();
      }, 0);
    }
    send(text) {
      const msg = JSON.parse(text);
      this.sent.push(msg);
      const reply = (m) => setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), 0);
      if (handler) handler(msg, reply, this);
    }
    close(code = 1000) { setTimeout(() => this.onclose?.({ code }), 0); }
  }
  return { fetch, WebSocket: WS, sockets };
}

test('typed arrays round-trip through the codec', () => {
  const x = { t: new Float64Array([1, 2.5, NaN, -Infinity]), alive: new Uint8Array([1, 0, 1]), name: 'x', list: [new Int32Array([7, -3])] };
  const enc = JSON.parse(JSON.stringify(encodeTyped(x)));
  expect(typeof enc.t.$f64).toBe('string');
  const dec = decodeTyped(enc);
  expect(dec.t).toBeInstanceOf(Float64Array);
  expect(Array.from(dec.t)).toEqual([1, 2.5, NaN, -Infinity]);
  expect(Array.from(dec.alive)).toEqual([1, 0, 1]);
  expect(Array.from(dec.list[0])).toEqual([7, -3]);
  expect(dec.name).toBe('x');
});

test('connect, run with progress, bars reused, status', async () => {
  const storage = memStorage();
  let runs = 0;
  const bb = fakeBB({
    handler(msg, reply) {
      expect(msg.token).toBe('tok123');
      if (msg.type === 'run') {
        runs++;
        reply({ id: msg.id, type: 'progress', done: 1, total: 2 });
        reply({ id: msg.id, type: 'result', result: { equity: { $f64: encodeTyped(new Float64Array([1, 2])).$f64 }, gotBars: msg.bars != null } });
      }
    },
  });
  const client = await connectBB('1234', { ...bb, storage });
  expect(client.connected).toBe(true);
  expect(bb.sockets[0].url).toBe('wss://abc.trycloudflare.com/ws?token=tok123&wire=2');
  expect(JSON.parse(storage.getItem(SESSION_KEY)).token).toBe('tok123');
  const prog = [];
  const bars = { t: new Float64Array([1, 2]), c: new Float64Array([10, 11]) };
  const r1 = await client.runInWorker('run', { bars, code: 'x' }, (d, t) => prog.push([d, t]));
  expect(r1.equity).toBeInstanceOf(Float64Array);
  expect(r1.gotBars).toBe(true);
  expect(prog).toEqual([[1, 2]]);
  const r2 = await client.runInWorker('run', { bars, code: 'x' });
  expect(r2.gotBars).toBe(false); // same Bars object: sent as null (section 10)
  expect(runs).toBe(2);
  expect((await client.status()).threads).toBe(24);
  client.close();
});

test('wrong PIN reports tries left; lockout; bad pin; offline', async () => {
  const bb = fakeBB();
  const e1 = await connectBB('9999', { ...bb, storage: memStorage() }).catch((e) => e);
  expect(e1).toBeInstanceOf(BBError);
  expect(e1.code).toBe('wrong-pin');
  expect(e1.attemptsLeft).toBe(3);
  expect(e1.message).toContain('3 tries left');

  const locked = fakeBB({ authStatus: 429, authBody: { error: 'locked', retryAfter: 900 } });
  const e2 = await connectBB('1234', { ...locked, storage: memStorage() }).catch((e) => e);
  expect(e2.code).toBe('locked');
  expect(e2.retryAfterMs).toBe(900_000);
  expect(e2.message).toContain('15 min');

  const e3 = await connectBB('12a', { ...bb }).catch((e) => e);
  expect(e3.code).toBe('bad-pin');

  const off = fakeBB({ online: false });
  const e4 = await connectBB('1234', { ...off, storage: memStorage() }).catch((e) => e);
  expect(e4.code).toBe('offline');
});

test('authError reads Retry-After header', async () => {
  const e = await authError(json(429, {}, { 'retry-after': '120' }));
  expect(e.code).toBe('locked');
  expect(e.retryAfterMs).toBe(120_000);
});

test('cancel rejects with cancelled and tells BB', async () => {
  const bb = fakeBB({ handler() { /* never answers */ } });
  const client = await connectBB('1234', { ...bb, storage: memStorage() });
  const p = client.runInWorker('optimize', { bars: null });
  client.cancel('Stopped');
  const e = await p.catch((x) => x);
  expect(e.cancelled).toBe(true);
  expect(bb.sockets[0].sent.some((m) => m.type === 'cancel')).toBe(true);
  client.close();
});

test('dropped connection rejects in-flight jobs; reconnect uses the saved token', async () => {
  const storage = memStorage();
  const bb = fakeBB({ handler(msg, reply, sock) { if (msg.type === 'loadBars') setTimeout(() => sock.onclose?.({ code: 1006 }), 0); } });
  const client = await connectBB('1234', { ...bb, storage });
  const states = [];
  client.onChange((s) => states.push(s.connected));
  const e = await client.loadBars({ source: 'yahoo', symbol: 'SPY', interval: '1d' }).catch((x) => x);
  expect(e.code).toBe('closed');
  expect(states).toEqual([false]);
  expect(savedSession({ storage })).not.toBeNull();
  const again = await reconnectBB({ ...bb, storage });
  expect(again && again.connected).toBe(true);
  again.close();
});

test('reconnect with an expired token forgets it', async () => {
  const storage = memStorage();
  storage.setItem(SESSION_KEY, JSON.stringify({ url: URL0, token: 'old', expires: Date.now() + 3600_000 }));
  const bb = fakeBB({ closeCode: 4001 });
  expect(await reconnectBB({ ...bb, storage })).toBeNull();
  expect(storage.getItem(SESSION_KEY)).toBeNull();
});

test('whereBB handles a missing function', async () => {
  const w = await whereBB({ fetch: async () => json(404, {}) });
  expect(w.online).toBe(false);
});

test('non-finite numbers survive JSON as $num', () => {
  const enc = JSON.parse(JSON.stringify(encodeTyped({ a: NaN, b: [Infinity, 1], c: -Infinity })));
  const dec = decodeTyped(enc);
  expect(Number.isNaN(dec.a)).toBe(true);
  expect(dec.b).toEqual([Infinity, 1]);
  expect(dec.c).toBe(-Infinity);
});
