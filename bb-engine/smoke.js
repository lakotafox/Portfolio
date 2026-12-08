// End-to-end smoke test against a running BB engine, using the WEBSITE's own client (src/backtest-beast/remote/bb.js):
//   deno run --allow-net smoke.js --url=http://127.0.0.1:8787 --pin=1234 [--combos=100]
// Steps: /status, wrong PIN, right PIN, WS open, loadBars BTCUSDT 1d (Binance), run the SMA crossover preset,
// a 100-combination optimize, a 5,000-run Monte Carlo and a walk-forward, printing timings.

import { connectBB } from '../src/backtest-beast/remote/bb.js';
import { PRESETS } from '../src/backtest-beast/presets/index.js';
import { parseArgs } from './config.js';

const args = parseArgs(Deno.args);
const url = String(args.url || 'http://127.0.0.1:8787');
const pin = String(args.pin || '');
const ms = (t0) => `${(performance.now() - t0).toFixed(0)} ms`;

const status = await (await fetch(`${url}/status`)).json();
console.log('status', status);

const wrong = await fetch(`${url}/auth`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: pin === '0000' ? '1111' : '0000' }) });
console.log('wrong PIN ->', wrong.status, await wrong.json());

let t0 = performance.now();
const bb = await connectBB(pin, { where: { online: true, url }, storage: null });
console.log(`connected (auth + WS) in ${ms(t0)}`);

t0 = performance.now();
const SYM = String(args.symbol || 'BTCUSDT'), IV = String(args.interval || '1d'), SRC = String(args.source || 'binance');
const bars = await bb.loadBars({ source: SRC, symbol: SYM, interval: IV }, (f, text) => text && Deno.stdout.writeSync(new TextEncoder().encode(`\r  ${text}          `)));
console.log(`\nloadBars ${SRC} ${SYM} ${IV}: ${bars.t.length} bars ${new Date(bars.t[0]).toISOString().slice(0, 10)}..${new Date(bars.t[bars.t.length - 1]).toISOString().slice(0, 10)} in ${ms(t0)}`);
t0 = performance.now();
const again = await bb.loadBars({ source: SRC, symbol: SYM, interval: IV });
console.log(`loadBars again (disk cache + tail): ${again.t.length} bars in ${ms(t0)}`);

const sma = PRESETS.find((p) => p.id === 'sma-cross');
const config = { initialCapital: 10000, commissionPct: 0.001, slippagePct: 0.0005 };
t0 = performance.now();
const run = await bb.runInWorker('run', { bars, code: sma.code, params: {}, config });
console.log(`run SMA crossover: ${run.trades.length} trades, total return ${(run.metrics.totalReturn * 100).toFixed(1)} %, sharpe ${run.metrics.sharpe.toFixed(2)}, max DD ${(run.metrics.maxDrawdown * 100).toFixed(1)} % in ${ms(t0)} (engine ${run.ms?.toFixed?.(1)} ms)`);

const combos = Number(args.combos || 100);
const side = Math.round(Math.sqrt(combos));
const grid = { fast: { from: 5, to: 5 + (side - 1) * 3, step: 3 }, slow: { from: 40, to: 40 + (Math.ceil(combos / side) - 1) * 10, step: 10 } };
t0 = performance.now();
let lastP = null;
const opt = await bb.runInWorker('optimize', { bars, code: sma.code, params: {}, config, options: { grid, objective: 'sharpe', isFraction: 0.7 } }, (d, t) => { lastP = [d, t]; });
console.log(`optimize ${opt.trials} combinations: best ${JSON.stringify(opt.best?.params)} sharpe ${opt.best?.metrics.sharpe.toFixed(2)}, OOS sharpe ${opt.oos?.metrics.sharpe.toFixed(2)}, DSR ${opt.deflatedSharpe?.toFixed(3)}, split ${JSON.stringify(opt.split)} in ${ms(t0)} (last progress ${lastP})`);

t0 = performance.now();
const mc = await bb.runInWorker('monteCarlo', { options: { result: run, runs: 20000, method: 'bootstrap' } });
console.log(`monteCarlo ${mc.runs} runs: final equity p5 ${mc.finalEquity.p5.toFixed(0)} p50 ${mc.finalEquity.p50.toFixed(0)}, probRuin ${mc.probRuin.toFixed(3)}, split ${JSON.stringify(mc.split)} in ${ms(t0)}`);

t0 = performance.now();
const wf = await bb.runInWorker('walkForward', { bars, code: sma.code, params: {}, config, options: { grid, trainBars: Math.floor(bars.t.length / 5), testBars: Math.floor(bars.t.length / 20), objective: 'sharpe' } });
console.log(`walkForward ${wf.windows.length} windows: OOS CAGR ${(wf.metrics.cagr * 100).toFixed(1)} %, efficiency ${wf.efficiency?.toFixed?.(2)}, split ${JSON.stringify(wf.split)} in ${ms(t0)}`);

// cancel: a strategy that never ends
const hang = bb.runInWorker('run', { bars: null, code: 'export function strategy({ data }) { for (;;) {} }', config });
setTimeout(() => hang.cancel(), 300);
const err = await hang.catch((e) => e);
console.log(`cancel a hung strategy: ${err.cancelled ? 'cancelled' : 'NOT cancelled: ' + err.message}`);
const after = await (await fetch(`${url}/status`)).json();
console.log('status after', { jobs: after.jobs, busyWorkers: after.busyWorkers, poolSize: after.poolSize, cacheSize: after.cacheSize });
const sr = await bb.searchSymbols('apple');
console.log(`searchSymbols("apple"): ${sr.length} results, first ${sr[0]?.symbol} (${sr[0]?.source})`);
bb.close();
