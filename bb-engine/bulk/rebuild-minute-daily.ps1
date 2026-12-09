# Rebuild ONLY the daily files (and splits.json) of the minute store so the regular session includes the 16:00 New York
# bar (closing auction), for a store built before 2026-12-09 (regular = 09:30-15:59). The year files stay as they are.
# Run on BB as an admin, DETACHED (~40 min, mostly disk):
#   powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\rebuild-minute-daily.ps1
# Progress: <Work>\rebuild.log. Writes cache\minute.daily.tmp (minute-daily.sql), checks it, swaps daily\ and
# splits.json into cache\minute, marks the manifest (dailyRegular = '09:30-16:00') and resets the ACLs.
# Refuses to run twice (the 16:00 bar would be counted twice). Restart the engine afterwards. -Resume reuses the build
# database of a stopped run (its tables are complete once the 16:00 bars are read) and redoes only the writing.
# On BB (2026-12-09) reading the 84 GB of parquet took ~25 min, writing the 80,000 daily files 14 min.
param(
  [string]$Root = 'E:\backtest-beast',
  [string]$Work = 'E:\bbtmp\minute-daily-build',
  [string]$MemoryLimit = '48GB',
  [int]$Threads = 16,
  [switch]$Resume
)
$ErrorActionPreference = 'Stop'
$duck = Join-Path $Root 'bin\duckdb.exe'
$sql = Join-Path $PSScriptRoot 'minute-daily.sql'
$store = Join-Path $Root 'cache\minute'
$tmp = Join-Path $Root 'cache\minute.daily.tmp'
$log = Join-Path $Work 'rebuild.log'
$db = Join-Path $Work 'build.duckdb'
$duckTmp = Join-Path $Work 'duckdb-tmp'
New-Item -ItemType Directory -Force $Work, $duckTmp | Out-Null
function Log([string]$m) {
  $line = '{0:yyyy-MM-ddTHH:mm:ss} {1}' -f (Get-Date), $m
  for ($i = 0; $i -lt 40; $i++) { try { [IO.File]::AppendAllLines($log, [string[]]@($line)); break } catch { Start-Sleep -Milliseconds 250 } }
  Write-Output $line
}
try {
  foreach ($f in @($duck, $sql, (Join-Path $store 'manifest.json'), (Join-Path $store 'daily'))) { if (-not (Test-Path $f)) { throw "missing $f" } }
  $manifestPath = Join-Path $store 'manifest.json'
  $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
  if ($manifest.dailyRegular -eq '09:30-16:00') { Log 'the daily files already include the 16:00 bar (manifest.dailyRegular): nothing to do'; return }
  $run = $sql
  if ($Resume) {
    if (-not (Test-Path $db)) { throw "nothing to resume: no $db" }
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    $text = Get-Content $sql -Raw
    $at = $text.IndexOf('-- @resume')
    if ($at -lt 0) { throw "no '-- @resume' marker in $sql" }
    $sets = @($text -split "`n" | Where-Object { $_ -like 'SET *' }) -join "`n"
    $run = Join-Path $Work 'resume.sql'
    ($sets + "`n" + $text.Substring($at)) | Set-Content -Encoding ascii $run
  } else {
    foreach ($p in @($tmp, $db, "$db.wal")) { if (Test-Path $p) { Remove-Item -Recurse -Force $p } }
  }
  New-Item -ItemType Directory -Force $tmp | Out-Null
  $t0 = Get-Date
  Log "start: daily files of $store + the 16:00 bars of bulk\minute$(if ($Resume) { ' (resume: writing only)' })"
  $set = "SET temp_directory = '$($duckTmp -replace '\\', '/')'; SET memory_limit = '$MemoryLimit'; SET threads = $Threads;"
  Push-Location $Root
  try {
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue' # DuckDB writes errors to stderr
    $out = & $duck $db -bail -cmd $set -c ".read '$($run -replace '\\', '/')'" 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $eap
  } finally { Pop-Location }
  foreach ($l in $out) { Log "    $l" }
  if ($code -ne 0) { throw "duckdb failed ($code)" }
  Log ("built in {0:N0} s" -f ((Get-Date) - $t0).TotalSeconds)

  # ---- checks: one daily file per ticker key, same number of rows as before, no 16:00 bar without its date ----
  $stats = Get-Content (Join-Path $tmp 'daily-stats.json') -Raw | ConvertFrom-Json
  $files = @(Get-ChildItem (Join-Path $tmp 'daily') -Recurse -File).Count
  $oldFiles = @(Get-ChildItem (Join-Path $store 'daily') -Directory).Count
  if ($stats.dailyRows -ne $manifest.dailyRows) { throw "daily rows $($stats.dailyRows) <> manifest $($manifest.dailyRows)" }
  if ($files -ne $oldFiles -or $stats.dailyKeys -ne $oldFiles) { throw "daily files $files / keys $($stats.dailyKeys) <> old $oldFiles" }
  if ($stats.auctionUnmatched -ne 0) { throw "$($stats.auctionUnmatched) 16:00 bars without a daily row" }
  Log ("checked: {0:N0} daily rows, {1} files, {2:N0} 16:00 bars, {3:N0} closes changed, {4:N0} split candidates (was {5:N0})" -f $stats.dailyRows, $files, $stats.auctionBars, $stats.closeChanged, $stats.splitCandidates, $manifest.splitCandidates)

  # ---- swap ----
  $oldDaily = Join-Path $store 'daily.old'
  if (Test-Path $oldDaily) { Remove-Item -Recurse -Force $oldDaily }
  Rename-Item (Join-Path $store 'daily') 'daily.old'
  Move-Item (Join-Path $tmp 'daily') (Join-Path $store 'daily')
  Copy-Item (Join-Path $tmp 'splits.json') (Join-Path $store 'splits.json') -Force
  $manifest.splitCandidates = $stats.splitCandidates
  $manifest | Add-Member -Force dailyRegular '09:30-16:00'
  $manifest | Add-Member -Force dailyRebuiltAt ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
  $manifest | Add-Member -Force dailyAuctionBars $stats.auctionBars
  $manifest | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 $manifestPath
  Remove-Item -Recurse -Force $oldDaily
  Remove-Item -Recurse -Force $tmp
  & icacls (Join-Path $store 'daily') /reset /T /C /Q | Out-Null
  & icacls (Join-Path $store 'splits.json') /reset /C /Q | Out-Null
  & icacls $manifestPath /reset /C /Q | Out-Null
  Log ("daily files ready ({0:N0} s in total). Restart the engine to reopen the store." -f ((Get-Date) - $t0).TotalSeconds)
} catch {
  Log "FAILED: $($_.Exception.Message)"
  throw
}
