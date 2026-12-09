# Rebuild ONLY the daily files (and splits.json) of the minute store, for a store whose daily files predate a session
# rule. The year files stay as they are. Two steps, in this order:
#   (default)     the regular session includes the 16:00 New York bar (closing auction): stores built before
#                 2026-12-09 (regular = 09:30-15:59). minute-daily.sql reads all 84 GB of parquet. Refuses to run twice
#                 (the 16:00 bar would be counted twice).
#   -EarlyCloses  on the NYSE early-close days (nyse-early-closes.sql = src/backtest-beast/data/nyse-calendar.js) the
#                 regular session is 09:30 to the early close (13:00) with that bar as the closing auction: daily files
#                 without manifest.dailyEarlyCloses. minute-daily-early.sql reads only the parquet months that hold an early close
#                 (~80 of 403 files). Idempotent (recomputes those days from the parquet); skipped when the manifest
#                 already says dailyEarlyCloses = 'NYSE 1992-2027' unless -Force.
# Run on BB as an admin, DETACHED (Invoke-CimMethod Win32_Process Create: an ssh session's children die with it), and
# gently when BB is in use: -Threads 4 (DuckDB's parallel parquet reads are what saturate E:) and the default
# -Priority BelowNormal (inherited by duckdb.exe). Progress: <Work>\rebuild.log. Writes cache\minute.daily.tmp,
# checks it, swaps daily\ and splits.json into cache\minute, marks the manifest and resets the ACLs. Restart the
# engine afterwards. -Resume reuses the build database of a stopped run (its tables are complete once the parquet is
# read) and redoes only the writing.
# On BB (2026-12-09) the 16:00 step took ~25 min of parquet reading at 16 threads (BB unresponsive meanwhile) + 14 min
# writing the 80,000 daily files.
param(
  [string]$Root = 'E:\backtest-beast',
  [string]$Work = 'E:\bbtmp\minute-daily-build',
  [string]$DuckDb = '',
  [string]$MemoryLimit = '48GB',
  [int]$Threads = 16,
  [ValidateSet('Idle', 'BelowNormal', 'Normal')][string]$Priority = 'BelowNormal',
  [switch]$EarlyCloses,
  [switch]$Resume,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
try { (Get-Process -Id $PID).PriorityClass = $Priority } catch { }
$duck = if ($DuckDb) { $DuckDb } else { Join-Path $Root 'bin\duckdb.exe' }
$sql = Join-Path $PSScriptRoot $(if ($EarlyCloses) { 'minute-daily-early.sql' } else { 'minute-daily.sql' })
$earlySql = Join-Path $PSScriptRoot 'nyse-early-closes.sql'
$calendar = 'NYSE 1992-2027' # = EARLY_CLOSE_CALENDAR in src/backtest-beast/data/nyse-calendar.js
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
$set = "SET temp_directory = '$($duckTmp -replace '\\', '/')'; SET memory_limit = '$MemoryLimit'; SET threads = $Threads;"
function Duck([string]$file) {
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue' # DuckDB writes errors to stderr
  $out = & $duck $db -bail -cmd $set -c ".read '$($file -replace '\\', '/')'" 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap
  foreach ($l in $out) { Log "    $l" | Out-Null }
  if ($code -ne 0) { throw "duckdb failed ($code) on $file" }
}
try {
  foreach ($f in @($duck, $sql, $earlySql, (Join-Path $store 'manifest.json'), (Join-Path $store 'daily'))) { if (-not (Test-Path $f)) { throw "missing $f" } }
  $manifestPath = Join-Path $store 'manifest.json'
  $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
  if ($EarlyCloses) {
    if ($manifest.dailyRegular -ne '09:30-16:00') { throw 'run the 16:00 step first (without -EarlyCloses): manifest.dailyRegular is not 09:30-16:00' }
    if ($manifest.dailyEarlyCloses -eq $calendar -and -not $Force) { Log "the daily files already follow the early-close calendar ($calendar): nothing to do (-Force redoes it)"; return }
  } elseif ($manifest.dailyRegular -eq '09:30-16:00') { Log 'the daily files already include the 16:00 bar (manifest.dailyRegular): nothing to do'; return }

  $text = Get-Content $sql -Raw
  $run = Join-Path $Work 'run.sql'
  if ($Resume) {
    if (-not (Test-Path $db)) { throw "nothing to resume: no $db" }
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    $at = $text.IndexOf('-- @resume')
    if ($at -lt 0) { throw "no '-- @resume' marker in $sql" }
    $sets = @($text -split "`n" | Where-Object { $_ -like 'SET *' }) -join "`n"
    ($sets + "`n" + $text.Substring($at)) | Set-Content -Encoding ascii $run
  } else {
    foreach ($p in @($tmp, $db, "$db.wal")) { if (Test-Path $p) { Remove-Item -Recurse -Force $p } }
    if ($EarlyCloses) { Duck $earlySql | Out-Null } # the calendar into the build database (table early_close)
    $text | Set-Content -Encoding ascii $run
  }
  if ($EarlyCloses -and -not $Resume) { # the parquet inputs of the months that hold an early close
    "SELECT DISTINCT strftime(d, '%Y-%m') AS ym FROM early_close ORDER BY ym;" | Set-Content -Encoding ascii (Join-Path $Work 'months.sql')
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $months = @(& $duck $db -noheader -list -c ".read '$((Join-Path $Work 'months.sql') -replace '\\', '/')'" 2>&1)
    $ErrorActionPreference = $eap
    if ($LASTEXITCODE -ne 0) { throw "duckdb failed listing the early-close months: $months" }
    $files = @($months | ForEach-Object { "$_".Trim() } | Where-Object { $_ -match '^\d{4}-\d{2}$' } |
      ForEach-Object { Join-Path $Root "bulk\minute\ohlcv_$_.parquet" } | Where-Object { Test-Path $_ })
    if ($files.Count -eq 0) { throw 'no parquet input for any early-close month' }
    $list = '[' + (($files | ForEach-Object { "'" + ($_.Substring($Root.Length + 1) -replace '\\', '/') + "'" }) -join ', ') + ']'
    $text.Replace('{{FILES}}', $list) | Set-Content -Encoding ascii $run
    Log ("early-close months with a parquet input: {0} of {1} ({2:N1} GB)" -f $files.Count, $months.Count, (($files | ForEach-Object { (Get-Item $_).Length } | Measure-Object -Sum).Sum / 1GB))
  }
  New-Item -ItemType Directory -Force $tmp | Out-Null
  $t0 = Get-Date
  Log "start: $(if ($EarlyCloses) { 'early-close days' } else { 'the 16:00 bars' }) of $store, threads $Threads, priority $Priority$(if ($Resume) { ' (resume: writing only)' })"
  Push-Location $Root
  try { Duck $run | Out-Null } finally { Pop-Location }
  Log ("built in {0:N0} s" -f ((Get-Date) - $t0).TotalSeconds)

  # ---- checks: one daily file per ticker key, same number of rows as before ----
  $stats = Get-Content (Join-Path $tmp 'daily-stats.json') -Raw | ConvertFrom-Json
  $files = @(Get-ChildItem (Join-Path $tmp 'daily') -Recurse -File).Count
  $oldFiles = @(Get-ChildItem (Join-Path $store 'daily') -Directory).Count
  if ($stats.dailyRows -ne $manifest.dailyRows) { throw "daily rows $($stats.dailyRows) <> manifest $($manifest.dailyRows)" }
  if ($files -ne $oldFiles -or $stats.dailyKeys -ne $oldFiles) { throw "daily files $files / keys $($stats.dailyKeys) <> old $oldFiles" }
  if ($EarlyCloses) {
    if ($stats.earlyUnmatched -ne 0) { throw "$($stats.earlyUnmatched) early-close regular rows without a daily row" }
    Log ("checked: {0:N0} daily rows, {1} files; {2} of {3} calendar dates in the store, {4:N0} ticker-days on them, {5:N0} closes changed, {6:N0} days without a regular-session bar now, {7:N0} split candidates (was {8:N0})" -f $stats.dailyRows, $files, $stats.earlyDates, $stats.calendarDates, $stats.earlyRows, $stats.closeChanged, $stats.regularDaysDropped, $stats.splitCandidates, $manifest.splitCandidates)
  } else {
    if ($stats.auctionUnmatched -ne 0) { throw "$($stats.auctionUnmatched) 16:00 bars without a daily row" }
    Log ("checked: {0:N0} daily rows, {1} files, {2:N0} 16:00 bars, {3:N0} closes changed, {4:N0} split candidates (was {5:N0})" -f $stats.dailyRows, $files, $stats.auctionBars, $stats.closeChanged, $stats.splitCandidates, $manifest.splitCandidates)
  }

  # ---- swap ----
  $oldDaily = Join-Path $store 'daily.old'
  if (Test-Path $oldDaily) { Remove-Item -Recurse -Force $oldDaily }
  Rename-Item (Join-Path $store 'daily') 'daily.old'
  Move-Item (Join-Path $tmp 'daily') (Join-Path $store 'daily')
  Copy-Item (Join-Path $tmp 'splits.json') (Join-Path $store 'splits.json') -Force
  $manifest.splitCandidates = $stats.splitCandidates
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  if ($EarlyCloses) {
    $manifest | Add-Member -Force dailyEarlyCloses $calendar
    $manifest | Add-Member -Force dailyEarlyRebuiltAt $stamp
    $manifest | Add-Member -Force dailyEarlyRows $stats.earlyRows
  } else {
    $manifest | Add-Member -Force dailyRegular '09:30-16:00'
    $manifest | Add-Member -Force dailyRebuiltAt $stamp
    $manifest | Add-Member -Force dailyAuctionBars $stats.auctionBars
  }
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
