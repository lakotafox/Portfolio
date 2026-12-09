# Fetch DoltHub's split table (post-no-preference/stocks, the same project as us-stocks-2011-2026.csv: every US ticker
# incl. dead ones, ex-dates from 2014) into cache\bulk\splits-dolthub.json, which the loaders use to confirm split-like
# jumps in the unadjusted data (bulk.js, minute.js; rule: an event within 3 days, factor within 5%). Free, no account:
# the public SQL read API, 1,000 rows per query, paged. Run on BB as an admin (a few seconds), after convert.ps1 or
# whenever DoltHub has new splits; restart the engine afterwards:
#   powershell -ExecutionPolicy Bypass -File E:\backtest-beast\app\bb-engine\bulk\fetch-splits-dolthub.ps1
# Output: [{ s, d, f, to, for }]  s = ticker as it traded then (BRK.B style), d = ex-date, f = to / for (2 = 2:1,
# 0.125 = 1:8 reverse). convert.ps1 carries the file over when it rebuilds cache\bulk.
param([string]$Root = 'E:\backtest-beast')
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$api = 'https://www.dolthub.com/api/v1alpha1/post-no-preference/stocks/master'
$dest = Join-Path $Root 'cache\bulk\splits-dolthub.json'
if (-not (Test-Path (Split-Path $dest))) { throw "missing $(Split-Path $dest): build the bulk store first (convert.ps1)" }
$rows = New-Object System.Collections.Generic.List[object]
$page = 1000
for ($off = 0; ; $off += $page) {
  $q = "SELECT act_symbol, ex_date, to_factor, for_factor FROM split ORDER BY act_symbol, ex_date LIMIT $page OFFSET $off"
  $r = Invoke-RestMethod -Uri ($api + '?q=' + [Uri]::EscapeDataString($q)) -UserAgent 'Mozilla/5.0' -TimeoutSec 120
  if ($r.query_execution_status -ne 'Success') { throw "DoltHub: $($r.query_execution_status) $($r.query_execution_message)" }
  foreach ($x in $r.rows) { $rows.Add($x) }
  if (@($r.rows).Count -lt $page) { break }
}
$out = foreach ($x in $rows) {
  $to = [double]$x.to_factor; $for = [double]$x.for_factor
  if (-not ($to -gt 0 -and $for -gt 0) -or $to -eq $for) { continue }
  [ordered]@{ s = $x.act_symbol; d = $x.ex_date; f = [math]::Round($to / $for, 6); to = $to; 'for' = $for }
}
$out = @($out)
if ($out.Count -lt 1000) { throw "only $($out.Count) usable splits from DoltHub: not replacing $dest" }
$tmp = "$dest.tmp"
# plain UTF-8 without BOM, one array
[IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $out -Depth 3 -Compress), (New-Object System.Text.UTF8Encoding($false)))
Move-Item -Force $tmp $dest
& icacls $dest /reset /C /Q | Out-Null
$tickers = @($out | ForEach-Object { $_.s } | Sort-Object -Unique).Count
Write-Output ("splits-dolthub.json: {0} splits ({1} rows read), {2} tickers, {3} to {4}" -f $out.Count, $rows.Count, $tickers, (@($out | ForEach-Object { $_.d } | Sort-Object))[0], (@($out | ForEach-Object { $_.d } | Sort-Object))[-1])
