-- Backtest Beast bulk store converter (DuckDB 2.x). Run by convert.ps1 with the working directory = the BB root
-- (E:\backtest-beast): reads bulk\..., writes cache\bulk.tmp\..., which convert.ps1 then swaps into cache\bulk.
-- Format and rules: bb-engine/bulk/README.md.
SET memory_limit = '48GB';
SET preserve_insertion_order = true;

-- ---- 1. S&P 500 set (Johnbrick123/sp500-data): split-adjusted close + total-return adj_close, every member since 1968 ----
CREATE TABLE sp AS
SELECT ticker AS s, date::DATE AS d,
       CASE WHEN open > 0 AND high > 0 AND low > 0 THEN open END AS o,
       CASE WHEN open > 0 AND high > 0 AND low > 0 THEN high END AS h,
       CASE WHEN open > 0 AND high > 0 AND low > 0 THEN low END AS l,
       close AS c, volume AS v, coalesce(adj_close, close) AS a, stock_splits AS split
FROM read_parquet('bulk/sp500-prices.parquet')
WHERE close > 0 AND ticker IS NOT NULL;

CREATE TABLE spl AS
SELECT s, min(d) AS first, max(d) AS last, count(*) AS n, min(d) FILTER (WHERE o IS NOT NULL) AS ohlc_from
FROM sp GROUP BY s;

-- ---- 2. US stocks 2011-2026 (DoltHub post-no-preference via siddharthmb/stocks-ohlcv): UNADJUSTED, incl. delisted ------
-- Symbols in Yahoo spelling: BRK.B -> BRK-B, preferred BAC$L -> BAC-PL.
CREATE TABLE u0 AS
SELECT replace(replace(act_symbol, '.', '-'), '$', '-P') AS s0, date AS d,
       CASE WHEN open > 0 AND high > 0 AND low > 0 THEN open END AS o,
       CASE WHEN open > 0 AND high > 0 AND low > 0 THEN high END AS h,
       CASE WHEN open > 0 AND high > 0 AND low > 0 THEN low END AS l,
       close AS c, volume AS v
FROM read_csv('bulk/us-stocks-2011-2026.csv', header = true,
              columns = {'date': 'DATE', 'act_symbol': 'VARCHAR', 'open': 'DOUBLE', 'high': 'DOUBLE', 'low': 'DOUBLE', 'close': 'DOUBLE', 'volume': 'DOUBLE'})
WHERE close > 0 AND act_symbol IS NOT NULL;

-- Merge rule: the S&P set owns its tickers on every date it covers; the 2011-2026 set only adds what lies after an S&P
-- series ends (EQR, TUP, RAD ... whose S&P rows stop in 2018) and every ticker the S&P set does not have.
CREATE TABLE u1 AS
SELECT u0.* FROM u0 LEFT JOIN spl ON spl.s = u0.s0
WHERE spl.s IS NULL OR u0.d >= spl.last; -- the S&P last day stays in: the loader joins on that common day

-- Ticker reuse (BBBY 2011-2023 bankrupt, BBBY 2025- Beyond): a new segment starts after a gap of more than a year, or
-- after a gap of more than 60 days when the price also moves by more than half (illiquid names just have holes).
CREATE TABLE u2 AS
SELECT *, sum(CASE WHEN prev IS NULL OR d - prev > 365 OR (d - prev > 60 AND abs(ln(coalesce(o, c) / prev_c)) > ln(1.5)) THEN 1 ELSE 0 END)
            OVER (PARTITION BY s0 ORDER BY d ROWS UNBOUNDED PRECEDING) AS seg
FROM (SELECT *, lag(d) OVER (PARTITION BY s0 ORDER BY d) AS prev, lag(c) OVER (PARTITION BY s0 ORDER BY d) AS prev_c FROM u1);

CREATE TABLE useg AS
SELECT g.s0, g.seg, min(g.d) AS first, max(g.d) AS last, count(*) AS n, min(g.d) FILTER (WHERE g.o IS NOT NULL) AS ohlc_from,
       any_value(spl.last) AS sp_last, max(max(g.seg)) OVER (PARTITION BY g.s0) AS maxseg
FROM u2 g LEFT JOIN spl ON spl.s = g.s0
GROUP BY g.s0, g.seg;

-- Naming: a segment that continues an S&P series within 10 days keeps the S&P name (role 'cont', merged by the loader);
-- the newest segment of a ticker the S&P set does not have keeps the bare name; every other segment is named like the
-- S&P set's dead tickers: SYMBOL-YYYYMM (month of its last bar).
CREATE TABLE useg2 AS
SELECT *,
       (sp_last IS NOT NULL AND seg = 1 AND first <= sp_last + 10) AS cont,
       CASE WHEN sp_last IS NOT NULL AND seg = 1 AND first <= sp_last + 10 THEN s0
            WHEN sp_last IS NULL AND seg = maxseg THEN s0
            ELSE s0 || '-' || strftime(last, '%Y%m') END AS s1
FROM useg;

-- Name clashes (with an S&P ticker or another segment): add a letter.
CREATE TABLE useg3 AS
SELECT *, CASE WHEN NOT cont AND (clash_sp OR rn > 1) THEN s1 || chr(64 + rn::INTEGER) ELSE s1 END AS s
FROM (SELECT useg2.*, (NOT cont AND EXISTS (SELECT 1 FROM spl WHERE spl.s = useg2.s1)) AS clash_sp,
             row_number() OVER (PARTITION BY s1, cont ORDER BY seg) AS rn
      FROM useg2);

CREATE TABLE u3 AS
SELECT g.s, g.cont, u2.d, u2.o, u2.h, u2.l, u2.c, u2.v, u2.s0
FROM u2 JOIN useg3 g ON g.s0 = u2.s0 AND g.seg = u2.seg;

-- Split-like jumps in the unadjusted set: previous close / open near a common split ratio (or its inverse for reverse
-- splits) and previous close / close not far from it. Only CANDIDATES: the loader applies one only where Yahoo confirms it
-- (conf = 'sp500' marks the rare ones the S&P set's stock_splits column confirms).
CREATE TABLE factors AS SELECT f FROM (VALUES (2.0), (3.0), (4.0), (5.0), (6.0), (7.0), (8.0), (10.0), (12.0), (15.0), (20.0), (25.0), (30.0), (40.0), (50.0), (100.0), (1.5), (1.25), (4.0 / 3)) t(f)
UNION ALL SELECT 1.0 / f FROM (VALUES (2.0), (3.0), (4.0), (5.0), (6.0), (7.0), (8.0), (10.0), (12.0), (15.0), (20.0), (25.0), (30.0), (40.0), (50.0), (100.0), (1.5), (1.25), (4.0 / 3)) t(f);

CREATE TABLE ucand AS
WITH x AS (SELECT s, s0, d, coalesce(o, c) AS o, c, lag(c) OVER (PARTITION BY s ORDER BY d) AS pc FROM u3),
     j AS (SELECT s, s0, d, pc / o AS ro, pc / c AS rc FROM x WHERE pc IS NOT NULL AND (pc / o > 1.2 OR pc / o < 0.84)),
     m AS (SELECT j.*, factors.f, abs(ln(j.ro / factors.f)) AS err,
                  row_number() OVER (PARTITION BY j.s, j.d ORDER BY abs(ln(j.ro / factors.f))) AS rk
           FROM j JOIN factors ON abs(ln(j.ro / factors.f)) < 0.05 AND abs(ln(j.rc / factors.f)) < 0.15)
SELECT m.s, m.d, round(m.f, 6) AS f, round(m.ro, 6) AS r,
       CASE WHEN EXISTS (SELECT 1 FROM sp WHERE sp.s = m.s0 AND sp.split NOT IN (0, 1) AND abs(sp.d - m.d) <= 3) THEN 'sp500' END AS conf
FROM m WHERE rk = 1;

-- ---- 3. Files ---------------------------------------------------------------------------------------------------------
-- eq\k=<key>\p0.csv  columns d (days since 1970-01-01), o, h, l, c, v[, a]. Empty o/h/l = close-only bar.
COPY (SELECT 'sp_' || s AS k, d - DATE '1970-01-01' AS d, o, h, l, c, v, a FROM sp ORDER BY s, d)
  TO 'cache/bulk.tmp/eq' (FORMAT csv, HEADER true, PARTITION_BY (k), FILENAME_PATTERN 'p{i}');
COPY (SELECT 'us_' || s AS k, d - DATE '1970-01-01' AS d, o, h, l, c, v FROM u3 ORDER BY s, d)
  TO 'cache/bulk.tmp/eq' (FORMAT csv, HEADER true, PARTITION_BY (k), FILENAME_PATTERN 'p{i}', OVERWRITE_OR_IGNORE true);

COPY (
  SELECT s, 'sp500' AS "set", 'sp_' || s AS k, first, last, n, ohlc_from, false AS cont FROM spl
  UNION ALL
  SELECT s, 'us' AS "set", 'us_' || s AS k, first, last, n, ohlc_from, cont FROM useg3
  ORDER BY s, "set"
) TO 'cache/bulk.tmp/equities.json' (FORMAT json, ARRAY true);

COPY (SELECT s, d, f, r, conf FROM ucand ORDER BY s, d) TO 'cache/bulk.tmp/splits.json' (FORMAT json, ARRAY true);
-- the S&P set's own split events (its CRSP-era closes for dead names are NOT split-adjusted, so the minute store confirms
-- splits of dead S&P members against this list: LEH 2000-10-23 and 2006-05-01, ENE 1993 and 1999 ...)
COPY (SELECT s, d, round(split, 6) AS f FROM sp WHERE split NOT IN (0, 1) AND split > 0 ORDER BY s, d)
  TO 'cache/bulk.tmp/sp500-splits.json' (FORMAT json, ARRAY true);

COPY (SELECT ticker AS s, start::DATE AS start, "end"::DATE AS "end" FROM read_parquet('bulk/sp500-membership-intervals.parquet') ORDER BY ticker, start)
  TO 'cache/bulk.tmp/membership.json' (FORMAT json, ARRAY true);

-- ---- 4. Futures (Rob Carver, pysystemtrade): back-adjusted continuous price + the contract held, one row per day ------
-- The newest years hold several intraday rows per day: the LAST row of each calendar day is the daily close.
CREATE TABLE fadj AS
SELECT regexp_extract(filename, '([^/\\]+)\.csv$', 1) AS i, DATETIME::TIMESTAMP AS ts, price::DOUBLE AS adj
FROM read_csv('bulk/carver/data/futures/adjusted_prices_csv/*.csv', filename = true, header = true, all_varchar = true, union_by_name = true)
WHERE price IS NOT NULL AND price <> '';

CREATE TABLE fmul AS
SELECT regexp_extract(filename, '([^/\\]+)\.csv$', 1) AS i, DATETIME::TIMESTAMP AS ts,
       TRY_CAST(PRICE AS DOUBLE) AS price, PRICE_CONTRACT AS contract,
       TRY_CAST(FORWARD AS DOUBLE) AS fwd, FORWARD_CONTRACT AS fwdc
FROM read_csv('bulk/carver/data/futures/multiple_prices_csv/*.csv', filename = true, header = true, all_varchar = true, union_by_name = true);

CREATE TABLE fday AS
SELECT a.i, a.ts::DATE AS day, arg_max(a.adj, a.ts) AS adj, arg_max(m.price, a.ts) AS price,
       arg_max(m.contract, a.ts) AS contract, arg_max(m.fwd, a.ts) AS fwd, arg_max(m.fwdc, a.ts) AS fwdc
FROM fadj a LEFT JOIN fmul m ON m.i = a.i AND m.ts = a.ts
GROUP BY a.i, a.ts::DATE;

COPY (SELECT 'fut_' || i AS k, day - DATE '1970-01-01' AS d, adj, price, contract, fwd, fwdc FROM fday ORDER BY i, day)
  TO 'cache/bulk.tmp/fut' (FORMAT csv, HEADER true, PARTITION_BY (k), FILENAME_PATTERN 'p{i}');

COPY (
  SELECT f.i, c.Description AS description, TRY_CAST(c.Pointsize AS DOUBLE) AS pointsize, c.Currency AS currency,
         c.AssetClass AS assetClass, c.Region AS region, min(f.day) AS first, max(f.day) AS last, count(*) AS n
  FROM fday f LEFT JOIN read_csv('bulk/carver/data/futures/csvconfig/instrumentconfig.csv', header = true, all_varchar = true) c ON c.Instrument = f.i
  GROUP BY ALL ORDER BY f.i
) TO 'cache/bulk.tmp/futures.json' (FORMAT json, ARRAY true);

-- ---- 5. Manifest (one JSON object) ------------------------------------------------------------------------------------
COPY (
  SELECT 1 AS version, version() AS duckdb,
         (SELECT max(last) FROM spl) AS sp500End, (SELECT min(first) FROM spl) AS sp500Start,
         (SELECT max(last) FROM useg3) AS usEnd, (SELECT min(first) FROM useg3) AS usStart,
         (SELECT max(date)::DATE FROM read_parquet('bulk/sp500-members.parquet')) AS membershipAsOf,
         (SELECT max(day) FROM fday) AS futuresEnd,
         (SELECT count(*) FROM spl) AS sp500Symbols, (SELECT count(*) FROM sp) AS sp500Rows,
         (SELECT count(*) FROM useg3) AS usSeries, (SELECT count(*) FROM u3) AS usRows,
         (SELECT count(*) FROM useg3 WHERE cont) AS usContinuations,
         (SELECT count(*) FROM useg3 WHERE s <> s0 AND NOT cont) AS usRenamedSegments,
         (SELECT count(*) FROM ucand) AS splitCandidates, (SELECT count(*) FROM ucand WHERE conf IS NOT NULL) AS splitsConfirmedBySp500,
         (SELECT count(DISTINCT i) FROM fday) AS futuresInstruments, (SELECT count(*) FROM fday) AS futuresRows
) TO 'cache/bulk.tmp/manifest.json' (FORMAT json);
