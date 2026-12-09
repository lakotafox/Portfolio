# Build the Backtest Beast minute store (cache\minute) from bulk\minute\ohlcv_YYYY-MM.parquet (US stocks, 1-minute,
# 1992-2026, ~7.4 billion rows). Run on BB as an admin, DETACHED (it takes about an hour), for example:
#   powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert-minute.ps1
# Progress: <Work>\convert.log (one line per year with rows and seconds). Restartable: finished years are skipped
# (marker files in <Work>); -Restart starts over. Writes cache\minute.tmp, checks it, swaps it in as cache\minute and
# resets the ACLs so the engine account reads it. Format and rules: bb-engine/bulk/README.md ("Minute store").
param(
  [string]$Root = 'E:\backtest-beast',
  [string]$Work = 'E:\bbtmp\minute-build',
  [string]$MemoryLimit = '96GB',
  [int]$Threads = 0,
  [int[]]$Years = @(),
  [switch]$Restart,
  [switch]$NoSwap
)
$ErrorActionPreference = 'Stop'
$duck = Join-Path $Root 'bin\duckdb.exe'
$yearSql = Join-Path $PSScriptRoot 'minute-year.sql'
$finalSql = Join-Path $PSScriptRoot 'minute-final.sql'
$earlySql = Join-Path $PSScriptRoot 'nyse-early-closes.sql'
$src = Join-Path $Root 'bulk\minute'
$cache = Join-Path $Root 'cache'
$tmp = Join-Path $cache 'minute.tmp'
$dest = Join-Path $cache 'minute'
$old = Join-Path $cache 'minute.old'
$log = Join-Path $Work 'convert.log'
$db = Join-Path $Work 'build.duckdb'
$duckTmp = Join-Path $Work 'duckdb-tmp'

if (-not (Test-Path $duck)) { throw "missing $duck" }
foreach ($f in @($yearSql, $finalSql, $earlySql, (Join-Path $PSScriptRoot 'minute-check.sql'))) { if (-not (Test-Path $f)) { throw "missing $f" } }
$inputs = @(Get-ChildItem $src -Filter 'ohlcv_*.parquet' | Sort-Object Name)
if ($inputs.Count -eq 0) { throw "no ohlcv_*.parquet in $src" }
$free = (Get-PSDrive ($Root.Substring(0, 1))).Free
if ($free -lt 300GB) { throw "less than 300 GB free on the drive of $Root (the store is ~60 GB, DuckDB may spill more)" }

if ($Restart) { foreach ($p in @($Work, $tmp)) { if (Test-Path $p) { Remove-Item -Recurse -Force $p } } }
New-Item -ItemType Directory -Force $Work, $tmp, $duckTmp | Out-Null
# Append to the log; retries while another process (someone reading the log) holds it, never fails the build.
function Add-Log([string[]]$lines) {
  for ($i = 0; $i -lt 40; $i++) { try { [IO.File]::AppendAllLines($log, [string[]]$lines); return } catch { Start-Sleep -Milliseconds 250 } }
}
function Log([string]$m) { $line = '{0:yyyy-MM-ddTHH:mm:ss} {1}' -f (Get-Date), $m; Add-Log @($line); Write-Output $line }
function Duck([string]$sqlFile) {
  $set = "SET temp_directory = '$($duckTmp -replace '\\', '/')'; SET memory_limit = '$MemoryLimit';" + $(if ($Threads -gt 0) { " SET threads = $Threads;" } else { '' })
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue' # DuckDB writes errors to stderr
  $out = & $duck $db -bail -cmd $set -c ".read '$($sqlFile -replace '\\', '/')'" 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap
  Add-Log @($out | ForEach-Object { "    $_" })
  if ($code -ne 0) { throw "duckdb failed ($code) on $sqlFile" }
}

$allYears = @($inputs | ForEach-Object { [int]$_.Name.Substring(6, 4) } | Sort-Object -Unique)
if ($Years.Count) { $allYears = @($allYears | Where-Object { $Years -contains $_ }) }
$started = Get-Date
Log ("start: {0} input files, {1:N1} GB, years {2}-{3}, free {4:N0} GB" -f $inputs.Count, (($inputs | Measure-Object Length -Sum).Sum / 1GB), $allYears[0], $allYears[-1], ($free / 1GB))

Push-Location $Root
try {
  Duck $earlySql # table early_close: the NYSE early-close days (the daily rows of minute-year.sql end the session there)
  foreach ($y in $allYears) {
    $done = Join-Path $Work "done-$y"
    if (Test-Path $done) { Log "year $y already done"; continue }
    $yDir = Join-Path $tmp "y=$y"
    if (Test-Path $yDir) { Remove-Item -Recurse -Force $yDir }
    $sqlFile = Join-Path $Work "year-$y.sql"
    (Get-Content $yearSql -Raw).Replace('{{YEAR}}', "$y") | Set-Content -Encoding ascii $sqlFile
    $t0 = Get-Date
    Duck $sqlFile
    $files = @(Get-ChildItem $yDir -Recurse -File)
    $bytes = ($files | Measure-Object Length -Sum).Sum
    Log ("year {0}: {1} files, {2:N0} MB, {3:N0} s" -f $y, $files.Count, ($bytes / 1MB), ((Get-Date) - $t0).TotalSeconds)
    Set-Content $done ((Get-Date).ToString('s'))
  }
  if (-not $Years.Count) {
    $t0 = Get-Date
    foreach ($p in @('daily', 'index.json', 'splits.json', 'manifest.json')) { $q = Join-Path $tmp $p; if (Test-Path $q) { Remove-Item -Recurse -Force $q } }
    Duck $finalSql
    Log ("indexes and daily files: {0:N0} s" -f ((Get-Date) - $t0).TotalSeconds)
  }
} finally { Pop-Location }
if ($Years.Count) { Log 'partial run (-Years): no indexes, no swap'; return }

# ---- checks (minute-check.sql): every recorded year file on disk exactly once, a daily file per ticker, key tickers ----
Push-Location $Root
try { Duck (Join-Path $PSScriptRoot 'minute-check.sql') } finally { Pop-Location }
$manifest = Get-Content (Join-Path $tmp 'manifest.json') -Raw | ConvertFrom-Json
$bytes = (Get-ChildItem $tmp -Recurse -File | Measure-Object Length -Sum).Sum
$manifest | Add-Member builtAt ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
$manifest | Add-Member seconds ([math]::Round(((Get-Date) - $started).TotalSeconds))
$manifest | Add-Member bytes $bytes
$manifest | Add-Member inputs ([ordered]@{ folder = 'bulk\minute'; files = $inputs.Count; bytes = ($inputs | Measure-Object Length -Sum).Sum })
$manifest | Add-Member source 'US stocks and ETFs, 1-minute OHLCV (timestamp UTC, ticker), 1992-01 to 2026-01, incl. delisted tickers; UNADJUSTED'
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $tmp 'manifest.json')
Log ("checked: {0} tickers, {1} year files, {2:N0} rows, {3:N1} GB" -f $manifest.tickers, $manifest.yearFiles, $manifest.rows, ($bytes / 1GB))

if ($NoSwap) { Log 'NoSwap: left in cache\minute.tmp'; return }
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
if (Test-Path $dest) { Rename-Item $dest 'minute.old' }
Rename-Item $tmp 'minute'
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
& icacls $dest /reset /T /C /Q | Out-Null
Log ("minute store ready: {0} ({1:N1} GB, {2:N0} s in total). Restart the engine to open it." -f $dest, ($bytes / 1GB), ((Get-Date) - $started).TotalSeconds)
