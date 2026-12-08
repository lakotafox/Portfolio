// Tiny ZIP reader with no dependencies (CONTRACT 14): central directory + DecompressionStream('deflate-raw').
// Supports stored (0) and deflate (8) entries, no encryption, no ZIP64 (Binance files are far below 4 GB).
// Runs in browsers, Deno, Bun and Node 18+ (DecompressionStream, crypto.subtle).

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** @param {ArrayBuffer|ArrayBufferView} buf */
const toU8 = (buf) => (buf instanceof Uint8Array ? buf : ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf));

let crcTable = null;
/** CRC-32 (IEEE) of a byte array, as an unsigned 32-bit number. */
export function crc32(u8) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Lower-case hex SHA-256 of bytes (crypto.subtle). */
export async function sha256Hex(buf) {
  const d = await globalThis.crypto.subtle.digest('SHA-256', toU8(buf));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * List the entries of a zip file.
 * @param {ArrayBuffer|Uint8Array} buf
 * @returns {{name:string, method:number, compressedSize:number, size:number, crc32:number, offset:number}[]}
 */
export function readZipEntries(buf) {
  const u8 = toU8(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length < 22) throw new Error('Not a zip file (too short)');
  // End of central directory: scan backwards (a comment of up to 65535 bytes may follow it).
  let eocd = -1;
  for (let i = u8.length - 22, stop = Math.max(0, u8.length - 22 - 65535); i >= stop; i--) {
    if (dv.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip file (no end-of-central-directory record)');
  const count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  const dec = new TextDecoder();
  const out = [];
  let p = cdOffset;
  for (let k = 0; k < count; k++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== CEN_SIG) throw new Error('Corrupt zip (bad central directory)');
    const flags = dv.getUint16(p + 8, true);
    if (flags & 1) throw new Error('Encrypted zip entries are not supported');
    const method = dv.getUint16(p + 10, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    out.push({
      name: dec.decode(u8.subarray(p + 46, p + 46 + nameLen)),
      method,
      crc32: dv.getUint32(p + 16, true),
      compressedSize: dv.getUint32(p + 20, true),
      size: dv.getUint32(p + 24, true),
      offset: dv.getUint32(p + 42, true),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream is not available in this runtime');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Bytes of one entry (inflated, size and CRC-32 checked). */
export async function extractEntry(buf, entry) {
  const u8 = toU8(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const o = entry.offset;
  if (o + 30 > u8.length || dv.getUint32(o, true) !== LOC_SIG) throw new Error(`Corrupt zip (bad local header for ${entry.name})`);
  const start = o + 30 + dv.getUint16(o + 26, true) + dv.getUint16(o + 28, true);
  const raw = u8.subarray(start, start + entry.compressedSize);
  if (raw.length !== entry.compressedSize) throw new Error(`Corrupt zip (truncated ${entry.name})`);
  let data;
  if (entry.method === 0) data = raw.slice();
  else if (entry.method === 8) data = await inflateRaw(raw);
  else throw new Error(`Unsupported zip compression method ${entry.method}`);
  if (data.length !== entry.size) throw new Error(`Corrupt zip (size mismatch for ${entry.name})`);
  if (crc32(data) !== entry.crc32) throw new Error(`Corrupt zip (CRC mismatch for ${entry.name})`);
  return data;
}

/** All files of a zip as `{ name, data }[]` (directories skipped). */
export async function unzip(buf) {
  const out = [];
  for (const e of readZipEntries(buf)) {
    if (e.name.endsWith('/')) continue;
    out.push({ name: e.name, data: await extractEntry(buf, e) });
  }
  return out;
}

/** Text of the first file in a zip (the Binance archives hold exactly one CSV). */
export async function unzipFirstText(buf) {
  const [first] = await unzip(buf);
  if (!first) throw new Error('Empty zip file');
  return new TextDecoder().decode(first.data);
}
