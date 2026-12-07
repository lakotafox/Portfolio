import { describe, expect, test } from 'bun:test';
import { parseCsv, parseTime, detectDelimiter } from './csv.js';
import { loadBars } from './index.js';

const D = (s) => Date.UTC(...s.split('-').map((x, i) => (i === 1 ? +x - 1 : +x)));

describe('parseTime', () => {
  test('formats', () => {
    expect(parseTime('2024-03-05')).toBe(D('2024-03-05'));
    expect(parseTime('2024-03-05 14:30:15')).toBe(Date.UTC(2024, 2, 5, 14, 30, 15));
    expect(parseTime('2024-03-05T14:30:00Z')).toBe(Date.UTC(2024, 2, 5, 14, 30));
    expect(parseTime('2024-03-05T14:30:00+02:00')).toBe(Date.UTC(2024, 2, 5, 12, 30));
    expect(parseTime('2024/03/05')).toBe(D('2024-03-05'));
    expect(parseTime('03/05/2024')).toBe(D('2024-03-05'));   // US M/D/Y
    expect(parseTime('25/03/2024')).toBe(D('2024-03-25'));   // first > 12 -> D/M
    expect(parseTime('05.03.2024')).toBe(D('2024-03-05'));   // dots -> D.M.Y
    expect(parseTime('20240305')).toBe(D('2024-03-05'));
    expect(parseTime('1709596800')).toBe(1709596800000);      // seconds
    expect(parseTime('1709596800000')).toBe(1709596800000);   // ms
    expect(parseTime('1709596800000000')).toBe(1709596800000); // us
    expect(parseTime('garbage')).toBeNaN();
    expect(parseTime('')).toBeNaN();
    expect(parseTime('2024-13-40')).toBeNaN();
  });
});

describe('parseCsv', () => {
  const basic = 'Date,Open,High,Low,Close,Volume\n2024-01-02,10,12,9,11,100\n2024-01-03,11,13,10,12,200\n2024-01-04,12,14,11,13,300\n';

  test('basic file', () => {
    const { bars, warnings } = parseCsv(basic, { symbol: 'X' });
    expect(bars.symbol).toBe('X');
    expect(bars.source).toBe('csv');
    expect(bars.interval).toBe('1d');
    expect(Array.from(bars.c)).toEqual([11, 12, 13]);
    expect(Array.from(bars.v)).toEqual([100, 200, 300]);
    expect(bars.t).toBeInstanceOf(Float64Array);
    expect(bars.t[0]).toBe(D('2024-01-02'));
    expect(warnings).toEqual([]);
  });

  test('header aliases, any case, extra columns', () => {
    const csv = 'TIMESTAMP,OPEN PRICE,HIGH,LOW,LAST,Vol,Other\n2024-01-02,1,2,0.5,1.5,10,zz\n2024-01-03,1.5,2.5,1,2,20,zz\n';
    const { bars } = parseCsv(csv);
    expect(Array.from(bars.o)).toEqual([1, 1.5]);
    expect(Array.from(bars.c)).toEqual([1.5, 2]);
    expect(Array.from(bars.v)).toEqual([10, 20]);
    const csv2 = 'datetime,o,h,l,c,volume\n2024-01-02 09:30:00,1,2,0.5,1.5,10\n2024-01-02 09:31:00,1.5,2,1,1.7,5\n';
    const r = parseCsv(csv2);
    expect(r.bars.t[1] - r.bars.t[0]).toBe(60000);
    expect(r.bars.interval).toBe('1m');
  });

  test('semicolon and tab separators, decimal comma', () => {
    const semi = 'Date;Open;High;Low;Close;Volume\n2024-01-02;1,5;2,5;1,0;2,0;1000\n2024-01-03;2,0;3,0;1,5;2,5;1200\n';
    expect(detectDelimiter(semi)).toBe(';');
    const a = parseCsv(semi).bars;
    expect(Array.from(a.o)).toEqual([1.5, 2]);
    expect(Array.from(a.c)).toEqual([2, 2.5]);
    const tab = 'Date\tOpen\tHigh\tLow\tClose\n2024-01-02\t1\t2\t0.5\t1.5\n2024-01-03\t1.5\t2\t1\t1.7\n';
    expect(detectDelimiter(tab)).toBe('\t');
    expect(Array.from(parseCsv(tab).bars.c)).toEqual([1.5, 1.7]);
  });

  test('thousands separators and quotes in comma files', () => {
    const csv = 'Date,Open,High,Low,Close,Volume\n2024-01-02,"1,000.5","1,010","990","1,005.25","12,345"\n2024-01-03,1005,1020,1000,1010,1\n';
    const { bars } = parseCsv(csv);
    expect(bars.o[0]).toBe(1000.5);
    expect(bars.c[0]).toBe(1005.25);
    expect(bars.v[0]).toBe(12345);
  });

  test('unix seconds and milliseconds', () => {
    const s = 'time,open,high,low,close\n1704153600,1,2,0.5,1.5\n1704240000,1.5,2,1,1.7\n';
    expect(parseCsv(s).bars.t[0]).toBe(1704153600000);
    const ms = 'time,open,high,low,close\n1704153600000,1,2,0.5,1.5\n1704240000000,1.5,2,1,1.7\n';
    expect(parseCsv(ms).bars.t[1]).toBe(1704240000000);
  });

  test('unsorted rows are sorted', () => {
    const csv = 'Date,Open,High,Low,Close\n2024-01-04,3,3,3,3\n2024-01-02,1,1,1,1\n2024-01-03,2,2,2,2\n';
    const { bars } = parseCsv(csv);
    expect(Array.from(bars.c)).toEqual([1, 2, 3]);
    for (let i = 1; i < bars.t.length; i++) expect(bars.t[i]).toBeGreaterThan(bars.t[i - 1]);
  });

  test('duplicates removed, last row wins, with a warning', () => {
    const csv = 'Date,Open,High,Low,Close\n2024-01-02,1,1,1,1\n2024-01-02,9,9,9,9\n2024-01-03,2,2,2,2\n';
    const { bars, warnings } = parseCsv(csv);
    expect(bars.t.length).toBe(2);
    expect(bars.c[0]).toBe(9);
    expect(warnings.some((w) => /duplicate/.test(w))).toBe(true);
  });

  test('NaN rows are dropped', () => {
    const csv = 'Date,Open,High,Low,Close,Volume\n2024-01-02,1,2,0.5,1.5,10\n2024-01-03,,,,,\n2024-01-04,abc,2,1,1.5,1\nnot a date,1,2,1,1,1\n2024-01-05,2,3,1,2.5,NaN\n';
    const { bars, warnings } = parseCsv(csv);
    expect(bars.t.length).toBe(2);
    expect(bars.v[1]).toBe(0); // NaN volume becomes 0, the row is kept
    expect(warnings.some((w) => /3 row\(s\) dropped/.test(w))).toBe(true);
    for (const k of ['o', 'h', 'l', 'c']) expect(Array.from(bars[k]).every(Number.isFinite)).toBe(true);
  });

  test('Adj Close scales the candle; adjusted=false leaves it raw', () => {
    const csv = 'Date,Open,High,Low,Close,Adj Close,Volume\n2024-01-02,100,110,90,100,50,10\n2024-01-03,100,100,100,100,100,10\n';
    const a = parseCsv(csv);
    expect(a.bars.adjusted).toBe(true);
    expect(a.bars.c[0]).toBe(50);
    expect(a.bars.o[0]).toBe(50);
    expect(a.bars.h[0]).toBe(55);
    expect(a.bars.c[1]).toBe(100); // plain close column, not the adj one, drives unadjusted data
    const b = parseCsv(csv, { adjusted: false });
    expect(b.bars.adjusted).toBe(false);
    expect(b.bars.c[0]).toBe(100);
  });

  test('no header assumes time,o,h,l,c,v; close-only file works', () => {
    const r = parseCsv('2024-01-02,1,2,0.5,1.5,10\n2024-01-03,1.5,2,1,1.7,20\n');
    expect(Array.from(r.bars.c)).toEqual([1.5, 1.7]);
    expect(r.warnings[0]).toMatch(/No header/);
    const c = parseCsv('date,close\n2024-01-02,5\n2024-01-03,6\n');
    expect(Array.from(c.bars.o)).toEqual([5, 6]);
    expect(c.warnings.some((w) => /missing/.test(w))).toBe(true);
  });

  test('BOM, CRLF, errors', () => {
    expect(parseCsv('﻿Date,Open,High,Low,Close\r\n2024-01-02,1,2,0.5,1.5\r\n2024-01-03,1,2,0.5,1.6\r\n').bars.t.length).toBe(2);
    expect(() => parseCsv('Date,Open\n2024-01-02,1\n')).toThrow(/close/);
    expect(() => parseCsv('Foo,Close\n1,2\n')).toThrow(/date/i);
    expect(() => parseCsv('Date,Close\n')).toThrow();
    expect(() => parseCsv('Date,Close\nx,y\nz,w\n')).toThrow(/no usable rows/);
  });

  test('loadBars csv from string and Blob-like', async () => {
    const p = [];
    const bars = await loadBars({ source: 'csv', file: basic }, (f, t) => p.push([f, t]));
    expect(bars.t.length).toBe(3);
    expect(p.at(-1)[0]).toBe(1);
    const file = { name: 'my-data.csv', text: async () => basic };
    const b2 = await loadBars({ source: 'csv', file });
    expect(b2.symbol).toBe('my-data');
    await expect(loadBars({ source: 'csv' })).rejects.toThrow();
  });
});
