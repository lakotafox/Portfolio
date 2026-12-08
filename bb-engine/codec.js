// Value codecs for the BB engine (CONTRACT.md section 16): one walker, two outputs.
//
//   Wire (WebSocket JSON), the format of src/backtest-beast/remote/bb.js: typed arrays become { $f64: base64 }
//   (Float64Array), { $f32 }, { $u8 }, { $i32 }, { $u32 } (raw little-endian bytes); other typed arrays become plain
//   arrays; non-finite numbers become null like plain JSON (NaN stays NaN inside typed arrays). decodeWire() also
//   accepts { __f64 }, { type:'Float64Array', data|b64 }, { $ta, b64 } and { $num: 'NaN'|'Infinity'|'-Infinity' }.
//
//   Disk (cache files): packBinary() writes a small header ('BBC1', u32 header length, JSON header) followed by the
//   raw bytes of every typed array, 8-byte aligned, so a 1M-bar series loads with one read and no base64 step.
//
// Plain ES module, no runtime APIs beyond TextEncoder/atob/btoa: runs in Deno, Bun and browsers.

const TA = {
  Float64Array, Float32Array, Int32Array, Uint32Array, Int16Array, Uint16Array, Int8Array, Uint8Array, Uint8ClampedArray,
  BigInt64Array, BigUint64Array,
};

/** Bytes -> base64 (chunked so large arrays do not blow the argument limit). */
export function bytesToBase64(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}

/** base64 -> bytes. */
export function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const viewBytes = (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

function makeTyped(name, bytes) {
  const C = TA[name];
  if (!C) throw new Error(`codec: unknown typed array ${name}`);
  // copy into a fresh, aligned buffer (the source bytes may sit at an odd offset)
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return new C(buf);
}

function nonFinite(x) {
  return x !== x ? 'NaN' : x > 0 ? 'Infinity' : '-Infinity';
}
function fromNonFinite(s) {
  return s === 'NaN' ? NaN : s === 'Infinity' ? Infinity : s === '-Infinity' ? -Infinity : NaN;
}

/**
 * Deep-copy `value` into a JSON-safe tree. `onTyped(view)` returns the replacement for a typed array.
 * Functions and undefined are dropped (as JSON does), Dates become ms numbers.
 */
function walkOut(value, onTyped, depth = 0, plainNonFinite = false) {
  if (depth > 64) throw new Error('codec: value nested too deeply');
  if (typeof value === 'number') return Number.isFinite(value) ? value : plainNonFinite ? null : { $num: nonFinite(value) };
  if (value === null || typeof value !== 'object') return typeof value === 'function' ? undefined : value;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return onTyped(value);
  if (value instanceof ArrayBuffer) return onTyped(new Uint8Array(value));
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map((x) => { const y = walkOut(x, onTyped, depth + 1, plainNonFinite); return y === undefined ? null : y; });
  if (value instanceof Map) return walkOut(Object.fromEntries(value), onTyped, depth + 1, plainNonFinite);
  if (value instanceof Set) return walkOut([...value], onTyped, depth + 1, plainNonFinite);
  if (value instanceof Error) return { message: value.message, name: value.name };
  const out = {};
  for (const k of Object.keys(value)) {
    const y = walkOut(value[k], onTyped, depth + 1, plainNonFinite);
    if (y !== undefined) out[k] = y;
  }
  return out;
}

function walkIn(value, onTyped, depth = 0) {
  if (depth > 64) throw new Error('codec: value nested too deeply');
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((x) => walkIn(x, onTyped, depth + 1));
  if (typeof value.$num === 'string' && Object.keys(value).length === 1) return fromNonFinite(value.$num);
  const typed = onTyped(value);
  if (typed !== undefined) return typed;
  const out = {};
  for (const k of Object.keys(value)) out[k] = walkIn(value[k], onTyped, depth + 1);
  return out;
}

/** Value -> JSON-safe tree with base64 typed arrays (no stringify). */
const WIRE_TAGS = new Map([[Float64Array, '$f64'], [Float32Array, '$f32'], [Uint8Array, '$u8'], [Int32Array, '$i32'], [Uint32Array, '$u32']]);
const TAG_TYPES = { $f64: 'Float64Array', $f32: 'Float32Array', $u8: 'Uint8Array', $i32: 'Int32Array', $u32: 'Uint32Array' };

export function encodeWireValue(value) {
  return walkOut(value, (v) => {
    const tag = WIRE_TAGS.get(v.constructor);
    if (tag) return { [tag]: bytesToBase64(viewBytes(v)) };
    return Array.from(v, (x) => (typeof x === 'bigint' ? Number(x) : Number.isFinite(x) ? x : null));
  }, 0, true);
}

/** Value -> JSON text for the WebSocket. */
export function encodeWire(value) {
  return JSON.stringify(encodeWireValue(value));
}

/** JSON-safe tree (or JSON text) from the wire -> value with real typed arrays and NaN/Infinity restored. */
export function decodeWire(input) {
  const tree = typeof input === 'string' ? JSON.parse(input) : input;
  return walkIn(tree, (o) => {
    const keys = Object.keys(o);
    if (keys.length === 1) {
      const k = keys[0];
      const tag = k.startsWith('__') ? '$' + k.slice(2) : k;
      if (TAG_TYPES[tag] && typeof o[k] === 'string') return makeTyped(TAG_TYPES[tag], base64ToBytes(o[k]));
    }
    if (typeof o.$ta === 'string' && typeof o.b64 === 'string') return makeTyped(o.$ta, base64ToBytes(o.b64));
    if (keys.length <= 3 && typeof o.type === 'string' && /^(Float64|Float32|Uint8|Int32|Uint32)Array$/.test(o.type) && typeof (o.b64 ?? o.data) === 'string') {
      return makeTyped(o.type, base64ToBytes(o.b64 ?? o.data));
    }
    return undefined;
  });
}

const MAGIC = [0x42, 0x42, 0x43, 0x31]; // 'BBC1'

/** Value -> one Uint8Array (header + aligned raw typed-array bytes). */
export function packBinary(value) {
  const chunks = [];
  let offset = 0;
  const tree = walkOut(value, (v) => {
    const bytes = viewBytes(v);
    const pad = (8 - (offset % 8)) % 8;
    offset += pad;
    chunks.push({ offset, bytes });
    const ref = { $ta: v.constructor.name, off: offset, len: bytes.byteLength };
    offset += bytes.byteLength;
    return ref;
  });
  const header = new TextEncoder().encode(JSON.stringify(tree));
  const headLen = 8 + header.byteLength;
  const base = headLen + ((8 - (headLen % 8)) % 8);
  const out = new Uint8Array(base + offset);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, header.byteLength, true);
  out.set(header, 8);
  for (const c of chunks) out.set(c.bytes, base + c.offset);
  return out;
}

/** Inverse of packBinary. */
export function unpackBinary(u8) {
  if (!(u8 instanceof Uint8Array)) u8 = new Uint8Array(u8);
  if (u8.length < 8 || MAGIC.some((b, i) => u8[i] !== b)) throw new Error('codec: not a BB cache file');
  const hl = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(4, true);
  const tree = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + hl)));
  const headLen = 8 + hl;
  const base = headLen + ((8 - (headLen % 8)) % 8);
  return walkIn(tree, (o) => {
    if (typeof o.$ta === 'string' && typeof o.off === 'number' && typeof o.len === 'number') {
      if (base + o.off + o.len > u8.length) throw new Error('codec: truncated cache file');
      return makeTyped(o.$ta, u8.subarray(base + o.off, base + o.off + o.len));
    }
    return undefined;
  });
}
