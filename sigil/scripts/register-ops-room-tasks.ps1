# Issue #433: registers the Windows scheduled tasks that keep the ops room in
# daily use. Each task runs `node bin\sigil.mjs ...` from the repo root.
#
#   <TaskPath>OpsReport    daily at -ReportTime    sigil room report --from-report
#   <TaskPath>OpsArchive   weekly at -ArchiveTime  sigil room archive
#   <TaskPath>OpsMetrics   daily at -MetricsTime   sigil ops metrics --out-dir
#
# Every task runs as the user running this script, logon type S4U (runs
# whether or not that user is logged on) and run level Highest. It never runs
# as SYSTEM: the script refuses to run as SYSTEM, and the principal is always
# the current user. S4U registration needs an elevated shell, and an S4U task
# has no network credentials, so every path must be on a local disk.
#
# Runs under Windows PowerShell 5.1: the repo root is resolved in the body,
# not in param() defaults. See docs/ops-room-runbook.md.
[CmdletBinding(SupportsShouldProcess = $true, DefaultParameterSetName = 'Register')]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Register')]
  [ValidatePattern('^room_[A-Za-z0-9_-]+$')]
  [string]$Room,

  # The report_only agent endpoint that posts the daily fleet report.
  [Parameter(Mandatory = $true, ParameterSetName = 'Register')]
  [string]$Identity,

  [Parameter(Mandatory = $true, ParameterSetName = 'Register')]
  [string]$ServiceConfig,

  [Parameter(Mandatory = $true, ParameterSetName = 'Register')]
  [string]$ArchiveDir,

  [Parameter(ParameterSetName = 'Register')]
  [string]$RelayUrl = 'http://127.0.0.1:8791',

  [Parameter(ParameterSetName = 'Register')]
  [string]$ReportPath = 'C:\dev\_status-feed\ironbots_daily_report.json',

  # Default: .sigil\ops-report-state-<room>.json in this checkout.
  [Parameter(ParameterSetName = 'Register')]
  [string]$StatePath,

  [Parameter(ParameterSetName = 'Register')]
  [string]$NodePath,

  [Parameter(ParameterSetName = 'Register')]
  [string]$ReportTime = '07:15',

  [Parameter(ParameterSetName = 'Register')]
  [string]$ArchiveTime = '05:00',

  # Daily metrics snapshots. Default: .sigil\ops-metrics in this checkout.
  [Parameter(ParameterSetName = 'Register')]
  [string]$MetricsDir,

  [Parameter(ParameterSetName = 'Register')]
  [string]$MetricsTime = '07:30',

  [Parameter(ParameterSetName = 'Register')]
  [ValidateSet('Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday')]
  [string]$ArchiveDay = 'Sunday',

  [string]$TaskPath = '\Sigil\',

  [Parameter(Mandatory = $true, ParameterSetName = 'Unregister')]
  [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

$scriptPath = $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $scriptPath))
$sigilCli = Join-Path $repoRoot 'bin\sigil.mjs'
if (-not (Test-Path $sigilCli)) { throw "cannot find $sigilCli; run this script from a Sigil checkout" }

$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($currentUser.IsSystem) {
  throw 'refusing to register Sigil tasks as SYSTEM; run this from your own account in an elevated shell'
}
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not $TaskPath.StartsWith('\') -or -not $TaskPath.EndsWith('\')) { throw '-TaskPath must start and end with \' }

$names = @('OpsReport', 'OpsArchive', 'OpsMetrics')

if ($Unregister) {
  foreach ($name in $names) {
    $existing = Get-ScheduledTask -TaskPath $TaskPath -TaskName $name -ErrorAction SilentlyContinue
    if ($existing -and $PSCmdlet.ShouldProcess("$TaskPath$name", 'Unregister scheduled task')) {
      Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $name -Confirm:$false -ErrorAction Stop
      Write-Output "Unregistered $TaskPath$name"
    }
  }
  exit 0
}

if (-not $WhatIfPreference) {
  $principalCheck = New-Object Security.Principal.WindowsPrincipal($currentUser)
  if (-not $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'S4U tasks need an elevated shell: open PowerShell with "Run as administrator" under your own account and run this again'
  }
}

# Absolute path for a file that may not exist yet, relative to the caller's location.
function Get-FullPath([string]$value) {
  $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($value)
}

# Backslashes before the closing quote are doubled, or the quote would be read
# as escaped and the next argument swallowed (-ArchiveDir 'D:\archive\').
function Quote([string]$value) { '"' + ($value.Replace('"', '\"') -replace '(\\+)$', '$1$1') + '"' }

if (-not $StatePath) { $StatePath = Join-Path $repoRoot ".sigil\ops-report-state-$Room.json" }
if (-not $MetricsDir) { $MetricsDir = Join-Path $repoRoot '.sigil\ops-metrics' }
$metricsFull = Get-FullPath $MetricsDir
$identityFull = (Resolve-Path -LiteralPath $Identity).ProviderPath
$configFull = (Resolve-Path -LiteralPath $ServiceConfig).ProviderPath
$reportFull = Get-FullPath $ReportPath
$stateFull = Get-FullPath $StatePath
$archiveFull = Get-FullPath $ArchiveDir
if (-not $NodePath) { $NodePath = (Get-Command node -ErrorAction Stop).Source }

$commands = @{
  'OpsReport'  = "$(Quote $sigilCli) room report --identity $(Quote $identityFull) --relay-url $(Quote $RelayUrl) --room $Room --from-report $(Quote $reportFull) --state $(Quote $stateFull)"
  'OpsArchive' = "$(Quote $sigilCli) room archive --room $Room --out-dir $(Quote $archiveFull) --service-config $(Quote $configFull)"
  'OpsMetrics' = "$(Quote $sigilCli) ops metrics --room $Room --out-dir $(Quote $metricsFull) --service-config $(Quote $configFull)"
}

$triggers = @{
  'OpsReport'  = New-ScheduledTaskTrigger -Daily -At $ReportTime
  'OpsArchive' = New-ScheduledTaskTrigger -Weekly -DaysOfWeek $ArchiveDay -At $ArchiveTime
  'OpsMetrics' = New-ScheduledTaskTrigger -Daily -At $MetricsTime
}
# The cmdlet writes the start time in UTC, which moves the run by an hour when
# daylight saving changes. A time without a zone stays on the local clock.
foreach ($trigger in $triggers.Values) {
  $trigger.StartBoundary = ([datetime]$trigger.StartBoundary).ToString('yyyy-MM-ddTHH:mm:ss')
}

$limits = @{
  'OpsReport'  = New-TimeSpan -Minutes 10
  'OpsArchive' = New-TimeSpan -Hours 1
  'OpsMetrics' = New-TimeSpan -Minutes 10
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
    StartAt = $triggers[$name].StartBoundary
    Arguments = $commands[$name]
  }
}
ConvertTo-Json -InputObject @($results) -Depth 3
