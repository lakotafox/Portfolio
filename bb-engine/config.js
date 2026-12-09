// Paths and settings for the BB engine.
//
// Root folder (everything BB writes lives under it):
//   Windows default  E:\backtest-beast        (cache\, config\, logs\)
//   elsewhere        the current directory    (./cache, ./config)
// Overrides: --root=<dir>. Settings come from <root>/config/bb.json (all optional) and command-line flags:
//   { "port": 8787, "jobWallMinutes": 30, "poolSize": null, "tunnel": true, "cloudflared": "cloudflared",
//     "announceUrl": "https://khabefox.com/api/bb/announce", "allowedOrigins": [] }
//   flags: --root=DIR --port=N --pool-size=N --wall-min=N --no-tunnel --cloudflared=PATH --announce-url=URL

import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

export const VERSION = '2.0.0';
export const DEFAULT_PORT = 8787;
export const DEFAULT_ORIGINS = [
  'https://khabefox.com', 'https://www.khabefox.com', 'https://lakotafox.com', 'https://www.lakotafox.com',
  'http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:4173', 'http://127.0.0.1:4173',
];

/**
 * RAM in GB from Deno.systemMemoryInfo(). On Windows Deno reports `available: 0` (it fills only total and free, free =
 * the OS's available physical memory), on Linux `available` is the right figure and `free` excludes the page cache.
 * @param {{total?:number, free?:number, available?:number}|null} m
 */
export function memoryGB(m) {
  const GB = 1024 ** 3;
  if (!m || !(m.total > 0)) return { ramGB: null, freeRamGB: null };
  const free = m.available > 0 ? m.available : m.free;
  return { ramGB: +(m.total / GB).toFixed(1), freeRamGB: Number.isFinite(free) && free >= 0 ? +(free / GB).toFixed(1) : null };
}

export function isWindows() {
  return globalThis.Deno?.build?.os === 'windows' || globalThis.process?.platform === 'win32';
}

export function defaultRoot() {
  return isWindows() ? 'E:\\backtest-beast' : '.';
}

/** Parse --key=value / --flag arguments. */
export function parseArgs(argv = []) {
  const out = {};
  for (const a of argv) {
    const m = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/i.exec(a);
    if (!m) continue;
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

const posInt = (x) => { const n = Number(x); return Number.isInteger(n) && n > 0 ? n : null; };

/**
 * Resolve the settings from flags + <root>/config/bb.json.
 * @returns {Promise<{root:string, cacheDir:string, configDir:string, port:number, poolSize:number|null, wallMs:number,
 *   tunnel:boolean, cloudflared:string, announceUrl:string, allowedOrigins:string[]}>}
 */
export async function loadSettings(args = {}) {
  const root = typeof args.root === 'string' && args.root ? args.root : defaultRoot();
  const configDir = join(root, 'config');
  let file = {};
  try { file = JSON.parse(await readFile(join(configDir, 'bb.json'), 'utf8')) || {}; } catch { /* optional */ }
  const port = posInt(args.port) ?? posInt(file.port) ?? DEFAULT_PORT;
  const wallMin = Number(args['wall-min'] ?? file.jobWallMinutes ?? 30);
  return {
    root,
    cacheDir: join(root, 'cache'),
    configDir,
    port,
    poolSize: posInt(args['pool-size']) ?? posInt(file.poolSize),
    wallMs: Number.isFinite(wallMin) && wallMin > 0 ? wallMin * 60_000 : 30 * 60_000,
    tunnel: args['no-tunnel'] ? false : file.tunnel !== false,
    cloudflared: typeof args.cloudflared === 'string' ? args.cloudflared : file.cloudflared || 'cloudflared',
    announceUrl: typeof args['announce-url'] === 'string' ? args['announce-url'] : file.announceUrl || 'https://khabefox.com/api/bb/announce',
    allowedOrigins: [...DEFAULT_ORIGINS, ...(Array.isArray(file.allowedOrigins) ? file.allowedOrigins.filter((x) => typeof x === 'string') : [])],
  };
}
