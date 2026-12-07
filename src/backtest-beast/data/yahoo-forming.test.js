// Yahoo loader drops the still-forming last bar (CONTRACT section 10).
import { describe, expect, test } from 'bun:test';
import { loadYahoo } from './yahoo.js';

const DAY = 86400000;
const D0 = Date.UTC(2024, 0, 2);
const resp = (body) => ({ ok: true, status: 200, json: async () => body });
const body = (t) => ({
  symbol: 'SPY', type: 'ETF', t, o: t.map(() => 100), h: t.map(() => 101), l: t.map(() => 99), c: t.map(() => 100), v: t.map(() => 1),
});

describe('yahoo forming bar', () => {
  test('daily: bar opened less than a day ago is dropped', async () => {
    const t = [D0, D0 + DAY, D0 + 2 * DAY];
    const b = await loadYahoo({ symbol: 'SPY', interval: '1d' }, undefined, { fetch: async () => resp(body(t)), now: () => D0 + 2 * DAY + 3600e3 });
    expect(Array.from(b.t)).toEqual([D0, D0 + DAY]);
    expect(b.c.length).toBe(2);
    expect(b.v.length).toBe(2);
  });
  test('closed last bar is kept', async () => {
    const t = [D0, D0 + DAY];
    const b = await loadYahoo({ symbol: 'SPY', interval: '1d' }, undefined, { fetch: async () => resp(body(t)), now: () => D0 + 2 * DAY });
    expect(b.t.length).toBe(2);
  });
  test('hourly and monthly use their own bar length', async () => {
    const H = 3600e3;
    const h = await loadYahoo({ symbol: 'SPY', interval: '1h' }, undefined, { fetch: async () => resp(body([D0, D0 + H])), now: () => D0 + H + 1800e3 });
    expect(h.t.length).toBe(1);
    const m0 = Date.UTC(2024, 0, 1), m1 = Date.UTC(2024, 1, 1);
    const m = await loadYahoo({ symbol: 'SPY', interval: '1M' }, undefined, { fetch: async () => resp(body([m0, m1])), now: () => Date.UTC(2024, 1, 15) });
    expect(Array.from(m.t)).toEqual([m0]);
  });
});
