// Tiny key/value cache on IndexedDB (db `backtest-beast`, store `bars`).
// Keys look like `source|symbol|interval`. Values are any structured-clonable
// object (we store Float64Array columns directly, no JSON). When IndexedDB is
// missing (bun tests, some private modes) or fails to open, an in-memory Map
// takes over so callers never need to care.

const DB_NAME = 'backtest-beast';
const STORE = 'bars';

const mem = new Map();
let dbPromise = null;

export const cacheKey = (source, symbol, interval) => `${source}|${symbol}|${interval}`;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    const idb = globalThis.indexedDB;
    if (!idb) return resolve(null);
    try {
      const req = idb.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

/** Run one request against the store; resolves undefined on any IndexedDB failure (callers treat it as a miss). */
async function tx(mode, fn) {
  const db = await openDb();
  if (!db) return { fallback: true };
  return new Promise((resolve) => {
    try {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve({ value: req?.result });
      t.onerror = t.onabort = () => resolve({ value: undefined, failed: true });
    } catch {
      resolve({ value: undefined, failed: true });
    }
  });
}

/** @returns {Promise<any|undefined>} the stored value, or undefined */
export async function cacheGet(key) {
  const r = await tx('readonly', (s) => s.get(key));
  if (r.fallback) return mem.get(key);
  return r.value;
}

export async function cachePut(key, value) {
  const r = await tx('readwrite', (s) => s.put(value, key));
  // Quota or other failure: keep it in memory for this session rather than lose it.
  if (r.fallback || r.failed) mem.set(key, value);
  else mem.delete(key);
}

export async function cacheDelete(key) {
  mem.delete(key);
  await tx('readwrite', (s) => s.delete(key));
}

export async function cacheClear() {
  mem.clear();
  await tx('readwrite', (s) => s.clear());
}

/** Keys currently stored (IndexedDB plus memory fallback). */
export async function cacheKeys() {
  const r = await tx('readonly', (s) => s.getAllKeys());
  return [...new Set([...(r.value ?? []), ...mem.keys()])];
}
