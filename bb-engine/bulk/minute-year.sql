-- Backtest Beast minute store, ONE year (run by convert-minute.ps1 once per year, {{YEAR}} replaced, with the
-- working directory = the BB root and a persistent build database in the temp folder).
-- Input:  bulk\minute\ohlcv_{{YEAR}}-MM.parquet (timestamp UTC, open, high, low, close, volume, ticker; one file per
--         New York month: 04:00 to 20:00 New York, so a New York date never spans two files).
-- Output: cache\minute.tmp\y={{YEAR}}\k=<key>\p0.csv.gz  m,o,h,l,c,v  (m = minutes since 1970-01-01 UTC = bar OPEN time)
--         + rows in the build tables files (one per ticker-year) and daily (one per ticker and New York date).
-- Format and rules: bb-engine/bulk/README.md ("Minute store").
SET TimeZone = 'UTC';
SET preserve_insertion_order = true;

CREATE TABLE IF NOT EXISTS files (y INTEGER, k VARCHAR, s VARCHAR, n BIGINT, nd BIGINT, first_m BIGINT, last_m BIGINT);
CREATE TABLE IF NOT EXISTS daily (k VARCHAR, d INTEGER, o DOUBLE, h DOUBLE, l DOUBLE, c DOUBLE, v BIGINT, n INTEGER,
                                  eo DOUBLE, eh DOUBLE, el DOUBLE, ec DOUBLE, ev BIGINT, en INTEGER, fm BIGINT, lm BIGINT, efm BIGINT, elm BIGINT);
DELETE FROM files WHERE y = {{YEAR}};

-- key = a file-system safe, case-safe folder name for the ticker (NTFS ignores case: AVKr.WI -> AVK_R.WI; Windows drops
-- trailing dots from names, so 'PTEST.' would land in PTEST's folder: a trailing dot becomes '~')
CREATE OR REPLACE TEMP TABLE yr AS
SELECT ticker AS s,
       regexp_replace(regexp_replace(upper(regexp_replace(ticker, '([a-z])', '_\1', 'g')), '[^A-Z0-9._-]', '~', 'g'), '[.]+$', '~') AS k,
       (epoch_ms(timestamp::TIMESTAMPTZ) // 60000)::BIGINT AS m,
       open AS o, greatest(high, open, close) AS h, least(low, open, close) AS l, close AS c,
       round(coalesce(volume, 0))::BIGINT AS v
FROM read_parquet('bulk/minute/ohlcv_{{YEAR}}-*.parquet')
WHERE ticker IS NOT NULL AND ticker <> '' AND open > 0 AND high > 0 AND low > 0 AND close > 0;

COPY (SELECT k, m, o, h, l, c, v FROM yr ORDER BY k, m)
  TO 'cache/minute.tmp/y={{YEAR}}' (FORMAT csv, HEADER true, COMPRESSION gzip, PARTITION_BY (k), FILENAME_PATTERN 'p{i}', OVERWRITE_OR_IGNORE true);

INSERT INTO files
SELECT {{YEAR}} AS y, k, any_value(s) AS s, count(*) AS n, count(DISTINCT m) AS nd, min(m) AS first_m, max(m) AS last_m
FROM yr GROUP BY k;

-- Daily bars per New York date: regular session = bars opening 09:30 to 16:00 New York (390 one-minute bars plus the
-- 16:00 bar, which holds the closing auction print; on the NYSE early-close days of early_close, nyse-early-closes.sql,
-- 09:30 to the early close, e.g. 13:00, that bar holding the auction), e* = every bar of that date (pre-market from
-- 04:00, after-hours to 20:00).
DELETE FROM daily WHERE d BETWEEN (DATE '{{YEAR}}-01-01' - DATE '1970-01-01') AND (DATE '{{YEAR}}-12-31' - DATE '1970-01-01');
INSERT INTO daily
SELECT k, d,
       arg_min(o, m) FILTER (WHERE rth), max(h) FILTER (WHERE rth), min(l) FILTER (WHERE rth), arg_max(c, m) FILTER (WHERE rth),
       coalesce(sum(v) FILTER (WHERE rth), 0), count(*) FILTER (WHERE rth),
       arg_min(o, m), max(h), min(l), arg_max(c, m), sum(v), count(*),
       min(m) FILTER (WHERE rth), max(m) FILTER (WHERE rth), min(m), max(m)
FROM (
  SELECT k, m, o, h, l, c, v, (lt::DATE - DATE '1970-01-01') AS d,
         (hour(lt) * 60 + minute(lt)) BETWEEN 570 AND coalesce(e.close_min, 960) AS rth
  FROM (SELECT *, timezone('America/New_York', to_timestamp(m * 60)) AS lt FROM yr) z
  LEFT JOIN early_close e ON e.d = z.lt::DATE
)
GROUP BY k, d;

DROP TABLE yr;
SELECT {{YEAR}} AS year, count(*) AS tickers, sum(n) AS rows, sum(n - nd) AS duplicate_minutes FROM files WHERE y = {{YEAR}};
