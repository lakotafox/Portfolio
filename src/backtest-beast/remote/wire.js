// Binary wire format between the website and the BB engine (CONTRACT.md section 16). Shared by remote/bb.js (browser)
// and bb-engine (server), plain ES module, no runtime APIs beyond TextEncoder/TextDecoder.
//
// MESSAGE: any JSON-like value with typed arrays inside, packed as
//   'BBM1' | u32 header length | header JSON (utf-8) | zero pad to 8 | raw typed-array bytes (each 8-byte aligned)
// The header is the value with every typed array replaced by { $ta: 'Float64Array', off, len } (offsets into the raw
// area) and every non-finite number by { $num: 'NaN'|'Infinity'|'-Infinity' }. A typed array referenced twice (a
// result's `exposure` and `netExposure` are the same array) is stored once and comes back as one object.
//
// FRAMES: a message travels as one or more binary WebSocket frames of at most `frameBytes` payload bytes each:
//   'BBF1' | u32 seq | u32 index | u32 count | u32 total message bytes | u32 frameBytes | f64 request id (NaN = none) | chunk
// Frames are cut straight from the source arrays (no giant intermediate buffer, never a giant string). The receiver
// writes every chunk into one buffer of `total` bytes and unpacks the typed arrays as views into it (no copy).
// A message larger than `maxBytes` is refused with a WireError (tooLarge) before anything is sent.

export const FRAME_HEADER = 32;
export const DEFAULT_FRAME_BYTES = 1024 * 1024;          // 1 MiB of payload per frame
export const MAX_MESSAGE_BYTES = 512 * 1024 * 1024;      // hard guard per message, both directions
/** V8's longest string (2^29 - 24 UTF-16 units): JSON replies above this are what failed before the binary transport. */
export const V8_MAX_STRING = 2 ** 29 - 24;

const MSG_MAGIC = [0x42, 0x42, 0x4d, 0x31];   // 'BBM1'
const FRAME_MAGIC = [0x42, 0x42, 0x46, 0x31]; // 'BBF1'
const TYPED = {
  Float64Array, Float32Array, Int32Array, Uint32Array, Int16Array, Uint16Array, Int8Array, Uint8Array, Uint8ClampedArray,
  ...(typeof BigInt64Array !== 'undefined' ? { BigInt64Array, BigUint64Array } : {}),
};

export class WireError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'WireError';
    Object.assign(this, extra);
  }
}

const align8 = (x) => x + ((8 - (x % 8)) % 8);
export const mb = (bytes) => (bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0);
const nonFinite = (x) => (x !== x ? 'NaN' : x > 0 ? 'Infinity' : '-Infinity');
const typedName = (v) => {
  const n = v && v.constructor && v.constructor.name;
  return n && TYPED[n] === v.constructor ? n : null;
};

/** Total bytes of the typed arrays inside a value (each array counted once; a cheap size estimate before encoding). */
export function typedBytes(value, seen = new Set(), depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 64) return 0;
  if (ArrayBuffer.isView(value)) { if (seen.has(value)) return 0; seen.add(value); return value.byteLength; }
  if (value instanceof ArrayBuffer) return value.byteLength;
  let sum = 0;
  if (Array.isArray(value)) { for (const x of value) sum += typedBytes(x, seen, depth + 1); return sum; }
  for (const k of Object.keys(value)) sum += typedBytes(value[k], seen, depth + 1);
  return sum;
}

/**
 * Lay a value out as a message: header bytes plus the typed-array parts (not copied yet).
 * @returns {{ head:Uint8Array, parts:{off:number, bytes:Uint8Array}[], base:number, total:number }}
 */
export function layoutMessage(value) {
  const parts = [];
  const seen = new Map();
  let offset = 0;
  const walk = (v, depth) => {
    if (depth > 64) throw new WireError('value nested too deeply');
    if (typeof v === 'number') return Number.isFinite(v) ? v : { $num: nonFinite(v) };
    if (typeof v === 'bigint') return Number(v);
    if (v === null || typeof v !== 'object') return typeof v === 'function' || typeof v === 'symbol' ? undefined : v;
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      let ref = seen.get(v);
      if (ref) return ref;
      const name = typedName(v);
      if (!name) return Array.from(v, (x) => (typeof x === 'bigint' ? Number(x) : x));
      offset = align8(offset);
      ref = { $ta: name, off: offset, len: v.byteLength };
      parts.push({ off: offset, bytes: new Uint8Array(v.buffer, v.byteOffset, v.byteLength) });
      offset += v.byteLength;
      seen.set(v, ref);
      return ref;
    }
    if (v instanceof ArrayBuffer) return walk(new Uint8Array(v), depth);
    if (v instanceof Date) return v.getTime();
    if (typeof Blob !== 'undefined' && v instanceof Blob) return undefined; // files never leave the browser
    if (Array.isArray(v)) return v.map((x) => { const y = walk(x, depth + 1); return y === undefined ? null : y; });
    if (v instanceof Map) return walk(Object.fromEntries(v), depth + 1);
    if (v instanceof Set) return walk([...v], depth + 1);
    if (v instanceof Error) return { message: v.message, name: v.name };
    const out = {};
    for (const k of Object.keys(v)) {
      const y = walk(v[k], depth + 1);
      if (y !== undefined) out[k] = y;
    }
    return out;
  };
  const tree = walk(value, 0);
  const head = new TextEncoder().encode(JSON.stringify(tree === undefined ? null : tree));
  const base = align8(8 + head.byteLength);
  return { head, parts, base, total: base + offset };
}

/** Copy message bytes [a, b) of a layout into dst at dstOff. `cursor` keeps the part index between sequential calls. */
function copyRange(lay, a, b, dst, dstOff, cursor) {
  const prefixEnd = 8 + lay.head.byteLength;
  if (a < prefixEnd) {
    // magic + header length + header
    for (let x = a; x < Math.min(b, 8); x++) {
      dst[dstOff + x - a] = x < 4 ? MSG_MAGIC[x] : (lay.head.byteLength >>> (8 * (x - 4))) & 0xff;
    }
    const hs = Math.max(a, 8), he = Math.min(b, prefixEnd);
    if (he > hs) dst.set(lay.head.subarray(hs - 8, he - 8), dstOff + hs - a);
  }
  const parts = lay.parts;
  while (cursor.i < parts.length && lay.base + parts[cursor.i].off + parts[cursor.i].bytes.byteLength <= a) cursor.i++;
  for (let j = cursor.i; j < parts.length; j++) {
    const ps = lay.base + parts[j].off;
    if (ps >= b) break;
    const pe = ps + parts[j].bytes.byteLength;
    const s = Math.max(a, ps), e = Math.min(b, pe);
    if (e > s) dst.set(parts[j].bytes.subarray(s - ps, e - ps), dstOff + s - a);
  }
}

/** Pack a value into one Uint8Array message (small messages and tests; frames use iterFrames). */
export function packMessage(value, { maxBytes = MAX_MESSAGE_BYTES } = {}) {
  const lay = layoutMessage(value);
  if (lay.total > maxBytes) throw tooLarge(lay.total, maxBytes);
  const out = new Uint8Array(lay.total);
  copyRange(lay, 0, lay.total, out, 0, { i: 0 });
  return out;
}

function tooLarge(bytes, limit) {
  return new WireError(`the reply is ${mb(bytes)} MB, over the ${mb(limit)} MB one message may carry`, { tooLarge: true, bytes, limit });
}

function writeFrameHeader(f, seq, index, count, total, frameBytes, id) {
  f.set(FRAME_MAGIC, 0);
  const dv = new DataView(f.buffer, f.byteOffset, FRAME_HEADER);
  dv.setUint32(4, seq >>> 0, true);
  dv.setUint32(8, index, true);
  dv.setUint32(12, count, true);
  dv.setUint32(16, total, true);
  dv.setUint32(20, frameBytes, true);
  dv.setFloat64(24, typeof id === 'number' && Number.isFinite(id) ? id : NaN, true);
}

/**
 * Frames for one message. The layout (and the size check) happens NOW, so a too-large or unencodable value throws
 * before the first frame exists; frames are then cut lazily, one at a time.
 * @param {any} value
 * @param {{ seq:number, id?:number, frameBytes?:number, maxBytes?:number }} opts
 * @returns {{ total:number, count:number, frames:Iterable<Uint8Array> }}
 */
export function frameMessage(value, { seq, id, frameBytes = DEFAULT_FRAME_BYTES, maxBytes = MAX_MESSAGE_BYTES } = {}) {
  const lay = layoutMessage(value);
  if (lay.total > maxBytes) throw tooLarge(lay.total, maxBytes);
  const total = lay.total;
  const count = Math.max(1, Math.ceil(total / frameBytes));
  function* frames() {
    const cursor = { i: 0 };
    for (let k = 0; k < count; k++) {
      const a = k * frameBytes, b = Math.min(total, a + frameBytes);
      const f = new Uint8Array(FRAME_HEADER + (b - a));
      writeFrameHeader(f, seq, k, count, total, frameBytes, id);
      copyRange(lay, a, b, f, FRAME_HEADER, cursor);
      yield f;
    }
  }
  return { total, count, frames: frames() };
}

/** All frames of a message as an array (tests, small messages). */
export function packFrames(value, opts) {
  return [...frameMessage(value, opts).frames];
}

/** True when a binary payload starts like a BB frame. */
export function isFrame(u8) {
  return u8 && u8.byteLength >= FRAME_HEADER && FRAME_MAGIC.every((b, i) => u8[i] === b);
}

/**
 * Reassembles frames into messages. push(frameBytes) returns null for an unrecognised frame,
 * { done:false, id, seq, received, total } while a message is incomplete, { done:true, id, seq, bytes } when complete.
 * Throws a WireError (with `id` when known) for a malformed frame or a message over maxBytes.
 * @param {{ maxBytes?:number, maxMessages?:number }} [opts]
 */
export function createReassembler({ maxBytes = MAX_MESSAGE_BYTES, maxMessages = 16 } = {}) {
  const pending = new Map(); // seq -> { buf, got:Uint8Array, have, count, total, frameBytes, id, received }
  return {
    push(input) {
      const u8 = input instanceof Uint8Array ? input : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
      if (!isFrame(u8)) throw new WireError('not a Backtest Beast frame');
      const dv = new DataView(u8.buffer, u8.byteOffset, FRAME_HEADER);
      const seq = dv.getUint32(4, true), index = dv.getUint32(8, true), count = dv.getUint32(12, true);
      const total = dv.getUint32(16, true), frameBytes = dv.getUint32(20, true), rawId = dv.getFloat64(24, true);
      const id = Number.isFinite(rawId) ? rawId : null;
      const chunk = u8.subarray(FRAME_HEADER);
      const bad = (why) => { pending.delete(seq); return new WireError(`bad frame (${why})`, { id }); };
      if (total > maxBytes) throw new WireError(`the reply is ${mb(total)} MB, over the ${mb(maxBytes)} MB limit`, { id, tooLarge: true, bytes: total, limit: maxBytes });
      if (!count || index >= count || !frameBytes || Math.ceil(total / frameBytes) !== Math.max(1, count)) throw bad('header');
      const off = index * frameBytes;
      const want = Math.min(frameBytes, total - off);
      if (chunk.byteLength !== want) throw bad('length');
      let m = pending.get(seq);
      if (!m) {
        if (pending.size >= maxMessages) throw new WireError('too many unfinished messages', { id });
        m = { buf: new Uint8Array(total), got: new Uint8Array(count), have: 0, count, total, frameBytes, id, received: 0 };
        pending.set(seq, m);
      } else if (m.count !== count || m.total !== total || m.frameBytes !== frameBytes) throw bad('mismatch');
      if (!m.got[index]) {
        m.got[index] = 1;
        m.have++;
        m.received += chunk.byteLength;
        m.buf.set(chunk, off);
      }
      if (m.have < m.count) return { done: false, id, seq, received: m.received, total };
      pending.delete(seq);
      return { done: true, id, seq, bytes: m.buf };
    },
    /** Forget unfinished messages of a request id (it failed or was cancelled). */
    dropId(id) { for (const [s, m] of pending) if (m.id === id) pending.delete(s); },
    clear() { pending.clear(); },
    get pending() { return pending.size; },
  };
}

/**
 * Inverse of packMessage. Typed arrays are views into `u8` when aligned (the reassembler's buffer is private to the
 * message), copies otherwise or when `copy` is true.
 */
export function unpackMessage(u8, { copy = false } = {}) {
  if (!(u8 instanceof Uint8Array)) u8 = new Uint8Array(u8);
  if (u8.byteLength < 8 || MSG_MAGIC.some((b, i) => u8[i] !== b)) throw new WireError('not a Backtest Beast message');
  const hl = new DataView(u8.buffer, u8.byteOffset, 8).getUint32(4, true);
  if (8 + hl > u8.byteLength) throw new WireError('truncated message header');
  const tree = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + hl)));
  const base = align8(8 + hl);
  const made = new Map();
  const walk = (v, depth) => {
    if (depth > 64) throw new WireError('value nested too deeply');
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const keys = Object.keys(v);
    if (keys.length === 1 && typeof v.$num === 'string') return v.$num === 'Infinity' ? Infinity : v.$num === '-Infinity' ? -Infinity : NaN;
    if (keys.length === 3 && typeof v.$ta === 'string' && typeof v.off === 'number' && typeof v.len === 'number') {
      const hit = made.get(v.off);
      if (hit) return hit;
      const C = TYPED[v.$ta];
      if (!C) throw new WireError(`unknown typed array ${v.$ta}`);
      const start = base + v.off;
      if (start + v.len > u8.byteLength || v.len % C.BYTES_PER_ELEMENT) throw new WireError('truncated message');
      const abs = u8.byteOffset + start;
      const ta = !copy && abs % C.BYTES_PER_ELEMENT === 0
        ? new C(u8.buffer, abs, v.len / C.BYTES_PER_ELEMENT)
        : new C(u8.slice(start, start + v.len).buffer);
      made.set(v.off, ta);
      return ta;
    }
    const out = {};
    for (const k of keys) out[k] = walk(v[k], depth + 1);
    return out;
  };
  return walk(tree, 0);
}
