// NYSE shortened sessions 1992-2027 (CONTRACT 18): the days the US stock market closed before 16:00 New York, so the
// minute source can end the regular session there (bars after the close are after-hours, the close bar holds the
// closing auction). Pure rules, no data: the same dates are written into bb-engine/bulk/nyse-early-closes.sql for the
// converters (a test checks that both agree).
//
// Sources: NYSE "Holidays and trading hours" (nyse.com/markets/hours-calendars: 1:00 p.m. closes on the day before
// Independence Day, the day after Thanksgiving and Christmas Eve; 2026-2028 listed), NYSE's history of closings and
// early closings as compiled in pandas_market_calendars (holidays/nyse.py, calendars/nyse.py special_closes), CNN
// Money 1999-12-30 and the NYSE board decision for the 1999-12-31 Y2K close (missing from pandas_market_calendars).
// Checked against the minute store (2026-12-09, SPY + IBM + GE + MSFT + KO + XOM, every New York date 1992-01 to
// 2026-01): a day counts as short when the per-minute volume after 14:00 (14:30, 15:30) is under 8% of the morning's,
// its close = the candidate bar with the biggest print (the closing auction). All 78 dates below that the store covers
// are short at exactly their close (1997-10-27: trading stops after 15:30, the halt, no auction print); the only other
// short days are data holes (2022-09-30, 2023-03-10/13/14: most bars of the day missing for all six), not closes.
//
// Rules (New York dates):
// - Day after Thanksgiving (the Friday after the 4th Thursday of November): 14:00 in 1992, 13:00 since 1993.
// - Christmas Eve on a Monday to Thursday: 14:00 in 1992, 13:00 since (1993-1995 it was a Friday holiday or a weekend).
// - Day before Independence Day, 13:00: July 3 on a Monday, Tuesday or Thursday since 1995, on a Wednesday since 2013;
//   1996-2012, with July 4 on a Thursday, the early close was Friday July 5 instead (1996, 2002). No early close when
//   July 4 is a Saturday (Friday July 3 is the holiday), a Sunday or a Monday.
// - One-offs at 13:00: 1997-12-26 and 2003-12-26 (Fridays after Christmas), 1999-12-31 (Y2K).
// - Unscheduled, market-wide: 1994-02-11 14:30 (snow), 1996-01-08 14:00 (snow), 1997-10-27 15:30 (circuit breaker
//   halt). Not 2005-06-01: only NYSE's own systems stopped at 15:56, the other venues traded to 16:00 (the minute
//   store's consolidated bars run to 16:00 that day).
// Full-day closures (holidays, 2001-09-11..14, 2012-10-29/30 ...) are not needed: the store has no bars on them.

const DAY_MS = 86_400_000;
export const EARLY_CLOSE_FIRST_YEAR = 1992;
export const EARLY_CLOSE_LAST_YEAR = 2027;
/** The minute store's manifest.dailyEarlyCloses once its daily files follow this calendar (minute-final.sql,
 * rebuild-minute-daily.ps1 -EarlyCloses). */
export const EARLY_CLOSE_CALENDAR = 'NYSE 1992-2027';

const dayOf = (y, m, d) => Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
const weekday = (day) => new Date(day * DAY_MS).getUTCDay(); // 0 = Sunday
const isoOf = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

const ONE_OFFS = [
  ['1994-02-11', 870, 'snowstorm (unscheduled)'],
  ['1996-01-08', 840, 'snowstorm (unscheduled)'],
  ['1997-10-27', 930, 'circuit breaker halt (unscheduled)'],
  ['1997-12-26', 780, 'day after Christmas'],
  ['1999-12-31', 780, 'New Year\'s Eve 1999 (Y2K)'],
  ['2003-12-26', 780, 'day after Christmas'],
];

/** Every early close of `y` by the rules above: [{ day, minute, why }]. */
function rulesFor(y) {
  const out = [];
  const add = (day, minute, why) => { const w = weekday(day); if (w >= 1 && w <= 5) out.push({ day, minute, why }); };
  // Independence Day
  const jul3 = dayOf(y, 7, 3), w3 = weekday(jul3);
  if (y >= 1995 && (w3 === 1 || w3 === 2 || w3 === 4)) add(jul3, 780, 'day before Independence Day');
  if (y >= 2013 && w3 === 3) add(jul3, 780, 'day before Independence Day');
  if (y >= 1996 && y <= 2012 && weekday(dayOf(y, 7, 5)) === 5) add(dayOf(y, 7, 5), 780, 'day after Independence Day');
  // Thanksgiving: 4th Thursday of November, the Friday after
  const nov1 = dayOf(y, 11, 1);
  const thanksgiving = nov1 + ((4 - weekday(nov1) + 7) % 7) + 21;
  add(thanksgiving + 1, y <= 1992 ? 840 : 780, 'day after Thanksgiving');
  // Christmas Eve, Monday to Thursday
  const dec24 = dayOf(y, 12, 24), w24 = weekday(dec24);
  if (w24 >= 1 && w24 <= 4) add(dec24, y <= 1992 ? 840 : 780, 'Christmas Eve');
  return out;
}

function build() {
  const list = [];
  for (let y = EARLY_CLOSE_FIRST_YEAR; y <= EARLY_CLOSE_LAST_YEAR; y++) list.push(...rulesFor(y));
  for (const [iso, minute, why] of ONE_OFFS) list.push({ day: Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS), minute, why });
  list.sort((a, b) => a.day - b.day);
  return list.map((x) => ({ ...x, date: isoOf(x.day), close: hhmm(x.minute) }));
}

/** Every NYSE early close 1992-2027, oldest first: [{ date:'YYYY-MM-DD', day, minute (New York minute of day), close:'HH:MM', why }]. */
export const NYSE_EARLY_CLOSES = Object.freeze(build());
const byDay = new Map(NYSE_EARLY_CLOSES.map((x) => [x.day, x.minute]));

/**
 * The New York minute of day the regular session closes on a date (days since 1970-01-01, New York date), or null for
 * a normal 16:00 close (also outside 1992-2027). 780 = 13:00.
 */
export const earlyCloseOf = (day) => byDay.get(day) ?? null;
