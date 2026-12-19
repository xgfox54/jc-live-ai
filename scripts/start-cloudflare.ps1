param([ValidateSet('Viewer','Engine')][string]$Mode = 'Viewer', [switch]$Detached, [switch]$Watchdog)
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path $PSScriptRoot -Parent
$taskLog = Join-Path $taskRoot 'data/cloudflare-start.log'
if (-not $Detached) {
  # A process started from a terminal or an agent session (Codex) can belong to that session's Windows job object and
  # is terminated when the session closes. WMI creates the launcher outside that job, so the services keep running.
  $taskShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $taskCommand = '"{0}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{1}" -Mode {2} -Detached' -f $taskShell, $PSCommandPath, $Mode
  if ($Watchdog) { $taskCommand += ' -Watchdog' }
  Set-Content -LiteralPath $taskLog -Value 'JC-LIVE launcher did not report a result.'
  $taskStartup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  $taskLauncher = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $taskCommand; CurrentDirectory = $taskRoot; ProcessStartupInformation = $taskStartup }
  if ($taskLauncher.ReturnValue -ne 0) { throw 'JC-LIVE launcher could not start' }
  Wait-Process -Id $taskLauncher.ProcessId -Timeout 120 -ErrorAction SilentlyContinue
  $taskResult = (Get-Content -LiteralPath $taskLog -Raw).Trim()
  if ($taskResult -notlike 'JC-LIVE Cloudflare processes are configured*' -and $taskResult -notlike 'JC-LIVE watchdog:*') { throw $taskResult }
  Write-Output $taskResult
  return
}
try {
$taskRuntime = Join-Path $taskRoot 'bin/node/node.exe'
$taskToken = Join-Path $taskRoot 'data/jc-live-tunnel.secret'
if (-not (Test-Path -LiteralPath $taskToken)) { throw 'JC-LIVE tunnel credential is missing' }
if ($Watchdog) {
  # Desktop watchdog, run every 2 minutes by the task 'JC-LIVE Desktop Watchdog' (scripts/autostart/register-autostart.ps1).
  # An engine the administrator stopped stays stopped (data/engine-exit.json, written by src/main.mjs). An engine that ended with
  # an error, whose process is gone, or that did not answer on 127.0.0.1:4320 in two checks in a row is started again, at most
  # 3 times an hour. Beyond that the standby laptop keeps the work (docs/LAPTOP-STANDBY.md).
  $taskMarker = Join-Path $taskRoot 'data/engine-exit.json'
  $taskStatePath = Join-Path $taskRoot 'data/watchdog.json'
  $taskExit = if (Test-Path -LiteralPath $taskMarker) { Get-Content -LiteralPath $taskMarker -Raw | ConvertFrom-Json } else { $null }
  $taskState = if (Test-Path -LiteralPath $taskStatePath) { Get-Content -LiteralPath $taskStatePath -Raw | ConvertFrom-Json } else { $null }
  $taskNow = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $taskRecent = @($taskState.restarts | Where-Object { $_ -and $taskNow - [int64]$_ -lt 3600000 })
  $taskEngine = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src[/\\]main\.mjs' })
  $taskRestart = $false
  if ($taskEngine.Count) {
    $taskSilent = 0
    try { Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4320/' -TimeoutSec 15 | Out-Null }
    catch { $taskSilent = [int]$taskState.silent + 1 }
    @{ restarts = $taskRecent; silent = $taskSilent } | ConvertTo-Json -Compress | Set-Content -LiteralPath $taskStatePath
    if ($taskSilent -ge 2) { $taskRestart = $true; $taskReason = 'engine did not answer in two checks' }
    elseif ($taskSilent -eq 1) { Set-Content -LiteralPath $taskLog -Value 'JC-LIVE watchdog: engine did not answer once'; exit 0 }
  } elseif ($taskExit -and $taskExit.state -eq 'manual') {
    Set-Content -LiteralPath $taskLog -Value 'JC-LIVE watchdog: engine stopped by the administrator; left stopped'
    exit 0
  } else { $taskRestart = $true; $taskReason = 'engine process missing (last state ' + $(if ($taskExit) { $taskExit.state } else { 'unknown' }) + ')' }
  if ($taskRestart) {
    if ($taskRecent.Count -ge 3) {
      Set-Content -LiteralPath $taskLog -Value ('JC-LIVE watchdog: ' + $taskReason + '; 3 restarts in the last hour, the standby laptop keeps the work')
      exit 0
    }
    foreach ($taskOld in $taskEngine) { Stop-Process -Id $taskOld.ProcessId -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 30 -and (Get-NetTCPConnection -State Listen -LocalPort 4321 -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
    @{ restarts = @($taskRecent + $taskNow); silent = 0 } | ConvertTo-Json -Compress | Set-Content -LiteralPath $taskStatePath
    Add-Content -LiteralPath (Join-Path $taskRoot 'data/watchdog.log') -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' restart: ' + $taskReason)
  }
}
$taskEngineUp = Get-NetTCPConnection -State Listen -LocalPort 4321 -ErrorAction SilentlyContinue
if ($Mode -eq 'Engine' -and $taskEngineUp -and -not $Watchdog) {
  throw 'Stop the JC-LIVE viewer before starting the transcription engine'
}
if (-not (Get-NetTCPConnection -State Listen -LocalPort 4321 -ErrorAction SilentlyContinue)) {
  $taskScript = if ($Mode -eq 'Engine') { 'src/main.mjs' } else { 'scripts/serve-desktop-live.mjs' }
  $taskProcess = Start-Process -FilePath $taskRuntime -ArgumentList @($taskScript,'config.local.json') -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRoot 'data/cloudflare-viewer.out.log') -RedirectStandardError (Join-Path $taskRoot 'data/cloudflare-viewer.err.log') -PassThru
  $taskProcess.Id | Set-Content (Join-Path $taskRoot 'data/cloudflare-viewer.pid')
}
$taskExisting = if (Test-Path (Join-Path $taskRoot 'data/cloudflare-tunnel.pid')) { [int](Get-Content (Join-Path $taskRoot 'data/cloudflare-tunnel.pid')) } else { 0 }
$taskTunnel = if ($taskExisting) { Get-CimInstance Win32_Process -Filter "ProcessId=$taskExisting" } else { $null }
if (-not $taskTunnel -or $taskTunnel.CommandLine -notlike '*data\jc-live-tunnel.secret*') {
  $taskTunnel = Start-Process -FilePath 'C:\Program Files (x86)\cloudflared\cloudflared.exe' -ArgumentList @('tunnel','--no-autoupdate','--loglevel','warn','--metrics','127.0.0.1:20242','--protocol','quic','run','--token-file',$taskToken) -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRoot 'data/cloudflare-tunnel.out.log') -RedirectStandardError (Join-Path $taskRoot 'data/cloudflare-tunnel.err.log') -PassThru
  $taskTunnel.Id | Set-Content (Join-Path $taskRoot 'data/cloudflare-tunnel.pid')
}
Set-Content -LiteralPath $taskLog -Value 'JC-LIVE Cloudflare processes are configured. Check the site and local logs.'
} catch {
  Set-Content -LiteralPath $taskLog -Value ('JC-LIVE start failed: ' + $_.Exception.Message)
  exit 1
}
