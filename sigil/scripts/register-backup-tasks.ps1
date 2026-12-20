# Issue #435: registers the Windows scheduled tasks for backups and health
# checks. Each task runs `node bin\sigil.mjs ...` from the repo root with
# --service-config, so it loads the same secrets block as the stack.
#
#   <TaskPath>Backup        daily at -BackupTime   sigil backup create
#   <TaskPath>BackupDrill   every 4 weeks          sigil backup drill
#   <TaskPath>HealthCheck   every -HealthEveryMinutes   sigil health check
#
# Every task runs as the user running this script, logon type S4U (runs
# whether or not that user is logged on) and run level Highest. It never runs
# as SYSTEM: the script refuses to run as SYSTEM, and the principal is always
# the current user. S4U registration needs an elevated shell, and an S4U task
# has no network credentials, so the backup target must be a local or synced
# folder or an S3-compatible bucket (not a mapped network drive).
#
# Runs under Windows PowerShell 5.1: the repo root is resolved in the body,
# not in param() defaults.
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)]
  [string]$ServiceConfig,

  [string]$NodePath,

  [string]$BackupTime = '03:00',

  [ValidateRange(1, 60)]
  [int]$HealthEveryMinutes = 5,

  [string]$DrillTime = '04:00',

  [ValidateSet('Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday')]
  [string]$DrillDay = 'Sunday',

  [string]$TaskPath = '\Sigil\',

  [switch]$SkipDrill,

  [switch]$SkipHealthCheck,

  [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

$scriptPath = $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptPath))
$sigilCli = Join-Path $repoRoot 'bin\sigil.mjs'
if (-not (Test-Path $sigilCli)) { throw "cannot find $sigilCli; run this script from a Sigil checkout" }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.IsSystem) {
  throw 'refusing to register Sigil tasks as SYSTEM; run this from your own account in an elevated shell'
}
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not $TaskPath.StartsWith('\') -or -not $TaskPath.EndsWith('\')) { throw '-TaskPath must start and end with \' }

$names = @('Backup')
if (-not $SkipDrill) { $names += 'BackupDrill' }
if (-not $SkipHealthCheck) { $names += 'HealthCheck' }

if ($Unregister) {
  foreach ($name in @('Backup', 'BackupDrill', 'HealthCheck')) {
    $existing = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
    if ($existing -and $PSCmdlet.ShouldProcess("$TaskPath$name", 'Unregister scheduled task')) {
      Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $name -Confirm:$false -ErrorAction Stop
      Write-Output "Unregistered $TaskPath$name"
    }
  }
  exit 0
}

if (-not $WhatIfPreference) {
  $principalCheck = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'S4U tasks need an elevated shell: open PowerShell with "Run as administrator" under your own account and run this again'
  }
}

$configFull = (Resolve-Path -LiteralPath $ServiceConfig).Path
if (-not $NodePath) { $NodePath = (Get-Command node -ErrorAction Stop).Source }

function Quote([string]$value) { '"' + $value.Replace('"', '\"') + '"' }

$commands = @{
  'Backup'      = "$(Quote $sigilCli) backup create --service-config $(Quote $configFull)"
  'BackupDrill' = "$(Quote $sigilCli) backup drill --service-config $(Quote $configFull)"
  'HealthCheck' = "$(Quote $sigilCli) health check --service-config $(Quote $configFull)"
}

$triggers = @{
  'Backup'      = New-ScheduledTaskTrigger -Daily -At $BackupTime
  'BackupDrill' = New-ScheduledTaskTrigger -Weekly -WeeksInterval 4 -DaysOfWeek $DrillDay -At $DrillTime
  'HealthCheck' = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes $HealthEveryMinutes)
}

$limits = @{
  'Backup'      = New-TimeSpan -Hours 2
  'BackupDrill' = New-TimeSpan -Hours 2
  'HealthCheck' = New-TimeSpan -Minutes 5
}

$results = @()
foreach ($name in $names) {
  $action = New-ScheduledTaskAction -Execute $NodePath -Argument $commands[$name] -WorkingDirectory $repoRoot
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit $limits[$name] -MultipleInstances IgnoreNew
  if ($PSCmdlet.ShouldProcess("$TaskPath$name", 'Register scheduled task')) {
    Register-ScheduledTask -TaskPath $TaskPath -TaskName $name -Action $action -Trigger $triggers[$name] -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null
    $registered = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction Stop
    if ($registered.Principal.LogonType.ToString() -ne 'S4U' -or $registered.Principal.RunLevel.ToString() -ne 'Highest') {
      throw "$TaskPath$name did not register as S4U with Highest"
    }
  }
  $results += [pscustomobject]@{
    Task = "$TaskPath$name"
    User = $principal.UserId
    LogonType = $principal.LogonType.ToString()
    RunLevel = $principal.RunLevel.ToString()
    WorkingDirectory = $repoRoot
    Arguments = $commands[$name]
  }
}
ConvertTo-Json -InputObject @($results) -Depth 3
