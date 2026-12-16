# User intent: the dev station keeps splats off the small C: drive by default. This fills ONE gap in
# ~/.blender-bench/station.toml (splat_work_dir = D:\bench-splat, only when D: exists) and never overwrites anything
# the user set; a missing config is created for the primary checkout. Called by install-station.ps1.
param(
    [string]$Root = "",
    [string]$Config = "",
    [string]$DataDrive = "D:\",
    [string]$WorkDir = ""
)
$ErrorActionPreference = "Stop"
if (-not $Root) { $Root = Split-Path -Parent $PSScriptRoot }
if (-not $Config) { $Config = Join-Path $env:USERPROFILE ".blender-bench\station.toml" }
if (-not $WorkDir) { $WorkDir = Join-Path $DataDrive "bench-splat" }
if (-not (Test-Path -LiteralPath $DataDrive)) { return }

$line = "splat_work_dir = '" + $WorkDir + "'"
$utf8 = New-Object System.Text.UTF8Encoding($false)
if (Test-Path -LiteralPath $Config) {
    $text = Get-Content -LiteralPath $Config -Raw
    if ($text -notmatch '(?m)^\s*splat_work_dir\s*=') {
        # Top-level keys must come before any [table], so the line goes first.
        [System.IO.File]::WriteAllText($Config, $line + "`r`n" + $text, $utf8)
        Write-Host "added $line to $Config"
    }
} else {
    # A new config needs its checkout: the primary one, even when this runs from a worktree.
    $common = $null
    $ErrorActionPreference = "Continue"  # git's stderr (not a repo) must not become a terminating error in 5.1
    try { $common = (& git -C $Root rev-parse --path-format=absolute --git-common-dir 2>$null) } catch { $common = $null }
    $ErrorActionPreference = "Stop"
    if ($LASTEXITCODE -ne 0) { $common = $null }
    $checkout = $Root
    if ($common) { $checkout = Split-Path -Parent ([string]$common).Trim() }
    New-Item -ItemType Directory -Force (Split-Path -Parent $Config) | Out-Null
    [System.IO.File]::WriteAllText($Config, "checkout = '" + $checkout + "'`r`n" + $line + "`r`n", $utf8)
    Write-Host "wrote $Config (checkout $checkout, $line)"
}
