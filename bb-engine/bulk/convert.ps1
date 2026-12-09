# Build the Backtest Beast bulk store (cache\bulk) from the free datasets in <Root>\bulk.
# Run on BB from an elevated or admin PowerShell (it only reads <Root>\bulk and writes <Root>\cache\bulk*):
#   powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert.ps1
# Needs <Root>\bin\duckdb.exe (DuckDB CLI 2.x, official GitHub release, SHA-256 checked when installed).
# Writes into cache\bulk.tmp, checks it, then swaps it in place of cache\bulk (the old store is removed), so the
# engine never reads a half-written store. Format and merge rules: bb-engine/bulk/README.md.
param(
  [string]$Root = 'E:\backtest-beast',
  [string]$TempDir = 'E:\bbtmp\duckdb-tmp'
)
$ErrorActionPreference = 'Stop'
$duck = Join-Path $Root 'bin\duckdb.exe'
$sql = Join-Path $PSScriptRoot 'convert.sql'
$cache = Join-Path $Root 'cache'
$tmp = Join-Path $cache 'bulk.tmp'
$dest = Join-Path $cache 'bulk'
$old = Join-Path $cache 'bulk.old'

foreach ($f in @('bulk\sp500-prices.parquet', 'bulk\sp500-membership-intervals.parquet', 'bulk\sp500-members.parquet', 'bulk\us-stocks-2011-2026.csv', 'bulk\carver\data\futures\adjusted_prices_csv\SP500.csv')) {
  if (-not (Test-Path (Join-Path $Root $f))) { throw "missing input $f" }
}
if (-not (Test-Path $duck)) { throw "missing $duck" }

$free = (Get-PSDrive ($Root.Substring(0, 1))).Free
if ($free -lt 20GB) { throw "less than 20 GB free on the drive of $Root" }

if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force $tmp, $TempDir | Out-Null

$started = Get-Date
Push-Location $Root
try {
  $sqlPath = $sql -replace '\\', '/'
  $tempPath = $TempDir -replace '\\', '/'
  & $duck -bail -cmd "SET temp_directory = '$tempPath';" -c ".read '$sqlPath'"
  if ($LASTEXITCODE -ne 0) { throw "duckdb failed ($LASTEXITCODE)" }
} finally { Pop-Location }

# ---- checks ----
$manifest = Get-Content (Join-Path $tmp 'manifest.json') -Raw | ConvertFrom-Json
$eq = Get-Content (Join-Path $tmp 'equities.json') -Raw | ConvertFrom-Json
$fut = Get-Content (Join-Path $tmp 'futures.json') -Raw | ConvertFrom-Json
$eqDirs = Get-ChildItem (Join-Path $tmp 'eq') -Directory
$futDirs = Get-ChildItem (Join-Path $tmp 'fut') -Directory
$multi = @($eqDirs + $futDirs | Where-Object { (Get-ChildItem $_.FullName -File).Count -ne 1 })
if ($multi.Count) { throw "partitions with more than one file: $($multi[0..4].Name -join ', ')" }
if ($eqDirs.Count -ne $eq.Count) { throw "equities.json lists $($eq.Count) series but eq\ has $($eqDirs.Count) folders" }
if ($futDirs.Count -ne $fut.Count) { throw "futures.json lists $($fut.Count) instruments but fut\ has $($futDirs.Count) folders" }
$dupes = @($eq | Group-Object { "$($_.set)|$($_.s)" } | Where-Object Count -gt 1)
if ($dupes.Count) { throw "duplicate series names: $($dupes[0..4].Name -join ', ')" }
foreach ($k in @('sp_AAPL', 'sp_LEHMQ-201203', 'sp_ENRNQ-200411', 'fut_SP500')) {
  $d = if ($k.StartsWith('fut_')) { 'fut' } else { 'eq' }
  if (-not (Test-Path (Join-Path $tmp "$d\k=$k\p0.csv"))) { throw "missing $k" }
}

# manifest: add build time, inputs and timings
$inputs = foreach ($f in @('sp500-prices.parquet', 'sp500-members.parquet', 'sp500-membership-intervals.parquet', 'us-stocks-2011-2026.csv')) {
  $item = Get-Item (Join-Path $Root "bulk\$f")
  [ordered]@{ file = $f; bytes = $item.Length; modified = $item.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ssZ') }
}
$manifest | Add-Member builtAt ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
$manifest | Add-Member seconds ([math]::Round(((Get-Date) - $started).TotalSeconds))
$manifest | Add-Member inputs $inputs
$manifest | Add-Member sources ([ordered]@{
  sp500 = 'Johnbrick123/sp500-data snapshot-2026-12 (prices, members, membership_intervals): every S&P 500 member since 1968 incl. dead tickers (SYMBOL-YYYYMM); close split-adjusted, adj_close total return; pre-1996 and CRSP rows close only'
  us = 'siddharthmb/stocks-ohlcv (DoltHub post-no-preference stocks, 2011-2026): all US stocks incl. delisted, UNADJUSTED'
  futures = 'Rob Carver pysystemtrade data/futures: adjusted_prices_csv (back-adjusted), multiple_prices_csv (price + contract), instrumentconfig.csv'
})
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $tmp 'manifest.json')

# ---- swap in ----
# DoltHub's split table is fetched separately (fetch-splits-dolthub.ps1): keep it across rebuilds
$dolt = Join-Path $dest 'splits-dolthub.json'
if (Test-Path $dolt) { Copy-Item $dolt (Join-Path $tmp 'splits-dolthub.json') }
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
if (Test-Path $dest) { Rename-Item $dest 'bulk.old' }
Rename-Item $tmp 'bulk'
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
# children inherit the cache folder's ACL (the engine account reads it)
& icacls $dest /reset /T /Q | Out-Null

$bytes = (Get-ChildItem $dest -Recurse -File | Measure-Object Length -Sum).Sum
Write-Output ("bulk store ready: {0} equity series, {1} futures, {2:N0} MB, {3} s" -f $eq.Count, $fut.Count, ($bytes / 1MB), $manifest.seconds)
$manifest | ConvertTo-Json -Depth 5
