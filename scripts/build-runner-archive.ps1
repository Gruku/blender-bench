# Build the portable Windows runner ZIP from an integrated, clean source tree.
[CmdletBinding()]
param(
    [string]$SourceRoot = "",
    [string]$OutputPath = "",
    [switch]$AllowUncommitted,
    # bench-runner.exe to ship at the package root, so a new machine is "extract, double-click".
    [string]$AgentExe = ""
)

$ErrorActionPreference = "Stop"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (-not $SourceRoot) { $SourceRoot = Split-Path -Parent $PSScriptRoot }
$SourceRoot = [System.IO.Path]::GetFullPath($SourceRoot)
if (-not $OutputPath) {
    $OutputPath = Join-Path $SourceRoot "dist\blender-bench-runner-windows.zip"
}
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)

# User intent: scripts/runner-package-paths.json is the one list of what ships to runners; the drift
# check in Eval Lab and the dirty checks here and in publish-runner.ps1 all read it.
$pathsFile = Join-Path $PSScriptRoot "runner-package-paths.json"
$pathSets = [System.IO.File]::ReadAllText($pathsFile) | ConvertFrom-Json
$dirtyPaths = @($pathSets.code) + @($pathSets.exe) + @($pathSets.control)
$secretGlobs = @($pathSets.secret_globs)
$secretAllow = @($pathSets.secret_allow)

# Only code paths must be committed: tasks/ and contestants.yaml sync live to runners, and the package
# carries the working tree's copy of them.
$sourceDirty = & git -C $SourceRoot status --porcelain --untracked-files=all -- $dirtyPaths
if ($LASTEXITCODE -ne 0) { throw "Could not inspect the source Git worktree." }
if (-not $AllowUncommitted) {
    if ($sourceDirty) {
        throw "Runner code paths have uncommitted changes. Commit/integrate them before building, or pass -AllowUncommitted for a deliberate development snapshot."
    }
}

$tempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$staging = Join-Path $tempBase ("blender-bench-runner-" + [guid]::NewGuid().ToString("N"))
$package = Join-Path $staging "package"
$stagingFull = [System.IO.Path]::GetFullPath($staging)
$tempPrefix = $tempBase.TrimEnd("\") + "\"
if (-not $stagingFull.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to stage outside the system temporary directory: $stagingFull"
}

function Copy-RuntimeFile([string]$RelativeSource, [string]$RelativeDestination = "") {
    if (-not $RelativeDestination) { $RelativeDestination = $RelativeSource }
    $source = Join-Path $SourceRoot $RelativeSource
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "Missing runner input: $RelativeSource"
    }
    $destination = Join-Path $package $RelativeDestination
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath $source -Destination $destination
}

function Copy-RuntimeTree([string]$RelativeSource, [string]$RelativeDestination = "") {
    if (-not $RelativeDestination) { $RelativeDestination = $RelativeSource }
    $source = [System.IO.Path]::GetFullPath((Join-Path $SourceRoot $RelativeSource))
    if (-not (Test-Path -LiteralPath $source -PathType Container)) {
        throw "Missing runner input tree: $RelativeSource"
    }
    $prefix = $source.TrimEnd("\") + "\"
    foreach ($file in Get-ChildItem -LiteralPath $source -File -Recurse) {
        $relative = $file.FullName.Substring($prefix.Length)
        if ($relative -match '(^|[\\/])(__pycache__|\.pytest_cache|\.venv|node_modules|\.runner)([\\/]|$)') { continue }
        # Git-ignored secrets and junk never ship (the dirty check ignores ignored files); nothing the package needs matches these.
        if (($secretAllow -notcontains $file.Name) -and ($secretGlobs | Where-Object { $file.Name -like $_ })) { continue }
        if ($file.Name -like "*.pyc" -or $file.Name -like "*.pyo") { continue }
        $destination = Join-Path (Join-Path $package $RelativeDestination) $relative
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
        Copy-Item -LiteralPath $file.FullName -Destination $destination
    }
}

try {
    New-Item -ItemType Directory -Force -Path $package | Out-Null

    Copy-RuntimeTree "apps/console/console"
    Copy-RuntimeFile "apps/console/pyproject.toml"
    Copy-RuntimeFile "apps/console/uv.lock"
    Copy-RuntimeFile "apps/console/README.md"
    Copy-RuntimeTree "harness/blenderbench"
    Copy-RuntimeFile "harness/vendor/blender_mcp_official/ORIGIN.md"
    Copy-RuntimeFile "harness/pyproject.toml"
    Copy-RuntimeFile "harness/uv.lock"
    Copy-RuntimeFile "harness/config.toml"
    Copy-RuntimeFile "harness/contestants.yaml"
    Copy-RuntimeFile "LICENSE"
    Copy-RuntimeFile "LICENSE-DATA"
    Copy-RuntimeFile "apps/runner/assets/fonts/DMSans-OFL.txt"
    Copy-RuntimeFile "apps/runner/assets/fonts/JetBrainsMono-OFL.txt"
    Copy-RuntimeTree "tasks"
    Copy-RuntimeFile "tools/glb-optimize/package.json"
    Copy-RuntimeFile "tools/glb-optimize/package-lock.json"
    Copy-RuntimeFile "tools/glb-optimize/optimize.mjs"
    # The splat job (harness/blenderbench/splat.py): Blender-side scripts + the pinned converter lock.
    # Explicit paths (no loop variable): runner-package-paths.json is checked against these lines by
    # apps/web/lib/runnerDrift.test.ts. render_views.py imports view_planner.py from its own directory.
    Copy-RuntimeFile "tools/splat-spike/render_views.py"
    Copy-RuntimeFile "tools/splat-spike/sky_shell.py"
    Copy-RuntimeFile "tools/splat-spike/plan_quality.py"
    Copy-RuntimeFile "tools/splat-spike/render_keys.py"
    Copy-RuntimeFile "tools/splat-spike/splat_error.py"
    Copy-RuntimeFile "tools/splat-spike/view_planner.py"
    Copy-RuntimeFile "tools/splat-spike/anchor_views.py"
    Copy-RuntimeFile "tools/splat-spike/plan_quality.py"
    Copy-RuntimeFile "tools/splat-spike/sky_shell.py"
    Copy-RuntimeFile "tools/splat-spike/sky_equirect.py"
    Copy-RuntimeFile "tools/splat-spike/eval_dataset.py"
    Copy-RuntimeFile "tools/splat-spike/score_heldout.py"
    Copy-RuntimeFile "tools/splat-spike/scene_model.py"
    Copy-RuntimeFile "tools/splat-spike/probe_views.py"
    Copy-RuntimeFile "tools/splat-spike/splat_floaters.py"
    Copy-RuntimeFile "tools/splat-spike/montage.py"
    # The splat-4d-probe job (harness/blenderbench/splat4d_probe.py): Blender-side video render + init points, and the
    # helpers that run in the opt-in ftgs venv.
    Copy-RuntimeFile "tools/splat-spike/render_video.py"
    Copy-RuntimeFile "tools/splat-spike/export_init.py"
    Copy-RuntimeFile "tools/splat-spike/flatten_rgba.py"
    Copy-RuntimeFile "tools/splat-spike/blank_psnr.py"
    Copy-RuntimeFile "tools/splat-spike/framespec.py"
    Copy-RuntimeFile "tools/splat-spike/ftgs_env_check.py"
    Copy-RuntimeFile "tools/splat-spike/ftgs_otter_fg.json"
    # The splat-4d job (harness/blenderbench/splat4d.py): eval videos and the SOG export, in the ftgs venv.
    Copy-RuntimeFile "tools/splat-spike/ftgs_video.py"
    Copy-RuntimeFile "tools/splat-spike/ftgs_export_ply.py"
    Copy-RuntimeFile "tools/splat-spike/ftgs_train.py"
    Copy-RuntimeFile "tools/splat-transform/package.json"
    Copy-RuntimeFile "tools/splat-transform/package-lock.json"
    Copy-RuntimeFile "scripts/setup-and-start-runner.ps1" "setup-and-start-runner.ps1"
    Copy-RuntimeFile "scripts/runner-tools.json" "runner-tools.json"
    Copy-RuntimeFile "scripts/install-runner-tools.ps1" "install-runner-tools.ps1"
    Copy-RuntimeFile "scripts/install-ftgs.ps1" "install-ftgs.ps1"
    Copy-RuntimeFile "scripts/install-ftgs-prereqs.ps1" "install-ftgs-prereqs.ps1"
    Copy-RuntimeFile "scripts/start-runner.cmd" "start-runner.cmd"
    Copy-RuntimeFile "scripts/runner-task-entry.ps1" "runner-task-entry.ps1"
    Copy-RuntimeFile "scripts/register-runner-task.ps1" "register-runner-task.ps1"
    Copy-RuntimeFile "scripts/runner-ctl.ps1" "runner-ctl.ps1"
    Copy-RuntimeFile "scripts/runner-lan-enable.ps1" "runner-lan-enable.ps1"
    Copy-RuntimeFile "docs/runner/README.md" "README.md"
    New-Item -ItemType Directory -Force -Path (Join-Path $package "runs"), (Join-Path $package "data") | Out-Null
    if ($AgentExe) {
        if (-not (Test-Path -LiteralPath $AgentExe -PathType Leaf)) { throw "AgentExe not found: $AgentExe" }
        Copy-Item -LiteralPath $AgentExe -Destination (Join-Path $package "bench-runner.exe")
    }

    $revision = "unknown"
    try {
        $revision = (& git -C $SourceRoot rev-parse HEAD).Trim()
    } catch {}
    $files = @(
        Get-ChildItem -LiteralPath $package -File -Recurse |
            Sort-Object FullName |
            ForEach-Object {
                [ordered]@{
                    path = $_.FullName.Substring(($package.TrimEnd("\") + "\").Length).Replace("\", "/")
                    bytes = $_.Length
                    sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
                }
            }
    )
    $manifest = [ordered]@{
        format = 1
        product = "blender-bench-runner-windows"
        built_at_utc = [DateTime]::UtcNow.ToString("o")
        source_revision = $revision
        source_dirty = [bool]$sourceDirty
        file_count = $files.Count
        files = $files
    }
    [System.IO.File]::WriteAllText(
        (Join-Path $package "manifest.json"),
        (($manifest | ConvertTo-Json -Depth 6) + [Environment]::NewLine),
        $Utf8NoBom
    )

    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutputPath) | Out-Null
    if (Test-Path -LiteralPath $OutputPath -PathType Leaf) {
        Remove-Item -LiteralPath $OutputPath -Force
    }
    Compress-Archive -Path (Join-Path $package "*") -DestinationPath $OutputPath -CompressionLevel Optimal

    $archive = Get-Item -LiteralPath $OutputPath
    $hash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "Runner archive built" -ForegroundColor Green
    Write-Host "  path   : $($archive.FullName)"
    Write-Host "  bytes  : $($archive.Length)"
    Write-Host "  sha256 : $hash"
} finally {
    if (Test-Path -LiteralPath $stagingFull -PathType Container) {
        Remove-Item -LiteralPath $stagingFull -Recurse -Force
    }
}
