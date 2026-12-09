# Backtest Beast engine (BB)

The server that runs Backtest Beast jobs on BB, the owner's father-in-law's PC (Ryzen 9 3900X, 24 threads, 128 GB).
A visitor to `khabefox.com/backtest-beast` types the 4-digit PIN and every data load and every backtest runs here
instead of in the browser. Spec: `src/backtest-beast/CONTRACT.md` section 16.

```
browser --HTTPS--> https://<random>.trycloudflare.com --cloudflared (outbound only)--> 127.0.0.1:8787 (this server)
browser --GET /api/bb/where--> Netlify function bb.mjs <--POST /api/bb/announce every 60 s-- this server
```

BB opens no inbound port. The firewall is not touched.

## Files

| file | what |
|---|---|
| `main.js` | `Deno.serve` on 127.0.0.1: `GET /status`, `POST /auth {pin}`, `WS /ws?token=` |
| `auth.js` | PIN as PBKDF2-SHA256 (200k iterations, random salt), constant-time compare, rate limits, 12 h in-memory tokens |
| `pool.js` | pool of Deno Workers (`deno: { permissions: 'none' }`), size = hardware threads - 2, job splitting, wall limit, cancel |
| `split.js` | pure planning and merging for split jobs (optimize, walk-forward, Monte Carlo, portfolio sweeps) |
| `worker-tasks.js`, `pool-worker.js` | what runs inside each worker: the website's own handler plus the chunk tasks |
| `data-service.js`, `disk-idb.js` | the website's data loaders with a disk cache; Yahoo direct with incremental tails |
| `codec.js` | JSON text wire format (typed arrays as `{ $f64: base64 }`, same as `src/backtest-beast/remote/bb.js`) and the cache file format |
| `sender.js` | replies on one session: results as binary frames (`src/backtest-beast/remote/wire.js`), size guard, a failed send becomes an error for that request |
| `results.js` | results leave BB bounded (`src/backtest-beast/engine/result-bounds.js`), portfolio correlation computed here, cut trade lists kept for paging |
| `panels.js` | big panels stay on BB: server-wide panel cache, panel summaries for the browser |
| `big-result-check.js` | on BB, no server or PIN: loads the full point-in-time S&P 500 panel, runs a portfolio preset like the server and prints reply sizes |
| `tunnel.js` | runs `cloudflared tunnel --url`, reads the trycloudflare URL, announces it, heartbeats, restarts |
| `config.js` | paths and settings |
| `set-pin.js` | `deno run --allow-read --allow-write set-pin.js 1234 [--root=DIR]` writes `config/pin.json` |
| `install.ps1` | one-time Windows install (below) |
| `bulk/convert.ps1`, `bulk/convert.sql` | builds the bulk store `cache\bulk` (dead US stocks, S&P 500 since 1968, Carver futures) with DuckDB: see `bulk/README.md` |
| `bulk/convert-minute.ps1`, `convert-forex.ps1`, `convert-vx.ps1` (+ `.sql`) | build `cache\minute` (US stocks 1-minute 1992-2026), `cache\forex-m1` (HistData), `cache\vx` (Cboe VIX futures): see `bulk/README.md` |
| `bulk/verify.js`, `bulk/verify-minute.js` | spot checks of the stores through the real loaders, no server or PIN |
| `smoke.js` | end-to-end check against a running server with the website's client |
| `*.test.js` | `bun test bb-engine` (pure logic: auth limits, token expiry, splitting, cloudflared parsing, bb.mjs, codecs) |

The engine imports the SAME modules as the website (`src/backtest-beast/engine`, `indicators`, `data`, `presets`) and
`netlify/functions/bars.mjs` (Yahoo search), so on BB the code is copied with that layout under `E:\backtest-beast\app`.

## Folders on BB (`E:\backtest-beast`, `--root` elsewhere, default `.` off Windows)

- `app\` the code (read-only for the service account)
- `bin\` `deno.exe`, `cloudflared.exe`, `duckdb.exe` (bulk store converter only)
- `bulk\` the raw bulk datasets (inputs of `bulk/convert.ps1`)
- `config\` `pin.json`, `runner.key`, optional `tiingo.key` and `bb.json` (readable only by bbengine, Administrators, SYSTEM)
- `cache\` market data, one file per `source|symbol|interval` (`cache\idb\...` for the shared loaders, `cache\yahoo\...`), and the
  read-only stores `cache\bulk`, `cache\minute`, `cache\forex-m1`, `cache\vx` (built by `bulk\*.ps1`)
- `logs\bb.log` server output (the boot task appends to it)
- `deno-dir\` Deno's module cache

Optional `config\bb.json`: `{ "port": 8787, "jobWallMinutes": 30, "poolSize": null, "tunnel": true, "allowedOrigins": [] }`.

## Protocol

HTTP:
- `GET /status` -> `{ online, version, threads, poolSize, ramGB, freeRamGB, jobs, busyWorkers, queued, cacheSize, tiingo, bulk, tunnel, panels, panelBytes, at }`
- `POST /auth { pin }` -> `200 { token, expires }` | `401 { error, attemptsLeft }` | `429 { error, retryAfterMs, locked }` (+ `Retry-After`) | `400` not digits | `503` no PIN set
- CORS and the WS `Origin` check allow khabefox.com, lakotafox.com (with www) and the Vite dev ports; add more in `bb.json`.

WebSocket `/ws?token=...[&wire=2]`, the format of `src/backtest-beast/remote/bb.js`:
- requests `{ id, type, token, ...payload }`: `run, optimize, walkForward, monteCarlo, lookAhead, portfolio` (payload as
  in CONTRACT section 7; `bars: null` reuses the bars of the previous request on this connection, same for `panel`;
  `panelRef: { key, universe }` names a panel kept on BB), `loadBars { query }`, `loadPanel { universe, summary? }`,
  `trades { key, offset, limit }`, `searchSymbols { q }`, `status`, `cancel { id: <job id> }`
- replies `{ id, type: 'progress', done, total }` (data loads add `fraction, text`), `{ id, type: 'result', result }`,
  `{ id, type: 'error', message, line?, cancelled?, timeout?, sendFailed? }`
- an invalid or expired token: `{ type: 'auth-error' }` then close code 4001. Every message is checked.
- text frames: JSON, typed arrays as `{ $f64: base64 }`, `{ $u8 }`, `{ $i32 }`, `{ $f32 }`, `{ $u32 }`; NaN/Infinity
  outside typed arrays become `null` (plain JSON). A text reply is refused above 256 MB (estimated before encoding).
- `wire=2` (the current site): every RESULT goes as binary frames (`remote/wire.js`: `BBF1` 32-byte header + up to
  1 MiB of a `BBM1` message = JSON header + raw 8-byte-aligned typed-array bytes); requests over 64 KiB of typed
  arrays come the same way. Hard limit 512 MB per message. Nothing ever becomes one giant string (the 2026-12-08
  failure: a 1,743-symbol panel as base64 JSON is ~1.4 G characters, V8 stops at ~512 M: "Invalid string length").
- results are bounded before they leave (CONTRACT section 16): weights of the 30 most-weighted symbols + `others`,
  the most recent 20,000 trades + `tradesTotal`, `tradeReturns`, `tradesCut.key` for `trades` pages.

## Security

- PIN: PBKDF2-SHA256, 200,000 iterations, 16-byte random salt; the PIN is never stored. Constant-time compare.
- Limits: 5 wrong PINs from one IP in 15 min -> that IP waits 15 min. 20 wrong PINs in total in 1 hour -> sign-in is
  locked for everyone for 1 hour (also for the right PIN). Checks in flight count against the limits, so a parallel
  burst cannot get more guesses. The client IP is Cloudflare's `cf-connecting-ip`.
- Tokens: 32 random bytes, 12 h, in memory only (a restart logs everyone out).
- Strategy code runs only in workers created with `deno: { permissions: 'none' }`: no file, network, env, run, ffi or
  sys access (checked live: each attempt fails with Deno's permission error), plus the browser sandbox
  (`installSandbox`: fetch / WebSocket / nested workers / `import()` blocked). A stray rejected promise cannot crash a worker.
- The server process itself runs as the unprivileged local user `bbengine` with
  `--allow-read=E:\backtest-beast --allow-write=E:\backtest-beast\cache,E:\backtest-beast\logs --allow-run=<cloudflared>`
  `--allow-sys=systemMemoryInfo --allow-net`.
- Runner key: random, in `config\runner.key` on BB only. Netlify holds only its SHA-256 (`BB_RUNNER_KEY_SHA256`) and
  compares with `timingSafeEqual`. A leaked key can only point the site at another `*.trycloudflare.com` URL; the PIN
  still guards BB. Rotate: `install.ps1 -NewRunnerKey`, paste the new hash into Netlify.

## Compute

- Pool: `threads - 2` workers (22 on BB), spawned on first use and kept warm.
- `run`, `lookAhead`, small optimizations (< 8 combinations) and Monte Carlo under 4,000 runs go to ONE worker unchanged,
  so the numbers are exactly the browser's.
- `optimize`: the combinations are cut into ~3 chunks per worker; each chunk runs the engine's `evaluateGrid`; the merge
  keeps the engine's order and tie rule, then the best params run on the out-of-sample part. Same result as one thread
  (tested).
- `walkForward`: every window's training is split across the pool (windows x combination chunks), then the test
  segments run in order with the carried capital and are stitched exactly like `engine/walkforward.js` (tested equal).
- `monteCarlo` (>= 4,000 runs): runs split across workers, each chunk with seed `seed + 7919 x chunk`; percentiles are
  computed over all runs. Reproducible, same distribution, not bit-identical to a one-thread run with the same seed.
  Limit 200,000 runs.
- `portfolio` with `options.grid`: every combination is a `portfolio` run on some worker; the reply is
  `{ rows:[{params, metrics, score}], best, trials }`.
- Wall limit per job: 30 min (`jobWallMinutes`). Cancel terminates the job's workers and spawns fresh ones.

## Data

The website's loaders run in the server's main thread with two adapters and no change to their code:
- `globalThis.indexedDB` is a disk-backed stand-in, so `data/cache.js` and everything built on it (Binance and Coinbase
  incremental tails, Binance perp zips, futures, S&P 500 membership) persists under `cache\idb`.
- `fetch('/api/bars?...')` and `fetch('/api/search?...')` are answered locally: Yahoo is called directly with
  `User-Agent: Mozilla/5.0` and explicit `period1/period2` (never `range=max`). Yahoo bars are cached under `cache\yahoo`
  and refreshed incrementally: only the last bars are fetched, and the whole history is reloaded when the overlap shows a
  new split or dividend. Intraday bars older than Yahoo's window are kept, so BB builds up intraday history over time.
- Tiingo: if `config\tiingo.key` exists it is passed to the loaders as `deps.tiingoKey` (and `globalThis.BB_TIINGO_KEY`).
- Bulk store: if `cache\bulk\manifest.json` exists (built by `bulk/convert.ps1`), the folder is passed to the loaders as
  `deps.bulk` (sources `bulk` and `futures-carver`, S&P 500 point-in-time panels, bulk tickers in search). It is opened at
  start: restart the engine after a rebuild. `/status` reports `bulk: true|false`.
- Minute stores (CONTRACT section 18): `cache\minute`, `cache\forex-m1`, `cache\vx`, when built, become `deps.minute`,
  `deps.forexM1`, `deps.vx` (sources `minute`, `forex-m1`, `cboe-vx`; `*.gz` files are decompressed by the data service).
  `/status` reports `minute`, `forexM1`, `vx`. The cache size in `/status` takes the stores' sizes from their manifests
  (the minute store has ~400,000 files and is never walked every minute).

## Install on BB (once, by the lead over ssh)

1. Copy the repo (at least `bb-engine`, `src\backtest-beast`, `netlify\functions\bars.mjs`) to BB.
2. Elevated PowerShell: `powershell -ExecutionPolicy Bypass -File .\bb-engine\install.ps1 -Pin 1234`
   (options: `-Root`, `-Port`, `-DenoVersion`, `-DenoSha256`, `-CloudflaredVersion`, `-CloudflaredSha256`, `-NewRunnerKey`, `-NoStart`).
3. Paste the printed `BB_RUNNER_KEY_SHA256` into Netlify's environment variables and redeploy.
4. Check `https://khabefox.com/api/bb/where` shows `online: true` within a minute.

Update the code later: copy the new files and re-run `install.ps1` (it keeps the runner key), or copy into
`E:\backtest-beast\app` and restart the task: `Stop-ScheduledTask 'Backtest Beast engine'; Start-ScheduledTask 'Backtest Beast engine'`.

## Run locally (any OS)

```
cd bb-engine
deno task set-pin 1234                       # writes ./config/pin.json
deno task dev                                # 127.0.0.1:8787, no tunnel
deno task smoke --url=http://127.0.0.1:8787 --pin=1234 [--source=yahoo --symbol=SPY --interval=1d]
bun test bb-engine                           # from the repo root
```
