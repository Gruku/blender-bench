# User intent: one command ships the current checkout to every runner within a minute or two, never interrupting
# a running eval: a package-only update normally, a full exe release only when the Rust app's version was bumped.
# Run from PowerShell (5.1 or 7), not Git Bash. Tokens come from ~/.blender-bench/hub.toml and are never printed.
[CmdletBinding()]
param(
    # Publish even if tracked files have uncommitted changes (they ship under HEAD's revision).
    [switch]$AllowDirty,
    # Build and stage everything, print what would be uploaded; no upload, no notify.
    [switch]$DryRun,
    [string]$HubUrl = $env:BB_HUB_URL,
    [string]$Vps = $env:BB_SSH_HOST,
    [string]$RemoteDir = $env:BB_REMOTE_DIR,
    [string]$SshKey = $env:BB_SSH_KEY,
    [string]$HubConfig = (Join-Path $HOME ".blender-bench\hub.toml"),
    [string]$ScratchRoot = $env:BB_SCRATCH_ROOT
)

if (-not ($HubUrl -and $Vps -and $RemoteDir -and $SshKey -and $ScratchRoot)) {
    throw "Configure runner publishing as described in README.md before publishing."
}
$ErrorActionPreference = "Stop"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$root = Split-Path -Parent $PSScriptRoot
$runnerDir = Join-Path $root "apps\runner"
$HubUrl = $HubUrl.TrimEnd("/")

function Step([string]$text) { Write-Host "== $text" -ForegroundColor Cyan }

# --- source state -------------------------------------------------------------
# Only runner-shipped code (scripts/runner-package-paths.json code + exe) blocks a publish; tasks/ and
# contestants.yaml sync live, and unrelated files (votes.jsonl, .taskmaster) never ship.
$pathSets = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot "runner-package-paths.json")) | ConvertFrom-Json
$shippedPaths = @($pathSets.code) + @($pathSets.exe) + @($pathSets.control)
$dirty = & git -C $root status --porcelain --untracked-files=all -- $shippedPaths
if ($LASTEXITCODE -ne 0) { throw "git status failed in $root" }
if ($dirty -and -not $AllowDirty) {
    throw "Runner code paths have uncommitted changes. Commit first, or pass -AllowDirty.`n$($dirty -join "`n")"
}
$rev = (& git -C $root rev-parse HEAD).Trim()
$short = $rev.Substring(0, 12)
if ($dirty) {
    Write-Host "WARNING: uncommitted changes ship under revision $short; runners already on $short will not re-extract." -ForegroundColor Yellow
}

$cargoToml = Get-Content -LiteralPath (Join-Path $runnerDir "Cargo.toml")
$versionLine = $cargoToml | Where-Object { $_ -match '^version\s*=\s*"([^"]+)"' } | Select-Object -First 1
if (-not $versionLine) { throw "No version in apps/runner/Cargo.toml" }
$null = $versionLine -match '^version\s*=\s*"([^"]+)"'
$localVersion = $Matches[1]

$operatorToken = $null
if (Test-Path -LiteralPath $HubConfig) {
    foreach ($line in Get-Content -LiteralPath $HubConfig) {
        if ($line -match '^\s*operator_token\s*=\s*"([^"]+)"') { $operatorToken = $Matches[1]; break }
    }
}
if (-not $operatorToken) { throw "No operator_token in $HubConfig" }
$authHeaders = @{ "X-Blender-Bench-Token" = $operatorToken }

$out = Join-Path $ScratchRoot ("publish\" + $short)
$updates = Join-Path $out "updates"
New-Item -ItemType Directory -Force -Path $updates | Out-Null
# A rerun at the same revision starts from an empty staging folder (files only; it never has subfolders).
Get-ChildItem -LiteralPath $updates -File | Remove-Item -Force

# --- build --------------------------------------------------------------------
Step "cargo build --release (bench-runner $localVersion)"
$env:CARGO_TARGET_DIR = Join-Path $ScratchRoot "cargo-target"
. (Join-Path $PSScriptRoot "use-cargo.ps1")
& cargo build --release --manifest-path (Join-Path $runnerDir "Cargo.toml")
if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
$exe = Join-Path $env:CARGO_TARGET_DIR "release\bench-runner.exe"

Step "runner package at $short"
$zip = Join-Path $out "runner.zip"
$archiveArgs = @{ AgentExe = $exe; OutputPath = $zip }
if ($AllowDirty) { $archiveArgs["AllowUncommitted"] = $true }
& (Join-Path $PSScriptRoot "build-runner-archive.ps1") @archiveArgs

# --- what the hub has now -------------------------------------------------------
Step "hub latest.json"
$latestPath = Join-Path $updates "latest.json"
$remote = $null
try {
    Invoke-WebRequest -UseBasicParsing -Uri "$HubUrl/updates/latest.json" -Headers $authHeaders -OutFile $latestPath
    $remote = [System.IO.File]::ReadAllText($latestPath) | ConvertFrom-Json
    $remoteRev = "none"
    if ($remote.package_revision) { $remoteRev = $remote.package_revision.Substring(0, [Math]::Min(12, $remote.package_revision.Length)) }
    Write-Host "  published: exe $($remote.version), package $remoteRev"
} catch {
    $status = 0
    if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
    if ($status -ne 404) { throw "Could not read $HubUrl/updates/latest.json: $($_.Exception.Message)" }
    Write-Host "  hub publishes nothing yet"
    if (Test-Path -LiteralPath $latestPath) { Remove-Item -LiteralPath $latestPath -Force }
}

$full = (-not $remote) -or ([version]$localVersion -gt [version]$remote.version)
$uploads = @()
if ($full) {
    Step "full release: exe $localVersion + package $short"
    & $exe make-release $exe $updates --package $zip | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "make-release failed" }
    $uploads += Join-Path $updates "bench-runner-$localVersion.exe"
} else {
    if ([version]$localVersion -lt [version]$remote.version) {
        Write-Host "WARNING: hub exe $($remote.version) is newer than this checkout's $localVersion; shipping the package only." -ForegroundColor Yellow
    }
    Step "package-only: $short (exe stays $($remote.version))"
    & $exe publish-package $zip $updates | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "publish-package failed" }
}
$manifest = [System.IO.File]::ReadAllText($latestPath) | ConvertFrom-Json
# Zip and exe first, latest.json last, so no runner ever sees a manifest pointing at a missing file.
$uploads = @((Join-Path $updates $manifest.package)) + $uploads + @($latestPath)

Step "uploads -> ${Vps}:$RemoteDir"
foreach ($file in $uploads) {
    $item = Get-Item -LiteralPath $file
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host ("  {0,-48} {1,12:N0} bytes  sha256 {2}" -f $item.Name, $item.Length, $hash.Substring(0, 16))
}
Write-Host "  latest.json:"
[System.IO.File]::ReadAllText($latestPath) -split "`n" | ForEach-Object { Write-Host "    $_" }

if ($DryRun) {
    Write-Host "Dry run: nothing uploaded, no runners notified. Staged in $updates" -ForegroundColor Yellow
    return
}

# --- ship -----------------------------------------------------------------------
$scp = Join-Path $env:SystemRoot "System32\OpenSSH\scp.exe"
foreach ($file in $uploads) {
    & $scp -q -i $SshKey $file "${Vps}:$RemoteDir"
    if ($LASTEXITCODE -ne 0) { throw "scp failed for $file" }
}
Write-Host "  uploaded $($uploads.Count) files" -ForegroundColor Green

Step "notify runners"
try {
    $result = Invoke-RestMethod -Method Post -Uri "$HubUrl/api/notify-update" -Headers $authHeaders
    Write-Host "  notified: $($result.notified -join ', ')"
    if ($result.skipped) {
        Write-Host "  skipped (pre-0.2 agents; they pick up exe releases on their own timer): $($result.skipped -join ', ')" -ForegroundColor Yellow
    }
} catch {
    # Files are already live; runners still find them on their hourly check.
    Write-Host "WARNING: notify failed ($($_.Exception.Message)); runners will pick the update up on their next check." -ForegroundColor Yellow
}
Write-Host "Published $short" -ForegroundColor Green
