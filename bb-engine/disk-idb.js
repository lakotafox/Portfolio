// Disk-backed stand-in for the small part of IndexedDB that src/backtest-beast/data/cache.js uses
// (open -> transaction -> objectStore -> get / put / delete / clear / getAllKeys / count / getAll).
// Installed as globalThis.indexedDB in the BB server (Deno has no IndexedDB), so EVERY shared data loader
// (Binance, Coinbase, Binance perp zips, futures, S&P 500 membership ...) caches on disk with its own incremental
// tail logic, without any change to the browser code.
//
// Layout: <root>/<db>/<store>/<readable key>~<fnv32 of the exact key>.bbc, one file per key (a key is
// `source|symbol|interval`). The hash keeps keys that differ only in letter case apart on Windows' case-insensitive
// file system. Files are written to a temp name and renamed, so a crash never leaves half a file.
// Values are packed with codec.js packBinary (raw typed-array bytes, no base64).

import { mkdir, readFile, writeFile, rename, rm, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { packBinary, unpackBinary } from './codec.js';

const EXT = '.bbc';

/** FNV-1a 32-bit hash as 8 hex chars. */
export function fnv32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Key -> file name (readable part: [A-Za-z0-9._-] kept, everything else %XX of its UTF-8 bytes). */
export function keyToFile(key) {
  const k = String(key);
  let out = '';
  for (const b of new TextEncoder().encode(k)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9._-]/.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  if (out.length > 180) throw new Error('cache key too long');
  return `${out}~${fnv32(k)}${EXT}`;
}

/** File name -> key (null for files that are not ours). */
export function fileToKey(name) {
  if (!name.endsWith(EXT)) return null;
  const i = name.lastIndexOf('~');
  if (i < 0) return null;
  try { return decodeURIComponent(name.slice(0, i)); } catch { return null; }
}

function makeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, readyState: 'pending' };
}
const fire = (fn, target) => { if (typeof fn === 'function') { try { fn({ target }); } catch { /* listener error */ } } };

/** Low-level file store under one directory (also used directly by data-service.js for the Yahoo cache). */
export function createFileStore(dir) {
  let made = null;
  const ensure = () => (made ||= mkdir(dir, { recursive: true }));
  return {
    dir,
    async get(key) {
      try { return unpackBinary(await readFile(join(dir, keyToFile(key)))); }
      catch (e) { if (e && (e.code === 'ENOENT' || e.name === 'NotFound')) return undefined; throw e; }
    },
    async put(key, value) {
      await ensure();
      const file = join(dir, keyToFile(key));
      const tmp = `${file}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
      await writeFile(tmp, packBinary(value));
      await rename(tmp, file);
    },
    async delete(key) { await rm(join(dir, keyToFile(key)), { force: true }); },
    async keys() {
      try { return (await readdir(dir)).map(fileToKey).filter((k) => k != null); }
      catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
    },
    async clear() { for (const k of await this.keys()) await this.delete(k); },
    async bytes() {
      let total = 0;
      try { for (const n of await readdir(dir)) { try { total += (await stat(join(dir, n))).size; } catch { /* raced */ } } } catch { /* none */ }
      return total;
    },
  };
}

/**
 * @param {string} root  cache directory
 * @returns {{ open(name:string, version?:number): object }} an IDBFactory-shaped object
 */
export function createDiskIndexedDB(root) {
  const stores = new Map();
  const storeFor = (db, name) => {
    const k = `${db}/${name}`;
    if (!stores.has(k)) stores.set(k, createFileStore(join(root, safeDir(db), safeDir(name))));
    return stores.get(k);
  };

  function makeDb(dbName) {
    const db = {
      name: dbName,
      version: 1,
      objectStoreNames: { contains: () => true, length: 1 },
      createObjectStore: (name) => ({ name }),
      close() {},
      transaction(names, mode = 'readonly') {
        const name = Array.isArray(names) ? names[0] : names;
        const tx = { mode, error: null, oncomplete: null, onerror: null, onabort: null, db };
        const ops = [];
        let failed = false;
        const queue = (fn) => {
          const req = makeRequest();
          ops.push({ req, fn });
          return req;
        };
        const store = storeFor(dbName, name);
        const ro = () => { if (mode !== 'readwrite') throw Object.assign(new Error('ReadOnlyError'), { name: 'ReadOnlyError' }); };
        tx.objectStore = () => ({
          name,
          get: (key) => queue(() => store.get(key)),
          getAll: () => queue(async () => Promise.all((await store.keys()).map((k) => store.get(k)))),
          getAllKeys: () => queue(() => store.keys()),
          count: () => queue(async () => (await store.keys()).length),
          put: (value, key) => { ro(); return queue(async () => { await store.put(key, value); return key; }); },
          add: (value, key) => { ro(); return queue(async () => { if ((await store.get(key)) !== undefined) throw new Error('ConstraintError'); await store.put(key, value); return key; }); },
          delete: (key) => { ro(); return queue(async () => { await store.delete(key); }); },
          clear: () => { ro(); return queue(async () => { await store.clear(); }); },
        });
        tx.abort = () => { failed = true; };
        // run after the caller has attached its handlers (they are set right after the request is made)
        setTimeout(async () => {
          while (ops.length && !failed) {
            const { req, fn } = ops.shift();
            try {
              req.result = await fn();
              req.readyState = 'done';
              fire(req.onsuccess, req);
            } catch (e) {
              req.error = e; req.readyState = 'done'; tx.error = e; failed = true;
              fire(req.onerror, req);
            }
          }
          if (failed) { fire(tx.onerror, tx); fire(tx.onabort, tx); } else fire(tx.oncomplete, tx);
        }, 0);
        return tx;
      },
    };
    return db;
  }

  return {
    open(name, version = 1) {
      const req = makeRequest();
      req.onupgradeneeded = null; req.onblocked = null;
      setTimeout(() => {
        req.result = makeDb(String(name));
        req.readyState = 'done';
        fire(req.onsuccess, req);
      }, 0);
      return req;
    },
    deleteDatabase() { const req = makeRequest(); setTimeout(() => fire(req.onsuccess, req), 0); return req; },
    /** total bytes on disk (for /status) */
    async bytes() {
      let total = 0;
      for (const s of stores.values()) total += await s.bytes();
      return total;
    },
  };
}

function safeDir(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '_') || '_';
}
