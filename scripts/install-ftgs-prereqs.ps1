# User intent: the 4D-splat trainer compiles gsplat's CUDA code on the runner, which needs the CUDA toolkit and the MSVC C++
# build tools. Both are system software that only an administrator can install, and bench-runner starts unelevated (nobody
# is at the runner PC to answer a UAC prompt), so a person runs THIS script once, from an elevated PowerShell on the runner.
# After that, the 4D probe job installs everything else (install-ftgs.ps1) with no administrator.
# Usage (PowerShell started with "Run as administrator"):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-ftgs-prereqs.ps1 [-DryRun]
#   -DryRun  report what is present and what would be installed; change nothing (works without administrator).
# Idempotent: what is already installed is left alone. Pure ASCII, Windows PowerShell 5.1 safe.
# CUDA is installed TOOLKIT-ONLY: winget's --override passes NVIDIA's own silent-install subpackage list (CUDA Installation
# Guide for Windows 12.8, "Silent Installation", Table 2) plus -n (no automatic reboot). The display driver subpackage
# (Display.Driver) is never installed here: replacing the GPU driver on a remote PC would need a reboot nobody can do.
# MSVC: the VCTools workload only, --quiet --wait --norestart.
param([string]$Root = "", [switch]$DryRun)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if (-not $Root) {
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot "apps\console")) { $Root = $PSScriptRoot } else { $Root = Split-Path -Parent $PSScriptRoot }
}
$Root = [System.IO.Path]::GetFullPath($Root)
$MinFreeGb = 12
$did = New-Object System.Collections.ArrayList

function Say([string]$m) { Write-Host ("[ftgs-prereqs] " + $m) -ForegroundColor Cyan }
function Is-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$manifestPath = Join-Path $Root "runner-tools.json"
if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $Root "scripts\runner-tools.json" }
if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $PSScriptRoot "runner-tools.json" }
$spec = (Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).tools.ftgs
if (-not $spec) { throw "runner-tools.json has no ftgs tool." }
$cudaWinget = [string]$spec.cuda.winget_id
$cudaVersion = [string]$spec.cuda.version
$components = @($spec.cuda.components)
$msvcWinget = [string]$spec.msvc.winget_id
$msvcWorkload = [string]$spec.msvc.workload
if ($components.Count -eq 0) { throw "runner-tools.json lists no CUDA toolkit components." }
foreach ($c in $components) { if ($c -match 'Display|Driver') { throw "refusing to install '$c': the display driver is never installed by this script." } }

function Cuda-Ok([string]$dir) {
    $nvcc = Join-Path $dir "bin\nvcc.exe"
    if (-not (Test-Path -LiteralPath $nvcc)) { return $false }
    try { $o = (& $nvcc --version 2>&1 | Out-String) } catch { return $false }
    if ($o -match 'release (\d+)\.(\d+)') { return ([int]$Matches[1] -eq 12 -and [int]$Matches[2] -ge 8) }
    return $false
}
function Find-Cuda {
    $base = Join-Path $env:ProgramFiles "NVIDIA GPU Computing Toolkit\CUDA"
    if (-not (Test-Path -LiteralPath $base)) { return $null }
    $best = $null; $bestV = $null
    foreach ($d in (Get-ChildItem -LiteralPath $base -Directory -Filter "v*" -ErrorAction SilentlyContinue)) {
        try { $v = [version]($d.Name.TrimStart('v')) } catch { continue }
        if ($v.Major -ne 12 -or $v.Minor -lt 8) { continue }
        if (-not (Cuda-Ok $d.FullName)) { continue }
        if (-not $bestV -or $v -gt $bestV) { $best = $d.FullName; $bestV = $v }
    }
    return $best
}
function Find-Vcvars {
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    $vswhere = Join-Path $pf86 "Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path -LiteralPath $vswhere)) { return $null }
    $inst = (& $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | Select-Object -First 1)
    if (-not $inst) { return $null }
    $bat = Join-Path $inst "VC\Auxiliary\Build\vcvars64.bat"
    if (Test-Path -LiteralPath $bat) { return $bat } else { return $null }
}
function Winget-Run([string[]]$argsList) {
    & $winget.Source @argsList
    # 0 = installed; -1978335189 (0x8A15002B) = already installed / nothing to do; 3010 = installed, reboot pending
    if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189 -and $LASTEXITCODE -ne 3010) { throw "winget failed (exit $LASTEXITCODE)." }
    if ($LASTEXITCODE -eq 3010) { [void]$did.Add("a reboot is pending (installer exit 3010); reboot when convenient") }
}

# --- preflight ---------------------------------------------------------------------------------------------------
$smi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
if (-not $smi) { throw "nvidia-smi not found: this PC has no NVIDIA driver, so the 4D trainer cannot run here. Nothing installed." }
Say ("GPU: " + ((& $smi.Source --query-gpu=name,memory.total,driver_version --format=csv,noheader) -join "; ") + " (the driver is left alone)")
$cuda = Find-Cuda
$vcvars = Find-Vcvars
if ($cuda) { Say "CUDA toolkit already installed: $cuda" } else { Say "CUDA toolkit 12.8+: not installed" }
if ($vcvars) { Say "MSVC build tools already installed: $vcvars" } else { Say "MSVC C++ build tools: not installed" }
if ($cuda -and $vcvars) { Say "nothing to do: both prerequisites are present."; exit 0 }

$winget = Get-Command winget.exe -ErrorAction SilentlyContinue
if (-not $winget) { throw "WinGet is not available on this PC; install the missing piece by hand (see runner-tools.json, tool ftgs)." }
$sysDrive = $env:SystemDrive.TrimEnd(':')
$freeGb = [math]::Round((Get-PSDrive -Name $sysDrive).Free / 1GB, 1)
Say ("free space on " + $sysDrive + ": " + $freeGb + " GB (needs about " + $MinFreeGb + " GB)")

if ($DryRun) {
    if (-not $cuda) { Say ("would: winget install " + $cudaWinget + " " + $cudaVersion + " with --override '-s -n " + ($components -join ' ') + " (each with the _12.8 suffix)' (toolkit only, no display driver, no reboot)") }
    if (-not $vcvars) { Say ("would: winget install " + $msvcWinget + " with --override '--quiet --wait --norestart --add " + $msvcWorkload + " --includeRecommended'") }
    Say "dry run: nothing was changed."
    exit 0
}
if (-not (Is-Admin)) {
    throw "this script installs system software and must run as Administrator. Open PowerShell with 'Run as administrator' and run it again. Nothing was installed."
}
if ($freeGb -lt $MinFreeGb) { throw ("only " + $freeGb + " GB free on " + $sysDrive + ": ; the CUDA toolkit and the build tools need about " + $MinFreeGb + " GB. Free some space and rerun.") }

# --- CUDA toolkit, toolkit-only -------------------------------------------------------------------------------------
if (-not $cuda) {
    # resolve the newest published 12.8.x (winget lists the versions it knows); fall back to the manifest's pin
    $ver = $cudaVersion
    try {
        $listed = (& $winget.Source show --id $cudaWinget -e --versions --accept-source-agreements 2>&1 | Out-String) -split "\r?\n" |
            ForEach-Object { $_.Trim() } | Where-Object { $_ -match ('^' + [regex]::Escape($cudaVersion) + '(\.\d+)*$') }
        if ($listed) { $ver = ($listed | Sort-Object { [version]$_ } -Descending | Select-Object -First 1) }
    } catch { }
    $suffix = ($ver.Split('.')[0..1]) -join '.'
    $names = ($components | ForEach-Object { $_.ToString() + "_" + $suffix }) -join ' '
    $override = "-s -n " + $names
    Say ("installing the CUDA toolkit " + $ver + ", toolkit components only (about 2-3 GB, 10-20 min): " + $names)
    Winget-Run @("install", "--id", $cudaWinget, "-e", "--version", $ver, "--accept-package-agreements", "--accept-source-agreements", "--override", $override)
    $cuda = Find-Cuda
    if (-not $cuda) { throw "the CUDA installer finished but no working 12.8+ nvcc is under Program Files (nvcc --version failed); check 'winget show $cudaWinget --versions'." }
    [void]$did.Add("installed CUDA toolkit " + $ver + " at " + $cuda + " (toolkit components only)")
}
# --- MSVC C++ build tools ----------------------------------------------------------------------------------------------
if (-not $vcvars) {
    Say "installing the MSVC C++ build tools, VCTools workload only (about 4-7 GB, 15-30 min)"
    Winget-Run @("install", "--id", $msvcWinget, "-e", "--accept-package-agreements", "--accept-source-agreements", "--override", ("--quiet --wait --norestart --add " + $msvcWorkload + " --includeRecommended"))
    $vcvars = Find-Vcvars
    if (-not $vcvars) { throw "the Build Tools installer finished but vswhere sees no C++ x64 tools; a reboot may be pending." }
    [void]$did.Add("installed the MSVC C++ build tools: " + $vcvars)
}
Say "done:"
foreach ($d in $did) { Say ("  - " + $d) }
Say "Next: queue the 4D probe from Eval Lab. It installs the Python side by itself, no administrator needed."
exit 0
