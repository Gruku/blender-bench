# Start only the local Next.js operator UI. The Python/Blender runner may live
# on another PC and is selected from /dev/evals -> RUNNER CONNECTION.
[CmdletBinding()]
param(
    [int]$Port = 3000,
    [switch]$SkipInstall,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$Root = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$WebDir = Join-Path $Root "apps\web"
$PackageJson = Join-Path $WebDir "package.json"

if (-not (Test-Path -LiteralPath $PackageJson)) {
    throw "Could not find apps\web\package.json under $Root."
}
if ($Port -lt 1024 -or $Port -gt 65535) {
    throw "Port must be between 1024 and 65535."
}

$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npm) {
    throw "Node.js/npm is required to run the local UI."
}

if ($CheckOnly) {
    Write-Host "UI-only launcher OK" -ForegroundColor Green
    Write-Host "  repo : $Root"
    Write-Host "  npm  : $($npm.Source)"
    Write-Host "  URL  : http://127.0.0.1:$Port/dev/evals"
    exit 0
}

Push-Location $WebDir
try {
    if (-not $SkipInstall -and -not (Test-Path -LiteralPath (Join-Path $WebDir "node_modules\.bin\next.cmd"))) {
        Write-Host "Installing web UI dependencies..." -ForegroundColor Cyan
        & $npm.Source install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)." }
    }

    $env:BENCH_DEV = "1"
    $env:BENCH_REPO_ROOT = $Root
    $env:PORT = [string]$Port

    Write-Host "Starting web UI only; no local Python backend will be launched." -ForegroundColor Green
    Write-Host "Open http://127.0.0.1:$Port/dev/evals"
    if ($env:BENCH_CONSOLE_URL) {
        Write-Warning "BENCH_CONSOLE_URL is set and overrides the connection saved in the UI for this process."
    }
    & $npm.Source run dev -- --hostname 127.0.0.1 --port $Port
} finally {
    Pop-Location
}
