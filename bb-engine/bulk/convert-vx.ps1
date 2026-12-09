# Build the Backtest Beast Cboe VIX futures store (cache\vx) from bulk\cboe-vx\VX_<expiry>.csv. Run on BB as an admin
# (a few seconds):  powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\convert-vx.ps1
# vx.sql writes cache\vx.tmp and fails on its checks; this swaps it in as cache\vx and resets the ACLs.
param([string]$Root = 'E:\backtest-beast', [string]$Work = 'E:\bbtmp\vx-build')
$ErrorActionPreference = 'Stop'
$duck = Join-Path $Root 'bin\duckdb.exe'
$sql = Join-Path $PSScriptRoot 'vx.sql'
$cache = Join-Path $Root 'cache'
$tmp = Join-Path $cache 'vx.tmp'
$dest = Join-Path $cache 'vx'
$old = Join-Path $cache 'vx.old'
$log = Join-Path $Work 'convert.log'
foreach ($f in @($duck, $sql, (Join-Path $Root 'bulk\cboe-vx'))) { if (-not (Test-Path $f)) { throw "missing $f" } }
New-Item -ItemType Directory -Force $Work | Out-Null
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force $tmp | Out-Null
$started = Get-Date
Push-Location $Root
try {
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & $duck -bail -c ".read '$($sql -replace '\\', '/')'" 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap
  $out | ForEach-Object { Add-Content -Path $log -Value $_; Write-Output $_ }
  if ($code -ne 0) { throw "duckdb failed ($code), see $log" }
} finally { Pop-Location }
$manifest = Get-Content (Join-Path $tmp 'manifest.json') -Raw | ConvertFrom-Json
$bytes = (Get-ChildItem $tmp -Recurse -File | Measure-Object Length -Sum).Sum
$manifest | Add-Member builtAt ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
$manifest | Add-Member seconds ([math]::Round(((Get-Date) - $started).TotalSeconds, 1))
$manifest | Add-Member bytes $bytes
$manifest | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $tmp 'manifest.json')
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
if (Test-Path $dest) { Rename-Item $dest 'vx.old' }
Rename-Item $tmp 'vx'
if (Test-Path $old) { Remove-Item -Recurse -Force $old }
& icacls $dest /reset /T /C /Q | Out-Null
Write-Output ("vx store ready: {0} contracts ({1} monthly), {2} continuous days, {3:N1} MB, {4} s" -f $manifest.contracts, $manifest.monthly, $manifest.continuousDays, ($bytes / 1MB), $manifest.seconds)
