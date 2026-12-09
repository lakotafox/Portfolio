-- Backtest Beast minute store, checks (run by convert-minute.ps1 after minute-final.sql, same build database).
-- Fails (DuckDB error, non-zero exit) unless every year file the build recorded is on disk exactly once, every ticker has
-- its daily file and the key tickers are present.
CREATE OR REPLACE TEMP TABLE g AS
SELECT file,
       regexp_extract(file, 'y=([0-9]+)[/\\]k=([^/\\]+)[/\\]', 1)::INTEGER AS y,
       regexp_extract(file, 'y=([0-9]+)[/\\]k=([^/\\]+)[/\\]', 2) AS k
FROM glob('cache/minute.tmp/y=*/k=*/*');
CREATE OR REPLACE TEMP TABLE gd AS
SELECT regexp_extract(file, 'k=([^/\\]+)[/\\]', 1) AS k FROM glob('cache/minute.tmp/daily/k=*/*');

SELECT CASE WHEN (SELECT count(*) FROM (SELECT y, k FROM g GROUP BY y, k HAVING count(*) > 1)) > 0
            THEN error('partitions with more than one file: ' || (SELECT string_agg(y || '/' || k, ', ') FROM (SELECT y, k FROM g GROUP BY y, k HAVING count(*) > 1 LIMIT 5))) END AS multi;
SELECT CASE WHEN (SELECT count(*) FROM files f ANTI JOIN g USING (y, k)) > 0
            THEN error('year files missing on disk: ' || (SELECT string_agg(y || '/' || k, ', ') FROM (SELECT y, k FROM files f ANTI JOIN g USING (y, k) LIMIT 5))) END AS missing;
SELECT CASE WHEN (SELECT count(*) FROM g) <> (SELECT count(*) FROM files)
            THEN error('files on disk ' || (SELECT count(*) FROM g) || ' <> recorded ' || (SELECT count(*) FROM files)) END AS extra;
SELECT CASE WHEN (SELECT count(DISTINCT k) FROM gd) <> (SELECT count(DISTINCT k) FROM files) OR (SELECT count(*) FROM gd) <> (SELECT count(DISTINCT k) FROM gd)
            THEN error('daily files ' || (SELECT count(*) FROM gd) || ' for ' || (SELECT count(DISTINCT k) FROM files) || ' tickers') END AS daily;
SELECT CASE WHEN (SELECT count(DISTINCT k) FROM files WHERE k IN ('AAPL', 'LEH', 'SPY')) <> 3 THEN error('AAPL, LEH or SPY missing') END AS keys;
SELECT (SELECT count(*) FROM g) AS year_files, (SELECT count(*) FROM gd) AS daily_files, (SELECT count(DISTINCT k) FROM files) AS tickers, (SELECT sum(n) FROM files) AS rows;
