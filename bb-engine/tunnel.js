// Cloudflare quick tunnel + announce (CONTRACT.md section 16). BB opens no inbound port: cloudflared dials out and
// gives us a random https://<words>.trycloudflare.com URL, which the server announces to the website:
//   POST https://khabefox.com/api/bb/announce   header x-bb-runner-key: <secret from <config>/runner.key>
//   body { url, threads, ramGB, version }
// The announce repeats every 60 s as the heartbeat. If cloudflared exits it is restarted (backoff 2 s .. 60 s) and the
// new URL is announced as soon as it is printed.
//
// spawn / fetch / timers are injectable so the logic is tested under bun without a real cloudflared.

export const ANNOUNCE_URL = 'https://khabefox.com/api/bb/announce';
export const HEARTBEAT_MS = 60_000;

const URL_RE = /https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.trycloudflare\.com\b/gi;

/** The quick-tunnel URL in a chunk of cloudflared output, or null ("api.trycloudflare.com" is its API, not a tunnel). */
export function parseTunnelUrl(text) {
  for (const m of String(text ?? '').matchAll(URL_RE)) {
    const sub = m[1].toLowerCase();
    if (sub === 'api' || sub === 'www') continue;
    return `https://${sub}.trycloudflare.com`;
  }
  return null;
}

/** Restart delay after the n-th consecutive failure (n >= 1). */
export function backoffMs(n) {
  return Math.min(60_000, 2000 * 2 ** Math.max(0, n - 1));
}

/**
 * Line splitter for a byte stream: feed(chunk) -> complete lines.
 */
export function lineSplitter() {
  let buf = '';
  const dec = new TextDecoder();
  return (chunk) => {
    buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    if (buf.length > 65536) buf = buf.slice(-65536);
    return lines;
  };
}

/**
 * POST the announce. Never throws: returns { ok, status, error? }.
 */
export async function announce({ url, info, runnerKey, endpoint = ANNOUNCE_URL, fetch: f = globalThis.fetch }) {
  try {
    const res = await f(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bb-runner-key': runnerKey },
      body: JSON.stringify({ url, ...info, runnerKey }),   // in the body: Netlify drops the custom header
    });
    return { ok: res.ok, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, error: e && e.message ? e.message : String(e) };
  }
}

/**
 * Keep a quick tunnel up and announced.
 * @param {{ port:number, runnerKey:string|null, info:()=>object, cloudflared?:string, endpoint?:string,
 *           spawn?:(cmd:string, args:string[]) => { lines: AsyncIterable<string>, status: Promise<{code:number}>, kill:()=>void },
 *           fetch?:Function, setTimeout?:Function, clearTimeout?:Function, setInterval?:Function, clearInterval?:Function,
 *           log?:(msg:string)=>void, heartbeatMs?:number }} opts
 * @returns {{ stop:()=>void, state:()=>({url:string|null, restarts:number, lastAnnounce:object|null}), done:Promise<void> }}
 */
export function startTunnel(opts) {
  const {
    port, runnerKey, info, cloudflared = 'cloudflared', endpoint = ANNOUNCE_URL, spawn = denoSpawn,
    fetch: f = globalThis.fetch, log = () => {}, heartbeatMs = HEARTBEAT_MS,
  } = opts;
  const st = opts.setTimeout ?? globalThis.setTimeout, ct = opts.clearTimeout ?? globalThis.clearTimeout;
  const si = opts.setInterval ?? globalThis.setInterval, ci = opts.clearInterval ?? globalThis.clearInterval;
  let url = null, restarts = 0, fails = 0, stopped = false, child = null, lastAnnounce = null, beat = null, wait = null;

  async function sendAnnounce() {
    if (!url) return;
    if (!runnerKey) { lastAnnounce = { ok: false, error: 'no runner key (config/runner.key)' }; return; }
    lastAnnounce = { ...(await announce({ url, info: info(), runnerKey, endpoint, fetch: f })), at: Date.now() };
    if (!lastAnnounce.ok) log(`announce failed: ${lastAnnounce.error}`);
  }

  const done = (async () => {
    while (!stopped) {
      url = null;
      const startedAt = Date.now();
      try {
        child = spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`]);
      } catch (e) {
        log(`cloudflared did not start: ${e.message}`);
        child = null;
      }
      if (child) {
        for await (const line of child.lines) {
          if (url) continue;
          const found = parseTunnelUrl(line);
          if (found) {
            url = found;
            fails = 0;
            log(`tunnel up: ${url}`);
            await sendAnnounce();
            if (beat) ci(beat);
            beat = si(() => { sendAnnounce(); }, heartbeatMs);
          }
        }
        const s = await child.status.catch(() => ({ code: -1 }));
        log(`cloudflared exited (code ${s.code})`);
      }
      if (beat) { ci(beat); beat = null; }
      url = null;
      if (stopped) break;
      restarts++;
      // a tunnel that stayed up a while restarts quickly; repeated quick failures back off
      fails = Date.now() - startedAt > 120_000 ? 1 : fails + 1;
      await new Promise((r) => { wait = st(r, backoffMs(fails)); });
    }
  })();

  return {
    stop() {
      stopped = true;
      if (wait) ct(wait);
      if (beat) ci(beat);
      try { child?.kill(); } catch { /* gone */ }
    },
    state: () => ({ url, restarts, lastAnnounce }),
    announceNow: sendAnnounce,
    done,
  };
}

/** Real cloudflared via Deno.Command; merges stdout and stderr into lines (cloudflared logs to stderr). */
export function denoSpawn(cmd, args) {
  const proc = new Deno.Command(cmd, { args, stdin: 'null', stdout: 'piped', stderr: 'piped' }).spawn();
  async function* read(stream) {
    const split = lineSplitter();
    for await (const chunk of stream) for (const l of split(chunk)) yield l;
  }
  async function* merged() {
    const its = [read(proc.stdout), read(proc.stderr)].map((g) => ({ g, p: null }));
    const next = (x) => (x.p = x.g.next().then((r) => ({ x, r })));
    its.forEach(next);
    let live = its.length;
    while (live) {
      const { x, r } = await Promise.race(its.filter((i) => i.p).map((i) => i.p));
      if (r.done) { x.p = null; live--; continue; }
      next(x);
      yield r.value;
    }
  }
  return { lines: merged(), status: proc.status, kill: () => { try { proc.kill('SIGTERM'); } catch { /* exited */ } } };
}
