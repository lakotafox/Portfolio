// CSV import. Detects the delimiter, the header row, column aliases and the
// date format, then hands the rows to buildBars (sort, dedupe, NaN rows dropped).
import { buildBars, inferInterval, medianSpacing } from './util.js';

// Header aliases, compared after lower-casing and removing every non-alphanumeric char.
const ALIASES = {
  time: ['date', 'datetime', 'timestamp', 'time', 'opentime', 'datetimeutc', 'dateutc', 'day', 'period', 'ts', 'unixtime', 'epoch'],
  open: ['open', 'o', 'openprice', 'opening'],
  high: ['high', 'h', 'highprice'],
  low: ['low', 'l', 'lowprice'],
  close: ['close', 'c', 'closeprice', 'last', 'price', 'closing'],
  adj: ['adjclose', 'adjustedclose', 'closeadj', 'adjclosing'],
  volume: ['volume', 'vol', 'v', 'volumebtc', 'volumeusd', 'basevolume', 'qty', 'quantity'],
};
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Pick the delimiter that splits the first lines into the most (and a consistent number of) columns. */
export function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 10);
  let best = ',', bestScore = 0;
  for (const d of [',', ';', '\t']) {
    const counts = lines.map((l) => splitLine(l, d).length);
    const first = counts[0];
    if (first < 2) continue;
    const consistent = counts.filter((c) => c === first).length;
    const score = consistent * 1000 + first;
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

/** Split one line on `d`, honouring double quotes. */
function splitLine(line, d) {
  if (!line.includes('"')) return line.split(d);
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === d) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * Parse a time cell to ms since epoch (UTC) or NaN.
 * Accepts unix seconds / ms (also microseconds / nanoseconds), ISO 8601, `YYYY-MM-DD[ HH:MM[:SS]]`,
 * `YYYY/MM/DD`, `DD.MM.YYYY`, and `MM/DD/YYYY` (US; switches to D/M when the first number is above 12).
 * Strings without a timezone are read as UTC so results never depend on the machine's zone.
 */
export function parseTime(raw) {
  let s = String(raw ?? '').trim().replace(/^"|"$/g, '');
  if (!s) return NaN;
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const x = Number(s);
    const a = Math.abs(x);
    if (a >= 1e17) return x / 1e6;          // ns
    if (a >= 1e14) return x / 1e3;          // us
    if (a >= 1e11) return x;                // ms
    if (a >= 1e8 || s.length >= 9) return x * 1000; // s (also covers 1973+)
    if (/^\d{8}$/.test(s)) return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)); // YYYYMMDD
    return NaN;
  }
  let m;
  // Y-M-D or Y/M/D with optional time
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i))) {
    return ymd(+m[1], +m[2], +m[3], m[4], m[5], m[6], m[7], m[8]);
  }
  // D.M.Y, D-M-Y, M/D/Y
  if ((m = s.match(/^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/))) {
    let a = +m[1], b = +m[3];
    let day, month;
    if (m[2] === '.') { day = a; month = b; }               // European with dots
    else if (a > 12) { day = a; month = b; }                // clearly D/M
    else { month = a; day = b; }                            // US M/D
    return ymd(+m[4], month, day, m[5], m[6], m[7]);
  }
  const t = Date.parse(s);                                  // "Jan 2, 2020" and friends
  return Number.isFinite(t) ? (/[zZ]|[+-]\d{2}:?\d{2}$|GMT|UTC/.test(s) ? t : t - new Date(t).getTimezoneOffset() * 60000) : NaN;
}

function ymd(y, mo, d, hh, mm, ss, frac, tz) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return NaN;
  let t = Date.UTC(y, mo - 1, d, hh ? +hh : 0, mm ? +mm : 0, ss ? +ss : 0, frac ? Math.round(+('0.' + frac) * 1000) : 0);
  if (tz && !/^z$/i.test(tz)) {
    const sign = tz[0] === '-' ? -1 : 1;
    const digits = tz.replace(/\D/g, '');
    t -= sign * (+digits.slice(0, 2) * 60 + +digits.slice(2, 4)) * 60000;
  }
  return t;
}

/** Parse a number cell; accepts decimal comma when the delimiter is not a comma, strips spaces/currency. */
function parseNum(raw, decimalComma) {
  if (raw == null) return NaN;
  let s = String(raw).trim().replace(/^"|"$/g, '');
  if (!s || s === '-' || /^(nan|null|na|n\/a|none)$/i.test(s)) return NaN;
  s = s.replace(/[\s$€£%]/g, '');
  if (decimalComma) s = s.replace(/\./g, '').replace(',', '.'); // 1.234,5 -> 1234.5
  else s = s.replace(/,/g, '');                                 // 1,234.5 -> 1234.5
  return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s) ? Number(s) : NaN;
}

/**
 * Parse CSV text into Bars.
 * @param {string} text
 * @param {{symbol?:string, interval?:string, adjusted?:boolean, assetClass?:string}} [opts]
 * @returns {{bars: object, warnings: string[]}}
 */
export function parseCsv(text, opts = {}) {
  const warnings = [];
  text = String(text ?? '').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('CSV has no data rows');
  const delim = detectDelimiter(text);
  const decimalComma = delim === ';' || delim === '\t' ? lines.slice(1, 6).some((l) => /\d,\d/.test(l) && !/\d\.\d/.test(l)) : false;
  const first = splitLine(lines[0], delim).map((c) => c.trim());

  // Header present when the first cell is not a date/number and some cell has letters.
  const hasHeader = !Number.isFinite(parseTime(first[0])) && first.some((c) => /[a-z]/i.test(c));
  const col = {};
  let start = 0;
  if (hasHeader) {
    start = 1;
    const names = first.map(norm);
    for (const [key, list] of Object.entries(ALIASES)) {
      const i = names.findIndex((n) => list.includes(n));
      if (i >= 0) col[key] = i;
    }
    if (col.close === undefined) throw new Error('CSV needs a close column (looked for: close, last, price)');
    if (col.time === undefined) throw new Error('CSV needs a date/time column (looked for: date, datetime, timestamp, time)');
  } else {
    // No header: assume time, open, high, low, close[, volume]
    Object.assign(col, { time: 0, open: 1, high: 2, low: 3, close: 4, volume: first.length > 5 ? 5 : undefined });
    if (first.length < 5) throw new Error('headerless CSV needs at least 5 columns: time,open,high,low,close');
    warnings.push('No header row found: assumed time,open,high,low,close,volume.');
  }

  const n = lines.length - start;
  const t = new Array(n), o = new Array(n), h = new Array(n), l = new Array(n), c = new Array(n), v = new Array(n), adj = new Array(n);
  for (let r = 0; r < n; r++) {
    const cells = splitLine(lines[start + r], delim);
    t[r] = parseTime(cells[col.time]);
    c[r] = parseNum(cells[col.close], decimalComma);
    // A close-only file (line/price data) becomes flat candles.
    o[r] = col.open === undefined ? c[r] : parseNum(cells[col.open], decimalComma);
    h[r] = col.high === undefined ? c[r] : parseNum(cells[col.high], decimalComma);
    l[r] = col.low === undefined ? c[r] : parseNum(cells[col.low], decimalComma);
    v[r] = col.volume === undefined ? 0 : parseNum(cells[col.volume], decimalComma);
    adj[r] = col.adj === undefined ? NaN : parseNum(cells[col.adj], decimalComma);
  }
  if (col.open === undefined || col.high === undefined || col.low === undefined) warnings.push('Open/high/low missing: used close for the missing columns.');

  // Adjusted close: scale o/h/l/c by adj/close, as the Yahoo path does.
  let adjusted = false;
  if (col.adj !== undefined && opts.adjusted !== false) {
    for (let i = 0; i < n; i++) {
      const k = adj[i] / c[i];
      if (Number.isFinite(k) && k > 0) { o[i] *= k; h[i] *= k; l[i] *= k; c[i] = adj[i]; }
    }
    adjusted = true;
  }

  const meta = { symbol: opts.symbol ?? 'CSV', source: 'csv', interval: opts.interval ?? '1d', adjusted, assetClass: opts.assetClass ?? 'other' };
  const { bars, dropped, duplicates } = buildBars({ t, o, h, l, c, v }, meta);
  if (dropped) warnings.push(`${dropped} row(s) dropped: unreadable date or price.`);
  if (duplicates) warnings.push(`${duplicates} duplicate timestamp(s) removed (last row kept).`);
  if (bars.t.length === 0) throw new Error('CSV has no usable rows');
  if (!opts.interval) bars.interval = inferInterval(medianSpacing(bars.t));
  return { bars, warnings };
}
