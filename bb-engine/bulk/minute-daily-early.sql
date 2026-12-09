-- Backtest Beast minute store: redo ONLY the regular-session columns (o..n) of the daily files on the NYSE early-close
-- days (nyse-early-closes.sql = src/backtest-beast/data/nyse-calendar.js): there the regular session is 09:30 to the
-- early close (13:00 on the holiday half days) and the close bar holds the closing auction. Daily files without
-- manifest.dailyEarlyCloses counted the after-hours bars up to 16:00 as regular session there (wrong close, high, low,
-- volume).
-- The year files, the extended columns (eo..en) and every other date stay as they are.
-- Run by rebuild-minute-daily.ps1 -EarlyCloses with the working directory = the BB root, on a fresh build database that
-- already holds the table early_close (nyse-early-closes.sql); {{FILES}} = the parquet inputs of the months that have an
-- early close (listed by the script from early_close).
-- Reads:  cache\minute\daily\k=<key>\p0.csv.gz, bulk\minute\ohlcv_<YYYY-MM>.parquet of those months
-- Writes: cache\minute.daily.tmp\daily\k=<key>\p0.csv.gz (same columns), cache\minute.daily.tmp\splits.json (same rule
--         as minute-final.sql), cache\minute.daily.tmp\daily-stats.json
SET TimeZone = 'UTC';
-- as in minute-final.sql: the 80,000-partition COPY writes the tickers in order
SET preserve_insertion_order = true;

CREATE OR REPLACE TABLE daily0 AS
SELECT k, d, o, h, l, c, v, n, eo, eh, el, ec, ev, en
FROM read_csv('cache/minute/daily/k=*/p0.csv.gz', header = true, hive_partitioning = true, hive_types = {'k': 'VARCHAR'},
  columns = {'d': 'INTEGER', 'o': 'DOUBLE', 'h': 'DOUBLE', 'l': 'DOUBLE', 'c': 'DOUBLE', 'v': 'BIGINT', 'n': 'INTEGER',
             'eo': 'DOUBLE', 'eh': 'DOUBLE', 'el': 'DOUBLE', 'ec': 'DOUBLE', 'ev': 'BIGINT', 'en': 'INTEGER'});

-- Regular-session bars of the early-close dates: opening 09:30 to the close minute (New York time, DST-aware), the
-- close bar included (it holds the closing auction). Same key rule and price cleaning as minute-year.sql. The session
-- lies inside one UTC day (13:30-21:00 UTC), so the UTC day picks the rows before any per-row time zone work; the key
-- regexps run on the per-ticker results only (two spellings of one key are merged as in minute-year.sql).
CREATE OR REPLACE TABLE early AS
WITH x AS (
  SELECT ticker, (epoch_ms(timestamp::TIMESTAMPTZ) // 60000)::BIGINT AS m,
         open AS o, greatest(high, open, close) AS h, least(low, open, close) AS l, close AS c,
         round(coalesce(volume, 0))::BIGINT AS v
  FROM read_parquet({{FILES}})
  WHERE ticker IS NOT NULL AND ticker <> '' AND open > 0 AND high > 0 AND low > 0 AND close > 0
), y AS (
  SELECT x.*, timezone('America/New_York', to_timestamp(x.m * 60)) AS lt, e.close_min
  FROM x JOIN early_close e ON x.m // 1440 = (e.d - DATE '1970-01-01')
), t AS (
  SELECT ticker, (lt::DATE - DATE '1970-01-01')::INTEGER AS d, arg_min(o, m) AS o, min(m) AS fm, max(h) AS h, min(l) AS l,
         arg_max(c, m) AS c, max(m) AS lm, sum(v) AS v, count(*) AS n
  FROM y WHERE hour(lt) * 60 + minute(lt) BETWEEN 570 AND close_min
  GROUP BY ticker, d
)
SELECT regexp_replace(regexp_replace(upper(regexp_replace(ticker, '([a-z])', '_\1', 'g')), '[^A-Z0-9._-]', '~', 'g'), '[.]+$', '~') AS k,
       d, arg_min(o, fm) AS o, max(h) AS h, min(l) AS l, arg_max(c, lm) AS c, sum(v)::BIGINT AS v, sum(n)::INTEGER AS n
FROM t GROUP BY k, d;

-- On an early-close date the regular columns come from `early` (none: no regular-session bar that day); elsewhere as before.
CREATE OR REPLACE TABLE daily AS
SELECT d0.k, d0.d,
       CASE WHEN ec.d IS NULL THEN d0.o ELSE e.o END AS o,
       CASE WHEN ec.d IS NULL THEN d0.h ELSE e.h END AS h,
       CASE WHEN ec.d IS NULL THEN d0.l ELSE e.l END AS l,
       CASE WHEN ec.d IS NULL THEN d0.c ELSE e.c END AS c,
       CASE WHEN ec.d IS NULL THEN d0.v ELSE coalesce(e.v, 0) END AS v,
       CASE WHEN ec.d IS NULL THEN d0.n ELSE coalesce(e.n, 0) END AS n,
       d0.eo, d0.eh, d0.el, d0.ec, d0.ev, d0.en,
       d0.c AS c_old, ec.d IS NOT NULL AS early_day
FROM daily0 d0
LEFT JOIN early_close ec ON ec.d = DATE '1970-01-01' + d0.d
LEFT JOIN early e ON e.k = d0.k AND e.d = d0.d;

-- @resume  (rebuild-minute-daily.ps1 -EarlyCloses -Resume runs the SET lines above and everything from here, on the
-- tables a stopped run left in its build database)
COPY (SELECT k, d, o, h, l, c, v, n, eo, eh, el, ec, ev, en FROM daily ORDER BY k, d)
  TO 'cache/minute.daily.tmp/daily' (FORMAT csv, HEADER true, COMPRESSION gzip, PARTITION_BY (k), FILENAME_PATTERN 'p{i}');

-- Split-like overnight jumps on the new closes (same rule as minute-final.sql).
CREATE OR REPLACE TABLE factors AS SELECT f FROM (VALUES (2.0), (3.0), (4.0), (5.0), (6.0), (7.0), (8.0), (10.0), (12.0), (15.0), (20.0), (25.0), (30.0), (40.0), (50.0), (100.0), (1.5), (1.25), (4.0 / 3)) t(f)
UNION ALL SELECT 1.0 / f FROM (VALUES (2.0), (3.0), (4.0), (5.0), (6.0), (7.0), (8.0), (10.0), (12.0), (15.0), (20.0), (25.0), (30.0), (40.0), (50.0), (100.0), (1.5), (1.25), (4.0 / 3)) t(f);

CREATE OR REPLACE TABLE cand AS
WITH x AS (SELECT k, d, coalesce(o, eo) AS o, coalesce(c, ec) AS c FROM daily WHERE coalesce(c, ec) > 0),
     y AS (SELECT k, d, o, c, lag(c) OVER (PARTITION BY k ORDER BY d) AS pc FROM x),
     j AS (SELECT k, d, pc / o AS ro, pc / c AS rc FROM y WHERE pc IS NOT NULL AND (pc / o > 1.2 OR pc / o < 0.84)),
     m AS (SELECT j.*, factors.f, row_number() OVER (PARTITION BY j.k, j.d ORDER BY abs(ln(j.ro / factors.f))) AS rk
           FROM j JOIN factors ON abs(ln(j.ro / factors.f)) < 0.05 AND abs(ln(j.rc / factors.f)) < 0.15)
SELECT k, d, round(f, 6) AS f, round(ro, 6) AS r FROM m WHERE rk = 1;

COPY (SELECT k, d, f, r FROM cand ORDER BY k, d) TO 'cache/minute.daily.tmp/splits.json' (FORMAT json, ARRAY true);

COPY (
  SELECT (SELECT count(*) FROM daily) AS dailyRows, (SELECT count(DISTINCT k) FROM daily) AS dailyKeys,
         (SELECT count(*) FROM early_close) AS calendarDates,
         (SELECT count(DISTINCT d) FROM early) AS earlyDates,
         (SELECT count(*) FROM daily WHERE early_day) AS earlyRows,
         (SELECT count(*) FROM early) AS earlyRegularRows,
         (SELECT count(*) FROM early e WHERE NOT EXISTS (SELECT 1 FROM daily0 d0 WHERE d0.k = e.k AND d0.d = e.d)) AS earlyUnmatched,
         (SELECT count(*) FROM daily WHERE early_day AND c IS DISTINCT FROM c_old) AS closeChanged,
         (SELECT count(*) FROM daily WHERE early_day AND c IS NULL AND c_old IS NOT NULL) AS regularDaysDropped,
         (SELECT count(*) FROM cand) AS splitCandidates
) TO 'cache/minute.daily.tmp/daily-stats.json' (FORMAT json);

SELECT * FROM read_json('cache/minute.daily.tmp/daily-stats.json');
