# Keeps the laptop standby processes running: the live gateway, the standby controller and the laptop's named Cloudflare
# tunnel. The 'JC-LIVE Laptop Standby' scheduled task runs this every minute through StandbyLauncher.exe, which opens no
# console window (docs/LAPTOP-STANDBY.md). The tunnel token is kept in data\standby\tunnel.secret (current user only). The
# Worker reaches the gateway through that tunnel's VPC service (binding LAPTOP_LIVE), so the laptop needs no Cloudflare API
# token. Until 2026-12-23 a quick tunnel got a new address on every start and the token updated the Worker to follow it.
param([string]$Config = 'config.local.json', [string]$Cloudflared = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$state = Join-Path $root 'data\standby'
New-Item -ItemType Directory -Force -Path $state | Out-Null
Set-Location -LiteralPath $root
$runtime = Join-Path $root 'bin\node\node.exe'
if (-not (Test-Path -LiteralPath $runtime)) { $runtime = 'C:\Program Files\nodejs\node.exe' }
if (-not $Cloudflared) {
  foreach ($candidate in @((Join-Path $root 'bin\cloudflared\cloudflared.exe'), 'C:\Program Files (x86)\cloudflared\cloudflared.exe', 'C:\Program Files\cloudflared\cloudflared.exe')) {
    if (Test-Path -LiteralPath $candidate) { $Cloudflared = $candidate; break }
  }
}
# Start-Process creates the output files anew; the previous run's output is kept in data\standby\logs (newest 60).
function Save-JcStandbyLog([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path) -or (Get-Item -LiteralPath $Path).Length -eq 0) { return }
  $archive = Join-Path $state 'logs'
  New-Item -ItemType Directory -Force -Path $archive | Out-Null
  $name = [IO.Path]::GetFileNameWithoutExtension($Path) + '.' + (Get-Item -LiteralPath $Path).LastWriteTime.ToString('yyyyMMdd-HHmmss') + '.log'
  Move-Item -LiteralPath $Path -Destination (Join-Path $archive $name) -Force
  Get-ChildItem -LiteralPath $archive -File | Sort-Object LastWriteTime -Descending | Select-Object -Skip 60 | Remove-Item -Force
}
$processes = @(Get-CimInstance Win32_Process)
foreach ($name in @('live-gateway.mjs', 'laptop-standby.mjs')) {
  $script = Join-Path $PSScriptRoot $name
  if (-not ($processes | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like ('*' + $script + '*') })) {
    $log = Join-Path $state ($name -replace '\.mjs$', '')
    Save-JcStandbyLog ($log + '.out.log'); Save-JcStandbyLog ($log + '.err.log')
    Start-Process -FilePath $runtime -ArgumentList @('"' + $script + '"', $Config) -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput ($log + '.out.log') -RedirectStandardError ($log + '.err.log') | Out-Null
  }
}
$token = Join-Path $state 'tunnel.secret'
if (-not (Test-Path -LiteralPath $token)) { throw 'Laptop tunnel credential is missing (data\standby\tunnel.secret)' }
if (-not $Cloudflared) { throw 'cloudflared was not found' }
$tunnel = @($processes | Where-Object { $_.Name -eq 'cloudflared.exe' -and $_.CommandLine -like ('*' + $token + '*') })
# The controller asks for a new tunnel connection after the Worker failed to reach the gateway in three checks (laptop-standby.mjs).
$flag = Join-Path $state 'restart-tunnel.flag'
if (Test-Path -LiteralPath $flag) {
  foreach ($item in $tunnel) { Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue }
  $tunnel = @(); Remove-Item -LiteralPath $flag -Force
}
if (-not $tunnel.Count) {
  Save-JcStandbyLog (Join-Path $state 'tunnel.out.log'); Save-JcStandbyLog (Join-Path $state 'tunnel.err.log')
  Start-Process -FilePath $Cloudflared -ArgumentList @('tunnel', '--no-autoupdate', '--loglevel', 'warn', '--protocol', 'http2', 'run', '--token-file', ('"' + $token + '"')) -WorkingDirectory $state -WindowStyle Hidden -RedirectStandardOutput (Join-Path $state 'tunnel.out.log') -RedirectStandardError (Join-Path $state 'tunnel.err.log') | Out-Null
}
# The quick tunnel of the previous layout is no longer used by the Worker.
foreach ($item in @($processes | Where-Object { $_.Name -eq 'cloudflared.exe' -and $_.CommandLine -like '*--url*127.0.0.1:4321*' })) { Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue }
