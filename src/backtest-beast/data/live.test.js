// LIVE checks against the real services. Skipped unless BB_LIVE=1:  BB_LIVE=1 bun test src/backtest-beast/data/live.test.js
// One check per source: Binance perp funding archive, Yahoo futures contract months, S&P 500 membership file.
import { describe, expect, test } from 'bun:test';
import { listPerpMonths, loadBinancePerp } from './binance-perp.js';
import { loadFutures } from './futures.js';
import { loadSp500, membersOn } from './sp500.js';
import { cacheClear } from './cache.js';
import { handler } from '../../../netlify/functions/bars.mjs';

const live = process.env.BB_LIVE === '1';
const t = (name, fn) => (live ? test(name, fn, 180_000) : test.skip(name, fn));
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Our Yahoo proxy function called in-process: stands in for fetch('/api/bars?...') outside the browser. */
const proxyFetch = async (url) => {
  const u = new URL(url, 'http://local');
  const r = await handler({ httpMethod: 'GET', path: u.pathname, queryStringParameters: Object.fromEntries(u.searchParams) });
  return { ok: r.statusCode < 300, status: r.statusCode, json: async () => JSON.parse(r.body) };
};

describe('live', () => {
  t('Binance BTCUSDT perp: funding months and first funding row', async () => {
    await cacheClear();
    const months = await listPerpMonths('BTCUSDT', '1d');
    console.log(`[live] BTCUSDT funding months: ${months.fundingRate.length} (${months.fundingRate[0]} .. ${months.fundingRate.at(-1)}) via ${months.via}; kline months: ${months.klines.length} (${months.klines[0]} .. ${months.klines.at(-1)})`);
    const bars = await loadBinancePerp({ symbol: 'BTCUSDT', interval: '1d' });
    const f = bars.funding;
    console.log(`[live] first funding row: ${new Date(f.t[0]).toISOString()} rate ${f.rate[0]}; ${f.t.length} events to ${new Date(f.t.at(-1)).toISOString()}; bars ${bars.t.length} (${ymd(bars.t[0])} .. ${ymd(bars.t.at(-1))})`);
    console.log(`[live] warnings: ${JSON.stringify(bars.warnings)}`);
    expect(months.fundingRate[0]).toBe('2020-01');
    expect(f.t[0]).toBe(Date.UTC(2020, 0, 1));
    expect(f.rate[0]).toBeCloseTo(-0.00012359, 10);
    expect(bars.t.length).toBeGreaterThan(2000);
  });

  t('Yahoo ES: ESZ26.CME + ESH27.CME roll build', async () => {
    const b = await loadFutures({ symbol: 'ES', interval: '1d' }, undefined, { fetch: proxyFetch });
    console.log(`[live] ES continuous: ${b.t.length} bars ${ymd(b.t[0])} .. ${ymd(b.t.at(-1))}, adjusted=${b.adjusted}, contracts=${b.contracts}`);
    console.log(`[live] rolls found: ${JSON.stringify(b.rolls.map((r) => ({ at: ymd(r.time), from: r.from, to: r.to, gap: +r.gap.toFixed(2), gapPct: +(100 * r.gapPct).toFixed(3) })))}`);
    console.log(`[live] pending roll: ${b.pendingRoll ? JSON.stringify({ at: ymd(b.pendingRoll.time), from: b.pendingRoll.from, to: b.pendingRoll.to, gap: +b.pendingRoll.gap.toFixed(2) }) : 'none'}`);
    console.log(`[live] warnings: ${JSON.stringify(b.warnings)}`);
    expect(b.contracts.some((c) => c.startsWith('ESZ26'))).toBe(true);
    const r = await loadFutures({ symbol: 'ES', interval: '1d', adjust: 'ratio' }, undefined, { fetch: proxyFetch });
    console.log(`[live] ratio build: rolls ${JSON.stringify(r.rolls.map((x) => ({ at: ymd(x.time), ratio: +x.gap.toFixed(5) })))}`);
    expect(r.adjusted).toBe('ratio');
  });

  t('S&P 500 membership file', async () => {
    await cacheClear();
    const sp = await loadSp500();
    const at = (y, m, d) => membersOn(sp, Date.UTC(y, m - 1, d)).length;
    console.log(`[live] members 2008-09-15: ${at(2008, 9, 15)}; today (${ymd(Date.now())}): ${membersOn(sp, Date.now()).length}; distinct tickers ever: ${sp.symbols.length}; file ends ${ymd(sp.asOf)}; snapshots ${sp.snapshots}; source ${sp.source}`);
    expect(sp.symbols.length).toBeGreaterThan(1000);
    expect(at(2008, 9, 15)).toBeGreaterThan(490);
    expect(at(2008, 9, 15)).toBeLessThan(510);
    expect(sp.spans.TWTR?.length).toBeGreaterThan(0); // delisted names are in the list
  });
});
