-- Backtest Beast forex store, ONE instrument (convert-forex.ps1 repeats this block for every pair folder, {{PAIR}} and
-- {{CSV}} replaced, then appends forex.sql). Working directory = the BB root.
-- Input lines: 'YYYYMMDD HHMMSS;open;high;low;close;volume', time = bar open on HistData's clock, documented as EST
-- WITHOUT daylight saving (fixed UTC-5). The store keeps that clock + 5 h; the clock is in fact an hour ahead during
-- summer time (US rules through 2018, EU rules since 2019), which the loader takes off (data/forex-m1.js histDataToUtc).
CREATE OR REPLACE TEMP TABLE fx AS
SELECT '{{PAIR}}' AS k,
       (epoch_ms(strptime(ts, '%Y%m%d %H%M%S')) // 60000)::BIGINT + 300 AS m, -- HistData clock + 5 h (UTC in winter; the loader fixes summer time)
       o, greatest(h, o, c) AS h, least(l, o, c) AS l, c, coalesce(v, 0) AS v
FROM read_csv('{{CSV}}/{{PAIR}}/DAT_ASCII_*.csv', delim = ';', header = false, auto_detect = false,
              columns = {'ts': 'VARCHAR', 'o': 'DOUBLE', 'h': 'DOUBLE', 'l': 'DOUBLE', 'c': 'DOUBLE', 'v': 'DOUBLE'})
WHERE o > 0 AND h > 0 AND l > 0 AND c > 0;
COPY (SELECT year(make_timestamp(m * 60000000)) AS y, k, m, o, h, l, c, v FROM fx ORDER BY y, m)
  TO 'cache/forex-m1.tmp' (FORMAT csv, HEADER true, COMPRESSION gzip, PARTITION_BY (y, k), FILENAME_PATTERN 'p{i}', OVERWRITE_OR_IGNORE true);
INSERT INTO files
SELECT year(make_timestamp(m * 60000000)) AS y, k, count(*) AS n, count(DISTINCT m) AS nd, min(m) AS first_m, max(m) AS last_m, max(v) AS maxv
FROM fx GROUP BY ALL;
DROP TABLE fx;
