# User intent: the runner's pinned tools (portable Node, GLB optimizer, Brush, splat-transform) are installed by ONE
# script, shared by the runner setup (dot-sourced) and the dev-PC station (standalone), so every PC that runs evals
# can make splats. Advisory: a failed optional tool warns and never blocks the console.
# Standalone: powershell -NoProfile -ExecutionPolicy Bypass -File install-runner-tools.ps1 [-Root <repo or package root>] [-Ftgs]
#   -Ftgs  also install the opt-in 4D-splat trainer's venv (several GB: PyTorch, openftgs, gsplat; install-ftgs.ps1). It needs the CUDA toolkit
#          and MSVC build tools first: a person runs install-ftgs-prereqs.ps1 once from an elevated PowerShell.
#          Never part of the default install: the first splat-4d-probe job installs it when it is needed.
# Dot-sourced: the caller must have set $Root (and may set $BlenderExe); then call Invoke-RunnerToolsInstall.
# Pure ASCII, Windows PowerShell 5.1 safe. No param block on purpose: a param block would reset the caller's $Root
# when dot-sourced, so the standalone -Root is read from $args.

$ToolsStandalone = ($MyInvocation.InvocationName -ne '.')
if ($ToolsStandalone) {
    $ErrorActionPreference = "Stop"
    $toolsRootArg = ""
    $WithFtgs = $false
    for ($i = 0; $i -lt $args.Count; $i++) {
        if ($args[$i] -eq "-Root" -and ($i + 1) -lt $args.Count) { $toolsRootArg = [string]$args[$i + 1]; $i++ }
        elseif ($args[$i] -eq "-Ftgs") { $WithFtgs = $true }
        else { [Console]::Error.WriteLine("install-runner-tools.ps1: unknown argument '$($args[$i])'. Usage: -File install-runner-tools.ps1 [-Root <repo or package root>] [-Ftgs]"); exit 2 }
    }
    if (-not $toolsRootArg) {
        # Repo checkout: scripts\ is under the root; runner package: this file sits at the root.
        if (Test-Path -LiteralPath (Join-Path $PSScriptRoot "apps\console")) { $toolsRootArg = $PSScriptRoot } else { $toolsRootArg = Split-Path -Parent $PSScriptRoot }
    }
    if (-not (Test-Path -LiteralPath $toolsRootArg -PathType Container)) {
        [Console]::Error.WriteLine("install-runner-tools.ps1: -Root '$toolsRootArg' is not a folder."); exit 2
    }
    $Root = [System.IO.Path]::GetFullPath($toolsRootArg)
    $BlenderExe = ""
}

# Web-optimized GLB companions (bench optimize-glb) need Node + the locked glTF-Transform
# install. Advisory: the run pipeline records a failed optimize and carries on, so nothing
# here may block console start. Node is a pinned PORTABLE zip under .runner\tools\node,
# never winget (its per-machine MSI prompts for UAC, which hangs an unattended runner).
# Pins come from runner-tools.json (the single manifest; also read by the console's capabilities).
$ToolsManifestPath = Join-Path $Root "runner-tools.json"
if (-not (Test-Path -LiteralPath $ToolsManifestPath)) { $ToolsManifestPath = Join-Path $Root "scripts/runner-tools.json" }
# A root without its own copy (the station's console root can be a scratch folder) uses the manifest next to this script.
if (-not (Test-Path -LiteralPath $ToolsManifestPath)) { $ToolsManifestPath = Join-Path $PSScriptRoot "runner-tools.json" }
$ToolsManifest = $null
try { $ToolsManifest = (Get-Content -LiteralPath $ToolsManifestPath -Raw | ConvertFrom-Json).tools } catch { Write-Warning "runner-tools.json unreadable ($_); using built-in Node pin." }
if ($ToolsManifest -and $ToolsManifest.node) {
    $NodePortableVersion = "v" + $ToolsManifest.node.version
    $NodePortableSha256 = $ToolsManifest.node.sha256
} else {
    $NodePortableVersion = "v22.14.0"
    $NodePortableSha256 = "55b639295920b219bb2acbcfa00f90393a2789095b7323f79475c9f34795f217"
}
# One installer for every pinned zip tool (Node, Brush): download it (or take it from the folder
# BENCH_RUNNER_TOOL_CACHE names, for offline installs), verify its SHA-256 from runner-tools.json, and
# move its contents (or its one inner folder) to $DestDir. Staged next to $DestDir, so the final move
# never crosses drives.
function Install-PinnedZip([string]$Label, [string]$Url, [string]$Sha256, [string]$InnerDir, [string]$DestDir) {
    if (-not $Url -or -not $Sha256) { throw "$Label has no pinned source and sha256 in runner-tools.json." }
    # Windows PowerShell's download progress bar slows Invoke-WebRequest many times over on big files.
    $ProgressPreference = 'SilentlyContinue'
    if (Test-Path -LiteralPath $DestDir) { throw "$DestDir already exists; delete it by hand and rerun." }
    $zipName = [System.IO.Path]::GetFileName(([uri]$Url).AbsolutePath)
    $parent = Split-Path -Parent $DestDir
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    $tmp = Join-Path $parent (".staging-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    try {
        $zip = Join-Path $tmp $zipName
        $cached = ""
        if ($env:BENCH_RUNNER_TOOL_CACHE) { $cached = Join-Path $env:BENCH_RUNNER_TOOL_CACHE $zipName }
        if ($cached -and (Test-Path -LiteralPath $cached -PathType Leaf)) {
            Copy-Item -LiteralPath $cached -Destination $zip
        } else {
            Write-Host "Downloading $Label..." -ForegroundColor Cyan
            Invoke-WebRequest -Uri $Url -OutFile $zip -UseBasicParsing -TimeoutSec 900
        }
        $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($hash -ne $Sha256.ToLowerInvariant()) { throw "$Label zip SHA-256 mismatch ($hash)." }
        $unpacked = Join-Path $tmp "unpacked"
        Expand-Archive -LiteralPath $zip -DestinationPath $unpacked -Force
        $source = $unpacked
        if ($InnerDir) { $source = Join-Path $unpacked $InnerDir }
        if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "$Label zip has no folder '$InnerDir'." }
        Move-Item -LiteralPath $source -Destination $DestDir
    } finally {
        # Staging only; failures here are irrelevant to the runner.
        try { [System.IO.Directory]::Delete($tmp, $true) } catch {}
    }
}
function Install-PortableNode {
    $nodeDir = Join-Path $Root ".runner\tools\node"
    $nodeExe = Join-Path $nodeDir "node.exe"
    if (Test-Path -LiteralPath $nodeExe -PathType Leaf) { return $nodeExe }
    if (Test-Path -LiteralPath $nodeDir) { throw "$nodeDir exists without node.exe; delete it by hand and rerun." }
    Install-PinnedZip "portable Node.js $NodePortableVersion" "https://nodejs.org/dist/$NodePortableVersion/node-$NodePortableVersion-win-x64.zip" $NodePortableSha256 "node-$NodePortableVersion-win-x64" $nodeDir
    return $nodeExe
}
function Install-GlbOptimizeTool {
    $toolDir = Join-Path $Root "tools\glb-optimize"
    if (-not (Test-Path -LiteralPath (Join-Path $toolDir "package-lock.json"))) { return }
    $nodeExe = Install-PortableNode
    $npmCmd = Join-Path (Split-Path -Parent $nodeExe) "npm.cmd"
    if (-not (Test-Path -LiteralPath $npmCmd)) { Write-Warning "Portable Node has no npm.cmd; GLB optimization is skipped."; return }
    # `npm ci` wipes node_modules first, so an offline boot must not run it over a working
    # install: skip when the marker written after the last good install matches the lockfile.
    $lockHash = (Get-FileHash -LiteralPath (Join-Path $toolDir "package-lock.json") -Algorithm SHA256).Hash
    $marker = Join-Path $toolDir "node_modules\.bench-lock-sha256"
    if ((Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw).Trim() -eq $lockHash)) { return }
    Write-Host "Installing GLB optimizer dependencies (npm ci)..." -ForegroundColor Cyan
    $env:Path = (Split-Path -Parent $nodeExe) + ";" + $env:Path
    Push-Location $toolDir
    try {
        & $npmCmd ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { Write-Warning "npm ci failed (exit $LASTEXITCODE); GLB optimization is skipped." }
        else { Set-Content -LiteralPath $marker -Value $lockHash -Encoding ascii }
    } finally { Pop-Location }
}

# The splat job's tools (Brush trains, splat-transform builds the streamed LOD). Optional and
# advisory like the GLB optimizer: a failed install only disables the splat job type (the console
# answers 409 naming the tool), never the runner.
function Get-ToolDir($Spec) { return (Join-Path $Root ([string]$Spec.install_path -replace '/', '\')) }
function Install-BrushTool {
    $spec = $ToolsManifest.brush
    if (-not $spec -or -not $spec.source -or -not $spec.sha256) { return }
    $dest = Get-ToolDir $spec
    $marker = Join-Path $dest ".bench-sha256"
    if ((Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw).Trim() -eq $spec.sha256)) { return }
    # A different pin (or a hand-made folder) is replaced; the old one comes back if the install fails.
    $previous = "$dest.previous-$PID"
    if (Test-Path -LiteralPath $dest) { Move-Item -LiteralPath $dest -Destination $previous }
    try {
        Install-PinnedZip "Brush $($spec.version)" $spec.source $spec.sha256 ([string]$spec.zip_inner_dir) $dest
        # The marker means "installed": only once the exe the console detects is really there.
        $exe = Join-Path $Root ([string]$spec.detect.exe -replace '/', '\')
        if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Brush zip did not contain $([System.IO.Path]::GetFileName($exe))." }
        Set-Content -LiteralPath $marker -Value $spec.sha256 -Encoding ascii
    } catch {
        if (Test-Path -LiteralPath $previous) {
            if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force -ErrorAction SilentlyContinue }
            Move-Item -LiteralPath $previous -Destination $dest
        }
        throw
    }
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force -ErrorAction SilentlyContinue }
}
function Install-SplatTransformTool {
    $spec = $ToolsManifest.'splat-transform'
    if (-not $spec -or -not $spec.lock_dir) { return }
    $lockDir = Join-Path $Root ([string]$spec.lock_dir -replace '/', '\')
    $lockFile = Join-Path $lockDir "package-lock.json"
    if (-not (Test-Path -LiteralPath $lockFile)) { return }
    $dest = Get-ToolDir $spec
    # Same rule as the GLB optimizer: npm ci wipes node_modules first, so a matching marker skips it.
    $lockHash = (Get-FileHash -LiteralPath $lockFile -Algorithm SHA256).Hash
    $marker = Join-Path $dest "node_modules\.bench-lock-sha256"
    if ((Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw).Trim() -eq $lockHash)) { return }
    $nodeExe = Install-PortableNode
    $npmCmd = Join-Path (Split-Path -Parent $nodeExe) "npm.cmd"
    if (-not (Test-Path -LiteralPath $npmCmd)) { Write-Warning "Portable Node has no npm.cmd; splat jobs are unavailable."; return }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Copy-Item -LiteralPath (Join-Path $lockDir "package.json"), $lockFile -Destination $dest -Force
    Write-Host "Installing splat-transform $($spec.version) (npm ci)..." -ForegroundColor Cyan
    $env:Path = (Split-Path -Parent $nodeExe) + ";" + $env:Path
    Push-Location $dest
    try {
        & $npmCmd ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { Write-Warning "npm ci failed (exit $LASTEXITCODE); splat jobs are unavailable." }
        else { Set-Content -LiteralPath $marker -Value $lockHash -Encoding ascii }
    } finally { Pop-Location }
}

# Report pinned-tool status (advisory only; never blocks console start).
function Get-RunnerToolInstalled([string]$Name, $Spec) {
    try {
        if ($Name -eq "blender") { if ($BlenderExe -and (Get-Command Get-BlenderVersion -ErrorAction SilentlyContinue)) { $v = Get-BlenderVersion $BlenderExe; if ($v) { return $v.ToString() } }; return $null }
        if ($Name -eq "node") {
            $n = Join-Path $Root ".runner/tools/node/node.exe"
            if (Test-Path -LiteralPath $n) { return ((& $n --version) -replace "^v", "").Trim() }
            return $null
        }
        if ($Name -eq "glb-optimize") {
            return $(if (Test-Path -LiteralPath (Join-Path $Root "tools/glb-optimize/node_modules")) { "installed" } else { $null })
        }
        if ($Name -eq "brush") {
            $m = Join-Path (Get-ToolDir $Spec) ".bench-sha256"
            return $(if ((Test-Path -LiteralPath $m) -and ((Get-Content -LiteralPath $m -Raw).Trim() -eq $Spec.sha256)) { "$($Spec.version) (sha256 ok)" } else { $null })
        }
        if ($Name -eq "ftgs") {
            $m = Join-Path (Get-ToolDir $Spec) ".bench-ftgs.json"
            if (Test-Path -LiteralPath $m) { return (Get-Content -LiteralPath $m -Raw | ConvertFrom-Json).openftgs }
            return $null
        }
        if ($Name -eq "splat-transform") {
            $pj = Join-Path (Get-ToolDir $Spec) "node_modules/@playcanvas/splat-transform/package.json"
            if (Test-Path -LiteralPath $pj) { return (Get-Content -LiteralPath $pj -Raw | ConvertFrom-Json).version }
            return $null
        }
    } catch { }
    return $null
}
function Show-RunnerToolStatus {
    if (-not $ToolsManifest) { return }
    foreach ($prop in $ToolsManifest.PSObject.Properties) {
        $spec = $prop.Value
        $have = Get-RunnerToolInstalled $prop.Name $spec
        if (-not $have) { $have = "not installed" }
        $tag = if ($spec.on_demand) { " (optional, several GB: installed by the first job that needs it)" } elseif ($spec.optional) { " (optional: only its job types need it)" } else { "" }
        Write-Host ("  tool {0}: pinned {1}, installed {2}{3}" -f $prop.Name, $spec.version, $have, $tag)
    }
}


# Runs the installs in the order the runner setup always used. Never throws: each tool is advisory.
function Invoke-RunnerToolsInstall {
    try { Install-GlbOptimizeTool } catch { Write-Warning "GLB optimizer setup failed: $_" }
    if ($ToolsManifest) {
        try { Install-BrushTool } catch { Write-Warning "Brush setup failed: $_" }
        try { Install-SplatTransformTool } catch { Write-Warning "splat-transform setup failed: $_" }
    }
    try { Show-RunnerToolStatus } catch { Write-Warning "Tool status report failed: $_" }
}

if ($ToolsStandalone) {
    Write-Host "Runner tools under $Root" -ForegroundColor Cyan
    Invoke-RunnerToolsInstall
    if ($WithFtgs) {
        $ftgsScript = Join-Path $PSScriptRoot "install-ftgs.ps1"
        if (-not (Test-Path -LiteralPath $ftgsScript)) { [Console]::Error.WriteLine("install-ftgs.ps1 is not next to this script."); exit 1 }
        & $ftgsScript -Root $Root
        if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("install-ftgs.ps1 failed (exit $LASTEXITCODE)."); exit 1 }
    }
    exit 0
}
