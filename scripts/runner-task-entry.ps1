# User intent: entry point for the "BlenderBench-Runner" Scheduled Task so the
# desktop-bound runner can be started over SSH via schtasks /run; it records the
# root PID for tree-kill stops and captures all runner output to a log file.
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

if (Test-Path (Join-Path $PSScriptRoot "apps\console")) {
    $Root = $PSScriptRoot
} else {
    $Root = Split-Path -Parent $PSScriptRoot
}
$Root = [System.IO.Path]::GetFullPath($Root)
$StateDir = Join-Path $Root ".runner"
$LogDir = Join-Path $StateDir "logs"
$PidPath = Join-Path $StateDir "runner.pid"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# The runner is long-lived, so a handful of session logs covers plenty of
# history; prune the rest (each session is a .log/.err.log pair) so the state
# dir never grows unbounded.
Get-ChildItem -LiteralPath $LogDir -Filter "runner-*.log" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike "*.err.log" } |
    Sort-Object Name -Descending |
    Select-Object -Skip 19 |
    ForEach-Object {
        Remove-Item -LiteralPath ($_.FullName -replace '\.log$', '.err.log') -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }

$LogPath = Join-Path $LogDir ("runner-{0}.log" -f (Get-Date -Format "yyyyMMdd-HHmmss"))
# This PID is the root of the whole runner tree (powershell -> uv -> uvicorn ->
# Blender); runner-ctl.ps1 stop reads it and taskkill /T /F's the tree.
Set-Content -LiteralPath $PidPath -Value $PID -Encoding ascii

# setup-and-start-runner.ps1 always sits next to this script: both live in
# scripts/ in the repo and at the package root in the extracted runner archive.
$Setup = Join-Path $PSScriptRoot "setup-and-start-runner.ps1"

# The redirection MUST happen at the OS-handle level, not in PowerShell: uv
# (and other tools) write progress to stderr, and a PowerShell-level stream
# redirect turns those lines into ErrorRecords that setup's
# ErrorActionPreference = Stop promotes to a fatal NativeCommandError.
# Start-Process file redirects keep the child's streams plain OS handles that
# PowerShell never intercepts. Two files because Start-Process refuses to
# point both streams at one; runner-ctl.ps1 logs shows both.
$ErrLogPath = $LogPath -replace '\.log$', '.err.log'
$exitCode = 1
try {
    $proc = Start-Process -FilePath "powershell.exe" `
        -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $Setup) `
        -WorkingDirectory $Root -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $LogPath -RedirectStandardError $ErrLogPath
    $proc.WaitForExit()
    $exitCode = $proc.ExitCode
} finally {
    Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
}
exit $exitCode
