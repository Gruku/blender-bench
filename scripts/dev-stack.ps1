# dev-stack.ps1 — start the local Blender-Bench dev stack (web + console),
# each in its own PowerShell window so logs stay visible and the servers
# survive any single session.
#
#   powershell -File scripts\dev-stack.ps1              # start both
#   powershell -File scripts\dev-stack.ps1 -WebOnly     # just the site
#   powershell -File scripts\dev-stack.ps1 -ConsoleOnly # just the console
#   powershell -File scripts\dev-stack.ps1 -Lan         # phone access on the LAN
#   powershell -File scripts\dev-stack.ps1 -Prod        # production build of the site (day-to-day Eval Lab)
#
# -Prod builds the site once (into apps/web/.next-lab, never shipped) and serves it
# with `next start` instead of `next dev`. The dev server recompiles whenever a commit
# or merge touches apps/web, holds 1-2 GB more memory and compiles each route on first
# visit; during those stalls every proxied runner call waits, so the Eval Lab shows
# runners "unreachable". The production server answers from a finished build. It does
# not pick up code changes: run the launcher again after pulling (the build takes a
# few minutes). Combine with -Lan for a phone or tablet.
#
# -Lan binds the web server to 0.0.0.0 and prints http://<lan-ip>:<port> URLs
# to open from a phone on the same network. The console stays on loopback —
# the web app proxies all runner/console calls server-side, so only the web
# port needs to be reachable. Requires a one-time inbound firewall rule
# (created automatically when elevated, printed as instructions otherwise).
#
# Repo layout is derived from this script's location (repo-root\scripts\).
# Runs dir: repo-root\runs if it contains runs, else the primary checkout
# (..\..\Blender-Bench\runs) — override with -RunsDir.
# Provider keys are inherited from your environment and only needed to
# actually launch eval runs (browsing works without them): each route needs its
# own key - for anthropic/* contestants BLENDERBENCH_ANTHROPIC_API_KEY (a
# bench-only key, preferred) or else ANTHROPIC_API_KEY; for openai/*
# BLENDERBENCH_OPENAI_API_KEY (preferred) or else OPENAI_API_KEY; for google/*
# BLENDERBENCH_GOOGLE_API_KEY (preferred), GEMINI_API_KEY or GOOGLE_API_KEY
# (Gemini API), or BLENDERBENCH_GOOGLE_CLOUD_PROJECT (Vertex AI);
# OPENROUTER_API_KEY for everything else.

param(
    [string]$RunsDir = "",
    [int]$WebPort = 3001,
    [int]$ConsolePort = 8766,
    [switch]$WebOnly,
    [switch]$ConsoleOnly,
    [switch]$Lan,
    [switch]$Prod
)

$root = Split-Path -Parent $PSScriptRoot   # repo root (script lives in scripts\)

# Launchers started from Explorer or a long-running terminal can inherit a
# stale PATH. Merge the current registry values into this process before
# resolving tools, then pass absolute executable paths to child shells.
$pathEntries = @()
foreach ($scope in @("Machine", "User")) {
    $scopePath = [Environment]::GetEnvironmentVariable("Path", $scope)
    if ($scopePath) {
        $pathEntries += $scopePath -split ";"
    }
}
if ($env:Path) {
    $pathEntries += $env:Path -split ";"
}
$env:Path = ($pathEntries | Where-Object { $_ } | Select-Object -Unique) -join ";"

function Get-RequiredCommandPath([string]$Name) {
    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $command) {
        throw "Required command '$Name' was not found. Install it, then restart the launcher."
    }
    $command.Source
}

function ConvertTo-PowerShellLiteral([string]$Value) {
    "'" + $Value.Replace("'", "''") + "'"
}

# --- resolve the runs directory -------------------------------------------
if (-not $RunsDir) {
    $local = Join-Path $root "runs"
    $primary = Join-Path (Split-Path -Parent (Split-Path -Parent $root)) "Blender-Bench\runs"
    if ((Test-Path $local) -and (Get-ChildItem "$local\*\metrics.json" -ErrorAction SilentlyContinue)) {
        $RunsDir = $local
    } elseif (Test-Path $primary) {
        $RunsDir = (Resolve-Path $primary).Path
    } else {
        $RunsDir = $local
    }
}
Write-Host "repo root : $root"
Write-Host "runs dir  : $RunsDir"
if (-not $env:OPENROUTER_API_KEY) {
    Write-Host "note      : OPENROUTER_API_KEY not set - browsing works, launching runs of models other than anthropic/*, openai/* and google/* won't" -ForegroundColor Yellow
}
if (-not "$env:BLENDERBENCH_ANTHROPIC_API_KEY".Trim() -and -not "$env:ANTHROPIC_API_KEY".Trim()) {
    Write-Host "note      : neither BLENDERBENCH_ANTHROPIC_API_KEY nor ANTHROPIC_API_KEY set - browsing works, launching anthropic/* runs won't" -ForegroundColor Yellow
}
if (-not "$env:BLENDERBENCH_OPENAI_API_KEY".Trim() -and -not "$env:OPENAI_API_KEY".Trim()) {
    Write-Host "note      : neither BLENDERBENCH_OPENAI_API_KEY nor OPENAI_API_KEY set - browsing works, launching openai/* runs won't" -ForegroundColor Yellow
}
if (-not "$env:BLENDERBENCH_GOOGLE_API_KEY".Trim() -and -not "$env:GEMINI_API_KEY".Trim() -and -not "$env:GOOGLE_API_KEY".Trim() -and -not "$env:BLENDERBENCH_GOOGLE_CLOUD_PROJECT".Trim()) {
    Write-Host "note      : no Gemini API key and no BLENDERBENCH_GOOGLE_CLOUD_PROJECT set - browsing works, launching google/* runs won't" -ForegroundColor Yellow
}

function Test-PortFree([int]$Port) {
    -not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

# A Next dev server left over from an earlier session can keep the port while
# never answering (a wedged compile), and skipping the port then opens a page
# that never loads. If the listener is a Next dev server that does not answer
# within the timeout, stop its process tree so a fresh one can start.
function Clear-HungNextServer([int]$Port, [int]$TimeoutSec = 30) {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { return }
    try {
        Invoke-WebRequest "http://127.0.0.1:$Port/favicon.ico" -UseBasicParsing -TimeoutSec $TimeoutSec | Out-Null
        return
    } catch [System.Net.WebException] {
        if ($_.Exception.Response) { return }   # it answered, even if with an error status
    } catch {
        if ($_.Exception.Response) { return }
    }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)"
    if (-not $proc -or $proc.CommandLine -notmatch 'next[\\/]dist') {
        Write-Host "web       : port $Port is held by a process that does not answer (PID $($conn.OwningProcess)) and is not a Next server - stop it yourself" -ForegroundColor Red
        return
    }
    $top = $proc
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)"
    if ($parent -and $parent.CommandLine -match 'next[\\/]dist[\\/]bin[\\/]next') { $top = $parent }
    Write-Host "web       : Next server on port $Port (PID $($top.ProcessId)) did not answer in $TimeoutSec s - restarting it" -ForegroundColor Yellow
    & taskkill.exe /PID $top.ProcessId /T /F | Out-Null
    for ($i = 0; $i -lt 20 -and -not (Test-PortFree $Port); $i++) { Start-Sleep -Milliseconds 500 }
}

# --- LAN mode: bind host, LAN IP discovery, firewall ------------------------
$webBindHost = "127.0.0.1"
$lanIp = $null
if ($Lan) {
    $webBindHost = "0.0.0.0"
    # The LAN IPv4 is the source address of the default route's interface —
    # this skips virtual adapters (WSL/Hyper-V/VPN) that also carry IPv4s.
    $defaultRoute = Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue |
        Sort-Object RouteMetric | Select-Object -First 1
    if ($defaultRoute) {
        $lanIp = (Get-NetIPAddress -InterfaceIndex $defaultRoute.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike "169.254.*" } | Select-Object -First 1).IPAddress
    }
    if (-not $lanIp) {
        Write-Host "lan       : could not detect a LAN IPv4 - use ipconfig to find it" -ForegroundColor Yellow
    }

    # An existing program-scoped Node.js allow rule (the standard Windows
    # "Allow access" prompt) already covers the dev server — don't duplicate it.
    $nodeAllowed = Get-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -match "node" }
    $fwRuleName = "Blender-Bench LAN web ($WebPort)"
    if ($nodeAllowed) {
        Write-Host "firewall  : existing Node.js inbound allow rule found - no new rule needed" -ForegroundColor Green
    } elseif (-not (Get-NetFirewallRule -DisplayName $fwRuleName -ErrorAction SilentlyContinue)) {
        # Home Wi-Fi is often (mis)classified Public, so cover both profiles —
        # this only exposes the dev web port, nothing else.
        try {
            New-NetFirewallRule -DisplayName $fwRuleName -Direction Inbound -Action Allow `
                -Protocol TCP -LocalPort $WebPort -Profile @("Private", "Public") -ErrorAction Stop | Out-Null
            Write-Host "firewall  : added inbound rule '$fwRuleName' (Private+Public)" -ForegroundColor Green
        } catch {
            Write-Host "firewall  : no inbound rule for port $WebPort and this shell is not elevated." -ForegroundColor Yellow
            Write-Host "            From an ADMIN PowerShell, run once:" -ForegroundColor Yellow
            Write-Host "            New-NetFirewallRule -DisplayName '$fwRuleName' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $WebPort -Profile Private,Public" -ForegroundColor Yellow
        }
    }
}

# --- console (FastAPI, serves tasks/models/queue to the web Eval Lab) ------
if (-not $WebOnly) {
    if (Test-PortFree $ConsolePort) {
        $uvExe = ConvertTo-PowerShellLiteral (Get-RequiredCommandPath "uv.exe")
        $consoleCmd = "`$host.UI.RawUI.WindowTitle = 'bb-console :$ConsolePort'; " +
            "Set-Location '$root\apps\console'; " +
            "`$env:BENCH_REPO_ROOT = '$root'; " +
            "& $uvExe run uvicorn console.app:app --port $ConsolePort"
        Start-Process powershell -ArgumentList "-NoProfile", "-NoExit", "-Command", $consoleCmd
        Write-Host "console   : starting on http://127.0.0.1:$ConsolePort (new window)" -ForegroundColor Green
    } else {
        Write-Host "console   : port $ConsolePort already in use - skipped" -ForegroundColor Yellow
    }
}

# --- web (Next.js dev server with the operator Eval Lab enabled) -----------
if (-not $ConsoleOnly) {
    Clear-HungNextServer $WebPort
    if (Test-PortFree $WebPort) {
        $npmExe = ConvertTo-PowerShellLiteral (Get-RequiredCommandPath "npm.cmd")
        $webCmd = "`$host.UI.RawUI.WindowTitle = 'bb-web :$WebPort'; " +
            "Set-Location '$root\apps\web'; " +
            "`$env:PORT = '$WebPort'; " +
            "`$env:BENCH_DEV = '1'; " +
            "`$env:BENCH_RUNS_DIR = '$RunsDir'; " +
            "`$env:BENCH_CONSOLE_URL = 'http://127.0.0.1:$ConsolePort'; " +
            $(if ($Prod) {
                # Its own dist folder: never mixes with a site build (.next) or the dev server (.next-dev).
                "`$env:BENCH_NEXT_DIST_DIR = '.next-lab'; " +
                "& $npmExe run build; if (`$LASTEXITCODE -ne 0) { Write-Host 'build failed - see above' -ForegroundColor Red; return }; " +
                "& $npmExe run start -- --hostname $webBindHost --port $WebPort"
            } else {
                "& $npmExe run dev -- --hostname $webBindHost"
            })
        Start-Process powershell -ArgumentList "-NoProfile", "-NoExit", "-Command", $webCmd
        $mode = if ($Prod) { "production build (building first, a few minutes)" } else { "dev server" }
        Write-Host "web       : starting $mode on http://127.0.0.1:$WebPort (new window)" -ForegroundColor Green
    } else {
        Write-Host "web       : port $WebPort already in use - skipped" -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "Eval Lab  : http://127.0.0.1:$WebPort/dev/evals"
Write-Host "Tasks     : http://127.0.0.1:$WebPort/dev/tasks"
Write-Host "Site      : http://127.0.0.1:$WebPort/"
Write-Host "Console   : http://127.0.0.1:$ConsolePort/"
if ($Lan -and $lanIp) {
    Write-Host ""
    Write-Host "=== PHONE (same Wi-Fi) ===" -ForegroundColor Cyan
    Write-Host "Site      : http://${lanIp}:$WebPort/" -ForegroundColor Cyan
    Write-Host "Vote      : http://${lanIp}:$WebPort/vote" -ForegroundColor Cyan
    Write-Host "Eval Lab  : http://${lanIp}:$WebPort/dev/evals" -ForegroundColor Cyan
}
