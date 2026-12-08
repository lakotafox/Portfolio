// Backtest Beast engine directory (CONTRACT.md section 16). BB (the owner's father-in-law's PC) runs a Cloudflare quick
// tunnel whose URL changes on every restart; it announces the URL here and the website asks here where BB is.
//
//   POST /api/bb/announce   header x-bb-runner-key: <secret>, body { url, threads, ramGB, version }
//                           -> stores { url, threads, ramGB, version, at } in Blobs store 'bb-engine' (strong consistency).
//                           BB repeats it every 60 s as its heartbeat.
//   GET  /api/bb/where      -> { url, online, threads, ramGB, version, at }; online = announced within the last 3 min.
//
// The runner key never lives here: env BB_RUNNER_KEY_SHA256 holds SHA-256(key) as hex, and the header's hash is
// compared with timingSafeEqual. Routes come from public/_redirects (/api/bb/announce, /api/bb/where).

import { getStore } from '@netlify/blobs';
import { createHash, timingSafeEqual } from 'node:crypto';

export const ONLINE_MS = 3 * 60 * 1000;
const RECORD_KEY = 'current';
const MAX_BODY = 4096;

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/** Hex SHA-256 of a string. */
export const sha256Hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

/** Constant-time check of a runner key against the configured hex hash. */
export function keyMatches(key, expectedHex) {
  if (typeof key !== 'string' || !key || typeof expectedHex !== 'string') return false;
  const want = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(want)) return false;
  const a = Buffer.from(sha256Hex(key), 'hex');
  const b = Buffer.from(want, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Only https URLs on an allowed host suffix (default: Cloudflare quick tunnels), origin only. */
export function cleanTunnelUrl(raw, suffixes = ['trycloudflare.com']) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  if (!suffixes.some((s) => host.endsWith(`.${s}`) && host.length > s.length + 1)) return null;
  return `https://${host}`;
}

const numOrNull = (x, max) => { const n = Number(x); return x != null && Number.isFinite(n) && n >= 0 && n <= max ? n : null; };

/**
 * @param {{ store: { get(key:string, opts:{type:'json'}):Promise<any>, setJSON(key:string, value:any):Promise<any> },
 *           env: Record<string,string|undefined>, now?: () => number }} deps
 */
export function makeBBHandler({ store, env, now = () => Date.now() }) {
  return async function handle(req) {
    const path = new URL(req.url).pathname.replace(/\/+$/, '');
    const route = path.endsWith('/announce') ? 'announce' : path.endsWith('/where') ? 'where' : null;

    if (route === 'where') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: 'GET only' });
      let rec = null;
      try { rec = await store.get(RECORD_KEY, { type: 'json' }); } catch { return json(503, { error: 'storage unavailable' }); }
      if (!rec || !rec.url) return json(200, { url: null, online: false, threads: null, ramGB: null, version: null, at: null });
      const at = Number(rec.at) || 0;
      return json(200, { url: rec.url, online: now() - at < ONLINE_MS, threads: rec.threads ?? null, ramGB: rec.ramGB ?? null, version: rec.version ?? null, at });
    }

    if (route === 'announce') {
      if (req.method !== 'POST') return json(405, { error: 'POST only' });
      if (new URL(req.url).searchParams.get('diag') === '1') {   // temporary: header NAMES and hash prefixes only
        const h = req.headers.get('x-bb-runner-key');
        const e = String(env.BB_RUNNER_KEY_SHA256 || '');
        return json(200, { diag: true, headerNames: [...req.headers.keys()].sort(), keyHeaderLen: h ? h.length : 0,
          keyHashPrefix: h ? sha256Hex(h).slice(0, 6) : null, envLen: e.length, envPrefix: e.trim().slice(0, 6) });
      }
      const expected = env.BB_RUNNER_KEY_SHA256;
      if (!expected) return json(503, { error: 'BB_RUNNER_KEY_SHA256 is not set' });
      if (!keyMatches(req.headers.get('x-bb-runner-key'), expected)) {
        // temporary diagnostics (hash prefixes only, never the key): why does a correct key fail live?
        if (req.headers.get('x-bb-debug') === 'hashes') {
          const h = req.headers.get('x-bb-runner-key');
          return json(401, { error: 'bad runner key', gotHeader: typeof h === 'string', headerLen: h ? h.length : 0,
            headerHashPrefix: h ? sha256Hex(h).slice(0, 6) : null, expectedLen: expected.length, expectedPrefix: expected.trim().slice(0, 6) });
        }
        return json(401, { error: 'bad runner key' });
      }
      let body;
      try {
        const text = await req.text();
        if (text.length > MAX_BODY) return json(413, { error: 'body too large' });
        body = JSON.parse(text);
      } catch { return json(400, { error: 'send JSON' }); }
      const suffixes = (env.BB_ALLOWED_HOST_SUFFIXES || 'trycloudflare.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const url = cleanTunnelUrl(body && body.url, suffixes);
      if (!url) return json(400, { error: 'url must be https://<name>.trycloudflare.com' });
      const record = {
        url,
        threads: numOrNull(body.threads, 4096),
        ramGB: numOrNull(body.ramGB, 65536),
        version: typeof body.version === 'string' ? body.version.slice(0, 40) : null,
        at: now(),
      };
      try { await store.setJSON(RECORD_KEY, record); } catch { return json(503, { error: 'storage unavailable' }); }
      return json(200, { ok: true, ...record });
    }

    return json(404, { error: 'not found' });
  };
}

// The store is made per request: Netlify hands each invocation its own short-lived Blobs access.
export default async (req) => {
  const store = getStore({ name: 'bb-engine', consistency: 'strong' });
  return makeBBHandler({ store, env: process.env })(req);
};
