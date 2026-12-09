-- Backtest Beast minute store: rebuild ONLY the daily files and splits.json so that the regular session includes the
-- 16:00 New York bar (the closing auction prints in it), without touching the 7.4 billion rows of year files.
-- Run by rebuild-minute-daily.ps1 with the working directory = the BB root, on a fresh build database.
-- Reads:  cache\minute\daily\k=<key>\p0.csv.gz (built with the regular session = bars opening 09:30-15:59)
--         bulk\minute\ohlcv_*.parquet, only the bars opening at 16:00 New York (DST-aware: 20:00 UTC in EDT, 21:00 in EST)
-- Writes: cache\minute.daily.tmp\daily\k=<key>\p0.csv.gz (same columns, regular session = bars opening 09:30-16:00),
--         cache\minute.daily.tmp\splits.json (split candidates, same rule as minute-final.sql),
--         cache\minute.daily.tmp\daily-stats.json
-- New builds get the same result from minute-year.sql directly; this script is for a store built before 2026-12-09.
SET TimeZone = 'UTC';
-- as in minute-final.sql: the 80,000-partition COPY writes the tickers in order
SET preserve_insertion_order = true;

CREATE OR REPLACE TABLE daily0 AS
SELECT k, d, o, h, l, c, v, n, eo, eh, el, ec, ev, en
FROM read_csv('cache/minute/daily/k=*/p0.csv.gz', header = true, hive_partitioning = true, hive_types = {'k': 'VARCHAR'},
  columns = {'d': 'INTEGER', 'o': 'DOUBLE', 'h': 'DOUBLE', 'l': 'DOUBLE', 'c': 'DOUBLE', 'v': 'BIGINT', 'n': 'INTEGER',
             'eo': 'DOUBLE', 'eh': 'DOUBLE', 'el': 'DOUBLE', 'ec': 'DOUBLE', 'ev': 'BIGINT', 'en': 'INTEGER'});

-- The 16:00 New York bar per ticker key and date (same key rule and price cleaning as minute-year.sql).
CREATE OR REPLACE TABLE auc AS
WITH x AS (
  SELECT regexp_replace(regexp_replace(upper(regexp_replace(ticker, '([a-z])', '_\1', 'g')), '[^A-Z0-9._-]', '~', 'g'), '[.]+$', '~') AS k,
         (epoch_ms(timestamp::TIMESTAMPTZ) // 60000)::BIGINT AS m,
         open AS o, greatest(high, open, close) AS h, least(low, open, close) AS l, close AS c,
         round(coalesce(volume, 0))::BIGINT AS v
  FROM read_parquet('bulk/minute/ohlcv_*.parquet')
  WHERE (epoch_ms(timestamp::TIMESTAMPTZ) // 60000) % 1440 IN (1200, 1260)
    AND ticker IS NOT NULL AND ticker <> '' AND open > 0 AND high > 0 AND low > 0 AND close > 0
), y AS (SELECT *, timezone('America/New_York', to_timestamp(m * 60)) AS lt FROM x)
SELECT k, (lt::DATE - DATE '1970-01-01')::INTEGER AS d, arg_min(o, m) AS o, max(h) AS h, min(l) AS l, arg_max(c, m) AS c,
       sum(v) AS v, count(*)::INTEGER AS rows
FROM y WHERE hour(lt) * 60 + minute(lt) = 960
GROUP BY k, d;

-- Regular session + the 16:00 bar: close = the 16:00 bar's close, high/low/volume/count include it; a date with only a
-- 16:00 bar gets it as its regular-session bar. Extended (e*) columns already held it and stay as they are.
CREATE OR REPLACE TABLE daily AS
SELECT d0.k, d0.d,
       CASE WHEN coalesce(d0.n, 0) > 0 THEN d0.o ELSE a.o END AS o,
       CASE WHEN a.k IS NULL THEN d0.h WHEN d0.h IS NULL THEN a.h ELSE greatest(d0.h, a.h) END AS h,
       CASE WHEN a.k IS NULL THEN d0.l WHEN d0.l IS NULL THEN a.l ELSE least(d0.l, a.l) END AS l,
       coalesce(a.c, d0.c) AS c,
       coalesce(d0.v, 0) + coalesce(a.v, 0) AS v,
       coalesce(d0.n, 0) + coalesce(a.rows, 0) AS n,
       d0.eo, d0.eh, d0.el, d0.ec, d0.ev, d0.en,
       d0.c AS c_old
FROM daily0 d0 LEFT JOIN auc a ON a.k = d0.k AND a.d = d0.d;

-- @resume  (rebuild-minute-daily.ps1 -Resume runs the SET lines above and everything from here, on the tables a stopped
-- run left in its build database)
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
         (SELECT count(*) FROM auc) AS auctionBars,
         (SELECT count(*) FROM auc a WHERE NOT EXISTS (SELECT 1 FROM daily0 d0 WHERE d0.k = a.k AND d0.d = a.d)) AS auctionUnmatched,
         (SELECT count(*) FROM daily WHERE c IS DISTINCT FROM c_old) AS closeChanged,
         (SELECT count(*) FROM daily WHERE c_old IS NULL AND c IS NOT NULL) AS regularDaysAdded,
         (SELECT count(*) FROM cand) AS splitCandidates
) TO 'cache/minute.daily.tmp/daily-stats.json' (FORMAT json);

SELECT * FROM read_json('cache/minute.daily.tmp/daily-stats.json');
