<#
.SYNOPSIS
  One-time install of the Backtest Beast engine on BB (Windows 10/11, run as Administrator).

.DESCRIPTION
  Run once by the lead over ssh, from a copy of the repo on BB:
      powershell -ExecutionPolicy Bypass -File .\bb-engine\install.ps1 [-Root E:\backtest-beast] [-Pin 1234]

  What it does (and nothing else):
    1. Downloads Deno (GitHub release denoland/deno, pinned version) and cloudflared (GitHub release
       cloudflare/cloudflared) into <Root>\bin. Each download is checked against its SHA-256: the value you pass in
       -DenoSha256 / -CloudflaredSha256 if given, else the one the project publishes with the release (Deno: the
       .sha256sum asset; cloudflared: the checksum list in the release notes). cloudflared's Authenticode signature must
       be valid and issued to Cloudflare; Deno's signature is reported.
    2. Copies the engine code (bb-engine, src\backtest-beast, netlify\functions\bars.mjs) to <Root>\app.
    3. Creates the local user 'bbengine' (not an administrator, hidden from the sign-in screen, denied interactive and
       remote-desktop logon) with a random password that is NEVER stored: the boot task uses S4U logon, which needs no
       password. Grants it "log on as a batch job".
    4. ACLs on <Root> (inheritance removed): Administrators + SYSTEM full; bbengine read/execute on app, bin, config;
       modify on cache, logs, deno-dir. Nothing outside <Root> is granted. config\ (pin.json, runner.key) is readable
       only by bbengine, Administrators and SYSTEM.
    5. Writes config\runner.key (32 random bytes) and prints its SHA-256: paste THAT into the Netlify env var
       BB_RUNNER_KEY_SHA256. The key itself never leaves BB.
    6. Registers the scheduled task 'Backtest Beast engine': at boot, as bbengine (S4U), normal priority (the owner
       wants the full machine for his jobs: Task Scheduler's default BelowNormal is NOT used), no time limit,
       restarts every minute if it stops. Output goes to <Root>\logs\bb.log.
    7. Firewall: unchanged. BB opens no inbound port; cloudflared dials out.

  Re-running is safe: binaries are re-checked, code is re-copied, the user and task are updated, an existing runner key
  is kept (pass -NewRunnerKey to rotate it).
#>
[CmdletBinding()]
param(
  [string]$Root = 'E:\backtest-beast',
  [string]$Source = (Split-Path -Parent $PSScriptRoot),
  [string]$DenoVersion = '2.9.8',
  [string]$DenoSha256 = '',
  [string]$CloudflaredVersion = 'latest',
  [string]$CloudflaredSha256 = '',
  [int]$Port = 8787,
  [string]$Pin = '',
  [switch]$NewRunnerKey,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$UserName = 'bbengine'
$TaskName = 'Backtest Beast engine'

function Say($msg) { Write-Host "[bb-install] $msg" }
function Fail($msg) { Write-Host "[bb-install] ERROR: $msg" -ForegroundColor Red; exit 1 }

# --- 0. checks ---------------------------------------------------------------------------------------------------------
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Fail 'run this from an elevated (Administrator) PowerShell' }
if (-not (Test-Path (Join-Path $Source 'bb-engine\main.js'))) { Fail "no bb-engine\main.js under -Source $Source" }
if (-not (Test-Path (Join-Path $Source 'src\backtest-beast\engine\backtest.js'))) { Fail "no src\backtest-beast under -Source $Source" }
$drive = Split-Path -Qualifier $Root
if (-not (Test-Path "$drive\")) { Fail "drive $drive does not exist" }

$Bin = Join-Path $Root 'bin'; $App = Join-Path $Root 'app'; $Cfg = Join-Path $Root 'config'
$Cache = Join-Path $Root 'cache'; $Logs = Join-Path $Root 'logs'; $DenoDir = Join-Path $Root 'deno-dir'
foreach ($d in @($Root, $Bin, $App, $Cfg, $Cache, $Logs, $DenoDir)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

function Get-Sha256($path) { (Get-FileHash -Algorithm SHA256 -Path $path).Hash.ToLowerInvariant() }
function Find-Hex64($text) { $m = [regex]::Match($text, '\b[0-9a-fA-F]{64}\b'); if ($m.Success) { $m.Value.ToLowerInvariant() } else { $null } }
function Download($url, $out) {
  Say "downloading $url"
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $out -Headers @{ 'User-Agent' = 'bb-install' }
}

# --- 1a. Deno ----------------------------------------------------------------------------------------------------------
$denoExe = Join-Path $Bin 'deno.exe'
$tmp = Join-Path $env:TEMP ("bb-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  $asset = 'deno-x86_64-pc-windows-msvc.zip'
  $base = "https://github.com/denoland/deno/releases/download/v$DenoVersion"
  $zip = Join-Path $tmp $asset
  Download "$base/$asset" $zip
  $want = $DenoSha256.ToLowerInvariant()
  if (-not $want) {
    $sumFile = Join-Path $tmp "$asset.sha256sum"
    Download "$base/$asset.sha256sum" $sumFile
    $want = Find-Hex64 (Get-Content -Raw $sumFile)
    if (-not $want) { Fail 'could not read the published Deno checksum' }
  }
  $got = Get-Sha256 $zip
  if ($got -ne $want) { Fail "Deno zip SHA-256 mismatch: got $got, expected $want" }
  Say "Deno $DenoVersion zip SHA-256 OK ($got)"
  Expand-Archive -Force -Path $zip -DestinationPath (Join-Path $tmp 'deno')
  Copy-Item -Force (Join-Path $tmp 'deno\deno.exe') $denoExe
  $sig = Get-AuthenticodeSignature $denoExe
  Say "deno.exe signature: $($sig.Status) $(if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject })"

  # --- 1b. cloudflared -------------------------------------------------------------------------------------------------
  $cfExe = Join-Path $Bin 'cloudflared.exe'
  $api = if ($CloudflaredVersion -eq 'latest') { 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest' } else { "https://api.github.com/repos/cloudflare/cloudflared/releases/tags/$CloudflaredVersion" }
  $rel = Invoke-RestMethod -UseBasicParsing -Uri $api -Headers @{ 'User-Agent' = 'bb-install'; 'Accept' = 'application/vnd.github+json' }
  $cfAsset = $rel.assets | Where-Object { $_.name -eq 'cloudflared-windows-amd64.exe' } | Select-Object -First 1
  if (-not $cfAsset) { Fail "release $($rel.tag_name) has no cloudflared-windows-amd64.exe" }
  $cfTmp = Join-Path $tmp 'cloudflared.exe'
  Download $cfAsset.browser_download_url $cfTmp
  $want = $CloudflaredSha256.ToLowerInvariant()
  if (-not $want) {
    $m = [regex]::Match([string]$rel.body, 'cloudflared-windows-amd64\.exe:\s*([0-9a-fA-F]{64})')
    if (-not $m.Success) { Fail "no checksum for cloudflared-windows-amd64.exe in the $($rel.tag_name) release notes; pass -CloudflaredSha256" }
    $want = $m.Groups[1].Value.ToLowerInvariant()
  }
  $got = Get-Sha256 $cfTmp
  if ($got -ne $want) { Fail "cloudflared SHA-256 mismatch: got $got, expected $want" }
  $sig = Get-AuthenticodeSignature $cfTmp
  if ($sig.Status -ne 'Valid' -or -not ($sig.SignerCertificate.Subject -match 'Cloudflare')) { Fail "cloudflared signature is not a valid Cloudflare signature ($($sig.Status) $($sig.SignerCertificate.Subject))" }
  Copy-Item -Force $cfTmp $cfExe
  Say "cloudflared $($rel.tag_name) SHA-256 OK ($got), signed by $($sig.SignerCertificate.Subject)"
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

# --- 2. code -----------------------------------------------------------------------------------------------------------
Say "copying engine code from $Source to $App"
$rc = @('/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1')
& robocopy (Join-Path $Source 'bb-engine') (Join-Path $App 'bb-engine') /XD cache config node_modules @rc | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "robocopy bb-engine failed ($LASTEXITCODE)" }
& robocopy (Join-Path $Source 'src\backtest-beast') (Join-Path $App 'src\backtest-beast') @rc | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "robocopy src\backtest-beast failed ($LASTEXITCODE)" }
New-Item -ItemType Directory -Force -Path (Join-Path $App 'netlify\functions') | Out-Null
Copy-Item -Force (Join-Path $Source 'netlify\functions\bars.mjs') (Join-Path $App 'netlify\functions\bars.mjs')

# --- 3. user -----------------------------------------------------------------------------------------------------------
function New-RandomSecret([int]$bytes) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
$pw = ConvertTo-SecureString (New-RandomSecret 33) -AsPlainText -Force   # used once, never written anywhere
$user = Get-LocalUser -Name $UserName -ErrorAction SilentlyContinue
if (-not $user) {
  $user = New-LocalUser -Name $UserName -Password $pw -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Backtest Beast engine (boot task only)'
  Say "created local user $UserName"
} else {
  Set-LocalUser -Name $UserName -Password $pw -PasswordNeverExpires $true
  Say "user $UserName exists; password reset to a new random value (not stored)"
}
$pw = $null
foreach ($g in @('Administrators', 'Remote Desktop Users', 'Remote Management Users')) {
  try { Remove-LocalGroupMember -Group $g -Member $UserName -ErrorAction Stop; Say "removed $UserName from $g" } catch { }
}
$sid = (Get-LocalUser -Name $UserName).SID.Value
# hide from the sign-in screen
$ul = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
New-Item -Force -Path $ul | Out-Null
New-ItemProperty -Force -Path $ul -Name $UserName -PropertyType DWord -Value 0 | Out-Null

# user rights: batch logon (S4U task) yes; interactive / RDP logon no
function Add-Right($inf, [string]$right, [string]$sidStr) {
  $line = $inf | Where-Object { $_ -match "^$right\s*=" } | Select-Object -First 1
  if ($line) {
    if ($line -notmatch [regex]::Escape("*$sidStr")) { $inf = $inf -replace [regex]::Escape($line), "$line,*$sidStr" }
  } else {
    $i = [array]::IndexOf($inf, '[Privilege Rights]')
    $inf = $inf[0..$i] + "$right = *$sidStr" + $inf[($i + 1)..($inf.Length - 1)]
  }
  return ,$inf
}
$secTmp = Join-Path $env:TEMP ("bb-sec-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $secTmp | Out-Null
try {
  & secedit /export /cfg "$secTmp\cur.inf" /areas USER_RIGHTS | Out-Null
  $inf = Get-Content "$secTmp\cur.inf"
  $inf = Add-Right $inf 'SeBatchLogonRight' $sid
  $inf = Add-Right $inf 'SeDenyInteractiveLogonRight' $sid
  $inf = Add-Right $inf 'SeDenyRemoteInteractiveLogonRight' $sid
  $inf = Add-Right $inf 'SeDenyNetworkLogonRight' $sid
  Set-Content -Path "$secTmp\new.inf" -Value $inf -Encoding Unicode
  & secedit /configure /db "$secTmp\bb.sdb" /cfg "$secTmp\new.inf" /areas USER_RIGHTS | Out-Null
  Say 'user rights set (batch logon allowed; interactive, RDP and network logon denied)'
} finally { Remove-Item -Recurse -Force $secTmp -ErrorAction SilentlyContinue }

# --- 4. ACLs (only <Root>) ---------------------------------------------------------------------------------------------
function Run-Icacls { & icacls @args | Out-Null; if ($LASTEXITCODE -ne 0) { Fail "icacls $($args -join ' ') failed" } }
# Explicit ACEs on the root only; everything below inherits them (a /T grant with (OI)(CI) flags is skipped on FILES,
# which left files with an empty ACL and deno.exe 'Access is denied' on the first try).
Run-Icacls $Root /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "*${sid}:(OI)(CI)RX" /C /Q
Get-ChildItem -Force $Root | ForEach-Object { Run-Icacls $_.FullName /reset /T /C /Q }
foreach ($d in @($Cache, $Logs, $DenoDir)) { Run-Icacls $d /grant "*${sid}:(OI)(CI)M" /C /Q }
Run-Icacls $Root /setowner '*S-1-5-32-544' /T /C /Q
Say "ACLs: $UserName may read $Root and write only cache, logs, deno-dir"

# --- 5. runner key + PIN ----------------------------------------------------------------------------------------------
$keyFile = Join-Path $Cfg 'runner.key'
if ($NewRunnerKey -or -not (Test-Path $keyFile)) {
  Set-Content -NoNewline -Encoding ascii -Path $keyFile -Value (New-RandomSecret 32)
  Say 'new runner key written to config\runner.key'
}
$key = (Get-Content -Raw $keyFile).Trim()
$sha = [Security.Cryptography.SHA256]::Create()
$keyHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($key))) -replace '-', '').ToLowerInvariant()
$key = $null

$env:DENO_DIR = $DenoDir
$env:DENO_NO_UPDATE_CHECK = '1'
if ($Pin) {
  & $denoExe run "--allow-read=$Root" "--allow-write=$Cfg" (Join-Path $App 'bb-engine\set-pin.js') $Pin "--root=$Root"
  if ($LASTEXITCODE -ne 0) { Fail 'set-pin failed' }
}
if (-not (Test-Path (Join-Path $Cfg 'pin.json'))) { Say "no PIN yet: run  $denoExe run --allow-read=$Root --allow-write=$Cfg $App\bb-engine\set-pin.js 1234 --root=$Root" }

# warm Deno's module cache so the first boot does not compile
& $denoExe cache (Join-Path $App 'bb-engine\main.js') (Join-Path $App 'bb-engine\pool-worker.js') | Out-Null
Run-Icacls $DenoDir /grant:r "*${sid}:(OI)(CI)M" /T /C /Q

# --- 6. boot task ------------------------------------------------------------------------------------------------------
$flags = @(
  'run', '--unstable-worker-options', '--no-prompt',
  '--allow-net', '--allow-sys=systemMemoryInfo',
  "--allow-read=$Root", "--allow-write=$Cache,$Logs",
  "--allow-run=$Bin\cloudflared.exe",
  "`"$App\bb-engine\main.js`"", "--root=`"$Root`"", "--port=$Port", "--cloudflared=`"$Bin\cloudflared.exe`""
) -join ' '
$cmdLine = "/d /c set DENO_DIR=$DenoDir&& set DENO_NO_UPDATE_CHECK=1&& `"$denoExe`" $flags >> `"$Logs\bb.log`" 2>&1"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument $cmdLine -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $UserName -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 9999 -RestartInterval (New-TimeSpan -Minutes 1) -Priority 4 -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Say "scheduled task '$TaskName' registered (at boot, user $UserName, S4U, priority normal)"

if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 8
  try {
    $st = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$Port/status"
    Say "engine is up: $($st.threads) threads, pool $($st.poolSize), $($st.ramGB) GB RAM, tunnel $($st.tunnel)"
  } catch { Say "engine did not answer yet; see $Logs\bb.log" }
}

Write-Host ''
Write-Host '=== Paste into Netlify (Site settings > Environment variables) ==='
Write-Host "BB_RUNNER_KEY_SHA256 = $keyHash"
Write-Host '(the runner key itself stays in config\runner.key on this machine)'
