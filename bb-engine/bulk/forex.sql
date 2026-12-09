-- Backtest Beast forex store (HistData.com ASCII 1-minute bars), final part: convert-forex.ps1 runs the header below,
-- forex-pair.sql once per instrument, then the rest of this file (index, manifest, checks). Working directory = the BB
-- root. Output: cache\forex-m1.tmp\y=<YYYY>\k=<PAIR>\p0.csv.gz  m,o,h,l,c,v (m = minutes since 1970-01-01 on HistData's
-- clock + 5 h: UTC in winter, one hour ahead during summer time, corrected by the loader: data/forex-m1.js histDataToUtc),
-- index.json, manifest.json; same layout as the minute store (bb-engine/bulk/README.md).
-- HEADER (before the pair blocks)
SET TimeZone = 'UTC';
SET preserve_insertion_order = true;
CREATE OR REPLACE TABLE files (y INTEGER, k VARCHAR, n BIGINT, nd BIGINT, first_m BIGINT, last_m BIGINT, maxv DOUBLE);
-- FINAL (after the pair blocks)
COPY (
  SELECT k, k AS s, min(first_m) AS first_m, max(last_m) AS last_m, sum(n) AS n, list([y::BIGINT, n, first_m, last_m] ORDER BY y) AS files
  FROM files GROUP BY k ORDER BY k
) TO 'cache/forex-m1.tmp/index.json' (FORMAT json, ARRAY true);

COPY (
  SELECT 1 AS version, version() AS duckdb, 'HistData.com ASCII M1, HistData clock + 5 h (the loader removes its summer-time hour)' AS source,
         strftime(to_timestamp((SELECT min(first_m) FROM files) * 60), '%Y-%m-%dT%H:%MZ') AS firstBar,
         strftime(to_timestamp((SELECT max(last_m) FROM files) * 60), '%Y-%m-%dT%H:%MZ') AS lastBar,
         (SELECT count(DISTINCT k) FROM files) AS pairs, (SELECT count(*) FROM files) AS yearFiles,
         (SELECT sum(n) FROM files) AS rows, (SELECT count(*) FROM glob('{{CSV}}/*/DAT_ASCII_*.csv')) AS inputFiles,
         (SELECT sum(n - nd) FROM files) AS duplicateMinutes, (SELECT max(maxv) FROM files) AS maxVolume
) TO 'cache/forex-m1.tmp/manifest.json' (FORMAT json);

-- checks: every recorded year file on disk exactly once, key instruments present
CREATE OR REPLACE TEMP TABLE g AS
SELECT regexp_extract(file, 'y=([0-9]+)[/\\]k=([^/\\]+)[/\\]', 1)::INTEGER AS y, regexp_extract(file, 'y=([0-9]+)[/\\]k=([^/\\]+)[/\\]', 2) AS k
FROM glob('cache/forex-m1.tmp/y=*/k=*/*');
SELECT CASE WHEN (SELECT count(*) FROM (SELECT y, k FROM g GROUP BY y, k HAVING count(*) > 1)) > 0 THEN error('partitions with more than one file') END AS multi;
SELECT CASE WHEN (SELECT count(*) FROM files ANTI JOIN g USING (y, k)) > 0 OR (SELECT count(*) FROM g) <> (SELECT count(*) FROM files)
            THEN error('year files on disk ' || (SELECT count(*) FROM g) || ' <> recorded ' || (SELECT count(*) FROM files)) END AS files;
SELECT CASE WHEN (SELECT count(*) FROM files WHERE k IN ('EURUSD', 'XAUUSD')) < 20 THEN error('EURUSD or XAUUSD missing') END AS keys;
SELECT * FROM read_json('cache/forex-m1.tmp/manifest.json');
