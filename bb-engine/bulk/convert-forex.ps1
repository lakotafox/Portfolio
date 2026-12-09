# Build the Backtest Beast forex store (cache\forex-m1) from the HistData.com zips in bulk\forex-m1\<PAIR>\*.zip.
# Run on BB as an admin (about 10 minutes):
#   powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert-forex.ps1
# 1) extracts each zip's DAT_ASCII_*.csv into <Work>\csv\<PAIR> (skipped when already there with the same size),
# 2) forex-pair.sql (once per instrument, so memory stays small) converts EST-without-DST times to UTC and writes
#    cache\forex-m1.tmp (same layout as the minute store); forex.sql adds index.json, manifest.json and the checks,
# 3) checks it, swaps it in as cache\forex-m1 and resets the ACLs. Progress: <Work>\convert.log.
param(
  [string]$Root = 'E:\backtest-beast',
  [string]$Work = 'E:\bbtmp\forex-build',
  [string]$MemoryLimit = '32GB'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$duck = Join-Path $Root 'bin\duckdb.exe'
$sql = Join-Path $PSScriptRoot 'forex.sql'
$pairSql = Join-Path $PSScriptRoot 'forex-pair.sql'
$src = Join-Path $Root 'bulk\forex-m1'
$cache = Join-Path $Root 'cache'
$tmp = Join-Path $cache 'forex-m1.tmp'
$dest = Join-Path $cache 'forex-m1'
$old = Join-Path $cache 'forex-m1.old'
$csv = Join-Path $Work 'csv'
$log = Join-Path $Work 'convert.log'
foreach ($f in @($duck, $sql, $pairSql, $src)) { if (-not (Test-Path $f)) { throw "missing $f" } }
if ((Get-PSDrive ($Root.Substring(0, 1))).Free -lt 100GB) { throw "less than 100 GB free on the drive of $Root" }
New-Item -ItemType Directory -Force $Work, $csv, (Join-Path $Work 'duckdb-tmp') | Out-Null
# Append to the log; retries while another process (someone reading the log) holds it, never fails the build.
function Add-Log([string[]]$lines) {
  for ($i = 0; $i -lt 40; $i++) { try { [IO.File]::AppendAllLines($log, [string[]]$lines); return } catch { Start-Sleep -Milliseconds 250 } }
}
function Log([string]$m) { $line = '{0:yyyy-MM-ddTHH:mm:ss} {1}' -f (Get-Date), $m; Add-Log @($line); Write-Output $line }
$started = Get-Date

# 1) unzip
$zips = @(Get-ChildItem $src -Recurse -File -Filter '*.zip')
$n = 0
foreach ($z in $zips) {
  $pair = $z.Directory.Name
  $outDir = Join-Path $csv $pair
  New-Item -ItemType Directory -Force $outDir | Out-Null
  $a = [IO.Compression.ZipFile]::OpenRead($z.FullName)
  try {
    foreach ($e in $a.Entries) {
      if ($e.Name -notlike 'DAT_ASCII_*.csv') { continue }
      $to = Join-Path $outDir $e.Name
      if ((Test-Path $to) -and (Get-Item $to).Length -eq $e.Length) { continue }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $to, $true)
      $n++
    }
  } finally { $a.Dispose() }
}
$csvFiles = @(Get-ChildItem $csv -Recurse -File -Filter '*.csv')
Log ("unzipped: {0} zips, {1} new csv files, {2} csv files, {3:N1} GB, {4:N0} s" -f $zips.Count, $n, $csvFiles.Count, (($csvFiles | Measure-Object Length -Sum).Sum / 1GB), ((Get-Date) - $started).TotalSeconds)
if ($csvFiles.Count -lt $zips.Count) { throw "fewer csv files ($($csvFiles.Count)) than zips ($($zips.Count))" }

# 2) convert + checks (forex.sql fails on any check)
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force $tmp | Out-Null
$sqlFile = Join-Path $Work 'forex.sql'
$csvFwd = $csv -replace '\\', '/'
$parts = (Get-Content $sql -Raw) -split '-- FINAL \(after the pair blocks\)'
$pairs = @(Get-ChildItem $csv -Directory | Sort-Object Name | ForEach-Object Name)
$pairText = Get-Content $pairSql -Raw
$body = $parts[0] + (($pairs | ForEach-Object { $pairText.Replace('{{PAIR}}', $_) }) -join "`n") + "`n" + $parts[1]
$body.Replace('{{CSV}}', $csvFwd) | Set-Content -Encoding ascii $sqlFile
$t0 = Get-Date
Push-Location $Root
try {
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & $duck -bail -cmd "SET temp_directory = '$((Join-Path $Work 'duckdb-tmp') -replace '\\', '/')'; SET memory_limit = '$MemoryLimit';" -c ".read '$($sqlFile -replace '\\', '/')'" 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap
  Add-Log @($out | ForEach-Object { "    $_" })
  if ($code -ne 0) { throw "duckdb failed ($code), see $log" }
} finally { Pop-Location }
$bytes = (Get-ChildItem $tmp -Recurse -File | Measure-Object Length -Sum).Sum
$manifest = Get-Content (Join-Path $tmp 'manifest.json') -Raw | ConvertFrom-Json
$manifest | Add-Member builtAt ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
$manifest | Add-Member seconds ([math]::Round(((Get-Date) - $started).TotalSeconds))
$manifest | Add-Member bytes $bytes
$manifest | Add-Member inputs ([ordered]@{ folder = 'bulk\forex-m1'; zips = $zips.Count; bytes = ($zips | Measure-Object Length -Sum).Sum })
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $tmp 'manifest.json')
Log ("converted: {0} pairs, {1} year files, {2:N0} rows, {3:N0} MB, {4:N0} s" -f $manifest.pairs, $manifest.yearFiles, $manifest.rows, ($bytes / 1MB), ((Get-Date) - $t0).TotalSeconds)

# 3) swap in
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
if (Test-Path $dest) { Rename-Item $dest 'forex-m1.old' }
Rename-Item $tmp 'forex-m1'
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
& icacls $dest /reset /T /C /Q | Out-Null
Log ("forex store ready: {0} ({1:N0} MB, {2:N0} s). Restart the engine to open it." -f $dest, ($bytes / 1MB), ((Get-Date) - $started).TotalSeconds)
