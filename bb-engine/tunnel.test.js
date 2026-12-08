import { describe, expect, test } from 'bun:test';
import { parseTunnelUrl, backoffMs, lineSplitter, startTunnel, announce } from './tunnel.js';

// What cloudflared 2024-2026 prints on stderr for a quick tunnel (trimmed).
const LOG = `2026-12-07T10:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee.
2026-12-07T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...
2026-12-07T10:00:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-07T10:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-12-07T10:00:01Z INF |  https://seasonal-hockey-rapid-detect.trycloudflare.com                                    |
2026-12-07T10:00:01Z INF +--------------------------------------------------------------------------------------------+`;

describe('cloudflared output', () => {
  test('finds the quick tunnel URL', () => {
    expect(parseTunnelUrl(LOG)).toBe('https://seasonal-hockey-rapid-detect.trycloudflare.com');
    const lines = LOG.split('\n');
    expect(lines.map(parseTunnelUrl).filter(Boolean)).toEqual(['https://seasonal-hockey-rapid-detect.trycloudflare.com']);
  });
  test('ignores the API host, other domains and look-alikes', () => {
    expect(parseTunnelUrl('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp')).toBe(null);
    expect(parseTunnelUrl('https://evil.com/?x=a.trycloudflare.com')).toBe(null);
    expect(parseTunnelUrl('http://plain-http.trycloudflare.com')).toBe(null);
    expect(parseTunnelUrl('https://abc.trycloudflare.com.evil.com')).toBe('https://abc.trycloudflare.com'); // host only, never the rest
    expect(parseTunnelUrl('')).toBe(null);
    expect(parseTunnelUrl('|  HTTPS://Mixed-Case.TryCloudflare.com  |')).toBe('https://mixed-case.trycloudflare.com');
  });
  test('line splitter handles chunks and CRLF', () => {
    const split = lineSplitter();
    expect(split('ab')).toEqual([]);
    expect(split(new TextEncoder().encode('c\r\nde'))).toEqual(['abc']);
    expect(split('f\n')).toEqual(['def']);
  });
  test('backoff', () => {
    expect(backoffMs(1)).toBe(2000);
    expect(backoffMs(2)).toBe(4000);
    expect(backoffMs(10)).toBe(60000);
  });
});

/** fake cloudflared: yields given lines, then exits when `exit()` is called */
function fakeProc(lines) {
  let exit;
  const status = new Promise((r) => { exit = () => r({ code: 1 }); });
  async function* gen() { for (const l of lines) yield l; await status; }
  return { proc: { lines: gen(), status, kill: () => exit() }, exit: () => exit() };
}

describe('startTunnel', () => {
  test('announces the URL with the runner key, heartbeats, restarts and re-announces', async () => {
    const calls = [];
    const fetch = async (url, init) => { calls.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; };
    const procs = [fakeProc(LOG.split('\n')), fakeProc(['INF |  https://second-tunnel-name.trycloudflare.com  |'])];
    let spawned = 0;
    const spawnArgs = [];
    let beat = null;
    const t = startTunnel({
      port: 8787, runnerKey: 'secret-key', info: () => ({ threads: 24, ramGB: 128, version: '2.0.0' }), fetch,
      spawn: (cmd, args) => { spawnArgs.push([cmd, args]); return procs[spawned++].proc; },
      setInterval: (fn) => { beat = fn; return 1; }, clearInterval: () => { beat = null; },
      setTimeout: (fn) => { fn(); return 1; }, clearTimeout: () => {},
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(spawnArgs[0]).toEqual(['cloudflared', ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8787']]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://khabefox.com/api/bb/announce');
    expect(calls[0].headers['x-bb-runner-key']).toBe('secret-key');
    // the key also rides in the body: Netlify drops the custom header before the function runs
    expect(calls[0].body).toEqual({ url: 'https://seasonal-hockey-rapid-detect.trycloudflare.com', threads: 24, ramGB: 128, version: '2.0.0', runnerKey: 'secret-key' });
    expect(t.state().url).toBe('https://seasonal-hockey-rapid-detect.trycloudflare.com');
    // heartbeat
    await beat();
    expect(calls).toHaveLength(2);
    // cloudflared dies -> restarted -> new URL announced
    procs[0].exit();
    await new Promise((r) => setTimeout(r, 10));
    expect(spawned).toBe(2);
    expect(t.state().restarts).toBe(1);
    expect(calls[calls.length - 1].body.url).toBe('https://second-tunnel-name.trycloudflare.com');
    t.stop();
    await t.done;
  });

  test('no runner key: tunnel runs but nothing is announced', async () => {
    const calls = [];
    const p = fakeProc(LOG.split('\n'));
    const t = startTunnel({
      port: 1, runnerKey: null, info: () => ({}), fetch: async () => { calls.push(1); return { ok: true }; },
      spawn: () => p.proc, setInterval: () => 1, clearInterval: () => {},
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(0);
    expect(t.state().lastAnnounce.ok).toBe(false);
    t.stop();
    await t.done;
  });

  test('announce never throws', async () => {
    const r = await announce({ url: 'https://a.trycloudflare.com', info: {}, runnerKey: 'k', fetch: async () => { throw new Error('offline'); } });
    expect(r).toEqual({ ok: false, status: 0, error: 'offline' });
  });
});
