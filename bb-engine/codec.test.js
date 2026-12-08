import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWire, decodeWire, packBinary, unpackBinary } from './codec.js';
import { encodeTyped, decodeTyped } from '../src/backtest-beast/remote/bb.js';
import { createDiskIndexedDB, createFileStore, keyToFile, fileToKey } from './disk-idb.js';

describe('wire codec', () => {
  test('typed arrays as { $f64 } like remote/bb.js, non-finite scalars as null', () => {
    const v = { t: Float64Array.from([1, NaN, Infinity]), alive: Uint8Array.from([1, 0]), n: 3, pf: Infinity, nested: [{ x: new Int32Array([-1, 2]) }], s: 'x' };
    const wire = JSON.parse(encodeWire(v));
    expect(Object.keys(wire.t)).toEqual(['$f64']);
    expect(Object.keys(wire.alive)).toEqual(['$u8']);
    expect(wire.pf).toBe(null);
    const back = decodeWire(encodeWire(v));
    expect(back.t).toBeInstanceOf(Float64Array);
    expect(Array.from(back.t)).toEqual([1, NaN, Infinity]);
    expect(Array.from(back.nested[0].x)).toEqual([-1, 2]);
    // the browser client decodes what the server encodes, and vice versa
    const viaClient = decodeTyped(JSON.parse(encodeWire(v)));
    expect(Array.from(viaClient.alive)).toEqual([1, 0]);
    const fromClient = decodeWire(JSON.stringify(encodeTyped({ bars: { c: Float64Array.from([1.5, 2.5]) } })));
    expect(Array.from(fromClient.bars.c)).toEqual([1.5, 2.5]);
  });
  test('other spellings are accepted on input', () => {
    const b64 = btoa(String.fromCharCode(...new Uint8Array(Float64Array.from([7]).buffer)));
    expect(Array.from(decodeWire({ a: { __f64: b64 }, b: { type: 'Float64Array', data: b64 }, c: { $num: 'NaN' } }).a)).toEqual([7]);
    expect(Number.isNaN(decodeWire({ c: { $num: 'NaN' } }).c)).toBe(true);
  });
});

describe('disk codec + IndexedDB stand-in', () => {
  test('packBinary round trip keeps typed arrays, NaN and Infinity', () => {
    const v = { t: Float64Array.from([1, 2, NaN]), o: new Float32Array([0.5]), coverFrom: 0, capped: false, x: -Infinity, list: [{ a: 1 }] };
    const back = unpackBinary(packBinary(v));
    expect(Array.from(back.t)).toEqual([1, 2, NaN]);
    expect(back.o).toBeInstanceOf(Float32Array);
    expect(back.x).toBe(-Infinity);
    expect(back.list).toEqual([{ a: 1 }]);
    expect(() => unpackBinary(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow();
  });

  test('file names: readable, reversible, case-safe on Windows', () => {
    const a = keyToFile('binance|BTCUSDT|1d'), b = keyToFile('binance|btcusdt|1d');
    expect(a).toMatch(/^binance%7CBTCUSDT%7C1d~[0-9a-f]{8}\.bbc$/);
    expect(a.toLowerCase()).not.toBe(b.toLowerCase());
    expect(fileToKey(a)).toBe('binance|BTCUSDT|1d');
    expect(fileToKey(keyToFile('yahoo|^GSPC|1d'))).toBe('yahoo|^GSPC|1d');
  });

  test('cache.js usage pattern against the disk store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bbidb-'));
    try {
      const idb = createDiskIndexedDB(dir);
      const db = await new Promise((res, rej) => { const r = idb.open('backtest-beast', 1); r.onupgradeneeded = () => r.result.createObjectStore('bars'); r.onsuccess = () => res(r.result); r.onerror = rej; });
      // same shape as data/cache.js tx(): handlers are attached AFTER the request is made
      const tx = (mode, fn) => new Promise((resolve) => {
        const t = db.transaction('bars', mode);
        const req = fn(t.objectStore('bars'));
        t.oncomplete = () => resolve({ value: req?.result });
        t.onerror = t.onabort = () => resolve({ failed: true });
      });
      const val = { t: Float64Array.from([1, 2]), c: Float64Array.from([10, 11]), coverFrom: 0, savedAt: 5 };
      await tx('readwrite', (s) => s.put(val, 'binance|BTCUSDT|1d'));
      const got = await tx('readonly', (s) => s.get('binance|BTCUSDT|1d'));
      expect(Array.from(got.value.c)).toEqual([10, 11]);
      expect((await tx('readonly', (s) => s.get('missing'))).value).toBe(undefined);
      expect((await tx('readonly', (s) => s.getAllKeys())).value).toEqual(['binance|BTCUSDT|1d']);
      expect(() => db.transaction('bars', 'readonly').objectStore('bars').put(val, 'x')).toThrow(/ReadOnly/);
      await tx('readwrite', (s) => s.delete('binance|BTCUSDT|1d'));
      expect((await tx('readonly', (s) => s.count())).value).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('file store survives a new instance (restart) and clears', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bbfs-'));
    try {
      await createFileStore(dir).put('k|A', { a: Float64Array.from([3]) });
      const again = createFileStore(dir);
      expect(Array.from((await again.get('k|A')).a)).toEqual([3]);
      expect(await again.bytes()).toBeGreaterThan(0);
      await again.clear();
      expect(await again.keys()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
