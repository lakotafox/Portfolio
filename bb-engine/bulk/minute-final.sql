-- Backtest Beast minute store, final step (run by convert-minute.ps1 after every year is done, on the same build
-- database, working directory = the BB root). Writes the indexes and the daily files into cache\minute.tmp.
-- Format and rules: bb-engine/bulk/README.md ("Minute store").
SET TimeZone = 'UTC';
SET preserve_insertion_order = true;

-- index.json: one row per ticker key with its year files [[y, n, first_m, last_m], ...]
COPY (
  SELECT k, any_value(s) AS s, count(DISTINCT s) AS spellings, min(first_m) AS first_m, max(last_m) AS last_m, sum(n) AS n,
         list([y::BIGINT, n, first_m, last_m] ORDER BY y) AS files
  FROM files GROUP BY k ORDER BY k
) TO 'cache/minute.tmp/index.json' (FORMAT json, ARRAY true);

-- daily\k=<key>\p0.csv.gz: d = New York date (days since 1970-01-01); o..n regular session (09:30-16:00 incl. the
-- 16:00 closing-auction bar; 09:30 to the early close on the NYSE early-close days), eo..en every bar of the date
COPY (SELECT k, d, o, h, l, c, v, n, eo, eh, el, ec, ev, en FROM daily ORDER BY k, d)
  TO 'cache/minute.tmp/daily' (FORMAT csv, HEADER true, COMPRESSION gzip, PARTITION_BY (k), FILENAME_PATTERN 'p{i}');

-- Split-like overnight jumps (the store is UNADJUSTED): previous close / open within 5% of a common split ratio (or its
-- inverse) and previous close / close within 15% of it. Candidates only: the loader applies one only when Yahoo or the
-- bulk S&P 500 set confirms it (same rule as the daily bulk store).
CREATE OR REPLACE TABLE factors AS SELECT f FROM (VALUES (2.0), (3.0), (4.0), (5.0), (6.0), (7.0), (8.0), (10.0), (12.0), (15.0), (20.0), (25.0), (30.0), (40.0), (50.0), (100.0), (1.5), (1.25), (4.0 / 3)) t(f)
UNION ALL SELECT 1.0 / f FROM (VALUES (2.0), (3.0), (4.0), (5.0), (6.0), (7.0), (8.0), (10.0), (12.0), (15.0), (20.0), (25.0), (30.0), (40.0), (50.0), (100.0), (1.5), (1.25), (4.0 / 3)) t(f);

CREATE OR REPLACE TABLE cand AS
WITH x AS (SELECT k, d, coalesce(o, eo) AS o, coalesce(c, ec) AS c FROM daily WHERE coalesce(c, ec) > 0),
     y AS (SELECT k, d, o, c, lag(c) OVER (PARTITION BY k ORDER BY d) AS pc FROM x),
     j AS (SELECT k, d, pc / o AS ro, pc / c AS rc FROM y WHERE pc IS NOT NULL AND (pc / o > 1.2 OR pc / o < 0.84)),
     m AS (SELECT j.*, factors.f, row_number() OVER (PARTITION BY j.k, j.d ORDER BY abs(ln(j.ro / factors.f))) AS rk
           FROM j JOIN factors ON abs(ln(j.ro / factors.f)) < 0.05 AND abs(ln(j.rc / factors.f)) < 0.15)
SELECT k, d, round(f, 6) AS f, round(ro, 6) AS r FROM m WHERE rk = 1;

COPY (SELECT k, d, f, r FROM cand ORDER BY k, d) TO 'cache/minute.tmp/splits.json' (FORMAT json, ARRAY true);

COPY (
  SELECT 1 AS version, version() AS duckdb, '09:30-16:00' AS dailyRegular, 'NYSE 1992-2027' AS dailyEarlyCloses,
         strftime(to_timestamp((SELECT min(first_m) FROM files) * 60), '%Y-%m-%dT%H:%MZ') AS firstBar,
         strftime(to_timestamp((SELECT max(last_m) FROM files) * 60), '%Y-%m-%dT%H:%MZ') AS lastBar,
         (SELECT count(DISTINCT k) FROM files) AS tickers, (SELECT count(*) FROM files) AS yearFiles,
         (SELECT sum(n) FROM files) AS rows, (SELECT sum(n - nd) FROM files) AS duplicateMinutes,
         (SELECT count(*) FROM daily) AS dailyRows, (SELECT count(*) FROM cand) AS splitCandidates,
         (SELECT min(y) FROM files) AS firstYear, (SELECT max(y) FROM files) AS lastYear,
         (SELECT count(*) FROM (SELECT k FROM files GROUP BY k HAVING count(DISTINCT s) > 1)) AS keyClashes
) TO 'cache/minute.tmp/manifest.json' (FORMAT json);

SELECT * FROM read_json('cache/minute.tmp/manifest.json');
