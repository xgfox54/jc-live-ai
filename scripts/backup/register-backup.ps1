# Registers the daily database and recordings backup of this desktop (docs/OPERATIONS-ALERTS.md).
# Usage: powershell -ExecutionPolicy Bypass -File scripts/backup/register-backup.ps1 -Target D:\JC-LIVE-backup [-At 04:30] [-Unregister]
# The copy folder must be on another disk than data/: the database, its backups and the recordings were all on C: until
# 2026-12-23, and the only backups were two made by hand before changes.
param([string]$Target = '', [string]$At = '04:30', [switch]$Unregister)
$ErrorActionPreference = 'Stop'
$taskName = 'JC-LIVE Daily Backup'
if ($Unregister) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output "$taskName removed"
  return
}
if (-not $Target) { throw 'Give the backup folder on a second disk with -Target' }
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Target)) -eq [IO.Path]::GetPathRoot((Join-Path $root 'data'))) { throw 'The backup folder is on the same drive as data/' }
New-Item -ItemType Directory -Force -Path $Target | Out-Null
$source = Join-Path $PSScriptRoot 'BackupLauncher.cs'
$launcher = Join-Path $PSScriptRoot 'BackupLauncher.exe'
if (-not (Test-Path -LiteralPath $launcher) -or (Get-Item -LiteralPath $launcher).LastWriteTime -lt (Get-Item -LiteralPath $source).LastWriteTime) {
  $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  & $compiler /nologo /target:winexe "/out:$launcher" $source
  if ($LASTEXITCODE -ne 0) { throw 'Backup launcher did not compile' }
}
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$action = New-ScheduledTaskAction -Execute $launcher -Argument ('"' + $Target + '"') -WorkingDirectory $PSScriptRoot
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 3)
Register-ScheduledTask -TaskName $taskName -Trigger $trigger -Action $action -Principal $principal -Settings $settings -Description 'Backs up the JC-LIVE database to data/backups and copies it and the recordings to a second disk (scripts/backup-db.mjs).' -Force | Out-Null
Write-Output "$taskName registered for $user (daily $At, copies to $Target)"
