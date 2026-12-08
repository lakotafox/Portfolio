// The zip reader against real zips: built here with CompressionStream, plus a file made by the system `zip` tool.
import { describe, expect, test } from 'bun:test';
import { crc32, extractEntry, readZipEntries, sha256Hex, unzip, unzipFirstText } from './zip.js';
import { makeZip } from './zip-fixture.js';

const csv = 'open_time,open\n' + Array.from({ length: 500 }, (_, i) => `${1700000000000 + i * 86400000},${100 + i}`).join('\n') + '\n';

describe('zip reader', () => {
  test('reads a deflated archive with two files', async () => {
    const z = await makeZip({ 'a.csv': csv, 'dir/b.txt': 'hello' });
    const entries = readZipEntries(z);
    expect(entries.map((e) => e.name)).toEqual(['a.csv', 'dir/b.txt']);
    expect(entries[0].method).toBe(8);
    expect(entries[0].compressedSize).toBeLessThan(entries[0].size);
    const files = await unzip(z);
    expect(new TextDecoder().decode(files[0].data)).toBe(csv);
    expect(new TextDecoder().decode(files[1].data)).toBe('hello');
    expect(await unzipFirstText(z.buffer)).toBe(csv); // ArrayBuffer input works too
  });
  test('stored entries and an archive comment', async () => {
    const z = await makeZip({ 'x.txt': 'stored text' }, { store: true, comment: 'a zip comment' });
    expect(readZipEntries(z)[0].method).toBe(0);
    expect(await unzipFirstText(z)).toBe('stored text');
  });
  test('accepts a subarray view of a larger buffer', async () => {
    const z = await makeZip({ 'x.txt': 'in a view' });
    const big = new Uint8Array(z.length + 20); big.set(z, 10);
    expect(await unzipFirstText(big.subarray(10, 10 + z.length))).toBe('in a view');
  });
  test('detects corruption: CRC, truncation, not a zip', async () => {
    const z = await makeZip({ 'x.txt': 'some text that is long enough to damage' }, { store: true });
    const bad = z.slice();
    const at = new TextDecoder().decode(bad).indexOf('some text');
    bad[at] ^= 0xff;
    await expect(unzipFirstText(bad)).rejects.toThrow(/CRC/);
    expect(() => readZipEntries(z.slice(0, 15))).toThrow(/Not a zip/);
    expect(() => readZipEntries(z.slice(0, z.length - 30))).toThrow();
    expect(() => readZipEntries(new Uint8Array(100))).toThrow(/Not a zip/);
  });
  test('crc32 and sha256 known answers', async () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  test('reads a zip written by the system zip tool (if available)', async () => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'bbzip-'));
    try {
      writeFileSync(join(dir, 'k.csv'), csv);
      const r = spawnSync('zip', ['-q', '-j', join(dir, 'k.zip'), join(dir, 'k.csv')]);
      if (r.status !== 0) return; // no zip tool on this machine
      const z = new Uint8Array(readFileSync(join(dir, 'k.zip')));
      const [e] = readZipEntries(z);
      expect(e.name).toBe('k.csv');
      expect(new TextDecoder().decode(await extractEntry(z, e))).toBe(csv);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
