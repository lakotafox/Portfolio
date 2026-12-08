import { describe, expect, test } from 'bun:test';
import {
  createReassembler, frameMessage, packFrames, packMessage, typedBytes, unpackMessage, FRAME_HEADER, WireError,
} from './wire.js';

describe('binary messages', () => {
  test('round trip: typed arrays, NaN / Infinity, nesting, strings, nulls', () => {
    const shared = Float64Array.from([1, NaN, -Infinity]);
    const v = {
      equity: shared, again: shared, alive: Uint8Array.from([1, 0, 1]), i: Int32Array.from([-5, 7]), f: new Float32Array([0.5]),
      pf: Infinity, nan: NaN, n: 3, s: 'é∑ text', list: [{ x: Uint32Array.from([4]) }, null, 'y'], empty: new Float64Array(0), skip: undefined,
    };
    const back = unpackMessage(packMessage(v));
    expect(back.equity).toBeInstanceOf(Float64Array);
    expect(Array.from(back.equity)).toEqual([1, NaN, -Infinity]);
    expect(back.again).toBe(back.equity); // one array, sent once
    expect(Array.from(back.alive)).toEqual([1, 0, 1]);
    expect(Array.from(back.i)).toEqual([-5, 7]);
    expect(back.f).toBeInstanceOf(Float32Array);
    expect(back.pf).toBe(Infinity);
    expect(Number.isNaN(back.nan)).toBe(true);
    expect(back.s).toBe('é∑ text');
    expect(Array.from(back.list[0].x)).toEqual([4]);
    expect(back.list[1]).toBe(null);
    expect(back.empty.length).toBe(0);
    expect('skip' in back).toBe(false);
  });

  test('typedBytes counts each array once', () => {
    const a = new Float64Array(10);
    expect(typedBytes({ a, b: a, c: [new Uint8Array(3)] })).toBe(83);
  });

  test('frames: any order, duplicates ignored, views aligned', () => {
    const big = Float64Array.from({ length: 5000 }, (_, i) => i * 0.5);
    const frames = packFrames({ id: 7, type: 'result', result: { big, name: 'x' } }, { seq: 3, id: 7, frameBytes: 4096 });
    expect(frames.length).toBeGreaterThan(5);
    for (const f of frames) expect(f.byteLength).toBeLessThanOrEqual(FRAME_HEADER + 4096);
    const asm = createReassembler();
    const order = frames.map((_, i) => i).reverse();
    let done = null;
    for (const i of [order[0], ...order]) { // the first one twice
      const r = asm.push(frames[i]);
      expect(r.id).toBe(7);
      if (r.done) done = r;
    }
    expect(done).not.toBe(null);
    const msg = unpackMessage(done.bytes);
    expect(msg.result.big.length).toBe(5000);
    expect(msg.result.big[4999]).toBe(2499.5);
    expect(msg.result.big.buffer).toBe(done.bytes.buffer); // a view, no copy
    expect(asm.pending).toBe(0);
  });

  test('too large is refused before any frame exists; bad frames name their request', () => {
    expect(() => frameMessage({ a: new Uint8Array(2000) }, { seq: 1, maxBytes: 1000 })).toThrow(/over the/);
    try { frameMessage({ a: new Uint8Array(2000) }, { seq: 1, maxBytes: 1000 }); } catch (e) { expect(e).toBeInstanceOf(WireError); expect(e.tooLarge).toBe(true); }
    const [f] = packFrames({ x: 1 }, { seq: 1, id: 42 });
    const cut = f.slice(0, f.byteLength - 1);
    const asm = createReassembler();
    let err = null;
    try { asm.push(cut); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(WireError);
    expect(err.id).toBe(42);
    expect(() => asm.push(new Uint8Array(40))).toThrow(/not a Backtest Beast frame/);
    const small = createReassembler({ maxBytes: 8 });
    let e2 = null;
    try { small.push(f); } catch (e) { e2 = e; }
    expect(e2.tooLarge).toBe(true);
    expect(e2.id).toBe(42);
  });

  test('dropId forgets a half-received message', () => {
    const frames = packFrames({ a: new Float64Array(1000) }, { seq: 9, id: 5, frameBytes: 1024 });
    const asm = createReassembler();
    asm.push(frames[0]);
    expect(asm.pending).toBe(1);
    asm.dropId(5);
    expect(asm.pending).toBe(0);
  });
});
