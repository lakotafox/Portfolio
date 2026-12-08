// Spot checks of the bulk store through the real loaders (no engine, no PIN). Run on BB as an admin:
//   set DENO_DIR=E:\bbtmp\deno-dir
//   E:\backtest-beast\bin\deno.exe run --allow-read=E:\backtest-beast,E:\bbtmp --allow-write=E:\bbtmp\verify-cache
//     --allow-net E:\backtest-beast\app\bb-engine\bulk\verify.js
//     [--bulk=E:\backtest-beast\cache\bulk] [--cache=E:\bbtmp\verify-cache]
// Prints one JSON report. Yahoo is called directly (User-Agent Mozilla/5.0), its bars cached under --cache.
import { createDataService } from '../data-service.js';
import { parseArgs } from '../config.js';

const args = parseArgs(Deno.args);
const bulkDir = args.bulk || 'E:\\backtest-beast\\cache\\bulk';
const cacheDir = args.cache || 'E:\\bbtmp\\verify-cache';
const svc = await createDataService({ cacheDir, configDir: `${cacheDir}\\no-config`, bulkDir, install: false });
if (!svc.bulk) throw new Error(`no bulk store at ${bulkDir}`);
const { loadBars, loadPanel, searchSymbols } = await import('../../src/backtest-beast/data/index.js');
const deps = svc.deps();

const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const ms = (s) => Date.parse(`${s}T00:00:00Z`);
const at = (b, day) => { for (let i = 0; i < b.t.length; i++) if (iso(b.t[i]) === day) return i; return -1; };
const r = (x, d = 4) => (Number.isFinite(x) ? +x.toFixed(d) : x);
const report = {};
const time = async (label, fn) => { const t0 = performance.now(); const v = await fn(); report[label] = { ...v, ms: Math.round(performance.now() - t0) }; };
const summary = (b) => ({ symbol: b.symbol, name: b.name, bars: b.t.length, first: iso(b.t[0]), last: iso(b.t[b.t.length - 1]), lastClose: r(b.c[b.c.length - 1]), adjusted: b.adjusted, delisted: b.delisted ?? null, parts: b.bulk?.parts, warnings: b.warnings });

await time('LEH', async () => {
  const b = await loadBars({ source: 'bulk', symbol: 'LEH', interval: '1d' }, undefined, deps);
  const days = ['2008-01-02', '2008-03-14', '2008-03-17', '2008-06-09', '2008-09-09', '2008-09-10', '2008-09-11', '2008-09-12', '2008-09-15', '2008-09-16', '2008-09-17'];
  const raw = await loadBars({ source: 'bulk', symbol: 'LEH', interval: '1d', adjusted: false }, undefined, deps);
  return { ...summary(b), closes2008: Object.fromEntries(days.map((d) => [d, r(b.c[at(b, d)])])), rawCloses: Object.fromEntries(days.slice(-5).map((d) => [d, r(raw.c[at(raw, d)])])) };
});
await time('ENE', async () => {
  const b = await loadBars({ source: 'bulk', symbol: 'ENE', interval: '1d', adjusted: false }, undefined, deps);
  return { ...summary(b), closes: Object.fromEntries(['2000-08-23', '2001-10-16', '2001-11-28', '2001-11-30', '2002-01-11'].map((d) => [d, r(b.c[at(b, d)])])) };
});
await time('TWTR', async () => {
  const b = await loadBars({ source: 'bulk', symbol: 'TWTR', interval: '1d', adjusted: false }, undefined, deps);
  return summary(b);
});
await time('SIVB', async () => {
  const b = await loadBars({ source: 'bulk', symbol: 'SIVB', interval: '1d', adjusted: false }, undefined, deps);
  const days = ['2023-03-08', '2023-03-09', '2023-03-10', '2023-03-21', '2023-03-28', '2023-03-29'];
  return { ...summary(b), otcTailFrom: b.otcTailFrom ? iso(b.otcTailFrom) : null, closes: Object.fromEntries(days.map((d) => [d, r(b.c[at(b, d)])])) };
});

await time('AAPL', async () => {
  const days = ['2015-06-01', '2020-03-16', '2024-01-02'];
  const full = await loadBars({ source: 'bulk', symbol: 'AAPL', interval: '1d' }, undefined, deps); // joined to Yahoo, rescaled
  const snap = await loadBars({ source: 'bulk', symbol: 'AAPL', interval: '1d', to: ms('2026-11-15') }, undefined, deps); // bulk only
  const raw = await loadBars({ source: 'bulk', symbol: 'AAPL', interval: '1d', adjusted: false, to: ms('2026-11-15') }, undefined, deps);
  const y = await svc.yahooBars('AAPL', '1d');
  const yi = (d) => y.body.t.findIndex((t) => iso(t) === d);
  const rows = days.map((d) => {
    const j = yi(d);
    return { date: d, yahooAdjClose: r(y.body.adjc[j]), yahooClose: r(y.body.c[j]), bulkJoined: r(full.c[at(full, d)]), bulkSnapshot: r(snap.c[at(snap, d)]), bulkSplitAdjClose: r(raw.c[at(raw, d)]),
      diffJoinedPct: r((full.c[at(full, d)] / y.body.adjc[j] - 1) * 100, 4), diffSnapshotPct: r((snap.c[at(snap, d)] / y.body.adjc[j] - 1) * 100, 4), diffRawPct: r((raw.c[at(raw, d)] / y.body.c[j] - 1) * 100, 4) };
  });
  return { ...summary(full), rows };
});

await time('panel_2008_09_15', async () => {
  const p = await loadPanel({ name: 'S&P 500 PIT', members: [], pointInTime: 'sp500', from: ms('2008-09-02'), to: ms('2008-09-30') }, undefined, deps);
  const i = Array.from(p.t).indexOf(ms('2008-09-15'));
  let members = 0, withPrice = 0;
  const noPrice = [];
  for (let k = 0; k < p.symbols.length; k++) if (p.member[k][i]) { members++; if (p.alive[k][i]) withPrice++; else noPrice.push(p.symbols[k]); }
  const leh = p.symbols.indexOf('LEHMQ-201203');
  return { symbolsLoaded: p.symbols.length, bars: p.t.length, membersOn20080915: members, withPriceOn20080915: withPrice, membersWithoutPrice: noPrice.slice(0, 20),
    LEHMQ: leh >= 0 ? { member: p.member[leh][i], close: r(p.c[leh][i]) } : null, coverage: { ...p.coverage, missing: p.coverage.missing.slice(0, 20) }, warnings: p.warnings.slice(0, 8) };
});

await time('carver_SP500_vs_ESF_2023', async () => {
  const c = await loadBars({ source: 'futures-carver', symbol: 'SP500', interval: '1d', to: ms('2023-12-31') }, undefined, deps);
  const y = await svc.yahooBars('ES=F', '1d');
  const rolls2023 = c.rolls.filter((x) => iso(x.time).startsWith('2023')).map((x) => ({ date: iso(x.time), from: x.from, to: x.to, gap: r(x.gap, 2) }));
  const ydate = new Map(y.body.t.map((t, j) => [iso(t), j]));
  // window around the March 2023 roll: Carver rolls early in March, Yahoo's front month at the 2023-03-17 expiry
  const rows = [];
  for (let i = 1; i < c.t.length; i++) {
    const d = iso(c.t[i]), dPrev = iso(c.t[i - 1]);
    if (d < '2023-02-27' || d > '2023-03-31') continue;
    const j = ydate.get(d), jp = ydate.get(dPrev);
    if (j === undefined || jp === undefined) continue;
    const dc = c.c[i] - c.c[i - 1], dy = y.body.c[j] - y.body.c[jp];
    rows.push({ date: d, carverContract: c.contractSegments.id[c.contractSegments.t.findLastIndex((t) => t <= c.t[i])], dCarver: r(dc, 2), dYahoo: r(dy, 2), diff: r(dy - dc, 2) });
  }
  const big = rows.reduce((a, x) => (Math.abs(x.diff) > Math.abs(a.diff) ? x : a), rows[0]);
  const rest = rows.filter((x) => x !== big);
  const mad = rest.reduce((s, x) => s + Math.abs(x.diff), 0) / rest.length;
  const corr = (() => { const a = rest.map((x) => x.dCarver), b = rest.map((x) => x.dYahoo); const ma = a.reduce((s, x) => s + x, 0) / a.length, mb = b.reduce((s, x) => s + x, 0) / b.length; let sab = 0, saa = 0, sbb = 0; for (let k = 0; k < a.length; k++) { sab += (a[k] - ma) * (b[k] - mb); saa += (a[k] - ma) ** 2; sbb += (b[k] - mb) ** 2; } return sab / Math.sqrt(saa * sbb); })();
  const full = await loadBars({ source: 'futures-carver', symbol: 'SP500', interval: '1d' }, undefined, deps);
  return { bars: c.t.length, first: iso(c.t[0]), rolls2023, window: rows, largestDiffDay: big, meanAbsDiffOtherDays: r(mad, 3), corrOtherDays: r(corr, 5),
    splice: full.splice, fullLast: iso(full.t[full.t.length - 1]), fullBars: full.t.length, warnings: full.warnings };
});

await time('search', async () => {
  const a = await searchSymbols('LEH', deps);
  const b = await searchSymbols('ES', deps);
  return { LEH: a.slice(0, 4).map((x) => `${x.source}:${x.symbol}${x.delisted ? ' (delisted)' : ''}`), ES: b.filter((x) => x.source === 'futures-carver').slice(0, 3).map((x) => x.symbol) };
});

console.log(JSON.stringify(report, null, 1));
