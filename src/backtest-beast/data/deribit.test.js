import { describe, expect, test } from 'bun:test';
import { deribitInstrument, loadDeribitFunding, PAGE_MS } from './deribit.js';

const H = 3600e3;
const resp = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

describe('deribit funding', () => {
  test('instrument mapping', () => {
    expect(deribitInstrument('BTCUSDT')).toBe('BTC-PERPETUAL');
    expect(deribitInstrument('ethusdt')).toBe('ETH-PERPETUAL');
    expect(deribitInstrument('BTC-PERPETUAL')).toBe('BTC-PERPETUAL');
    expect(deribitInstrument('SOLUSDT')).toBeNull();
    expect(deribitInstrument('BTCDOMUSDT')).toBeNull();
  });
  test('pages in 30-day windows, uses interest_1h, sorts and dedupes', async () => {
    const t0 = Date.UTC(2024, 0, 1);
    const calls = [];
    const fetch = async (url) => {
      calls.push(new URL(url).searchParams);
      const a = +new URL(url).searchParams.get('start_timestamp'), b = +new URL(url).searchParams.get('end_timestamp');
      const rows = [];
      for (let t = Math.ceil(a / H) * H; t <= b; t += H * 6) rows.push({ timestamp: t, interest_1h: (t - t0) / 1e12, interest_8h: 9 });
      rows.push({ timestamp: t0 - 1, interest_1h: 99 }); // outside the requested range: dropped
      return resp({ result: rows.reverse() });
    };
    const to = t0 + 70 * 24 * H;
    const prog = [];
    const r = await loadDeribitFunding({ symbol: 'BTCUSDT', from: t0, to }, (f) => prog.push(f), { fetch, sleep: async () => {}, pageDelayMs: 0 });
    expect(calls.length).toBe(Math.ceil((to - t0) / PAGE_MS)); // 3 pages
    expect(calls[0].get('instrument_name')).toBe('BTC-PERPETUAL');
    expect(r.t[0]).toBe(t0);
    expect([...r.t]).toEqual([...r.t].sort((a, b) => a - b));
    expect(new Set(r.t).size).toBe(r.t.length);
    expect(r.rate[1]).toBeCloseTo((6 * H) / 1e12, 12);
    expect(Math.max(...r.rate)).toBeLessThan(1);
    expect(r.t).toBeInstanceOf(Float64Array);
    expect(prog.at(-1)).toBe(1);
  });
  test('rate limit is retried; API error and unsupported symbol throw', async () => {
    let n = 0;
    const ok = await loadDeribitFunding({ symbol: 'ETHUSDT', from: 0, to: 1000 }, undefined, { fetch: async () => (++n === 1 ? resp({}, 429) : resp({ result: [{ timestamp: 5, interest_1h: 0.1 }] })), sleep: async () => {} });
    expect(n).toBe(2);
    expect(ok.rate[0]).toBe(0.1);
    await expect(loadDeribitFunding({ symbol: 'BTCUSDT', from: 0, to: 10 }, undefined, { fetch: async () => resp({ error: { message: 'bad' } }) })).rejects.toThrow(/Deribit: bad/);
    await expect(loadDeribitFunding({ symbol: 'SOLUSDT', from: 0, to: 10 })).rejects.toThrow(/no perpetual/);
  });
});
