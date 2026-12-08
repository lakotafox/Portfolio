import { describe, expect, test } from 'bun:test';
import { makeBBHandler, sha256Hex, keyMatches, cleanTunnelUrl, ONLINE_MS } from '../netlify/functions/bb.mjs';

const KEY = 'runner-key-0123456789abcdef';
const env = { BB_RUNNER_KEY_SHA256: sha256Hex(KEY) };

function memStore() {
  const m = new Map();
  return {
    m,
    get: async (k, opts) => (m.has(k) ? (opts?.type === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null),
    setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); },
  };
}

const announceReq = (body, key = KEY) => new Request('https://khabefox.com/.netlify/functions/bb/announce', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-bb-runner-key': key } : {}) }, body: JSON.stringify(body),
});
const whereReq = () => new Request('https://khabefox.com/api/bb/where');

describe('bb.mjs', () => {
  test('announce stores the record, where returns it online', async () => {
    let t = 1_700_000_000_000;
    const store = memStore();
    const h = makeBBHandler({ store, env, now: () => t });
    const r = await h(announceReq({ url: 'https://abc-def.trycloudflare.com/', threads: 24, ramGB: 128, version: '2.0.0' }));
    expect(r.status).toBe(200);
    const w = await (await h(whereReq())).json();
    expect(w).toEqual({ url: 'https://abc-def.trycloudflare.com', online: true, threads: 24, ramGB: 128, version: '2.0.0', at: t });
    t += ONLINE_MS - 1;
    expect((await (await h(whereReq())).json()).online).toBe(true);
    t += 1;
    expect((await (await h(whereReq())).json()).online).toBe(false); // no heartbeat for 3 min
  });

  test('wrong or missing runner key -> 401, nothing stored', async () => {
    const store = memStore();
    const h = makeBBHandler({ store, env });
    expect((await h(announceReq({ url: 'https://a.trycloudflare.com' }, 'wrong'))).status).toBe(401);
    expect((await h(announceReq({ url: 'https://a.trycloudflare.com' }, null))).status).toBe(401);
    expect(store.m.size).toBe(0);
  });

  test('not configured -> 503', async () => {
    const h = makeBBHandler({ store: memStore(), env: {} });
    expect((await h(announceReq({ url: 'https://a.trycloudflare.com' }))).status).toBe(503);
  });

  test('only trycloudflare https URLs are accepted', async () => {
    const h = makeBBHandler({ store: memStore(), env });
    for (const url of ['http://a.trycloudflare.com', 'https://evil.com', 'https://trycloudflare.com', 'https://a.trycloudflare.com.evil.com', 'javascript:alert(1)', 'https://u:p@a.trycloudflare.com']) {
      expect((await h(announceReq({ url }))).status).toBe(400);
    }
    expect(cleanTunnelUrl('https://A-b.trycloudflare.com/x?y')).toBe('https://a-b.trycloudflare.com');
  });

  test('where before any announce, bad methods, unknown route', async () => {
    const h = makeBBHandler({ store: memStore(), env });
    expect(await (await h(whereReq())).json()).toEqual({ url: null, online: false, threads: null, ramGB: null, version: null, at: null });
    expect((await h(new Request('https://x/api/bb/where', { method: 'POST' }))).status).toBe(405);
    expect((await h(new Request('https://x/api/bb/announce'))).status).toBe(405);
    expect((await h(new Request('https://x/api/bb/other'))).status).toBe(404);
  });

  test('numbers are sanitized', async () => {
    const store = memStore();
    const h = makeBBHandler({ store, env });
    await h(announceReq({ url: 'https://a.trycloudflare.com', threads: 'lots', ramGB: -1, version: 7 }));
    const w = await (await h(whereReq())).json();
    expect([w.threads, w.ramGB, w.version]).toEqual([null, null, null]);
  });

  test('keyMatches is hash based', () => {
    expect(keyMatches(KEY, env.BB_RUNNER_KEY_SHA256.toUpperCase())).toBe(true);
    expect(keyMatches(KEY, 'zz')).toBe(false);
    expect(keyMatches('', env.BB_RUNNER_KEY_SHA256)).toBe(false);
  });
});
