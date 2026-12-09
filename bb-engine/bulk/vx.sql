-- Backtest Beast Cboe VIX futures store. Run by convert-vx.ps1 with the working directory = the BB root.
-- Input: bulk\cboe-vx\VX_<expiry>.csv, one file per contract (monthly AND weekly expiries; weeklies carry the month
--        label too, e.g. 'F (Jan 2024)' for 2024-01-03 ... 2024-01-31): Trade Date, Futures, Open, High, Low, Close,
--        Settle, Change, Total Volume, EFP, Open Interest. Daily.
-- Output (cache\vx.tmp): contracts.json, c\k=<expiry>\p0.csv (d,o,h,l,c,v,oi,tc), continuous.csv (front and second
--        STANDARD monthly contract per trade date), manifest.json. Rules: bb-engine/bulk/README.md ("Cboe VIX futures").
SET TimeZone = 'UTC';

CREATE OR REPLACE TABLE raw AS
SELECT regexp_extract(filename, 'VX_([0-9]{4}-[0-9]{2}-[0-9]{2})\.csv', 1)::DATE AS e, "Futures" AS label,
       TRY_CAST("Trade Date" AS DATE) AS d,
       TRY_CAST("Open" AS DOUBLE) AS o0, TRY_CAST("High" AS DOUBLE) AS h0, TRY_CAST("Low" AS DOUBLE) AS l0,
       TRY_CAST("Close" AS DOUBLE) AS tc, TRY_CAST("Settle" AS DOUBLE) AS s,
       coalesce(TRY_CAST("Total Volume" AS DOUBLE), 0) AS v, TRY_CAST("Open Interest" AS DOUBLE) AS oi
FROM read_csv('bulk/cboe-vx/VX_*.csv', filename = true, header = true, all_varchar = true);

-- Standard monthly expiry: 30 days before the third Friday of the FOLLOWING month (a Wednesday; the Tuesday before
-- when that Friday is an exchange holiday). Every other file is a weekly.
CREATE OR REPLACE TABLE contracts AS
WITH c AS (SELECT e, any_value(label) AS label, min(d) FILTER (WHERE s > 0) AS first, max(d) FILTER (WHERE s > 0) AS last,
                  count(*) FILTER (WHERE s > 0) AS n FROM raw GROUP BY e),
     m AS (SELECT *, strpos('FGHJKMNQUVXZ', substr(label, 1, 1)) AS mon, TRY_CAST(regexp_extract(label, '([0-9]{4})', 1) AS INTEGER) AS yr FROM c),
     nm AS (SELECT *, (make_date(yr, mon, 1) + INTERVAL 1 MONTH)::DATE AS nmd FROM m),
     r AS (SELECT *, (nmd + to_days(((5 - dayofweek(nmd)) + 7) % 7 + 14) - INTERVAL 30 DAY)::DATE AS rule FROM nm)
SELECT strftime(e, '%Y-%m-%d') AS id, e, label, mon, yr, first, last, n, rule, (e = rule OR e = rule - 1) AS monthly,
       CASE WHEN e = rule OR e = rule - 1 THEN 'VX' || substr(label, 1, 1) || right(yr::VARCHAR, 2) ELSE 'VX-' || strftime(e, '%Y-%m-%d') END AS symbol
FROM r;

-- Clean daily rows: close = SETTLE (the official daily price); open/high/low from trades only when there was volume
-- (rows without volume carry quotes, sometimes high < low), else flat at the settle.
CREATE OR REPLACE TABLE bars AS
SELECT e, d, s AS c, tc, v, oi,
       CASE WHEN v > 0 AND o0 > 0 THEN o0 ELSE s END AS o,
       greatest(s, CASE WHEN v > 0 AND o0 > 0 THEN o0 ELSE s END, CASE WHEN v > 0 AND h0 > 0 THEN h0 ELSE s END, CASE WHEN v > 0 AND tc > 0 THEN tc ELSE s END) AS h,
       least(s, CASE WHEN v > 0 AND o0 > 0 THEN o0 ELSE s END, CASE WHEN v > 0 AND l0 > 0 THEN l0 ELSE s END, CASE WHEN v > 0 AND tc > 0 THEN tc ELSE s END) AS l
FROM raw WHERE s > 0 AND d IS NOT NULL AND d <= e;

COPY (SELECT strftime(e, '%Y-%m-%d') AS k, d - DATE '1970-01-01' AS d, o, h, l, c, v, oi, tc FROM bars ORDER BY e, d)
  TO 'cache/vx.tmp/c' (FORMAT csv, HEADER true, PARTITION_BY (k), FILENAME_PATTERN 'p{i}');

-- Continuous: on each trade date the front = the nearest standard monthly expiring AFTER that date (the expiring contract
-- is held through the day before its final settlement date and rolled at that close), the second = the next one.
CREATE OR REPLACE TABLE cm AS
SELECT b.*, row_number() OVER (PARTITION BY b.d ORDER BY b.e) AS rk
FROM bars b JOIN contracts c USING (e) WHERE c.monthly AND b.e > b.d;

CREATE OR REPLACE TABLE cont AS
SELECT d,
       max(e) FILTER (WHERE rk = 1) AS e1, max(o) FILTER (WHERE rk = 1) AS o1, max(h) FILTER (WHERE rk = 1) AS h1, max(l) FILTER (WHERE rk = 1) AS l1,
       max(c) FILTER (WHERE rk = 1) AS c1, max(v) FILTER (WHERE rk = 1) AS v1, max(oi) FILTER (WHERE rk = 1) AS oi1,
       max(e) FILTER (WHERE rk = 2) AS e2, max(o) FILTER (WHERE rk = 2) AS o2, max(h) FILTER (WHERE rk = 2) AS h2, max(l) FILTER (WHERE rk = 2) AS l2,
       max(c) FILTER (WHERE rk = 2) AS c2, max(v) FILTER (WHERE rk = 2) AS v2, max(oi) FILTER (WHERE rk = 2) AS oi2
FROM cm WHERE rk <= 2 GROUP BY d;

-- Standard monthly contracts the downloads do not have (every month between the first and the last monthly should
-- have one; holiday-shifted Tuesday expiries are the usual gap). The continuous series holds the next month then.
CREATE OR REPLACE TABLE missing AS
WITH months AS (SELECT unnest(generate_series((SELECT min(make_date(yr, mon, 1)) FROM contracts WHERE monthly AND n > 0),
                                              (SELECT max(make_date(yr, mon, 1)) FROM contracts WHERE monthly AND n > 0), INTERVAL 1 MONTH))::DATE AS md),
     r AS (SELECT md, (md + INTERVAL 1 MONTH)::DATE AS nmd FROM months)
SELECT strftime(md, '%Y-%m') AS month, (nmd + to_days(((5 - dayofweek(nmd)) + 7) % 7 + 14) - INTERVAL 30 DAY)::DATE AS rule
FROM r WHERE NOT EXISTS (SELECT 1 FROM contracts c WHERE c.monthly AND c.n > 0 AND c.yr = year(md) AND c.mon = month(md));

-- the front must be THE nearest monthly expiry after the date (a missing row would silently skip a contract)
CREATE OR REPLACE TABLE expected AS
SELECT x.d, min(c.e) AS e FROM (SELECT DISTINCT d FROM cont) x JOIN contracts c ON c.monthly AND c.e > x.d GROUP BY x.d;

COPY (SELECT d - DATE '1970-01-01' AS d, strftime(e1, '%Y-%m-%d') AS e1, o1, h1, l1, c1, v1, oi1,
             strftime(e2, '%Y-%m-%d') AS e2, o2, h2, l2, c2, v2, oi2 FROM cont ORDER BY d)
  TO 'cache/vx.tmp/continuous.csv' (FORMAT csv, HEADER true);

COPY (SELECT id, symbol, label, strftime(e, '%Y-%m-%d') AS expiry, monthly, strftime(first, '%Y-%m-%d') AS first, strftime(last, '%Y-%m-%d') AS last, n
      FROM contracts WHERE n > 0 ORDER BY e) TO 'cache/vx.tmp/contracts.json' (FORMAT json, ARRAY true);

COPY (
  SELECT 1 AS version, version() AS duckdb, 'Cboe CFE VX futures daily files, one per expiry' AS source,
         (SELECT count(*) FROM contracts WHERE n > 0) AS contracts, (SELECT count(*) FROM contracts WHERE monthly AND n > 0) AS monthly,
         (SELECT count(*) FROM contracts WHERE NOT monthly AND n > 0) AS weekly, (SELECT count(*) FROM bars) AS rows,
         (SELECT count(*) FROM raw) AS inputRows, (SELECT count(*) FROM raw WHERE NOT (s > 0)) AS rowsWithoutSettle,
         strftime((SELECT min(d) FROM bars), '%Y-%m-%d') AS firstDate, strftime((SELECT max(d) FROM bars), '%Y-%m-%d') AS lastDate,
         (SELECT count(*) FROM cont) AS continuousDays,
         strftime((SELECT min(d) FROM cont), '%Y-%m-%d') AS continuousFrom, strftime((SELECT max(d) FROM cont), '%Y-%m-%d') AS continuousTo,
         (SELECT count(*) FROM cont JOIN expected USING (d) WHERE cont.e1 <> expected.e) AS frontMismatches,
         (SELECT count(*) FROM cont WHERE e2 IS NULL) AS daysWithoutSecond,
         (SELECT list(month || ' (expiry ' || strftime(rule, '%Y-%m-%d') || ' or the day before)' ORDER BY month) FROM missing) AS missingMonthly
) TO 'cache/vx.tmp/manifest.json' (FORMAT json);

-- checks: one monthly per contract month from the first month on; no gaps in the front month
SELECT CASE WHEN (SELECT count(*) FROM (SELECT yr, mon FROM contracts WHERE monthly GROUP BY yr, mon HAVING count(*) > 1)) > 0
            THEN error('two standard monthlies for one month') END AS dup_monthly;
SELECT CASE WHEN (SELECT count(*) FROM cont JOIN expected USING (d) WHERE cont.e1 <> expected.e) > 0
            THEN error('front month differs from the nearest monthly expiry on ' || (SELECT count(*) FROM cont JOIN expected USING (d) WHERE cont.e1 <> expected.e) || ' days') END AS front;
SELECT * FROM read_json('cache/vx.tmp/manifest.json');
SELECT yr, count(*) FILTER (WHERE monthly) AS monthly, count(*) FILTER (WHERE NOT monthly) AS weekly FROM contracts GROUP BY yr ORDER BY yr;
