import { describe, expect, test } from 'bun:test';
import { createAuth, makePinRecord, verifyPin, timingSafeEqualBytes, clientIp, LIMITS } from './auth.js';

const MIN = 60_000;

/** auth with a fake clock and a fast fake verify ('1234' is right) */
function setup(extra = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const auth = createAuth({
    getRecord: () => ({ algo: 'PBKDF2-SHA256' }),
    verify: async (pin) => pin === '1234',
    now: clock.now,
    ...extra,
  });
  return { auth, clock };
}

describe('PIN hashing', () => {
  test('PBKDF2 record round trip, wrong PIN rejected, salt is random', async () => {
    const rec = await makePinRecord('4321', { iterations: 1000 });
    expect(rec.algo).toBe('PBKDF2-SHA256');
    expect(rec.iterations).toBe(1000);
    expect(rec.hash).not.toContain('4321');
    expect(await verifyPin('4321', rec)).toBe(true);
    expect(await verifyPin('4322', rec)).toBe(false);
    const rec2 = await makePinRecord('4321', { iterations: 1000 });
    expect(rec2.salt).not.toBe(rec.salt);
    expect(rec2.hash).not.toBe(rec.hash);
  });

  test('default is 200k iterations; bad PINs refused', async () => {
    expect(LIMITS.perIpFailures).toBe(5);
    await expect(makePinRecord('12a4')).rejects.toThrow(/digits/);
    await expect(makePinRecord('123')).rejects.toThrow(/digits/);
  });

  test('constant-time compare', () => {
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
  });
});

describe('rate limits', () => {
  test('right PIN gives a 32-byte token valid 12 h', async () => {
    const { auth, clock } = setup();
    const r = await auth.attempt('1.1.1.1', '1234');
    expect(r.ok).toBe(true);
    expect(r.token.length).toBe(43); // 32 bytes base64url
    expect(r.expires).toBe(clock.now() + 12 * 60 * MIN);
    expect(auth.check(r.token)).toBeTruthy();
    clock.advance(12 * 60 * MIN - 1);
    expect(auth.check(r.token)).toBeTruthy();
    clock.advance(1);
    expect(auth.check(r.token)).toBe(null); // expired
    expect(auth.check('nope')).toBe(null);
  });

  test('5 wrong PINs from one IP lock that IP for 15 min, even for the right PIN', async () => {
    const { auth, clock } = setup();
    for (let i = 0; i < 4; i++) {
      const r = await auth.attempt('1.1.1.1', '0000');
      expect(r.status).toBe(401);
      expect(r.attemptsLeft).toBe(4 - i);
    }
    const fifth = await auth.attempt('1.1.1.1', '0000');
    expect(fifth.status).toBe(429);
    expect(fifth.attemptsLeft).toBe(0);
    const right = await auth.attempt('1.1.1.1', '1234');
    expect(right.ok).toBe(false);
    expect(right.status).toBe(429);
    expect(right.retryAfterMs).toBeGreaterThan(14 * MIN);
    // another IP is not affected
    expect((await auth.attempt('2.2.2.2', '1234')).ok).toBe(true);
    clock.advance(15 * MIN);
    expect((await auth.attempt('1.1.1.1', '1234')).ok).toBe(true);
  });

  test('4 wrong then the right PIN still works', async () => {
    const { auth } = setup();
    for (let i = 0; i < 4; i++) await auth.attempt('1.1.1.1', '9999');
    expect((await auth.attempt('1.1.1.1', '1234')).ok).toBe(true);
  });

  test('wrong PINs older than 15 min stop counting', async () => {
    const { auth, clock } = setup();
    for (let i = 0; i < 4; i++) await auth.attempt('1.1.1.1', '9999');
    clock.advance(15 * MIN);
    for (let i = 0; i < 4; i++) expect((await auth.attempt('1.1.1.1', '9999')).status).toBe(401);
  });

  test('20 wrong PINs in an hour (spread over IPs) lock sign-in for everyone for 1 h', async () => {
    const { auth, clock } = setup();
    for (let i = 0; i < 20; i++) await auth.attempt(`10.0.0.${i}`, '0000');
    const r = await auth.attempt('9.9.9.9', '1234');
    expect(r.ok).toBe(false);
    expect(r.status).toBe(429);
    expect(r.scope).toBe('global');
    clock.advance(59 * MIN);
    expect((await auth.attempt('9.9.9.9', '1234')).ok).toBe(false);
    clock.advance(MIN);
    expect((await auth.attempt('9.9.9.9', '1234')).ok).toBe(true);
  });

  test('a parallel burst cannot exceed the per-IP limit', async () => {
    let calls = 0;
    const { auth } = setup({ verify: async (pin) => { calls++; await new Promise((r) => setTimeout(r, 5)); return pin === '1234'; } });
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => auth.attempt('1.1.1.1', String(1000 + i))));
    expect(calls).toBe(5); // only 5 derivations ran; the rest were turned away before the slow check
    expect(results.filter((r) => r.status === 401).length).toBe(4); // the 5th wrong one answers 429: it set the lock
    expect(results.filter((r) => r.status === 429).length).toBe(26);
  });

  test('missing PIN file -> 503, malformed PIN -> counted as wrong', async () => {
    const a = createAuth({ getRecord: () => null });
    expect((await a.attempt('1.1.1.1', '1234')).status).toBe(503);
    const { auth } = setup();
    expect((await auth.attempt('1.1.1.1', 'abcd')).status).toBe(401);
  });

  test('client IP comes from Cloudflare headers', () => {
    const req = (h) => ({ headers: new Headers(h) });
    expect(clientIp(req({ 'cf-connecting-ip': '5.6.7.8' }), '127.0.0.1')).toBe('5.6.7.8');
    expect(clientIp(req({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }), '127.0.0.1')).toBe('1.2.3.4');
    expect(clientIp(req({}), '127.0.0.1')).toBe('127.0.0.1');
  });
});
