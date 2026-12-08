// PIN auth for the BB engine (CONTRACT.md section 16).
//
// - The PIN is stored as PBKDF2-SHA256 (200k iterations, 16-byte random salt) in <root>/config/pin.json; checking it
//   derives the same key and compares it in constant time.
// - Rate limits: 5 wrong PINs from one IP inside 15 min -> that IP waits 15 min; 20 wrong PINs in total inside 1 hour ->
//   auth is locked for everyone for 1 hour. A lock rejects even the right PIN until it ends.
//   An attempt is counted as wrong BEFORE the slow key derivation runs and un-counted when the PIN turns out right, so
//   a burst of parallel guesses cannot slip past the limits while the derivations are in flight.
// - Tokens: 32 random bytes (base64url), valid 12 h, kept only in memory (a restart logs everyone out).
//
// Pure logic with injectable clock and crypto: tested under bun (auth.test.js), used by main.js under Deno.

export const PBKDF2_ITERATIONS = 200_000;
export const MIN = 60_000;
export const LIMITS = Object.freeze({
  perIpFailures: 5, perIpWindowMs: 15 * MIN, perIpLockMs: 15 * MIN,
  globalFailures: 20, globalWindowMs: 60 * MIN, globalLockMs: 60 * MIN,
  tokenTtlMs: 12 * 60 * MIN,
});
export const PIN_RE = /^\d{4,12}$/;

const enc = new TextEncoder();

export function toB64(u8) {
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
}
export function fromB64(b64) {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
const b64url = (u8) => toB64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** PBKDF2-SHA256(pin, salt) -> 32 bytes. */
export async function derivePin(pin, salt, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

/** Constant-time equality of two byte arrays (length mismatch is not secret: both are 32-byte hashes). */
export function timingSafeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/**
 * Make the record written to pin.json.
 * @returns {Promise<{v:1, algo:'PBKDF2-SHA256', iterations:number, salt:string, hash:string, createdAt:string}>}
 */
export async function makePinRecord(pin, { iterations = PBKDF2_ITERATIONS, salt } = {}) {
  if (!PIN_RE.test(String(pin))) throw new Error('The PIN must be 4 to 12 digits');
  const s = salt ?? crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePin(String(pin), s, iterations);
  return { v: 1, algo: 'PBKDF2-SHA256', iterations, salt: toB64(s), hash: toB64(hash), createdAt: new Date().toISOString() };
}

/** Check a PIN against a pin.json record (constant-time compare of the derived keys). */
export async function verifyPin(pin, record) {
  if (!record || record.algo !== 'PBKDF2-SHA256' || typeof pin !== 'string' || pin.length > 64) return false;
  const want = fromB64(record.hash);
  const got = await derivePin(pin, fromB64(record.salt), record.iterations);
  return timingSafeEqualBytes(got, want);
}

/**
 * Auth state: rate limits, locks and tokens.
 * @param {{ getRecord: () => (object|null|Promise<object|null>), now?: () => number, limits?: object,
 *           verify?: (pin:string, record:object) => Promise<boolean>, randomBytes?: (n:number) => Uint8Array }} opts
 */
export function createAuth({ getRecord, now = () => Date.now(), limits = LIMITS, verify = verifyPin, randomBytes } = {}) {
  const L = { ...LIMITS, ...limits };
  const rand = randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
  /** ip -> { fails:number[] (times of wrong PINs), lockedUntil:number, pending:number (checks in flight) } */
  const ips = new Map();
  let globalFails = [];
  let globalPending = 0;
  let globalLockedUntil = 0;
  /** token -> { expires, ip } */
  const tokens = new Map();

  const ipState = (ip) => {
    let s = ips.get(ip);
    if (!s) { s = { fails: [], lockedUntil: 0, pending: 0 }; ips.set(ip, s); }
    return s;
  };

  function prune(t) {
    globalFails = globalFails.filter((x) => t - x < L.globalWindowMs);
    for (const [ip, s] of ips) {
      s.fails = s.fails.filter((x) => t - x < L.perIpWindowMs);
      if (!s.fails.length && s.lockedUntil <= t && !s.pending) ips.delete(ip);
    }
    for (const [tok, v] of tokens) if (v.expires <= t) tokens.delete(tok);
  }

  /** null when allowed, else { error, retryAfterMs, scope } */
  function lockOf(ip, t) {
    if (globalLockedUntil > t) return { error: 'Too many wrong PINs; sign-in is locked for everyone for a while', retryAfterMs: globalLockedUntil - t, scope: 'global' };
    const s = ips.get(ip);
    if (s && s.lockedUntil > t) return { error: 'Too many wrong PINs from this address; wait and try again', retryAfterMs: s.lockedUntil - t, scope: 'ip' };
    // checks still in flight count as possible failures, so a parallel burst cannot exceed the limits
    if (s && s.fails.length + s.pending >= L.perIpFailures) return { error: 'Too many PIN attempts at once; try again in a moment', retryAfterMs: 2000, scope: 'ip', busy: true };
    if (globalFails.length + globalPending >= L.globalFailures) return { error: 'Too many PIN attempts at once; try again in a moment', retryAfterMs: 2000, scope: 'global', busy: true };
    return null;
  }

  function recordFailure(ip, t) {
    const s = ipState(ip);
    s.fails.push(t);
    globalFails.push(t);
    if (s.fails.length >= L.perIpFailures) { s.lockedUntil = t + L.perIpLockMs; s.fails = []; }
    if (globalFails.length >= L.globalFailures) { globalLockedUntil = t + L.globalLockMs; globalFails = []; }
  }

  /**
   * One sign-in attempt.
   * @returns {Promise<{ok:true, token:string, expires:number} | {ok:false, status:number, error:string, retryAfterMs?:number}>}
   */
  async function attempt(ip, pin) {
    const t = now();
    prune(t);
    const lock = lockOf(ip, t);
    if (lock) return { ok: false, status: 429, ...lock };
    const pinStr = typeof pin === 'string' ? pin : typeof pin === 'number' ? String(pin) : '';
    // reserve the slot synchronously, before the first await, so parallel attempts see each other
    const s = ipState(ip);
    s.pending++; globalPending++;
    let good = false, record = null;
    try {
      record = await getRecord();
      if (record && PIN_RE.test(pinStr)) good = await verify(pinStr, record);
    } catch { good = false; } finally { s.pending--; globalPending--; }
    if (!record) return { ok: false, status: 503, error: 'No PIN is set on this machine (run set-pin.js)' };
    if (!good) {
      const t1 = now();
      recordFailure(ip, t1);
      const lock = lockOf(ip, t1);
      if (lock && !lock.busy) return { ok: false, status: 429, ...lock, error: `Wrong PIN. ${lock.error}`, attemptsLeft: 0 };
      return { ok: false, status: 401, error: 'Wrong PIN', attemptsLeft: Math.max(0, L.perIpFailures - s.fails.length) };
    }
    // a lock set by other attempts while this check ran still wins
    const t2 = now();
    if (globalLockedUntil > t2 || s.lockedUntil > t2) return { ok: false, status: 429, ...lockOf(ip, t2) };
    const token = b64url(rand(32));
    const expires = now() + L.tokenTtlMs;
    tokens.set(token, { expires, ip });
    return { ok: true, token, expires };
  }

  /** @returns {{expires:number, ip:string}|null} */
  function check(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const v = tokens.get(token);
    if (!v) return null;
    if (v.expires <= now()) { tokens.delete(token); return null; }
    return v;
  }

  function revoke(token) { tokens.delete(token); }

  function stats() {
    const t = now();
    prune(t);
    return { tokens: tokens.size, lockedIps: [...ips.values()].filter((s) => s.lockedUntil > t).length, globalLocked: globalLockedUntil > t };
  }

  return { attempt, check, revoke, stats };
}

/** The client's IP as Cloudflare saw it (cloudflared forwards from 127.0.0.1, so the socket address is useless). */
export function clientIp(req, remoteAddr) {
  const cf = req.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return remoteAddr || 'unknown';
}
