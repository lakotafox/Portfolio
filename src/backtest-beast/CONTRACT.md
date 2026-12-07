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
