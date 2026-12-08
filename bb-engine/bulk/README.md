# Bulk store (BB only)

Free bulk datasets turned into a per-series store the engine reads with its existing permissions
(`--allow-read=E:\backtest-beast`). Built once, rebuilt whenever the inputs are refreshed.
Loaders: `src/backtest-beast/data/bulk-store.js`, `bulk.js` (source `bulk`), `futures-carver.js` (source `futures-carver`),
point-in-time panels in `data/panel.js`. Spec: CONTRACT.md section 17.

## Inputs (`E:\backtest-beast\bulk`)

| file | what |
|---|---|
| `sp500-prices.parquet` | Johnbrick123/sp500-data snapshot-2026-12: every S&P 500 member since 1968 incl. dead ones (`LEHMQ-201203`, `ENRNQ-200411`). `close` split-adjusted, `adj_close` total return. CRSP rows (dead names, everything before 1995) have only a close. 12.3 M rows, 1,896 tickers, 1968-01-02 to 2026-11-30 |
| `sp500-membership-intervals.parquet` | `ticker,start,end`, end exclusive (LEHMQ is a member on 2008-09-16, not on 09-17); 1,802 intervals, 1,743 tickers, every one with prices |
| `sp500-members.parquet` | membership snapshots (only the newest date is used: `membershipAsOf`) |
| `us-stocks-2011-2026.csv` | siddharthmb/stocks-ohlcv (DoltHub post-no-preference): all US stocks incl. delisted, `date,act_symbol,o,h,l,c,v`, UNADJUSTED, 2011-01-03 to 2026-01-28, 26.7 M rows, 18,893 symbols |
| `carver\data\futures` | Rob Carver pysystemtrade: `adjusted_prices_csv` (back-adjusted), `multiple_prices_csv` (price + contract ids), `csvconfig\instrumentconfig.csv`; 252 instruments, 1982 to 2024-03 |

## Build

```
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert.ps1     # ~4 min on BB
```

Needs `E:\backtest-beast\bin\duckdb.exe`: DuckDB CLI v2.0.1, `duckdb-cli-windows-amd64.zip` from the official GitHub
release, SHA-256 `9df372514a06e9edbdca294cc43fdfbfc4e80799c8292d0964239cfcbb8718cf` (GitHub's published asset digest),
Authenticode signature valid. `convert.ps1` runs `convert.sql` into `cache\bulk.tmp`, checks it (one file per series,
index counts match, no duplicate names, key series present), swaps it in as `cache\bulk`, resets the ACLs to inherit
(the engine account reads it) and prints the manifest. Restart the engine afterwards (it opens the store at start).

## Output (`E:\backtest-beast\cache\bulk`, ~1.7 GB)

| path | content |
|---|---|
| `manifest.json` | dataset end dates (`sp500End`, `usEnd`, `membershipAsOf`, `futuresEnd`), row counts, inputs, build time |
| `equities.json` | `[{ s, set: 'sp500'|'us', k, first, last, n, ohlc_from, cont }]` one row per stored series |
| `eq\k=<k>\p0.csv` | `d,o,h,l,c,v[,a]`: d = days since 1970-01-01, empty o/h/l = close-only bar, `a` = total-return close (S&P set only) |
| `splits.json` | `[{ s, d, f, r, conf }]` split-like jumps in the unadjusted set (candidates only) |
| `membership.json` | `[{ s, start, end }]` S&P 500 intervals |
| `futures.json` | `[{ i, description, pointsize, currency, assetClass, region, first, last, n }]` |
| `fut\k=fut_<i>\p0.csv` | `d,adj,price,contract,fwd,fwdc`: last row of each day (Carver's newest years are intraday) |

Plain CSV per series: a 10,000-row file parses in a few ms, a 500-member panel loads in seconds, and the files can be
checked by eye.

## Merge rules (what the loaders do with it)

1. **S&P set first.** It owns its tickers on every date it covers. `adjusted: true` scales o/h/l/c by `a / c`
   (total return, like the Yahoo loader); `adjusted: false` gives the split-adjusted close.
2. **Early-ending S&P series** (21 tickers whose S&P rows stop in 2018, e.g. EQR, RAD, JCP): the 2011-2026 set
   continues them (`cont` series, which keeps the S&P last day so the loader can join on a common day by price ratio).
   Those rows are unadjusted, so the result is flagged `adjusted: false` with a warning naming the join date.
3. **Everything else** comes from the 2011-2026 set, flagged `adjusted: false`. Ticker reuse is split off: a gap of more
   than a year, or more than 60 days with a price move over 50%, starts a new segment; the newest segment keeps the bare
   ticker, older ones are named like the S&P set's dead tickers (`SYMBOL-YYYYMM`, month of the last bar).
4. **Splits in the unadjusted set** are never guessed. `convert.sql` lists jumps where previous close / open is within
   5% of a common split ratio (2, 3, 4, 5 ... 100, 3:2, 5:4, 4:3 and the reverse splits) and previous close / close is
   within 15% of it. The loader applies one only when a source confirms it: Yahoo (live tickers: the ratio
   bulk close / Yahoo close must step by the factor across that date, within 3%) or the S&P set's `stock_splits`.
   Unconfirmed jumps stay in the prices and are listed in the warnings.
5. **Yahoo after the bulk end** for live tickers (only when the requested range goes past it): the join is checked on
   up to 20 common days (price ratio stable within 1.5%, else it is another listing and nothing is joined), then the
   whole bulk history is scaled by that ratio so the series lines up with Yahoo's prices today.
6. **Aliases**: famous dead names under the ticker people remember (LEH -> LEHMQ-201203, ENE -> ENRNQ-200411, WCOM, WM,
   BSC, CFC, MER, WB, ABK, FNM, FRE, AMR, CIT), plus a bare ticker -> its newest dead S&P copy (XLNX -> XLNX-202202).
7. **Dead series** are flagged `delisted` with their last date. A halt (2+ flat bars, or a 7 to 45 day gap) followed by a
   fall below half the pre-halt close in the last ~6 years
   (SIVB: flat 106.04 bars 2023-03-10 to 03-21, then 0.40 on 03-28) is reported as the post-delisting OTC tail
   (`otcTailFrom`); the tail is kept, because a holder was stuck with those prices.
8. **Futures (Carver)**: back-adjusted (`adjust: 'difference'`, default) or the contract held (`'none'`), close only,
   `rolls` with the gap measured from Carver's own price/adjusted offset, contract ids per segment. After 2024-03 the
   series continues with Yahoo's `XX=F` front month: the gap between Carver's contract and Yahoo on the last Carver day
   is measured and stated in warnings and `splice`; Yahoo's own later roll gaps are not removed (stated too).
