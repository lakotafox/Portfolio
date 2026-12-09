// bb-engine/config.js: RAM figures for /status (Deno.systemMemoryInfo differs per OS).
import { describe, expect, test } from 'bun:test';
import { memoryGB } from './config.js';

describe('memoryGB', () => {
  test('Windows: available is 0, free is the available physical memory (BB: 128 GB, ~115.6 GB free)', () => {
    // the exact object Deno 2.9.8 returned on BB
    const m = { total: 137381289984, free: 124074364928, available: 0, buffers: 0, cached: 0, swapTotal: 18253611, swapFree: 0 };
    expect(memoryGB(m)).toEqual({ ramGB: 127.9, freeRamGB: 115.6 });
  });
  test('Linux / macOS: available wins over free (free leaves out the page cache)', () => {
    expect(memoryGB({ total: 64 * 1024 ** 3, free: 2 * 1024 ** 3, available: 40 * 1024 ** 3 })).toEqual({ ramGB: 64, freeRamGB: 40 });
    expect(memoryGB({ total: 64 * 1024 ** 3, free: 2 * 1024 ** 3 })).toEqual({ ramGB: 64, freeRamGB: 2 });
  });
  test('nothing usable: nulls', () => {
    expect(memoryGB(null)).toEqual({ ramGB: null, freeRamGB: null });
    expect(memoryGB({ total: 0 })).toEqual({ ramGB: null, freeRamGB: null });
  });
});
