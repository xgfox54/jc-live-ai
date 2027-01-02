param([ValidateSet('Viewer','Engine')][string]$Mode = 'Viewer', [switch]$Detached, [switch]$Watchdog, [switch]$DryRun)
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path $PSScriptRoot -Parent
$taskLog = Join-Path $taskRoot 'data/cloudflare-start.log'
if (-not $Detached -and -not $DryRun) {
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
  if ($taskResult -notlike 'JC-LIVE Cloudflare processes are configured*' -and $taskResult -notlike 'JC-LIVE watchdog:*' -and $taskResult -notlike 'JC-LIVE engine is already running*') { throw $taskResult }
  Write-Output $taskResult
  return
}
# Writes through a temporary file and a rename, so a reader never sees half a file.
function Write-JcAtomicFile([string]$Path, [string]$Value) {
  $temporary = $Path + '.tmp'
  Set-Content -LiteralPath $temporary -Value $Value -Encoding UTF8
  Move-Item -LiteralPath $temporary -Destination $Path -Force
}
# Keeps the output of the previous run. Start-Process creates these files anew, and on 2026-11-23 the reason of a stop had to
# be saved by hand. Archived logs go to data/logs; the newest 60 are kept.
function Save-JcRunLog([string]$Name) {
  $path = Join-Path $taskRoot ('data/' + $Name)
  if (-not (Test-Path -LiteralPath $path) -or (Get-Item -LiteralPath $path).Length -eq 0) { return }
  $archive = Join-Path $taskRoot 'data/logs'
  New-Item -ItemType Directory -Force -Path $archive | Out-Null
  $stamp = (Get-Item -LiteralPath $path).LastWriteTime.ToString('yyyyMMdd-HHmmss')
  Move-Item -LiteralPath $path -Destination (Join-Path $archive ($Name -replace '\.log$', ('.' + $stamp + '.log'))) -Force
  Get-ChildItem -LiteralPath $archive -File | Sort-Object LastWriteTime -Descending | Select-Object -Skip 60 | Remove-Item -Force
}
# Windows notification for the person at this desktop, also appended to data/alerts.log (docs/OPERATIONS-ALERTS.md).
function Show-JcNotice([string]$Title, [string]$Body) {
  Add-Content -LiteralPath (Join-Path $taskRoot 'data/alerts.log') -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Title + ': ' + $Body) -Encoding UTF8
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
    $document = New-Object Windows.Data.Xml.Dom.XmlDocument
    $document.LoadXml('<toast><visual><binding template="ToastGeneric"><text>' + [Security.SecurityElement]::Escape($Title) + '</text><text>' + [Security.SecurityElement]::Escape($Body) + '</text></binding></visual></toast>')
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe')
    $notifier.Show([Windows.UI.Notifications.ToastNotification]::new($document))
  } catch { }
}
try {
$taskRuntime = [IO.Path]::GetFullPath((Join-Path $taskRoot 'bin/node/node.exe'))
$taskToken = Join-Path $taskRoot 'data/jc-live-tunnel.secret'
if (-not (Test-Path -LiteralPath $taskToken)) { throw 'JC-LIVE tunnel credential is missing' }
# This checkout's engine only: the node runtime of this folder running src/main.mjs. Before 2026-12-23 any node process with
# src/main.mjs in its command line counted as the engine and was force-stopped on a restart.
$taskEngine = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src[/\\]main\.mjs' -and $_.ExecutablePath -and ([IO.Path]::GetFullPath($_.ExecutablePath) -eq $taskRuntime) })
$taskStartEngine = $false
$taskReason = ''; $taskDecision = ''
if ($Watchdog) {
  # Desktop watchdog, run every 2 minutes by the task 'JC-LIVE Desktop Watchdog' (scripts/autostart/register-autostart.ps1).
  # An engine the administrator stopped stays stopped (data/engine-exit.json, written by src/main.mjs). An engine that ended
  # with an error, whose process is gone, or that was not ready (/health/ready) in two checks in a row is started again, at
  # most 3 times an hour. Beyond that the standby laptop keeps the work (docs/LAPTOP-STANDBY.md).
  $taskMarker = Join-Path $taskRoot 'data/engine-exit.json'
  $taskStatePath = Join-Path $taskRoot 'data/watchdog.json'
  $taskExit = if (Test-Path -LiteralPath $taskMarker) { Get-Content -LiteralPath $taskMarker -Raw | ConvertFrom-Json } else { $null }
  $taskState = $null
  if (Test-Path -LiteralPath $taskStatePath) { try { $taskState = Get-Content -LiteralPath $taskStatePath -Raw | ConvertFrom-Json } catch { $taskState = $null } }
  $taskNow = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $taskRecent = @($taskState.restarts | Where-Object { $_ -and $taskNow - [int64]$_ -lt 3600000 })
  $taskNotified = @{}
  if ($taskState.notified) { foreach ($taskItem in $taskState.notified.PSObject.Properties) { $taskNotified[$taskItem.Name] = $taskItem.Value } }
  $taskSilent = 0; $taskRestart = $false; $taskLimited = $false
  # An exit record other than running, written by the process that still exists, means that process is shutting down.
  $taskStopping = $taskEngine.Count -gt 0 -and $taskExit -and $taskExit.state -ne 'running' -and @($taskEngine | Where-Object { $_.ProcessId -eq [int]$taskExit.pid }).Count -gt 0
  if ($taskStopping) { $taskDecision = 'engine is stopping (' + $taskExit.state + ')' }
  elseif ($taskEngine.Count) {
    # Ready means a capture can start: the transcription worker answers and audio is accepted (src/server.mjs). The first page
    # alone is not enough; on 2026-12-21 the engine served it while it refused every capture for 42 hours.
    try {
      $taskProbe = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4320/health/ready' -TimeoutSec 15
      if ($taskProbe.StatusCode -ne 200) { throw 'not ready' }
    } catch { $taskSilent = [int]$taskState.silent + 1 }
    if ($taskSilent -ge 2) { $taskRestart = $true; $taskReason = 'engine not ready in two checks' }
    elseif ($taskSilent -eq 1) { $taskDecision = 'engine not ready once' }
    else { $taskDecision = 'engine ready' }
  } elseif ($taskExit -and $taskExit.state -eq 'manual') { $taskDecision = 'engine stopped by the administrator; left stopped' }
  else {
    $taskRestart = $true
    $taskReason = 'engine process missing (last state ' + $(if ($taskExit) { $taskExit.state } else { 'unknown' }) + ')' + $(if ($taskExit.error) { ': ' + $taskExit.error } else { '' })
  }
  if ($taskRestart -and $taskRecent.Count -ge 3) {
    $taskDecision = $taskReason + '; 3 restarts in the last hour, the standby laptop keeps the work'
    $taskRestart = $false; $taskLimited = $true
  }
  # Alerts of a ready engine (src/ops-alerts.mjs) become Windows notifications: when they appear, when they get more serious
  # or their count grows (at most hourly), and as a reminder every 12 hours.
  if ($taskEngine.Count -and -not $taskStopping -and $taskSilent -eq 0) {
    try {
      $taskAlerts = (Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4320/health/alerts' -TimeoutSec 10).Content | ConvertFrom-Json
      $taskSeen = @{}
      foreach ($taskAlert in @($taskAlerts.alerts)) {
        $taskKey = [string]$taskAlert.key; $taskSeen[$taskKey] = $true
        $taskValue = if ($null -ne $taskAlert.value) { [double]$taskAlert.value } else { 0 }
        $taskLast = $taskNotified[$taskKey]
        $taskDue = (-not $taskLast) -or ($taskAlert.level -eq 'critical' -and $taskLast.level -ne 'critical') -or ($taskValue -gt [double]$taskLast.value -and $taskNow - [int64]$taskLast.at -ge 3600000) -or ($taskNow - [int64]$taskLast.at -ge 43200000)
        if ($taskDue) {
          if (-not $DryRun) { Show-JcNotice $(if ($taskAlert.level -eq 'critical') { 'JC-LIVE 긴급' } else { 'JC-LIVE 확인 필요' }) ([string]$taskAlert.message) }
          $taskNotified[$taskKey] = @{ at = $taskNow; level = [string]$taskAlert.level; value = $taskValue }
        }
      }
      foreach ($taskKey in @($taskNotified.Keys)) { if (-not $taskSeen.ContainsKey($taskKey) -and $taskKey -ne 'watchdog_limit') { $taskNotified.Remove($taskKey) } }
    } catch { }
  }
  if ($taskLimited -and -not $DryRun) {
    $taskLast = $taskNotified['watchdog_limit']
    if (-not $taskLast -or $taskNow - [int64]$taskLast.at -ge 3600000) {
      Show-JcNotice 'JC-LIVE 긴급' ('엔진이 1시간에 3번 멈춰 더는 다시 시작하지 않습니다. 랩탑이 처리를 맡습니다(' + $taskReason + ').')
      $taskNotified['watchdog_limit'] = @{ at = $taskNow; level = 'critical'; value = 0 }
    }
  }
  if ($DryRun) {
    Write-Output ('engine processes=' + $taskEngine.Count + ' exit=' + $(if ($taskExit) { $taskExit.state } else { 'none' }) + ' silent=' + $taskSilent + ' recent restarts=' + $taskRecent.Count + ' alerts notified=' + (($taskNotified.Keys) -join ','))
    Write-Output ('decision: ' + $(if ($taskRestart) { 'restart (' + $taskReason + ')' } else { $taskDecision }))
    return
  }
  if ($taskRestart) {
    foreach ($taskOld in $taskEngine) { Stop-Process -Id $taskOld.ProcessId -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 30 -and (Get-NetTCPConnection -State Listen -LocalPort 4321 -ErrorAction SilentlyContinue); $i++) { Start-Sleep 1 }
    $taskRecent = @($taskRecent + $taskNow); $taskSilent = 0; $taskEngine = @()
    Add-Content -LiteralPath (Join-Path $taskRoot 'data/watchdog.log') -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' restart: ' + $taskReason)
    Show-JcNotice 'JC-LIVE 엔진 재시작' ('감시 작업이 엔진을 다시 시작합니다(' + $taskReason + ').')
    $taskStartEngine = $true
  }
  Write-JcAtomicFile $taskStatePath (@{ restarts = $taskRecent; silent = $taskSilent; notified = $taskNotified } | ConvertTo-Json -Compress -Depth 4)
  if (-not $taskRestart -and ($taskStopping -or $taskLimited -or -not $taskEngine.Count)) {
    Set-Content -LiteralPath $taskLog -Value ('JC-LIVE watchdog: ' + $taskDecision); exit 0
  }
} else {
  $taskEngineUp = Get-NetTCPConnection -State Listen -LocalPort 4321 -ErrorAction SilentlyContinue
  if ($Mode -eq 'Engine' -and $taskEngine.Count) {
    Set-Content -LiteralPath $taskLog -Value ('JC-LIVE engine is already running (pid ' + (($taskEngine | ForEach-Object { $_.ProcessId }) -join ', ') + ')'); exit 0
  }
  if ($Mode -eq 'Engine' -and $taskEngineUp) { throw 'Stop the JC-LIVE viewer before starting the transcription engine' }
  $taskStartEngine = -not $taskEngineUp
}
if ($taskStartEngine) {
  Save-JcRunLog 'cloudflare-viewer.out.log'; Save-JcRunLog 'cloudflare-viewer.err.log'
  $taskScript = if ($Mode -eq 'Engine') { 'src/main.mjs' } else { 'scripts/serve-desktop-live.mjs' }
  $taskProcess = Start-Process -FilePath $taskRuntime -ArgumentList @($taskScript,'config.local.json') -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRoot 'data/cloudflare-viewer.out.log') -RedirectStandardError (Join-Path $taskRoot 'data/cloudflare-viewer.err.log') -PassThru
  $taskProcess.Id | Set-Content (Join-Path $taskRoot 'data/cloudflare-viewer.pid')
}
$taskExisting = if (Test-Path (Join-Path $taskRoot 'data/cloudflare-tunnel.pid')) { [int](Get-Content (Join-Path $taskRoot 'data/cloudflare-tunnel.pid')) } else { 0 }
$taskTunnel = if ($taskExisting) { Get-CimInstance Win32_Process -Filter "ProcessId=$taskExisting" } else { $null }
if (-not $taskTunnel -or $taskTunnel.CommandLine -notlike '*data\jc-live-tunnel.secret*') {
  Save-JcRunLog 'cloudflare-tunnel.out.log'; Save-JcRunLog 'cloudflare-tunnel.err.log'
  # The copy in bin/cloudflared comes first, as on the laptop (scripts/standby/ensure-standby.ps1); it is updated without administrator rights.
  $taskCloudflared = Join-Path $taskRoot 'bin\cloudflared\cloudflared.exe'
  if (-not (Test-Path -LiteralPath $taskCloudflared)) { $taskCloudflared = 'C:\Program Files (x86)\cloudflared\cloudflared.exe' }
  $taskTunnel = Start-Process -FilePath $taskCloudflared -ArgumentList @('tunnel','--no-autoupdate','--loglevel','warn','--metrics','127.0.0.1:20242','--protocol','quic','run','--token-file',$taskToken) -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRoot 'data/cloudflare-tunnel.out.log') -RedirectStandardError (Join-Path $taskRoot 'data/cloudflare-tunnel.err.log') -PassThru
  $taskTunnel.Id | Set-Content (Join-Path $taskRoot 'data/cloudflare-tunnel.pid')
}
if ($Watchdog) { Set-Content -LiteralPath $taskLog -Value ('JC-LIVE watchdog: ' + $(if ($taskStartEngine) { 'restarted: ' + $taskReason } else { $taskDecision })) }
else { Set-Content -LiteralPath $taskLog -Value 'JC-LIVE Cloudflare processes are configured. Check the site and local logs.' }
} catch {
  Set-Content -LiteralPath $taskLog -Value ('JC-LIVE start failed: ' + $_.Exception.Message)
  exit 1
}
