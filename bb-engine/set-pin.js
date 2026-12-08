// Set the BB engine PIN:   deno run --allow-read --allow-write set-pin.js 1234 [--root=E:\backtest-beast]
// Writes <root>/config/pin.json = PBKDF2-SHA256 (200k iterations, random 16-byte salt) of the PIN. The PIN itself is
// never stored. The running server reads pin.json on every sign-in, so no restart is needed; tokens already handed
// out stay valid until they expire (restart the server to log everyone out).

import { join } from 'node:path';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { makePinRecord, PIN_RE } from './auth.js';
import { defaultRoot, parseArgs } from './config.js';

export async function setPin(pin, root = defaultRoot()) {
  if (!PIN_RE.test(String(pin))) throw new Error('The PIN must be 4 to 12 digits (the website asks for 4).');
  const dir = join(root, 'config');
  await mkdir(dir, { recursive: true });
  const record = await makePinRecord(String(pin));
  const file = join(dir, 'pin.json');
  await writeFile(`${file}.tmp`, JSON.stringify(record, null, 2));
  await rename(`${file}.tmp`, file);
  return file;
}

if (import.meta.main) {
  const pin = Deno.args.find((a) => !a.startsWith('--'));
  const args = parseArgs(Deno.args);
  if (!pin) {
    console.error('usage: deno run --allow-read --allow-write set-pin.js <4-digit PIN> [--root=DIR]');
    Deno.exit(2);
  }
  try {
    const file = await setPin(pin, typeof args.root === 'string' ? args.root : undefined);
    console.log(`PIN saved (hashed) to ${file}`);
  } catch (e) {
    console.error(e.message);
    Deno.exit(1);
  }
}
