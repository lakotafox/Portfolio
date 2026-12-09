# Backtest Beast: module contract

A browser backtester for the Lakota Fox portfolio (`/backtest-beast/`). Every module below codes to this file.
Plain ES modules (`.js`, JSDoc types), no TypeScript build step. React 19 for UI. Tests: `bun test` next to the code (`*.test.js`).
Target user: a professional strategy tester. Correctness beats features: no look-ahead, honest costs, standard metric formulas.

## Layout (all paths under `src/backtest-beast/` unless noted)
- `engine/` backtest core, metrics, optimizer, walk-forward, Monte Carlo, look-ahead check, strategy runtime, `worker.js`
- `indicators/index.js` indicator library (pure functions over Float64Array)
- `data/` market data: Binance (via data-api.binance.vision), Coinbase, Yahoo (via our Netlify proxy), CSV, IndexedDB cache, symbol presets
- `presets/index.js` ready strategies, written in the same code format users write in the editor
- `ui/` React components (PUDDL3 P4RTS parts reworked to take data props), `App.jsx`, `main.jsx`, `backtest.css`
- repo root `backtest-beast/index.html` (Vite entry), `netlify/functions/bars.mjs` (Yahoo proxy)

## 1. Price data: `Bars`
Columnar, sorted by time ascending, no duplicate times, no NaN in o/h/l/c (rows with NaN are dropped by the loader).
```js
/** @typedef {{
 *   symbol: string, name?: string, source: 'binance'|'coinbase'|'yahoo'|'csv',
 *   interval: string,            // '1m','5m','15m','30m','1h','4h','1d','1w','1M' (source-specific subset)
 *   t: Float64Array,             // bar OPEN time, ms since epoch, UTC
 *   o: Float64Array, h: Float64Array, l: Float64Array, c: Float64Array, v: Float64Array,
 *   adjusted: boolean,           // OHLC adjusted for splits/dividends (Yahoo adjclose ratio applied to o/h/l/c)
 *   assetClass: 'crypto'|'equity'|'etf'|'index'|'fx'|'future'|'other',
 *   currency?: string, tz?: string
 * }} Bars */
```
`periodsPerYear(bars)`: crypto and fx trade 24/7 -> 365 days; everything else 252 trading days. Bars per day from the interval
(intraday equities: 6.5 h session -> e.g. 1h = 7 bars/day rounded; use the median bar spacing of the data when unsure).
Exported from `engine/metrics.js`.

## 2. Strategy code format (presets and the user's editor use the same format)
```js
// @name SMA crossover
// @description Long when the fast SMA is above the slow SMA, flat otherwise.
export const params = {
  fast: { default: 20, min: 2, max: 200, step: 1, label: 'Fast SMA' },
  slow: { default: 50, min: 5, max: 400, step: 1, label: 'Slow SMA' },
};
export function strategy({ data, ind, params, util }) {
  const f = ind.sma(data.c, params.fast), s = ind.sma(data.c, params.slow);
  return util.where(util.gt(f, s), 1, 0);
}
```
- `strategy` runs ONCE over the whole series and returns the TARGET exposure per bar (Array or Float64Array, length = bars):
  `1` = fully long (100% of the sizing amount), `-1` = fully short, `0` = flat, values between = partial, `NaN`/`null`/`undefined` = keep the previous target.
  The value at bar i may use information up to and including bar i's CLOSE. The engine acts on it at bar i+1 (see 3). Strategies never see fills.
- `data` = the `Bars` object (typed arrays `t,o,h,l,c,v`). `ind` = the indicator library (4). `params` = resolved numbers.
- `util` helpers (in `engine/strategy-runtime.js`): `gt(a,b)`, `lt(a,b)`, `crossOver(a,b)`, `crossUnder(a,b)` (boolean arrays; a/b arrays or numbers),
  `where(cond, x, y)`, `hold(entries, exits, side=1)` (stateful long/short from entry/exit booleans), `shift(a, n)`, `fill(a)` (forward fill), `and`, `or`, `not`.
- Runtime: the code is compiled in the worker by stripping `export` and evaluating with `new Function` (no DOM, no network: the worker
  overrides `fetch`, `XMLHttpRequest`, `importScripts`, `WebSocket` to throw). A run that takes over 10 s is stopped (the UI terminates and respawns the worker).
- `// @name` and `// @description` header comments are read for display. `params` is optional.

## 3. Engine semantics (`engine/backtest.js`): `runBacktest(bars, target, config) -> Result`
Config (defaults in brackets):
```js
{ initialCapital: 10000,
  range: { from: null, to: null },            // ms; trades only inside, but indicators/targets are computed on the full series (warm-up)
  fillAt: 'nextOpen',                         // 'nextOpen' | 'nextClose'
  commissionPct: 0.001,                       // fraction of traded notional, each side
  commissionPerTrade: 0,                      // currency per fill
  slippagePct: 0.0005,                        // adverse price move per fill (buy higher, sell lower)
  sizing: { mode: 'percentEquity', value: 1 },// 'percentEquity' (value = fraction of equity, up to leverage) | 'fixedCash' (currency) | 'fixedUnits' | 'volTarget' (value = annual vol target, e.g. 0.15, lookback 20 bars)
  leverage: 1,                                // max gross exposure / equity
  allowShort: true,                           // if false, negative targets are treated as 0
  fractional: true,                           // false = whole units (equities)
  stops: { stopLossPct: null, takeProfitPct: null, trailingPct: null },
  borrowPctAnnual: 0,                         // cost of holding shorts, charged per bar on short notional
  riskFreeAnnual: 0 }
```
- Signal at bar i close -> order executes at bar i+1 OPEN (`nextOpen`) or bar i+1 CLOSE (`nextClose`). Never on the same bar.
- Fill price = open (or close) x (1 + slippage) for buys, x (1 - slippage) for sells. Commission = |notional| x commissionPct + commissionPerTrade.
- Units for a target x: `percentEquity`: x * value * equity_at_previous_close / fill price; `fixedCash`: x * value / price; `fixedUnits`: x * value;
  `volTarget`: x * (value / realized annual vol of the last 20 close-to-close returns) * equity / price, capped by leverage. Round down when not fractional.
  Re-size only when the target CHANGES (no daily rebalancing drift trades).
- Stops (on the position's average entry price; trailing on the best price since entry): checked on every bar AFTER the entry bar's fill,
  using that bar's high/low. If the bar OPENS beyond the level, fill at the open (gap). If stop and take-profit are both inside one bar,
  assume the STOP filled first (conservative). After a stop/take-profit exit stay flat until the target changes to a different value.
- Equity is marked at every bar close: cash + units x close. Short borrow cost accrues per bar.
- A position still open at the end of the range is closed at the last close (exit reason `end`) and flagged in `warnings`.
- Trades = round trips (flat -> position -> flat, or a flip counts as exit + new entry). A resize on the same side changes units and the average entry price.
```js
/** @typedef {{ id:number, side:1|-1, entryIndex:number, entryTime:number, entryPrice:number, exitIndex:number, exitTime:number, exitPrice:number,
 *   units:number, pnl:number, pnlPct:number, costs:number, barsHeld:number, mae:number, mfe:number,   // mae/mfe as fractions of entry price
 *   exitReason:'signal'|'stop'|'takeProfit'|'trailing'|'end' }} Trade */
/** @typedef {{ config:object, startIndex:number, endIndex:number,     // inclusive bar indexes of the traded range
 *   equity:Float64Array, drawdown:Float64Array, exposure:Float64Array,  // per bar in range; exposure = signed notional / equity
 *   trades:Trade[], metrics:Metrics, benchmark:{ equity:Float64Array, metrics:Metrics }, // buy & hold of the same bars, same costs, fully invested
 *   monthly:{ year:number, months:(number|null)[], total:number }[], warnings:string[], ms:number }} Result */
```

## 4. Indicators (`indicators/index.js`)
Pure functions, input Float64Array(s), output Float64Array of the SAME length with NaN during warm-up. No look-ahead.
`sma, ema, wma, rma (Wilder), stdev (population, rolling), rsi (Wilder), macd -> {macd, signal, hist}, bollinger -> {mid, upper, lower},
atr (Wilder), donchian -> {upper, lower, mid}, stoch -> {k, d}, adx -> {adx, plusDi, minusDi}, roc, zscore, highest, lowest, vwap (rolling n-bar),
obv, change, returns`. Signatures: `sma(src, n)`, `ema(src, n)`, `rsi(src, n=14)`, `macd(src, fast=12, slow=26, signal=9)`,
`bollinger(src, n=20, k=2)`, `atr(h, l, c, n=14)`, `donchian(h, l, n=20)`, `stoch(h, l, c, k=14, d=3)`, `adx(h, l, c, n=14)`,
`roc(src, n)`, `zscore(src, n)`, `highest(src, n)`, `lowest(src, n)`, `vwap(h, l, c, v, n)`, `obv(c, v)`.
EMA seeds with the SMA of the first n values (TradingView convention); RSI/ATR/ADX use Wilder smoothing seeded the same way.

## 5. Metrics (`engine/metrics.js`): `computeMetrics(equity, trades, bars, startIndex, config) -> Metrics`
Per-bar simple returns r of the equity curve; ppy = periodsPerYear; rf per bar = (1+riskFreeAnnual)^(1/ppy)-1.
periodsPerYear (2026-12-09): trading days by `assetClass`: crypto 365, fx 260 (24 h on weekdays; the forex-m1 metals and
CFDs are `fx` too), everything else 252. Intraday: crypto/fx 1440/minutes bars a day; other assets the 6.5 h session
(round(390/minutes): 1m 390, 5m 78, 1h 7), except `session: 'extended'` bars (minute source), which use the median
number of bars per New York trading day actually present (`medianBarsPerDay`). Weekly 52 (crypto 365/7), monthly 12.
```
totalReturn, cagr (calendar days: (Eend/E0)^(365.25/days)-1), annualVol (std(r, sample) * sqrt(ppy)),
sharpe ((mean(r-rf)/std(r)) * sqrt(ppy)), sortino (mean(r-rf) / sqrt(mean(min(0,r-rf)^2)) * sqrt(ppy)),
maxDrawdown (negative fraction), maxDrawdownStart/End/RecoveryTime (ms or null), maxDrawdownBars, longestDrawdownBars, calmar (cagr/|maxDD|),
ulcerIndex, skew, kurtosis (excess), var95 (historical, per bar), cvar95,
psr (probabilistic Sharpe vs 0, Bailey & Lopez de Prado, using per-bar SR, skew, kurtosis, n),
trades, winRate, profitFactor (gross profit / |gross loss|, Infinity if no losses), expectancy (mean pnl per trade, currency), expectancyPct,
avgWinPct, avgLossPct, payoffRatio, bestTradePct, worstTradePct, maxConsecWins, maxConsecLosses, avgBarsHeld, exposurePct (bars with a position / bars),
sqn (sqrt(min(n,100)) * mean(pnlPct) / std(pnlPct)), totalCosts, turnover (traded notional / mean equity / years),
alpha (annualized, vs benchmark per-bar returns), beta, correlation, informationRatio
```
`deflatedSharpe(sharpePerBar, nTrials, sharpeVarianceAcrossTrials, n, skew, kurt)` for the optimizer (Bailey & Lopez de Prado 2014).

## 6. Research tools (all in the worker, all report progress)
- `optimize(bars, code, grid, config, { objective, minTrades, isFraction }) -> { rows:[{params, metrics}], best, oos?:Result, trials, deflatedSharpe }`
  grid = `{ paramName: { from, to, step } }` for 1-3 params, capped at 5,000 combinations. objective in `sharpe|cagr|calmar|profitFactor|sortino|totalReturn|returnOverMaxDD`.
  `isFraction` (e.g. 0.7): optimize on the first 70% of the range, report the best params' result on the remaining 30% (out of sample).
- `walkForward(bars, code, grid, config, { trainBars, testBars, anchored, objective }) -> { windows:[{trainFrom, trainTo, testFrom, testTo, params, isMetrics, oosMetrics}], equity, metrics, efficiency }`
  Out-of-sample segments stitched into one equity curve (capital carried over). efficiency = OOS annualized return / IS annualized return.
- `monteCarlo(result, { runs: 1000, method: 'bootstrap'|'shuffle', ruinDrawdown: 0.5 }) -> { finalEquity:{p5,p25,p50,p75,p95}, maxDD:{...}, bands:{p5[],p25[],p50[],p75[],p95[]}, probRuin }`
  on the sequence of trade pnlPct (compounded on the start capital).
- `lookAheadCheck(bars, code, params, { cuts: 6 }) -> { ok:boolean, firstBadIndex?:number, detail?:string }`: run the strategy on the full series and on
  series truncated at several cut points; any change in targets before a cut means the code reads future bars.

## 7. Worker protocol (`engine/worker.js`, created with `new Worker(new URL('./engine/worker.js', import.meta.url), { type: 'module' })`)
Request `{ id, type: 'run'|'optimize'|'walkForward'|'monteCarlo'|'lookAhead', bars, code, params, config, options }`.
Replies `{ id, type: 'progress', done, total }`, `{ id, type: 'result', result }`, `{ id, type: 'error', message, line? }`.
`engine/client.js` wraps it in promises: `runInWorker(type, payload, onProgress) -> Promise`, with `cancel()` (terminate + respawn) and the 10 s strategy time limit.

## 8. Data (`data/index.js`)
`loadBars({ source, symbol, interval, from?, to?, adjusted = true, file? }, onProgress) -> Promise<Bars>`, `searchSymbols(q) -> Promise<{symbol,name,exchange,type,source}[]>`,
`SOURCES` (intervals per source, history limits), `POPULAR` (preset symbols per asset class).
- Binance: `https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1d&startTime=..&limit=1000` (CORS *, full history since listing,
  page by startTime; api.binance.com is geo-blocked in the US: never use it). Symbol list from `/api/v3/exchangeInfo` on the same host (cache).
- Coinbase: `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start&end` (CORS *, 300 per request) as a second crypto source.
- Yahoo (stocks, ETFs, indices `^GSPC`, fx `EURUSD=X`, futures `GC=F`, also `BTC-USD`) through our proxy `GET /api/bars?symbol=SPY&interval=1d` and
  `GET /api/search?q=apple`. The proxy calls `query1.finance.yahoo.com/v8/finance/chart/<sym>?period1=0&period2=<now>&interval=1d&events=div,splits`
  with a browser User-Agent (NEVER `range=max`: Yahoo silently returns monthly bars). Intraday limits: 1m 7 days, 2m-30m 60 days, 60m 730 days.
- CSV: header detection for date/time + open/high/low/close/volume (any case, common aliases: Date, Datetime, Timestamp, time, Adj Close),
  ISO dates, `YYYY-MM-DD`, unix seconds or ms, `,` or `;` or tab separators.
- Cache: IndexedDB `backtest-beast` store `bars` keyed `source|symbol|interval`; Binance/Coinbase fetch only the missing tail on reuse.
  Very long intraday histories are capped at 1,000,000 bars with a warning (newest kept).

## 9. UI rules
- Dark, dense trading-terminal look. Force dark mode (class `dark` on the app root + a Tailwind `@custom-variant dark` in `backtest.css`).
- Numbers in tabular figures. Profit green, loss red, one accent. No emoji. No marketing-size type inside the app.
- PUDDL3 P4RTS parts (from `src/components/puddl3/<slug>`) are COPIED into `ui/` and reworked to take props; the originals stay untouched.
  Picks: app-shell-7 (frame), settings-form-1 (Switch/Select/inputs), filtering-1 (RangeSlider), dashboard-3 (KPI tiles), analytics-13 (candles),
  analytics-2 (equity/drawdown), analytics-11 (heatmap), data-table-1 (trades), editor-2 (editor tab shell, with CodeMirror 6 inside), empty-state-1,
  command-menu-1 (Ctrl+K), monitoring-9 (optimizer run list), digit-roll (headline number).
- Charts must stay fast with 100k+ bars: render only the visible window, and aggregate bars to about one candle per 2-3 px when zoomed out.
- Tables with thousands of rows are windowed (render only visible rows).

## 10. Decisions made while building (binding, 2026-12-07)
- `Bars` may carry `warnings: string[]` (cap, intraday limits, CSV notes). Loaders drop the still-forming last bar (open time + interval > now) for every source.
- `compileStrategy(code, { ind }) -> { meta:{name, description}, params, run({ data, params?, ind? }) -> Float64Array }` (engine/strategy-runtime.js).
  util boolean helpers return Uint8Array 0/1: test truthiness, never `=== true`. Syntax errors throw `SyntaxError('Syntax error: ...')` with `line` when known.
- `computeMetrics(equity, trades, bars, startIndex, config, extra?)`, extra = `{ benchmarkEquity, exposure, tradedNotional, totalCosts }` (alpha/beta/corr/IR need it).
  Extra metric fields: `sharpePerBar, bars, years`. `deflatedSharpe` takes EXCESS kurtosis. var95/cvar95 are returns (negative = loss). ulcerIndex is a fraction.
- Trade fields: `units` = largest size held, `entryPrice` = final average entry, `exitPrice` = size-weighted exit, `pnlPct` = pnl / largest cost basis,
  `costs` = commission + borrow + slippage. A flip is two fills. Stops start on the bar AFTER the entry bar.
- Worker requests: optimize/walkForward take `options.grid`; monteCarlo takes `options.result`; `bars: null` reuses the previous request's bars (client.js does it).
  Run results also carry `result.meta` and `result.params`; walkForward also returns `trades, drawdown, benchmark, warnings`. Monte Carlo bands are thinned to <= ~500 points with `steps`.
- Indicators: `roc` in percent; `change(src, n=1)`, `returns(src, n=1)`; stoch on a flat range = 50; vwap uses typical price over n bars.
- Proxy: one function `netlify/functions/bars.mjs`; search returns `{ results:[{symbol,name,exchange,type}] }`; interval aliases 1h->60m, 1w->1wk, 1M->1mo.

## 11. UI components (`ui/`, each a default export, dark theme via CSS vars in backtest.css; number formatting from `ui/format.js`)
- `Shell` { header, left, tabs:[{id,label,icon}], activeTab, onTab, children }: top bar 48 px, left settings column ~320 px (scrolls), tab strip, main area. From app-shell-7 / app-sidebar-4.
- `TopBar` { symbol, name, sourceLabel, interval, onOpenSearch, onRun, running, progress (0..1|null), status (text) }: Ctrl/Cmd+K opens search, Ctrl/Cmd+Enter runs.
- `SettingsPanel` { state, onChange(patch), sources, popular, presets, onOpenCode }: state = `{ source, symbol, interval, from, to, adjusted, strategyId, params, code, config }`
  (config = engine config, section 3). Market, Strategy (preset select + one RangeSlider/number per param from the schema, or "Custom code"), Costs, Sizing, Exits, Fill, Risk-free.
- `KpiTiles` { metrics, benchmark, currency }: Net return (digit-roll), CAGR, Sharpe, Sortino, Max DD, Calmar, Win rate, Profit factor, Trades, Exposure, SQN, PSR; delta vs buy & hold.
- `EmptyState` { starters:[{ title, body, meta, onPick }] }. `CommandMenu` { open, onClose, commands:[{id,label,group,shortcut,run}], searchSymbols(q) -> Promise<results>, onPickSymbol }.
- `PriceChart` { bars, startIndex, endIndex, trades, overlays:[{ name, values, color }], height }: candles + volume, wheel zoom, drag pan, crosshair OHLC tooltip,
  trade entry/exit markers, only visible bars rendered, aggregated to ~1 candle per 2-3 px when zoomed out.
- `EquityChart` { times, equity, benchmark, drawdown, logScale, height }: strategy vs buy & hold, underwater drawdown pane, hover readout.
- `MonthlyGrid` { monthly }. `Heatmap` { xLabel, yLabel, xs, ys, values:number[][], format, selected:{x,y}|null, onPick(x,y) }.
- `FanChart` { bands:{p5,p25,p50,p75,p95}, steps, height } and `Histogram` { values, bins, format, markers:[{value,label}] } for Monte Carlo.
- `TradesTable` { trades, bars, currency, onSelectTrade }: windowed rows, sortable, filters (side, exit reason, win/loss), CSV export.
- `CodeEditor` { value, onChange, onRun, errors:[{line,message}], height } (CodeMirror 6, JS mode, dark theme, Ctrl/Cmd+Enter runs) and `CodeDocs` {} (the strategy API: params, strategy(), ind.*, util.*).
- `OptimizePanel`, `WalkForwardPanel`, `MonteCarloPanel`: built at integration time from the pieces above.
- (Python cross-check, 2026-12-07) Per-bar returns include bar 0 against initialCapital (n = bars). CAGR days = (t_end - t_start + one bar) / day.
  The leverage cap (leverage x equity / price) applies to EVERY sizing mode. The forced end close pays slippage and commission and its bar counts as exposed.
  SQN uses the sample std (n-1). Stops use the average slipped fill price.
- (Adversarial review, 2026-12-07) The strategy gets COPIES of the bars; the engine fills on a private copy. Monte Carlo resamples each trade's return ON EQUITY
  (pnl / equity at entry), not pnlPct. The benchmark never enters on a bar the strategy cannot trade (start at bar 1 when the range starts at 0).
  volTarget stays flat while realized vol is unknown (< 20 returns) or zero. The look-ahead check is a heuristic: many cuts, a fresh strategy instance per run.

# v2 (2026-12-07): portfolios, entry orders, perps funding, futures rolls, survivorship, BB engine
Owner's goal: the father-in-law (a professional tester) opens khabefox.com/backtest-beast, types a 4-digit PIN, and EVERYTHING runs on
his PC "BB" (Ryzen 9 3900X 24 threads, 128 GB, 9 TB free on E:). Without the PIN the site runs in the visitor's browser (demo mode).

## 12. Multi-asset: portfolios, rotation, pairs
- `Universe` = `{ name, members:[{ source, symbol, interval }], align: 'union'|'intersection', pointInTime?: 'sp500' }`.
- `loadPanel(universe, onProgress) -> Panel` (data/panel.js):
  `{ symbols:string[], t:Float64Array (aligned timeline), o,h,l,c,v: Float64Array[] (one per symbol, NaN where no bar),
     alive: Uint8Array[] (1 = the symbol has a real bar at t[i]), member: Uint8Array[]|null (1 = in the index at t[i], point-in-time),
     meta:[{ symbol, name, source, assetClass, currency, firstTime, lastTime, delisted?:boolean, missing?:boolean }], warnings:string[] }`.
  Union timeline, NaN for missing bars, never forward-filled in o/h/l/c (the engine marks positions on the last real close).
- Portfolio strategy format: same file shape as section 2 plus `export const kind = 'portfolio'`, optional
  `export const rebalance = 'bar'|'weekly'|'monthly'|<number of bars>` (default 'bar') and `export const band = 0` (skip trades smaller than this weight change).
  `strategy({ panel, ind, params, util })` returns WEIGHTS: an array (one per symbol) of Float64Array (signed fraction of equity per bar,
  NaN = keep). Weights decided at bar i close execute at bar i+1 open (or close), per symbol, only where `alive` (otherwise the order waits).
  Gross |w| is scaled down to `leverage` if it exceeds it. Non-members (member = 0) get weight 0 automatically and a warning if the strategy set one.
- `runPortfolio(panel, weights, config) -> PortfolioResult` (engine/portfolio.js). Same config as section 3 (costs, slippage, borrow, leverage,
  fillAt, range, fractional, riskFree), stops not supported in portfolios. Delisting: a held symbol whose bars end (or that stops being alive for good)
  is closed at its last real close times (1 + config.delistReturn, default 0) with a warning. Result = section 3 Result fields plus
  `weights` (sampled for charts), `contrib:[{symbol, pnl, pnlPct, trades, avgWeight}]`, `turnover`, `grossExposure`, `netExposure` per bar,
  `benchmark` = equal-weight buy & hold of the alive members, rebalanced monthly (or one chosen symbol via config.benchmarkSymbol).
  Results that come from BB are bounded (section 16): weights hold the 30 most-weighted symbols plus `others`, trades the most
  recent 20,000 plus `tradesTotal` / `tradeReturns` / `tradesCut`, and `correlation` is precomputed.
- Pairs helpers: `ind.ols(x, y, n) -> { beta, alpha, resid }` (rolling OLS of y on x), `ind.spread(x, y, beta)`; util `rank(values[], i)`,
  `topK(scores[], k, i)` (indexes of the k best at bar i, NaN ignored).
- Presets (portfolio): momentum rotation (top-K by 12-1 month return, monthly), dual momentum (SPY / VEU / BIL style), inverse-volatility
  risk parity, 60/40 rebalanced, pairs z-score mean reversion (rolling OLS hedge), S&P 500 point-in-time momentum top 20 (BB only: needs ~1,000 symbols).

## 13. Entry orders (single-asset)
`strategy` may return `{ target, limit?, stop?, tif? }` instead of a bare array. `limit`/`stop` are Float64Array prices (NaN = market).
When target[i] would change the position and limit[i] (or stop[i]) is set, the engine places that order for bars i+1 .. i+tif (default 1, cancel after):
buy limit fills at min(open, limit) if low <= limit; sell limit at max(open, limit) if high >= limit; buy stop at max(open, stop) if high >= stop;
sell stop at min(open, stop) if low <= stop. Limit fills get NO slippage; stop fills get slippage. Unfilled -> cancelled, position unchanged,
the target is retried only when it changes again. If both a limit and a stop are given, the first one touched fills (stop first inside one bar).
Trades record `entryOrder: 'market'|'limit'|'stop'`.

## 14. Perpetual futures funding and futures rolls
- Source `binance-perp` (data/binance-perp.js): USD-M perp klines + funding from https://data.binance.vision/data/futures/um/{monthly|daily}/{klines|fundingRate}/<SYM>/...zip
  (ACAO *, no key; BTC/ETH from 2020-01, SOL from 2020-09). Zips are read with a tiny reader (central directory + DecompressionStream('deflate-raw')),
  checked against the .CHECKSUM file. Fallback for funding: Deribit public/get_funding_rate_history (BTC from 2019-05). Bars gain
  `funding: { t: Float64Array, rate: Float64Array }` (event times, rate per event). Engine: at each funding time while a position is open,
  cash -= signedNotional x rate (longs pay positive rates). Reported as `metrics.fundingPaid` and in trade costs.
- Futures (data/futures.js): Yahoo continuous `XX=F` is an UNADJUSTED front-month stitch. Roll-adjusted series are built from individual contract
  months (`ESZ26.CME`, `CLF27.NYM`, `GCG27.CMX` ...; Yahoo serves only LIVE months, expired ones 404). `adjust: 'none'|'difference'|'ratio'`,
  roll rule per root (table in data/futures.js: ES/NQ quarterly ~8 days before expiry, CL monthly ~3 business days before LTD, GC/SI on active months, ...).
  History: (1) the last ~1 year of rolls from live Yahoo months, (2) BB archives every live contract month daily from now on (data/futures-archive
  job), (3) optional one-time Databento import (owner decision). Older history stays UNADJUSTED and is labelled so in the UI.
  Bars gain `rolls: [{ time, from, to, gap }]` and `adjusted: 'none'|'difference'|'ratio'`. Contract multipliers in the same table (P&L uses them when
  config.sizing.mode = 'contracts', value = number of contracts, fractional false).

## 15. Survivorship (stocks)
- Point-in-time S&P 500 membership from fja05680/sp500 (MIT, 1996 - 2026-08, raw.githubusercontent.com, ACAO *), compacted to
  `{ symbols:[...], spans:{ SYM:[[startMs,endMs],...] } }` by data/sp500.js (cached; refreshed by BB weekly).
- Prices for members: Yahoo for live tickers. Delisted tickers have NO free verified source (Yahoo 404s TWTR/ATVI/SIVB/LEHMQ/XLNX/CERN).
  If a Tiingo key is configured ON BB (owner decision), BB fetches delisted EOD prices from Tiingo; otherwise those members are `missing`.
- Ticker-reuse guard: a member whose index span ends before the current listing's first trade date (Yahoo meta firstTradeDate) is treated as missing
  (prevents e.g. 2026's new BBBY standing in for the bankrupt 2023 BBBY).
- Every portfolio result on a point-in-time universe carries `coverage: { members, withPrices, missing:[symbols], biasNote }` and the UI shows a
  banner when anything is missing: results are biased upward by the missing delisted names.

## 16. BB engine (server) and transport
- Code: repo folder `bb-engine/` (plain JS for Deno 2.x). It imports the SAME engine/indicators/data/presets modules from src/backtest-beast.
  `bb-engine/main.js`: Deno.serve HTTP + WebSocket on 127.0.0.1:<port>; `GET /status` (online, version, threads, ramGB, freeRamGB, jobs running,
  cache size); `POST /auth {pin}` -> `{ token, expires }`; `WS /ws?token=` carries the section-7 protocol (`run, optimize, walkForward, monteCarlo,
  lookAhead`, plus `portfolio`, `loadBars`, `loadPanel`, `searchSymbols`, `cancel`) with progress streaming. Bars/panels are loaded ON BB (no CORS,
  all sources incl. Yahoo direct with UA "Mozilla/5.0", Binance vision zips, Deribit, Tiingo if a key file exists) and cached on disk
  (E:\backtest-beast\cache, one file per source|symbol|interval, incremental tail updates). Results stream back as JSON; big arrays as base64 Float64
  (wire 1), or as binary frames (wire 2, below).
- Wire 2 (2026-12-08; the browser opens `WS /ws?token=..&wire=2`): every RESULT is sent as binary WebSocket frames
  (`src/backtest-beast/remote/wire.js`, shared by bb.js and the server): a message = 'BBM1' + JSON header (typed arrays
  replaced by `{ $ta, off, len }`, an array referenced twice stored once, non-finite numbers as `{ $num }`) + raw
  8-byte-aligned typed-array bytes, cut into frames of at most 1 MiB ('BBF1' 32-byte header: seq, index, count, total,
  frameBytes, request id). bb.js reassembles them into one buffer and unpacks typed arrays as views. Requests with more than
  64 KiB of typed arrays go the same way. Hard guard 512 MB per message; JSON text replies (progress, errors, wire 1) are
  refused above 256 MB. Any failure to encode or send a reply becomes `{ id, type:'error', message, sendFailed:true }` for
  that request (bb-engine/sender.js), and a reply bb.js cannot read fails its request: a job never waits forever.
  (Root cause of 2026-12-08: the full point-in-time S&P 500 panel, 1,743 symbols x 14,831 bars, ~1.1 GB of columns, was
  sent as one base64 JSON string of ~1.4 G characters; V8 strings stop at ~512 M: "send failed: Invalid string length".)
- Bounded results (`engine/result-bounds.js`, applied by bb-engine/results.js to run / portfolio / optimize.oos /
  walkForward results): per-bar series once each; `weights` = the ~500 sampled closes with at most 30 series (largest mean
  |weight|, panel order, `symbolIndex`) + `others` (per-sample sum of the rest) + `othersCount`, `totalSymbols`; `contrib`
  one row per symbol; `trades` = the most recent 20,000 with `tradesTotal`, `tradeReturns` (every trade's return on equity,
  Monte Carlo uses it) and `tradesCut: { total, sent, from, key }`; `trades { key, offset, limit }` pages the full list
  (kept for the last 4 results of the connection). Portfolio results carry `correlation: { labels, values }` for the 30
  most-weighted symbols, computed on BB. Results under the limits are unchanged.
- Big panels stay on BB: while connected, a universe that is point-in-time or has more than 60 members (`panelStaysOnBB`,
  ui/portfolio-util.js) is loaded with `loadPanel { universe, summary: true }`. BB keeps the panel (server-wide cache of
  the last 2, 6 h) and answers a summary (bb-engine/panels.js): `{ remote: { key, bytes }, symbols, t, meta, warnings,
  coverage, align, interval, counts: { t, alive, members|null, priced } }` (counts at <= 500 sampled dates). Compute
  requests then carry `panelRef: { key, universe }` instead of `panel`; BB reloads the panel from `universe` if it was
  evicted or BB restarted. Each pool worker receives a given panel once (pool.js `sentPanel`). Universes of 60 members or
  fewer load the full panel into the browser as before.
- Compute: a pool of Deno Workers (threads - 2) created with `deno: { permissions: 'none' }` (no file, net, env, run access) runs strategy code;
  optimize / walk-forward / Monte Carlo / portfolio sweeps are split across the pool. Per-job wall limit (default 30 min, configurable), cancellable.
- Auth: PIN stored as PBKDF2-SHA256 (200k iterations, random salt) in E:\backtest-beast\config\pin.json; constant-time compare.
  Rate limit: 5 wrong PINs per IP per 15 min, then that IP waits 15 min; 20 wrong PINs in total per hour locks auth for 1 hour.
  Tokens: 32 random bytes, 12 h, kept in memory (restart = log in again). Every WS message needs a valid token.
- Exposure: BB opens NO inbound port. `cloudflared tunnel --url http://127.0.0.1:<port>` (Cloudflare quick tunnel, no account) runs as a child
  process; when it prints its https://*.trycloudflare.com URL, the server announces it: `POST https://khabefox.com/api/bb/announce`
  with header `x-bb-runner-key` (secret kept only on BB and in the Netlify env as a SHA-256 hash). If cloudflared dies, it is restarted and re-announced.
- Netlify function `netlify/functions/bb.mjs` (+ `/api/bb/*` lines in public/_redirects): `POST /api/bb/announce` (runner key, stores
  `{ url, threads, ramGB, version, at }` in Netlify Blobs store `bb-engine`, strong consistency), `GET /api/bb/where` -> that record + `online`
  (announced or heartbeat within 3 min). BB heartbeats every 60 s.
- Website transport (src/backtest-beast/remote/): `connectBB(pin)` -> fetch /api/bb/where, POST <url>/auth, open WS; `bbClient` exposes the same
  promise API as engine/client.js (`runInWorker(type, payload, onProgress)`, `cancel`) plus `loadBars`, `loadPanel(universe, onProgress, { summary })`,
  `trades(key, offset, limit)`, `searchSymbols`, `status()`.
  The app switches every call to bbClient while connected (token in sessionStorage). TopBar shows a BB chip: online/offline, threads, RAM, jobs.
- Install on BB (bb-engine/install.ps1, run once by the lead over ssh): Deno + cloudflared (official signed builds), a low-privilege local user
  `bbengine` that owns only E:\backtest-beast, a scheduled task at boot running the server as that user, BelowNormal priority NOT used
  (the owner wants the full machine for his jobs), firewall unchanged (no inbound rule).

## 17. Bulk store on BB: dead US stocks, S&P 500 history, Carver futures (2026-12-08)
- Free bulk datasets on BB (`E:\backtest-beast\bulk`) are converted by `bb-engine/bulk/convert.ps1` + `convert.sql` (DuckDB CLI
  v2.0.1, SHA-256 checked) into `E:\backtest-beast\cache\bulk`: one CSV per series plus JSON indexes. Format, inputs and merge
  rules: `bb-engine/bulk/README.md`. The data service hands it to the loaders as `deps.bulk = { readText(relPath) }`.
- Source `bulk` (`data/bulk.js`, daily only): every S&P 500 member since 1968 incl. dead ones (S&P set: total-return adjusted),
  every US stock 2011-2026 incl. delisted (UNADJUSTED; splits applied only where Yahoo, the S&P set or DoltHub's split table confirms them), Yahoo for live
  tickers after the bulk end (join checked, history rescaled to Yahoo). Aliases: `LEH` -> `LEHMQ-201203`, `ENE` -> `ENRNQ-200411` ...
  Bars gain `delisted`, `lastDate`, `otcTailFrom?`, `bulk: { set, via, parts:[{from,to,what}], splitsApplied }`. `adjusted` is true
  only when every bar is total-return adjusted; mixing is never silent (warnings name each part).
- Source `futures-carver` (`data/futures-carver.js`, daily only): Carver's back-adjusted continuous series per instrument
  (`adjust: 'difference'|'none'`), `rolls`, `contracts`, `contractSegments: { t, id }`, `multiplier` (Carver pointsize), spliced to
  Yahoo `XX=F` after the Carver end with `splice: { date, carverContract, carverPrice, yahooClose, gap, gapPct, offset }`.
  Symbols: Carver names (`SP500`, `US10`, `GOLD`) or Yahoo roots (`ES`, `ES=F`).
- Both sources exist only on BB (`SOURCES[x].bbOnly`; the browser UI lists them only while connected). `searchSymbols` on BB includes
  bulk tickers (dead ones flagged) and Carver instruments.
- Point-in-time S&P 500 panels with interval 1d on BB use the bulk membership intervals and bulk prices (members are the store's own
  tickers, e.g. `LEHMQ-201203`); `coverage.membershipSource` says so. In the browser they keep using fja05680 + Yahoo (section 15).

## 18. Minute stores on BB: US stocks 1-minute, HistData forex, Cboe VIX futures (2026-12-08)
- Converters (`bb-engine/bulk/convert-minute.ps1` + `minute-year.sql` / `minute-final.sql` / `minute-check.sql`,
  `convert-forex.ps1` + `forex.sql`, `convert-vx.ps1` + `vx.sql`; DuckDB CLI as in section 17) build `cache\minute`,
  `cache\forex-m1` and `cache\vx` from `bulk\minute`, `bulk\forex-m1`, `bulk\cboe-vx`. Format: `bb-engine/bulk/README.md`.
  Minute and forex stores share one layout: `y=<YYYY>\k=<key>\p0.csv.gz` (`m,o,h,l,c,v`, m = minutes since 1970 UTC =
  bar OPEN time) plus `index.json` (per symbol its year files with counts and first/last minute) and `manifest.json`.
  The data service hands them to the loaders as `deps.minute`, `deps.forexM1`, `deps.vx` (`readText`, .gz decompressed).
- Source `minute` (`data/minute.js`): US stocks and ETFs 1992-01 to 2026-01 incl. dead tickers (LEH, ENE, TWTR, SIVB,
  BBBY), intervals `1m, 5m, 15m, 30m, 1h` (aggregated on BB from the 1-minute bars, buckets aligned to 09:30 New York)
  and `1d` (the store's daily file: one row per New York date). `session: 'regular'` (default; bars opening 09:30-16:00
  New York: the 16:00 bar, which holds the closing auction, is folded into the session's last bar at every interval,
  so 390 bars a day at 1m and the last close is the 16:00 bar's close) or `'extended'` (04:00-20:00, every bar as is).
  NYSE early closes (2026-12-09, `data/nyse-calendar.js`, 81 dates 1992-2027: the day after Thanksgiving, Christmas Eve
  Mon-Thu, the day before Independence Day by the NYSE rules, 1997-12-26, 2003-12-26, 1999-12-31 at 13:00; 1992's two
  at 14:00; the unscheduled 1994-02-11 14:30, 1996-01-08 14:00, 1997-10-27 15:30): that day the regular session ends
  with the close bar (13:00), which holds the closing auction and is folded like the 16:00 bar (210 one-minute bars);
  the bars after it are after-hours. The daily files follow it (manifest `dailyEarlyCloses: 'NYSE 1992-2027'`, rebuilt
  by `rebuild-minute-daily.ps1 -EarlyCloses`; older daily files get a warning). Full-day holidays need no calendar
  (the store has no bars then). Checked against the store's own volume: every date is a short day at exactly its close.
  Daily close vs Yahoo after the rebuild (old after-hours close in brackets): AAPL 2023-11-24 189.90 vs 189.97 (189.99),
  2024-07-03 221.41 vs 221.55 (221.00), 2024-12-24 258.20 vs 258.20; SPY 455.35 / 551.42 / 600.96 vs 455.30 / 551.46 /
  601.30 (the 13:00 bar's close is its last trade, as at 16:00; its open was 189.97 on 2023-11-24). The store is UNADJUSTED: splits are applied only when Yahoo (live
  tickers), the bulk S&P 500 set (its closes or its split list `sp500-splits.json`, for dead members) or DoltHub's split
  table (`cache\bulk\splits-dolthub.json`, every US ticker 2014 on, dead ones too) confirms a split-like overnight
  jump; never dividends (`adjusted: false`, `splitsApplied`). Daily and regular-session closes are the 16:00 bar's last
  trade (2026-12-09; manifest `dailyRegular: '09:30-16:00'`): the bar holds the closing auction, but a 1-minute OHLC bar
  cannot single out the auction print, so the close is within cents of the official close, not always equal to it
  (LEH 2008-09-12: 3.71 vs official 3.65; AAPL 2024-01-02: 185.60 vs 185.64). Bars gain `session, delisted, lastDate,
  splitsApplied, window`.
- Source `forex-m1` (`data/forex-m1.js`): 66 HistData instruments (FX, XAU/XAG, WTI/Brent and index CFDs), 2000-2026.
  Times are UTC. HistData documents "EST without daylight saving" and the converter stores that clock + 5 h, but the
  clock is one hour ahead during summer time (measured 2026-12-09 on six instruments 2000-2026: the 08:30 New York
  releases sit at 13:30 instead of 12:30 UTC, the FX week starts Sunday 22:00 instead of 21:00 UTC): US summer time
  through 2018, EU summer time (last Sunday of March to last Sunday of October) since 2019. The loader takes that hour
  off (`histDataToUtc`), so 1-minute bars are true UTC and the FX week runs Sunday 17:00 to Friday 17:00 New York.
  Intervals `1m, 5m, 15m, 30m, 1h, 4h, 1d, 1w`, aligned to 17:00 New York, DST-aware (the industry FX day: 17:00 to
  17:00, Sunday evening belongs to Monday, no weekend bars; a 1d bar's time is its open, the evening before; 1w =
  Sunday 17:00 to Friday 17:00). EURUSD 2024: 261 daily bars (was 291 with 30 one-hour Friday-evening stubs).
  `assetClass: 'fx'` for every instrument (they trade on the 24-hour FX clock), `kind` says fx / metal / index CFD /
  commodity CFD. Volume is 0.
- Range loading (both minute sources, `SOURCES[x].rangeLoad`): the loader reads only the year files that overlap
  `[from, to]`, plus older ones for `warmupBars` bars before `from` (the app sends From/To of the Market section and
  2,000 warm-up bars; From/To are part of the data key). At most 1,000,000 bars: more are cut from the OLD side with a
  warning naming the loaded window and telling the user to set From/To. Empty From = the newest 1,000,000 bars.
- Source `cboe-vx` (`data/cboe-vx.js`, daily): `VX` (= `VX1`) continuous front month, `VX2` second month, `VXF24` a
  standard monthly, `VX-2024-01-10` any contract incl. weeklies. Close = Cboe settlement. Front = nearest standard
  monthly expiring after the date, rolled at the close of the day before its final settlement date (`rollDays` N: N
  trading days before). `adjust: 'ratio'` (default) | `'difference'` | `'none'`; bars gain `rolls [{ time, from, to,
  gap, gapPct, measuredOn }]`, `contractSegments`, `contracts`, `multiplier: 1000`; a single contract has `contract`.
  Standard monthlies missing from the downloads are listed in the store manifest and named in warnings when the window
  covers them (none since 2026-12-09: the holiday-shifted Tuesday files 2014-03-18, 2019-03-19, 2022-03-15, 2024-06-18,
  2025-03-18, 2026-05-19, 2027-05-18 were downloaded).
- All three are BB only (`bbOnly`, hidden in the browser demo); `searchSymbols` on BB lists their symbols.
