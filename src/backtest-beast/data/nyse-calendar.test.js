// NYSE early-close calendar 1992-2027 (CONTRACT 18): rules, known dates, and the converters' SQL copy of the list.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { NYSE_EARLY_CLOSES, earlyCloseOf, EARLY_CLOSE_CALENDAR } from './nyse-calendar.js';

const day = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);
const close = (iso) => { const m = earlyCloseOf(day(iso)); return m == null ? null : `${String(m / 60 | 0).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };

describe('NYSE early closes', () => {
  test('known 13:00 closes (NYSE notices and the minute store) and the dates that are NOT early closes', () => {
    for (const d of ['2023-11-24', '2024-07-03', '2024-12-24', '2019-12-24', '2023-07-03', '2025-07-03', '2025-11-28', '2025-12-24',
      '2013-07-03', '2019-07-03', '2002-07-05', '1996-07-05', '1995-07-03', '1997-12-26', '2003-12-26', '1999-12-31',
      '2018-12-24', '2012-11-23', '1993-11-26', '2026-11-27', '2026-12-24', '2027-11-26']) expect([d, close(d)]).toEqual([d, '13:00']);
    // 1992: the day after Thanksgiving and Christmas Eve closed at 14:00; unscheduled market-wide closes
    expect(['1992-11-27', '1992-12-24', '1996-01-08', '1994-02-11', '1997-10-27'].map(close)).toEqual(['14:00', '14:00', '14:00', '14:30', '15:30']);
    for (const d of [
      '2024-07-02', '2024-11-27', '2024-12-26', '2024-12-31', // normal days around the holidays
      '2002-07-03', '1996-07-03', // Wednesday July 3 before 2013: the early close was Friday July 5
      '2015-07-02', '2020-07-02', '2026-07-02', '2021-07-02', '2022-07-01', // July 4 on a Saturday / Sunday / Monday
      '2027-07-02', '2027-12-23', '2021-12-23', '2010-12-23', // Christmas on a Saturday: Friday is the holiday, Thursday a full day
      '2008-12-26', '2014-12-26', '2025-12-26', // Fridays after Christmas other than 1997 and 2003
      '1993-07-02', '1994-07-01', '1998-07-02', '1992-07-02', // before the 1995 rule, or July 3 a holiday
      '2005-06-01', // NYSE-only systems stop at 15:56, other venues to 16:00
      '2000-12-29', '2001-12-31', '1998-12-31', // New Year's Eve is a full day except 1999
    ]) expect([d, close(d)]).toEqual([d, null]);
  });

  test('every year 1992-2027 by the rules; weekdays only, one entry per date', () => {
    expect(NYSE_EARLY_CLOSES.length).toBe(81);
    expect(new Set(NYSE_EARLY_CLOSES.map((x) => x.date)).size).toBe(81);
    for (const x of NYSE_EARLY_CLOSES) {
      const w = new Date(x.day * 86400000).getUTCDay();
      expect([x.date, w >= 1 && w <= 5]).toEqual([x.date, true]);
    }
    const thanksgiving = NYSE_EARLY_CLOSES.filter((x) => x.why === 'day after Thanksgiving');
    expect(thanksgiving.length).toBe(36); // one every year 1992-2027
    for (const x of thanksgiving) {
      const d = new Date(x.day * 86400000);
      expect([x.date, d.getUTCDay(), d.getUTCDate() >= 23 && d.getUTCDate() <= 29]).toEqual([x.date, 5, true]);
    }
    expect(earlyCloseOf(day('1991-11-29'))).toBeNull(); // outside 1992-2027
    expect(EARLY_CLOSE_CALENDAR).toBe('NYSE 1992-2027');
  });

  test('bb-engine/bulk/nyse-early-closes.sql holds the same dates and closes', () => {
    const sql = readFileSync(new URL('../../../bb-engine/bulk/nyse-early-closes.sql', import.meta.url), 'utf8');
    const rows = [...sql.matchAll(/\(DATE '(\d{4}-\d{2}-\d{2})', (\d+)\)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(rows).toEqual(NYSE_EARLY_CLOSES.map((x) => `${x.date} ${x.minute}`));
    const ps1 = readFileSync(new URL('../../../bb-engine/bulk/rebuild-minute-daily.ps1', import.meta.url), 'utf8');
    expect(ps1).toContain(`$calendar = '${EARLY_CLOSE_CALENDAR}'`);
    expect(readFileSync(new URL('../../../bb-engine/bulk/minute-final.sql', import.meta.url), 'utf8')).toContain(`'${EARLY_CLOSE_CALENDAR}' AS dailyEarlyCloses`);
  });
});
