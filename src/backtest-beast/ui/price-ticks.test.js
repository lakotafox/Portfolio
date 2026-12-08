import { test, expect } from 'bun:test';
import { priceTicks } from './chart-utils.js';

test('linear price ticks drop the stray 0 for positive prices', () => {
  const { ticks } = priceTicks(-4500, 130000, 5, { positive: true });
  expect(ticks.includes(0)).toBe(false);
  expect(ticks.every((v) => v > 0)).toBe(true);
  expect(priceTicks(-10, 10, 4).ticks.includes(0)).toBe(true); // a series that really crosses zero keeps it
});

test('log price ticks are 1-2-5 per decade and positive', () => {
  const { ticks, format } = priceTicks(3000, 126000, 6, { log: true });
  expect(ticks.length).toBeGreaterThanOrEqual(2);
  expect(ticks.every((v) => v > 0)).toBe(true);
  expect(ticks).toContain(10000);
  expect(format(10000)).toBe('10,000');
  expect(format(0.05)).toBe('0.050');
  const narrow = priceTicks(101, 104, 4, { log: true });
  expect(narrow.ticks.length).toBeGreaterThanOrEqual(2);
});
