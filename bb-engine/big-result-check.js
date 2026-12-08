// Size check for the biggest portfolio job, run ON BB without the server or a PIN (CONTRACT.md section 16):
//
//   deno run --unstable-worker-options --allow-read --allow-write=<cache> --allow-net --allow-sys=systemMemoryInfo
//     big-result-check.js [--root=E:\backtest-beast] [--cache=<writable cache dir>] [--bulk=<bulk store dir>]
//     [--preset=momentum-rotation] [--pool-size=N]
//
// Loads the point-in-time S&P 500 panel over the full history from the bulk store and runs the preset through the
// same code path as the server: createDataService().loadPanel -> pool.runJob('portfolio') in permission-less workers
// -> results.shapeResult -> sender.createSender (the server's encoder, here writing to a byte-counting socket).
// Prints what each reply weighs: the old full-panel JSON reply (what failed with "Invalid string length"), the panel
// summary, the old unbounded JSON result and the bounded binary result, with timings. --cache lets the check use a
// copy of the service's cache so it never writes into the live one.

import { join } from 'node:path';
import { createDataService } from './data-service.js';
import { createPool, defaultPoolSize, denoWorkerFactory } from './pool.js';
import { panelBytes, panelKey, panelSummary } from './panels.js';
import { shapeResult } from './results.js';
import { createSender } from './sender.js';
import { encodeWire } from './codec.js';
import { defaultRoot, parseArgs } from './config.js';
import { frameMessage, typedBytes, V8_MAX_STRING } from '../src/backtest-beast/remote/wire.js';
import { PORTFOLIO_SOURCES } from '../src/backtest-beast/presets/portfolio.js';
import { BUILTIN_UNIVERSES, toUniverse } from '../src/backtest-beast/ui/portfolio-util.js';

const args = parseArgs(Deno.args);
const root = typeof args.root === 'string' ? args.root : defaultRoot();
const cacheDir = typeof args.cache === 'string' ? args.cache : join(root, 'cache');
const bulkDir = typeof args.bulk === 'string' ? args.bulk : join(root, 'cache', 'bulk');
const presetId = typeof args.preset === 'string' ? args.preset : 'momentum-rotation';
const MB = (b) => `${(b / 1048576).toFixed(1)} MB`;
const now = () => performance.now();
const out = {};

/** The server's encoder on a socket that only counts. */
function measure(obj, wire) {
  const sock = { readyState: 1, bytes: 0, frames: 0, texts: 0, send(d) { this.frames++; if (typeof d === 'string') { this.texts++; this.bytes += d.length; } else this.bytes += d.byteLength; } };
  const logs = [];
  const send = createSender(sock, { wire, log: (m) => logs.push(m) });
  const t0 = now();
  const ok = send(obj);
  return { ok, bytes: sock.bytes, frames: sock.frames, ms: +(now() - t0).toFixed(1), error: logs[0] || null };
}

const data = await createDataService({ cacheDir, configDir: join(root, 'config'), bulkDir, log: (m) => console.log(`  [data] ${m}`) });
if (!data.bulk) throw new Error(`no bulk store at ${bulkDir}`);
const universe = toUniverse(BUILTIN_UNIVERSES.find((u) => u.pointInTime === 'sp500'));
let t0 = now(), lastPct = -1;
const panel = await data.loadPanel(universe, (f) => { const p = Math.floor(f * 10); if (p !== lastPct) { lastPct = p; console.log(`  loading ${Math.round(f * 100)} %`); } });
out.panel = {
  symbols: panel.symbols.length, bars: panel.t.length,
  from: new Date(panel.t[0]).toISOString().slice(0, 10), to: new Date(panel.t[panel.t.length - 1]).toISOString().slice(0, 10),
  bytes: panelBytes(panel), loadMs: Math.round(now() - t0), membershipSource: panel.coverage?.membershipSource ?? null,
  withPrices: panel.coverage?.withPrices, missing: panel.coverage?.missing?.length,
};
const panelJsonChars = Math.ceil(typedBytes(panel) / 3) * 4;
out.oldPanelReply = { jsonCharsAtLeast: panelJsonChars, overV8StringLimit: panelJsonChars > V8_MAX_STRING, v8Limit: V8_MAX_STRING };
out.panelReplyNow = { wire2: measure({ id: 1, type: 'result', result: panel }, 2), wire1: measure({ id: 1, type: 'result', result: panel }, 1) };
const summary = panelSummary(panel, panelKey(universe));
out.summary = measure({ id: 2, type: 'result', result: summary }, 2);

const preset = PORTFOLIO_SOURCES.find((p) => p.id === presetId);
if (!preset) throw new Error(`no portfolio preset ${presetId}`);
const size = Number(args['pool-size']) || defaultPoolSize();
const pool = createPool({ size, createWorker: denoWorkerFactory(new URL('./pool-worker.js', import.meta.url)), wallMs: 30 * 60_000 });
t0 = now();
const res = await pool.runJob('portfolio', { panel, code: preset.code, params: {}, config: { range: { from: null, to: null } } }, () => {});
out.run = { preset: presetId, ms: Math.round(now() - t0), trades: res.trades.length, totalReturn: res.metrics.totalReturn, cagr: res.metrics.cagr, sharpe: res.metrics.sharpe, maxDrawdown: res.metrics.maxDrawdown, engineMs: Math.round(res.ms) };

// before: the unbounded result as the old server sent it (one JSON string)
t0 = now();
try { const s = encodeWire({ id: 3, type: 'result', result: res }); out.before = { jsonChars: s.length, encodeMs: +(now() - t0).toFixed(1) }; }
catch (e) { out.before = { error: e.message, encodeMs: +(now() - t0).toFixed(1) }; }
out.before.binaryBytesUnbounded = frameMessage({ id: 3, type: 'result', result: res }, { seq: 1, maxBytes: 2 ** 32 - 1 }).total;

// after: bounded + correlation (results.js), then the server's encoder (binary frames, and JSON for an old client)
t0 = now();
const { result: shaped, trades: full } = shapeResult('portfolio', res, { panel });
const shapeMs = +(now() - t0).toFixed(1);
out.after = {
  shapeMs, wire2: measure({ id: 3, type: 'result', result: shaped }, 2), wire1: measure({ id: 3, type: 'result', result: shaped }, 1),
  weightSeries: shaped.weights.w.length, othersCount: shaped.weights.othersCount ?? 0, contribRows: shaped.contrib.length,
  tradesSent: shaped.trades.length, tradesTotal: shaped.tradesTotal ?? shaped.trades.length, tradesCut: !!full,
  correlation: shaped.correlation ? `${shaped.correlation.labels.length}x${shaped.correlation.labels.length}` : null,
};
pool.close();
console.log(JSON.stringify(out, null, 2));
console.log(`\nfull panel ${MB(out.panel.bytes)} -> old JSON reply >= ${(panelJsonChars / 1e6).toFixed(0)} M chars (V8 limit ${(V8_MAX_STRING / 1e6).toFixed(0)} M); summary ${MB(out.summary.bytes)}`);
console.log(`result before: ${out.before.jsonChars ? `${MB(out.before.jsonChars)} JSON` : out.before.error}; after: ${MB(out.after.wire2.bytes)} binary in ${out.after.wire2.frames} frames, encoded in ${out.after.wire2.ms} ms`);
Deno.exit(0);
