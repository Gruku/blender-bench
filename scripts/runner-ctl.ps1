# User intent: on-runner start/stop/restart/status/logs wrappers around the
# "BlenderBench-Runner" Scheduled Task so an SSH session can manage the
# desktop-bound runner; stop must kill the whole process tree, including a
# runner that was started manually before this control plane existed.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet("start", "stop", "restart", "status", "logs")]
    [string]$Command,

    [int]$Tail = 60,
    [string]$TaskName = "BlenderBench-Runner"
)

$ErrorActionPreference = "Stop"

if (Test-Path (Join-Path $PSScriptRoot "apps\console")) {
    $Root = $PSScriptRoot
} else {
    $Root = Split-Path -Parent $PSScriptRoot
}
$Root = [System.IO.Path]::GetFullPath($Root)
$StateDir = Join-Path $Root ".runner"
$PidPath = Join-Path $StateDir "runner.pid"
$LogDir = Join-Path $StateDir "logs"

function Get-RunnerPort {
    $settingsPath = Join-Path $StateDir "settings.json"
    if (Test-Path -LiteralPath $settingsPath) {
        try {
            return [int]((Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json).port)
        } catch {}
    }
    return 8765
}

function Get-TrackedPid {
    if (Test-Path -LiteralPath $PidPath) {
        try { return [int]((Get-Content -LiteralPath $PidPath -Raw).Trim()) } catch {}
    }
    return $null
}

function Get-ListenerPid([int]$Port) {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($conn) { return [int]$conn.OwningProcess }
    return $null
}

# The only process names a runner tree can be rooted in. A stale pidfile after
# a crash can point at a reused PID, and the port fallback could find an
# unrelated listener - never /T /F anything that isn't recognizably ours.
$SafeKillNames = @("powershell", "pwsh", "cmd", "python", "uv", "uvicorn")

function Stop-Runner {
    $killed = @()
    # Pidfile first (task-started runner), then whatever owns the listen port -
    # that second path catches a runner started by hand from the desktop.
    foreach ($candidate in @((Get-TrackedPid), (Get-ListenerPid (Get-RunnerPort)))) {
        if (-not $candidate -or $killed -contains $candidate) { continue }
        $proc = Get-Process -Id $candidate -ErrorAction SilentlyContinue
        if (-not $proc) { continue }
        if ($SafeKillNames -notcontains $proc.ProcessName.ToLowerInvariant()) {
            Write-Host ("Refusing to kill PID {0} ({1}) - not a runner process; stop it manually if intended." -f $candidate, $proc.ProcessName)
            continue
        }
        taskkill /PID $candidate /T /F | Out-Null
        $killed += $candidate
    }
    # Clears the task instance state so a follow-up /run starts cleanly.
    schtasks /end /tn $TaskName 2>$null | Out-Null
    Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
    if ($killed) {
        Write-Host ("Stopped runner (killed process tree of PID {0})." -f ($killed -join ", "))
    } else {
        Write-Host "Runner was not running."
    }
}

function Start-Runner {
    schtasks /run /tn $TaskName | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw ("schtasks could not start '{0}'. Register it once (elevated) with " +
            "register-runner-task.ps1, and make sure the runner user is logged on " +
            "to the desktop.") -f $TaskName
    }
    Write-Host "Start requested. Poll readiness with: runner-ctl.ps1 status"
}

function Show-Status {
    $state = "not-registered"
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) { $state = [string]$task.State }
    $trackedPid = Get-TrackedPid
    $pidText = "none"
    if ($trackedPid) {
        $alive = [bool](Get-Process -Id $trackedPid -ErrorAction SilentlyContinue)
        $pidText = "{0} (alive: {1})" -f $trackedPid, $alive
    }
    $port = Get-RunnerPort
    $listenerPid = Get-ListenerPid $port
    $portText = "not listening"
    if ($listenerPid) { $portText = "LISTENING (pid $listenerPid)" }
    Write-Host ("task    : {0} ({1})" -f $TaskName, $state)
    Write-Host ("pidfile : {0}" -f $pidText)
    Write-Host ("port {0}: {1}" -f $port, $portText)
}

function Show-Logs {
    $latest = Get-ChildItem -LiteralPath $LogDir -Filter "runner-*.log" -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike "*.err.log" } |
        Sort-Object Name |
        Select-Object -Last 1
    if (-not $latest) {
        Write-Host "No runner logs yet under $LogDir (task-started runners log there)."
        return
    }
    Write-Host ("== {0} (last {1} lines) ==" -f $latest.FullName, $Tail)
    Get-Content -LiteralPath $latest.FullName -Tail $Tail
    # The paired .err.log carries native stderr (tool progress AND real errors).
    $errPath = $latest.FullName -replace '\.log$', '.err.log'
    if ((Test-Path -LiteralPath $errPath) -and (Get-Item -LiteralPath $errPath).Length -gt 0) {
        Write-Host ("== {0} (last {1} lines) ==" -f $errPath, $Tail)
        Get-Content -LiteralPath $errPath -Tail $Tail
    }
}

switch ($Command) {
    "start" { Start-Runner }
    "stop" { Stop-Runner }
    "restart" {
        Stop-Runner
        Start-Sleep -Seconds 2
        Start-Runner
    }
    "status" { Show-Status }
    "logs" { Show-Logs }
}
