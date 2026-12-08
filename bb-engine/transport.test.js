// Transport between BB and the browser (CONTRACT.md section 16): the server's sender (sender.js) and the website's
// client (src/backtest-beast/remote/bb.js) joined by a fake socket pair, no network.
import { describe, expect, test } from 'bun:test';
import { createSender } from './sender.js';
import { decodeWire } from './codec.js';
import { createBBClient, BBError } from '../src/backtest-beast/remote/bb.js';
import { createReassembler, packFrames, unpackMessage, V8_MAX_STRING, FRAME_HEADER, DEFAULT_FRAME_BYTES } from '../src/backtest-beast/remote/wire.js';

/**
 * A browser WebSocket class whose other end is a minimal BB session: requests are decoded like main.js does (text JSON
 * or binary frames) and handed to onRequest(msg, send), `send` being the real createSender on the server socket.
 */
function bridge({ onRequest, wire, senderOpts = {}, beforeServerSend } = {}) {
  const server = { readyState: 1, texts: 0, binaries: 0, binaryBytes: 0, maxFrame: 0, requests: [] };
  class WS {
    constructor(url) {
      this.url = url;
      const w = wire ?? (Number(new URL(url.replace(/^ws/, 'http')).searchParams.get('wire')) || 1);
      const client = this;
      const asm = createReassembler();
      server.send = (data) => {
        if (beforeServerSend) beforeServerSend(data);
        if (typeof data === 'string') server.texts++;
        else { server.binaries++; server.binaryBytes += data.byteLength; server.maxFrame = Math.max(server.maxFrame, data.byteLength); }
        client.onmessage?.({ data }); // delivered at once: frames do not pile up in memory
      };
      const send = createSender(server, { wire: w, ...senderOpts });
      this.toServer = (data) => {
        let msg;
        if (typeof data === 'string') msg = decodeWire(data);
        else {
          const r = asm.push(data);
          if (!r.done) return;
          msg = unpackMessage(r.bytes);
        }
        server.requests.push({ msg, binary: typeof data !== 'string' });
        onRequest(msg, send);
      };
      setTimeout(() => this.onopen?.(), 0);
    }
    send(data) { this.toServer(data); }
    close(code = 1000) { setTimeout(() => this.onclose?.({ code }), 0); }
  }
  return { WebSocket: WS, server };
}

const session = { url: 'https://bb.example', token: 'tok', expires: Date.now() + 3600_000 };
async function client(br) {
  const c = createBBClient(session, { WebSocket: br.WebSocket, storage: null });
  await c.ready;
  return c;
}

describe('BB transport (binary frames)', () => {
  test('a result over the old JSON string limit round-trips through the sender and bb.js', async () => {
    const N = 51_000_000; // 408 MB of Float64: as base64 JSON that is 544 M characters, past V8's 2^29 - 24
    expect(Math.ceil((N * 8) / 3) * 4).toBeGreaterThan(V8_MAX_STRING);
    const big = new Float64Array(N);
    big[0] = 1.5; big[N - 1] = -2; big[12_345_678] = NaN; big[40_000_000] = Infinity;
    const br = bridge({
      onRequest(msg, send) {
        if (msg.type === 'portfolio') send({ id: msg.id, type: 'result', result: { equity: big, again: big, n: N, name: 'big', pf: Infinity } });
      },
    });
    const c = await client(br);
    const res = await c.runInWorker('portfolio', { code: 'x' });
    expect(res.equity).toBeInstanceOf(Float64Array);
    expect(res.equity.length).toBe(N);
    expect(res.equity[0]).toBe(1.5);
    expect(res.equity[N - 1]).toBe(-2);
    expect(Number.isNaN(res.equity[12_345_678])).toBe(true);
    expect(res.equity[40_000_000]).toBe(Infinity);
    expect(res.again).toBe(res.equity);
    expect(res.pf).toBe(Infinity);
    expect(res.name).toBe('big');
    // the result went as binary frames only, each at most 1 MiB of payload, the array once
    expect(br.server.texts).toBe(0);
    expect(br.server.maxFrame).toBeLessThanOrEqual(FRAME_HEADER + DEFAULT_FRAME_BYTES);
    expect(br.server.binaryBytes).toBeGreaterThan(N * 8);
    expect(br.server.binaryBytes).toBeLessThan(N * 8 * 1.01);
    c.close();
  }, 60_000);

  test('a send failure on BB becomes an error for that job, and the session keeps working', async () => {
    let failNext = true, sentFrames = 0;
    const br = bridge({
      beforeServerSend(data) {
        if (typeof data === 'string') return;
        sentFrames++;
        if (failNext && sentFrames === 3) { failNext = false; throw new RangeError('Invalid string length'); }
      },
      senderOpts: { frameBytes: 1024 },
      onRequest(msg, send) { send({ id: msg.id, type: 'result', result: { equity: new Float64Array(2000).fill(msg.id) } }); },
    });
    const c = await client(br);
    const err = await c.runInWorker('portfolio', { code: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(BBError);
    expect(err.code).toBe('remote');
    expect(err.sendFailed).toBe(true);
    expect(err.message).toContain('Invalid string length');
    // the half-sent message was dropped: the next job answers normally
    const ok = await c.runInWorker('portfolio', { code: 'x' });
    expect(ok.equity.length).toBe(2000);
    expect(ok.equity[0]).toBe(2);
    c.close();
  });

  test('over the per-message guard: a clear error, nothing sent', async () => {
    const br = bridge({
      senderOpts: { maxBytes: 64 * 1024 },
      onRequest(msg, send) { send({ id: msg.id, type: 'result', result: { a: new Float64Array(100_000) } }); },
    });
    const c = await client(br);
    const err = await c.runInWorker('run', { code: 'x' }).catch((e) => e);
    expect(err.code).toBe('remote');
    expect(err.message).toMatch(/over the 0\.1 MB one message may carry/);
    expect(br.server.binaries).toBe(0);
    c.close();
  });

  test('a client without binary support (wire 1) gets an error instead of a giant JSON string', async () => {
    const br = bridge({
      wire: 1,
      senderOpts: { maxTextChars: 10_000 },
      onRequest(msg, send) {
        if (msg.type === 'loadPanel') send({ id: msg.id, type: 'result', result: { c: [new Float64Array(5000)] } });
        else send({ id: msg.id, type: 'result', result: { small: Float64Array.from([1, NaN]) } });
      },
    });
    const c = await client(br);
    const err = await c.loadPanel({ members: [] }).catch((e) => e);
    expect(err.code).toBe('remote');
    expect(err.message).toMatch(/Reload the page/);
    const small = await c.runInWorker('run', { code: 'x' });
    expect(Number.isNaN(small.small[1])).toBe(true); // small replies still go as JSON text
    expect(br.server.binaries).toBe(0);
    c.close();
  });

  test('a reply bb.js cannot read fails its job instead of hanging', async () => {
    const br = bridge({
      onRequest(msg) {
        const [f] = packFrames({ id: msg.id, type: 'result', result: { x: 1 } }, { seq: 1, id: msg.id });
        br.server.send(f.subarray(0, f.byteLength - 2)); // truncated frame
      },
    });
    const c = await client(br);
    const err = await c.runInWorker('run', { code: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(BBError);
    expect(err.readFailed).toBe(true);
    c.close();
  });

  test('big requests go to BB as binary frames, small ones as JSON; panel summaries and trade pages', async () => {
    const br = bridge({
      onRequest(msg, send) {
        if (msg.type === 'loadPanel') send({ id: msg.id, type: 'result', result: { remote: { key: 'k1' }, summary: msg.summary === true, symbols: ['A'], t: Float64Array.from([1, 2]) } });
        else if (msg.type === 'trades') send({ id: msg.id, type: 'result', result: { key: msg.key, total: 3, offset: msg.offset, trades: [{ id: 3 }] } });
        else send({ id: msg.id, type: 'result', result: { got: msg.bars ? msg.bars.c.length : -1, ref: msg.panelRef ?? null, tok: msg.token } });
      },
    });
    const c = await client(br);
    const bars = { t: new Float64Array(20_000), c: Float64Array.from({ length: 20_000 }, (_, i) => i) };
    const r1 = await c.runInWorker('run', { bars, code: 'x' });
    expect(r1.got).toBe(20_000);
    expect(r1.tok).toBe('tok');
    expect(br.server.requests.at(-1).binary).toBe(true);
    expect(br.server.requests.at(-1).msg.bars.c[19_999]).toBe(19_999);
    const r2 = await c.runInWorker('portfolio', { panelRef: { key: 'k1', universe: { pointInTime: 'sp500' } }, code: 'x' });
    expect(r2.ref.key).toBe('k1');
    expect(br.server.requests.at(-1).binary).toBe(false);
    const sum = await c.loadPanel({ pointInTime: 'sp500', members: [] }, null, { summary: true });
    expect(sum.summary).toBe(true);
    expect(sum.t).toBeInstanceOf(Float64Array);
    const page = await c.trades('t1', 2);
    expect(page).toEqual({ key: 't1', total: 3, offset: 2, trades: [{ id: 3 }] });
    c.close();
  });
});
