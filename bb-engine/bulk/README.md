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
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\fetch-splits-dolthub.ps1   # seconds, needs internet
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
| `sp500-splits.json` | `[{ s, d, f }]` the S&P set's own split events (f = 2 for 2:1); its CRSP-era closes of dead names are NOT split-adjusted, so the minute store confirms their splits against this list |
| `splits-dolthub.json` | `[{ s, d, f, to, for }]` DoltHub `post-no-preference/stocks` table `split` (the project the 2011-2026 set comes from): every US ticker incl. dead ones, ex-dates 2014-03 on, f = to / for (2 = 2:1, 0.125 = 1:8). Fetched by `fetch-splits-dolthub.ps1` (public SQL read API, no account, 1,000 rows per query); `convert.ps1` carries it over a rebuild. Confirms splits for `bulk.js` and `minute.js` |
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
   bulk close / Yahoo close must step by the factor across that date, within 3%), the S&P set's `stock_splits`, or
   DoltHub's split table (`splits-dolthub.json`: an event of the same ticker within 3 days, factor within 5%; covers
   dead tickers, ex-dates 2014 on). Unconfirmed jumps stay in the prices and are listed in the warnings.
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

# Minute store, forex store, Cboe VIX futures store (BB only, CONTRACT section 18)

Three more stores next to `cache\bulk`, built by their own scripts (same DuckDB CLI). The engine opens them at start
(`deps.minute`, `deps.forexM1`, `deps.vx`): restart it after a rebuild. Each script writes `<store>.tmp`, checks it,
swaps it in and resets the ACLs (`icacls /reset /T`) so the engine account reads it.

| store | inputs (`E:\backtest-beast\bulk`) | build | output |
|---|---|---|---|
| `cache\minute` | `minute\ohlcv_YYYY-MM.parquet`: 403 files, 78.4 GB, US stocks 1-minute 1992-01 to 2026-01, `timestamp` UTC, `open..volume`, `ticker`, incl. delisted; UNADJUSTED; each file = one New York month 04:00-20:00 | `convert-minute.ps1` (detached, ~1 h, restartable per year) | ~55 GB |
| `cache\forex-m1` | `forex-m1\<PAIR>\<PAIR>_<YYYY or YYYYMM>.zip`: HistData.com ASCII M1, 66 instruments, 2000-2026-11 | `convert-forex.ps1` (~15 min; extracts to `E:\bbtmp\forex-build\csv` first) | ~3 GB |
| `cache\vx` | `cboe-vx\VX_<expiry>.csv`: 616 Cboe CFE files, one per expiry (monthlies and weeklies) | `convert-vx.ps1` (seconds) | ~3 MB |

```
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert-minute.ps1   # [-Years 2024,2025] [-Restart] [-NoSwap]
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\rebuild-minute-daily.ps1   # daily files only (16:00 bar), detached
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\rebuild-minute-daily.ps1 -EarlyCloses -Threads 4   # daily files: NYSE early closes, detached
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert-forex.ps1
powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert-vx.ps1
deno run --allow-read=E:\backtest-beast,E:\bbtmp --allow-write=E:\bbtmp\verify-cache --allow-net E:\backtest-beast\app\bb-engine\bulk\verify-minute.js
```
Run convert-minute.ps1 detached (`Invoke-CimMethod Win32_Process Create`, or a scheduled task): an ssh session's
children die with the session. Progress: `E:\bbtmp\minute-build\convert.log`, one line per year; finished years are
skipped on a re-run (`done-YYYY` markers next to the build database `build.duckdb`).

## Minute and forex layout (shared reader: `src/backtest-beast/data/minute-store.js`)

| path | content |
|---|---|
| `manifest.json` | counts, first/last bar, rows, duplicate minutes, build seconds, bytes |
| `index.json` | `[{ k, s, first_m, last_m, n, files: [[y, n, first_m, last_m], ...] }]` one row per symbol: its year files |
| `y=<YYYY>\k=<key>\p0.csv.gz` | `m,o,h,l,c,v`: m = minutes since 1970-01-01 UTC = the bar's OPEN time; one gzip CSV per symbol and year |
| `daily\k=<key>\p0.csv.gz` (stocks) | `d,o,h,l,c,v,n,eo,eh,el,ec,ev,en`: d = New York date (days since 1970); `o..n` regular session (bars opening 09:30-16:00 incl. the 16:00 closing-auction bar, n of 391; manifest `dailyRegular: '09:30-16:00'`; on the NYSE early-close days of `nyse-early-closes.sql` 09:30 to the early close incl. its auction bar, 211 at 13:00; manifest `dailyEarlyCloses: 'NYSE 1992-2027'`), `eo..en` every bar of the date (04:00-20:00) |
| `splits.json` (stocks) | `[{ k, d, f, r }]` split-like overnight jumps (previous close / open within 5% of a split ratio, previous close / close within 15%) |

- Stock year = the New York year of the input file (a New York date never spans two files); forex year = UTC year (a
  17:00-New-York FX day that spans New Year is joined by the reader).
- `k` = the ticker made safe for NTFS, which ignores case: lower-case letters get a `_` (`AVKr.WI` -> `AVK_R.WI`), any
  other character outside `A-Z 0-9 . _ -` and a trailing dot (Windows drops it: `PTEST.` would share `PTEST`'s folder)
  become `~`. `s` keeps the original spelling; the loader also accepts
  `BRK-B` for `BRK.B`.
- Prices: o/h/l/c as in the input (high/low widened to include open and close), volume rounded to whole shares.
  Rows with a non-positive price are dropped. Duplicate minutes (a handful) stay in the files; the reader keeps the last.
- HistData documents its times as EST WITHOUT daylight saving (fixed UTC-5) and `forex-pair.sql` adds exactly 5 hours,
  but the clock is one hour ahead during summer time: US rules through 2018, EU rules (last Sunday of March to last
  Sunday of October) since 2019. Measured 2026-12-09 on EURUSD, GBPUSD, USDJPY, XAUUSD, SPXUSD, WTIUSD 2000-2026: in
  summer the 08:30 New York releases sit at stored 13:30 (true 12:30 UTC), the 10:00 ones at 15:00, WTI's 10:30
  inventories at 15:30, SPXUSD's 09:30 cash open at 14:30, and the FX week runs stored Sunday 22:00 to Friday 21:59
  (true 21:00 to 20:59); in the US-only weeks since 2019 (March, late October) everything sits at its true UTC time.
  The store keeps HistData's clock + 5 h; the loader subtracts the hour (`forex-m1.js` `histDataToUtc`). Volume is 0.
- One file per partition is checked (`minute-check.sql`, `forex.sql`): every year file the build recorded exists once,
  every ticker has its daily file, AAPL / LEH / SPY and EURUSD / XAUUSD are present.

## Loader rules (`data/minute.js`, `data/forex-m1.js`)

1. **Range**: only the year files overlapping `[from, to]` are read (newest first), plus older ones until `warmupBars`
   bars before `from` are in hand (the app sends 2,000). At most 1,000,000 bars after aggregation: older bars are cut,
   the warning names the loaded window and says to set From/To in the Market section. No From = the newest 1,000,000.
2. **Aggregation on BB**: stocks 5m/15m/30m/1h in buckets aligned to 09:30 New York (1h: 09:30, 10:30 ... 15:30, the
   last one half an hour); `1d` from the daily file, stamped at the session open of that date. Forex buckets aligned to
   17:00 New York on the corrected UTC times (4h: 17:00, 21:00, 01:00 ...; 1d = 17:00 to 17:00, stamped at its open, so
   Sunday evening belongs to Monday and there are no weekend bars; 1w = Sunday 17:00 to Friday 17:00). New York time by the US
   rules (2007+: second Sunday of March to first Sunday of November; 1987-2006: first Sunday of April to last Sunday of
   October), checked against Intl in the tests.
3. **Session** (stocks): `regular` (default) keeps bars opening 09:30-16:00 New York (New York time, DST-aware) and
   folds the 16:00 bar, which holds the closing auction, into the session's last bar at every interval (1m: the 15:59
   bar; 390 bars a day). Its close is the last trade of 16:00:00-16:00:59: within cents of the official close, not
   always equal (a 1-minute OHLC bar cannot single out the auction print; LEH 2008-09-12 3.71 vs 3.65, AAPL
   2024-01-02 185.60 vs 185.64; the old 15:59 closes were 3.78 and 185.525). On the NYSE early-close days
   (`src/backtest-beast/data/nyse-calendar.js` = `nyse-early-closes.sql`, 81 dates 1992-2027, mostly 13:00) the regular
   session ends with the close bar, which holds the auction and is folded the same way; bars after it are after-hours.
   Daily files without manifest `dailyEarlyCloses` counted 13:00-16:00 as regular there: `rebuild-minute-daily.ps1 -EarlyCloses`
   (`minute-daily-early.sql`) redoes only those days from the parquet months that hold one. Against the official closes of the
   2011-2026 set (23.3 M ticker-days) the daily close is within half a cent on 73.0% of days (15:59 close: 39.7%),
   median error 0 bp (3.6 bp). `extended` keeps 04:00-20:00 as is.
   Stores built before 2026-12-09 get the 16:00 bar into their daily files with `rebuild-minute-daily.ps1`
   (`minute-daily.sql`: old daily files + the 16:00 bars of the parquet inputs, no year files rewritten; refuses to run
   twice); new builds have it from `minute-year.sql`.
4. **Splits** (stocks): the store is unadjusted. A candidate from `splits.json` is applied (prices before it divided,
   volume multiplied) only when a split-adjusted daily reference steps by the same factor across that date (median of
   up to 5 days each side, within 3%): Yahoo for live tickers, the bulk store's S&P 500 set closes; or when the S&P set's
   split list (`cache\bulk\sp500-splits.json`) has a split within 3 days with a factor within 5% (dead members, whose
   CRSP-era closes are unadjusted: LEH via its alias LEHMQ-201203 gets 2000-10-23 and 2006-05-01), or when DoltHub's
   split table (`cache\bulk\splits-dolthub.json`) has one for the ticker by the same rule. Unconfirmed jumps stay and
   are listed. Dividends are never applied.
5. **Dead and reused tickers**: a ticker whose last bar is more than 10 days before the store's end is `delisted`; a
   hole of more than a year between its year files is reported (possibly two companies under one ticker).

## Cboe VIX futures layout and rules (`data/cboe-vx.js`)

| path | content |
|---|---|
| `contracts.json` | `[{ id, symbol, label, expiry, monthly, first, last, n }]`; id = expiry date; symbol `VXF24` (standard monthly) or `VX-2024-01-10` (weekly) |
| `c\k=<id>\p0.csv` | `d,o,h,l,c,v,oi,tc`: c = SETTLE (official daily price), tc = last trade; o/h/l from trades only on days with volume, else flat at the settle |
| `continuous.csv` | `d,e1,o1,h1,l1,c1,v1,oi1,e2,...`: front (e1) and second (e2) standard monthly per trade date |
| `manifest.json` | counts, dates, `frontMismatches` (0), `missingMonthly` |

- Standard monthly = expiry 30 days before the third Friday of the following month (the Tuesday before when that
  Friday is a holiday); weeklies carry the same month label (`F (Jan 2024)`) and are told apart by that rule.
- Front month on a date = the nearest standard monthly expiring AFTER that date: the expiring contract is held through
  the day before its final settlement date and rolled at that close (`rollDays` N rolls N trading days before expiry).
  Roll gap = new - old settle on the last day of the old contract. `adjust: 'ratio'` (default) scales older prices by
  new/old, `'difference'` shifts them by the gaps (VX contango pushes old prices below zero), `'none'` is the raw stitch.
- The holiday-shifted (Tuesday) monthlies are not in Cboe's expiry list but exist at the same URL
  (`https://cdn.cboe.com/data/us/futures/market_statistics/historical_data/VX/VX_<date>.csv`): 2014-03-18, 2019-03-19,
  2022-03-15, 2024-06-18, 2025-03-18, 2026-05-19, 2027-05-18 were downloaded on 2026-12-09 (a probe of every Monday,
  Tuesday and Thursday next to each monthly expiry 2013-2027 found only these, plus the weekly 2017-03-14).
  `missingMonthly` lists any month still without its standard monthly; the continuous series then holds the next one
  and warnings say so.
