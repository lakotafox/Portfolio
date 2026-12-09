// Spot checks of the minute, forex and VX stores through the real loaders (no engine, no PIN). Run on BB as an admin:
//   set DENO_DIR=E:\bbtmp\deno-dir
//   E:\backtest-beast\bin\deno.exe run --allow-read=E:\backtest-beast,E:\bbtmp --allow-write=E:\bbtmp\verify-cache
//     --allow-net E:\backtest-beast\app\bb-engine\bulk\verify-minute.js
//     [--cache=E:\bbtmp\verify-cache] [--stores=E:\backtest-beast\cache] [--histdata=E:\bbtmp\forex-build\csv]
// Prints one JSON report. Yahoo is called directly (User-Agent Mozilla/5.0), its bars cached under --cache.
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createDataService } from '../data-service.js';
import { parseArgs } from '../config.js';

const args = parseArgs(Deno.args);
const stores = args.stores || 'E:\\backtest-beast\\cache';
const cacheDir = args.cache || 'E:\\bbtmp\\verify-cache';
const histdata = args.histdata || 'E:\\bbtmp\\forex-build\\csv';
const svc = await createDataService({
  cacheDir, configDir: join(cacheDir, 'no-config'), install: false,
  bulkDir: join(stores, 'bulk'), minuteDir: join(stores, 'minute'), forexDir: join(stores, 'forex-m1'), vxDir: join(stores, 'vx'),
});
if (!svc.minute || !svc.forexM1 || !svc.vx) throw new Error(`stores missing under ${stores}: minute ${svc.minute}, forex ${svc.forexM1}, vx ${svc.vx}`);
const { loadBars } = await import('../../src/backtest-beast/data/index.js');
const { resampleMinutes } = await import('../../src/backtest-beast/data/minute-store.js');
const deps = svc.deps();

const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const day = (t) => new Date(t).toISOString().slice(0, 10);
const r = (x, d = 4) => (Number.isFinite(x) ? +x.toFixed(d) : x);
const report = {};
const time = async (label, fn) => { const t0 = performance.now(); try { const v = await fn(); report[label] = { ...v, ms: Math.round(performance.now() - t0) }; } catch (e) { report[label] = { error: e.message, ms: Math.round(performance.now() - t0) }; } };
const manifest = async (name) => { try { const t = (await readFile(join(stores, name, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, '').trim(); return JSON.parse(t.startsWith('{') && t.includes('\n{') ? t.split('\n')[0] : t); } catch (e) { return { error: e.message }; } };
const cols = (b, a, z) => ({ m: Array.from(b.t.slice(a, z), (t) => t / 60000), o: b.o.slice(a, z), h: b.h.slice(a, z), l: b.l.slice(a, z), c: b.c.slice(a, z), v: b.v.slice(a, z) });

report.stores = { minute: await manifest('minute'), forex: await manifest('forex-m1'), vx: await manifest('vx') };

await time('LEH_2008_09_12', async () => {
  const q = { source: 'minute', symbol: 'LEH', interval: '1m', from: Date.UTC(2008, 8, 12), to: Date.UTC(2008, 8, 12, 23, 59) };
  const b = await loadBars(q, undefined, deps);
  const ext = await loadBars({ ...q, session: 'extended' }, undefined, deps);
  const d = await loadBars({ source: 'minute', symbol: 'LEH', interval: '1d', from: Date.UTC(2008, 8, 8), to: Date.UTC(2008, 8, 17, 23) }, undefined, deps);
  const n = b.t.length;
  return {
    regularBars: n, first: `${iso(b.t[0])} UTC`, last: `${iso(b.t[n - 1])} UTC`, lastClose: r(b.c[n - 1]), knownClose: 3.65,
    diffFromKnown: r(b.c[n - 1] - 3.65), dayHigh: r(Math.max(...b.h)), dayLow: r(Math.min(...b.l)), regularVolume: b.v.reduce((s, x) => s + x, 0),
    extendedBars: ext.t.length, extendedLast: `${iso(ext.t[ext.t.length - 1])} UTC`, extendedLastClose: r(ext.c[ext.t.length - 1]),
    daily: Array.from(d.t, (t, i) => ({ date: day(t), o: r(d.o[i]), h: r(d.h[i]), l: r(d.l[i]), c: r(d.c[i]), v: d.v[i] })),
    delisted: b.delisted, lastDate: b.lastDate, splitsApplied: d.splitsApplied, warnings: b.warnings,
  };
});

await time('AAPL_2024_01_02_vs_Yahoo', async () => {
  const b = await loadBars({ source: 'minute', symbol: 'AAPL', interval: '1m', from: Date.UTC(2024, 0, 2), to: Date.UTC(2024, 0, 2, 23, 59) }, undefined, deps);
  const R = resampleMinutes(cols(b, 0, b.t.length), { size: 1440, anchor: 0, tz: 'ny', session: [570, 960], stampShift: 570 });
  const d = await loadBars({ source: 'minute', symbol: 'AAPL', interval: '1d', from: Date.UTC(2018, 11, 31), to: Date.UTC(2024, 0, 3, 23) }, undefined, deps);
  const raw = await loadBars({ source: 'minute', symbol: 'AAPL', interval: '1d', adjusted: false, from: Date.UTC(2018, 11, 31), to: Date.UTC(2024, 0, 3, 23) }, undefined, deps);
  const y = await svc.yahooBars('AAPL', '1d');
  const yAt = (iso10) => { const j = y.body.t.findIndex((t) => day(t) === iso10); return j < 0 ? null : { o: r(y.body.o[j]), h: r(y.body.h[j]), l: r(y.body.l[j]), c: r(y.body.c[j]), adjc: r(y.body.adjc[j]), v: y.body.v[j] }; };
  const at = (B, iso10) => { const i = Array.from(B.t).findIndex((t) => day(t) === iso10); return i < 0 ? null : { o: r(B.o[i]), h: r(B.h[i]), l: r(B.l[i]), c: r(B.c[i]), v: B.v[i] }; };
  const Y = yAt('2024-01-02'), M = { o: r(R.o[0]), h: r(R.h[0]), l: r(R.l[0]), c: r(R.c[0]), v: R.v[0] };
  return {
    minuteBars: b.t.length, resampledFrom1m: { time: `${iso(R.t[0])} UTC`, ...M }, dailyFile: at(d, '2024-01-02'), yahoo: Y,
    diff: { o: r(M.o - Y.o), h: r(M.h - Y.h), l: r(M.l - Y.l), c: r(M.c - Y.c), volumePct: r((M.v / Y.v - 1) * 100, 2) },
    lastRegularBar: { time: `${iso(b.t[b.t.length - 1])} UTC`, c: r(b.c[b.t.length - 1]) },
    split2019: { date: '2019-01-02', splitAdjusted: at(d, '2019-01-02'), raw: at(raw, '2019-01-02'), yahoo: yAt('2019-01-02') },
    splitsApplied: d.splitsApplied, warnings: d.warnings,
  };
});

await time('AAPL_1m_newest_cap', async () => {
  const b = await loadBars({ source: 'minute', symbol: 'AAPL', interval: '1m', session: 'extended' }, undefined, deps);
  return { bars: b.t.length, first: iso(b.t[0]), last: iso(b.t[b.t.length - 1]), capped: b.window.capped, warning: b.warnings.find((w) => /capped/.test(w)) ?? null };
});
await time('SPY_5m_2008', async () => {
  const b = await loadBars({ source: 'minute', symbol: 'SPY', interval: '5m', from: Date.UTC(2008, 0, 1), to: Date.UTC(2008, 11, 31, 23) }, undefined, deps);
  return { bars: b.t.length, first: iso(b.t[0]), last: iso(b.t[b.t.length - 1]) };
});
for (const s of ['TWTR', 'SIVB', 'BBBY', 'ENE']) {
  await time(`dead_${s}`, async () => {
    const b = await loadBars({ source: 'minute', symbol: s, interval: '1d' }, undefined, deps);
    return { bars: b.t.length, first: day(b.t[0]), last: day(b.t[b.t.length - 1]), lastClose: r(b.c[b.t.length - 1]), delisted: b.delisted, warnings: b.warnings.slice(0, 3) };
  });
}

await time('EURUSD_2023_03_01_13UTC', async () => {
  const b = await loadBars({ source: 'forex-m1', symbol: 'EURUSD', interval: '1m', from: Date.UTC(2023, 2, 1, 13), to: Date.UTC(2023, 2, 1, 13, 59) }, undefined, deps);
  const h = await loadBars({ source: 'forex-m1', symbol: 'EURUSD', interval: '1h', from: Date.UTC(2023, 2, 1, 13), to: Date.UTC(2023, 2, 1, 13) }, undefined, deps);
  // raw HistData: 13:00 UTC = 08:00 EST (winter: HistData's clock has no summer-time hour to remove)
  const text = await readFile(join(histdata, 'EURUSD', 'DAT_ASCII_EURUSD_M1_2023.csv'), 'utf8');
  const raw = text.split('\n').filter((l) => l.startsWith('20230301 08')).map((l) => l.trim().split(';'));
  const first = raw[0], last = raw[raw.length - 1];
  return {
    bars: b.t.length, firstBar: { time: `${iso(b.t[0])} UTC`, o: b.o[0], h: b.h[0], l: b.l[0], c: b.c[0] },
    rawFirstLine: first.join(';'), rawLines: raw.length,
    lastBar: { time: `${iso(b.t[b.t.length - 1])} UTC`, c: b.c[b.t.length - 1] }, rawLastLine: last.join(';'),
    hourBar: { time: `${iso(h.t[0])} UTC`, o: h.o[0], h: h.h[0], l: h.l[0], c: h.c[0] },
    rawHour: { o: +first[1], h: Math.max(...raw.map((x) => +x[2])), l: Math.min(...raw.map((x) => +x[3])), c: +last[4] },
    match: b.o[0] === +first[1] && b.c[b.t.length - 1] === +last[4] && b.t.length === raw.length,
  };
});
await time('XAUUSD_1d_2024', async () => {
  const b = await loadBars({ source: 'forex-m1', symbol: 'XAUUSD', interval: '1d', from: Date.UTC(2024, 0, 1), to: Date.UTC(2024, 11, 31) }, undefined, deps);
  return { bars: b.t.length, first: iso(b.t[0]), last: iso(b.t[b.t.length - 1]), lastClose: b.c[b.t.length - 1] };
});

await time('VX_roll_2024_02', async () => {
  const win = { from: Date.UTC(2024, 1, 7), to: Date.UTC(2024, 1, 21) };
  const none = await loadBars({ source: 'cboe-vx', symbol: 'VX', interval: '1d', adjust: 'none', ...win }, undefined, deps);
  const ratio = await loadBars({ source: 'cboe-vx', symbol: 'VX', interval: '1d', adjust: 'ratio', ...win }, undefined, deps);
  const g = await loadBars({ source: 'cboe-vx', symbol: 'VXG24', interval: '1d', ...win }, undefined, deps);
  const h = await loadBars({ source: 'cboe-vx', symbol: 'VXH24', interval: '1d', ...win }, undefined, deps);
  const full = await loadBars({ source: 'cboe-vx', symbol: 'VX', interval: '1d', adjust: 'ratio' }, undefined, deps);
  const at = (B, d) => { const i = Array.from(B.t).findIndex((t) => day(t) === d); return i < 0 ? null : r(B.c[i]); };
  const days = Array.from(none.t, day);
  return {
    days: days.map((d) => ({ date: d, vxNone: at(none, d), vxRatio: at(ratio, d), G24: at(g, d), H24: at(h, d) })),
    rolls2024: full.rolls.filter((x) => day(x.time).startsWith('2024')).map((x) => ({ date: day(x.time), measuredOn: x.measuredOn, from: x.from, to: x.to, gap: r(x.gap), gapPct: r(x.gapPct * 100, 2) })),
    fullBars: full.t.length, first: day(full.t[0]), last: day(full.t[full.t.length - 1]), lastClose: r(full.c[full.t.length - 1]), firstCloseRatioAdjusted: r(full.c[0]), warnings: full.warnings,
  };
});

console.log(JSON.stringify(report, null, 1));
