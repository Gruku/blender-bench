# User intent: one-time (elevated) registration of the "BlenderBench-Runner"
# Scheduled Task with an Interactive logon and no trigger, so SSH sessions can
# start the GUI-session-bound runner remotely via schtasks /run - SSH itself
# lands in a non-interactive session that cannot open Blender windows.
[CmdletBinding()]
param(
    [string]$TaskName = "BlenderBench-Runner"
)

$ErrorActionPreference = "Stop"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$windowsPrincipal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $windowsPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this script elevated: registering a Highest-run-level task requires Administrator."
}

$Entry = Join-Path $PSScriptRoot "runner-task-entry.ps1"
if (-not (Test-Path -LiteralPath $Entry -PathType Leaf)) {
    throw "runner-task-entry.ps1 was not found next to this script: $Entry"
}
if (Test-Path (Join-Path $PSScriptRoot "apps\console")) {
    $Root = $PSScriptRoot
} else {
    $Root = Split-Path -Parent $PSScriptRoot
}

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $Entry) `
    -WorkingDirectory $Root
# Interactive logon makes Task Scheduler launch the task on the logged-on
# user's desktop session - the one place Blender GUI windows can appear. The
# task therefore only starts while that user is logged on.
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $identity.Name `
    -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

# No trigger on purpose: schtasks /run (via runner-ctl.ps1 / runner-remote.ps1)
# is the only way this task starts.
Register-ScheduledTask -TaskName $TaskName -Action $action `
    -Principal $taskPrincipal -Settings $settings -Force | Out-Null

Write-Host "Registered Scheduled Task '$TaskName' (manual start only)." -ForegroundColor Green
Write-Host "Control it with runner-ctl.ps1 start|stop|restart|status|logs, or remotely"
Write-Host "from the dev machine with scripts/runner-remote.ps1."
