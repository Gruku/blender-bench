# User intent: the 4D-splat trainer (openftgs on CUDA PyTorch, gsplat) is several GB, so it is installed only when asked
# for: by the first splat-4d-probe job that needs it, or by hand (install-runner-tools.ps1 -Ftgs). This script is the part
# that needs no administrator: the Python venv with CUDA PyTorch, openftgs and gsplat, gsplat's CUDA extension compiled
# into the venv, and a check that it runs. The CUDA toolkit and the MSVC build tools are system software that only an administrator can install; they come
# from install-ftgs-prereqs.ps1, run once by a person on the runner. Idempotent, so a half-finished install just continues.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File install-ftgs.ps1 [-Root <repo or package root>] [-DryRun] [-Reinstall]
#   -DryRun     report what is present and what would be installed; change nothing.
#   -Reinstall  throw away the venv, the build cache and the marker first, then install from scratch.
# Pure ASCII, Windows PowerShell 5.1 safe. The torch index and the openftgs range come from runner-tools.json (tool "ftgs");
# torch's own version is whatever that index currently serves for CUDA 12.8 (nothing pins it tighter).
# The install marker <Root>\.runner\tools\ftgs\.bench-ftgs.json is written ONLY after a gsplat import and CUDA compile check
# passed. Any stop writes install-failure.json beside it instead (kind gsplat-build = the compiler error; the job reports it).
# Every build keeps its whole output beside it (gsplat-build.log, install-check.log); the failure text names that file and
# carries its first real error plus its last lines (ftgs_env_check.py --summarize-log).
# Exit codes: 0 ok, 1 stopped (see install-failure.json), 3 gsplat does not compile, 20 CUDA/MSVC prerequisites missing.
param([string]$Root = "", [switch]$DryRun, [switch]$Reinstall)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if (-not $Root) {
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot "apps\console")) { $Root = $PSScriptRoot } else { $Root = Split-Path -Parent $PSScriptRoot }
}
$Root = [System.IO.Path]::GetFullPath($Root)
$ToolDir = Join-Path $Root ".runner\tools\ftgs"
$Venv = Join-Path $ToolDir "venv"
$VenvPy = Join-Path $Venv "Scripts\python.exe"
$Marker = Join-Path $ToolDir ".bench-ftgs.json"
$FailureFile = Join-Path $ToolDir "install-failure.json"
$MinFreeGb = 10

function Say([string]$m) { Write-Host ("[ftgs] " + $m) -ForegroundColor Cyan }
function Do-Step([string]$m, [scriptblock]$action) {
    if ($DryRun) { Say ("would: " + $m); return }
    Say $m
    & $action
}
function Write-Failure([string]$kind, [string]$text) {
    if ($DryRun) { return }
    try {
        New-Item -ItemType Directory -Force -Path $ToolDir | Out-Null
        if ($text.Length -gt 14000) { $text = $text.Substring(0, 14000) }
        $obj = [ordered]@{ schema = 1; kind = $kind; error = $text; at = (Get-Date).ToUniversalTime().ToString("o") }
        ($obj | ConvertTo-Json -Depth 3) | Set-Content -LiteralPath $FailureFile -Encoding ascii
    } catch { }
}
function Remove-Owned([string]$path) {
    # only ever inside this tool's own folder
    $full = [System.IO.Path]::GetFullPath($path)
    if (-not $full.StartsWith($ToolDir + "\", [System.StringComparison]::OrdinalIgnoreCase)) { throw "refusing to remove $full (outside $ToolDir)" }
    if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Recurse -Force }
}

# A gsplat/torch extension build dies on a space in the path or on MAX_PATH: use <drive>:\bench-ftgs-ext then.
# Same rule as harness/blenderbench/ftgs_tool.py ext_dir().
$ext = Join-Path $ToolDir "ext"
if ($ext.Contains(" ") -or $ext.Length -gt 120) { $ext = (Split-Path -Qualifier $Root) + "\bench-ftgs-ext" }

try {
    $manifestPath = Join-Path $Root "runner-tools.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $Root "scripts\runner-tools.json" }
    if (-not (Test-Path -LiteralPath $manifestPath)) { $manifestPath = Join-Path $PSScriptRoot "runner-tools.json" }
    $spec = (Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).tools.ftgs
    if (-not $spec) { throw "runner-tools.json has no ftgs tool." }
    $pyVersion = [string]$spec.python
    $torchIndex = [string]$spec.torch_index
    $ftgsSpec = [string]$spec.openftgs_spec

    # --- preflight -----------------------------------------------------------------------------------------------
    $smi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
    if (-not $smi) { throw "nvidia-smi not found: this PC has no NVIDIA driver, so the 4D trainer cannot run here." }
    Say ("GPU: " + ((& $smi.Source --query-gpu=name,memory.total,driver_version --format=csv,noheader) -join "; "))
    $drive = Split-Path -Qualifier $Root
    $freeGb = [math]::Round((Get-PSDrive -Name $drive.TrimEnd(':')).Free / 1GB, 1)
    Say ("free space on " + $drive + " " + $freeGb + " GB (the venv needs about " + $MinFreeGb + " GB: PyTorch, openftgs, the gsplat build cache)")
    if ($freeGb -lt $MinFreeGb -and -not $DryRun) { throw "only $freeGb GB free on $drive; the ftgs venv needs about $MinFreeGb GB. Free some space and rerun." }

    $uv = Get-Command uv.exe -ErrorAction SilentlyContinue
    if ($uv) { $uvPath = $uv.Source } else {
        $candidate = Join-Path $env:USERPROFILE ".local\bin\uv.exe"
        if (Test-Path -LiteralPath $candidate) { $uvPath = $candidate } else { $uvPath = $null }
    }
    if (-not $uvPath) { throw "uv not found (the runner setup installs it); rerun setup-and-start-runner.ps1." }

    # --- the administrator-only prerequisites must already be there ------------------------------------------------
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
    $cuda = Find-Cuda
    $vcvars = Find-Vcvars
    if ($cuda) { Say "CUDA toolkit: $cuda (nvcc --version ok)" }
    if ($vcvars) { Say "MSVC build tools: $vcvars" }
    if (-not $cuda -or -not $vcvars) {
        $what = @()
        if (-not $cuda) { $what += "CUDA toolkit 12.8+ (a working nvcc)" }
        if (-not $vcvars) { $what += "MSVC C++ build tools" }
        $msg = "missing: " + ($what -join "; ") + ". They need an administrator and are installed once, by a person, with install-ftgs-prereqs.ps1: open PowerShell as administrator on this PC and run: powershell -NoProfile -ExecutionPolicy Bypass -File install-ftgs-prereqs.ps1"
        if ($DryRun) { Say ("dry run: " + $msg) } else {
            Write-Failure "prereqs-missing" $msg
            Write-Host ("[ftgs] " + $msg) -ForegroundColor Red
            exit 20
        }
    }

    # --- the venv: CUDA PyTorch, openftgs (pulls gsplat), helpers ---------------------------------------------------
    if (-not $DryRun) {
        if (Test-Path -LiteralPath $FailureFile) { Remove-Item -LiteralPath $FailureFile -Force }
        if ($Reinstall) {
            Say "reinstall: removing the venv, the build cache and the marker"
            Remove-Owned $Venv
            Remove-Owned $Marker
            if (Test-Path -LiteralPath (Join-Path $ToolDir "ext")) { Remove-Owned (Join-Path $ToolDir "ext") }
            if ($ext -ne (Join-Path $ToolDir "ext") -and (Test-Path -LiteralPath $ext)) { Remove-Item -LiteralPath $ext -Recurse -Force }
        } elseif ((Test-Path -LiteralPath $Venv) -and -not (Test-Path -LiteralPath $VenvPy)) {
            Say "the venv folder is a leftover of an interrupted install: removing it"
            Remove-Owned $Venv
        }
        if (Test-Path -LiteralPath $Marker) { Remove-Item -LiteralPath $Marker -Force }  # rewritten below, only if everything checks out
    }
    function Torch-Version {
        # The installed torch version, or "" (never throws: PS 5.1 + Stop turns a native stderr line into an error).
        if (-not (Test-Path -LiteralPath $VenvPy)) { return "" }
        $code = "import importlib.metadata as m`ntry:`n    print(m.version('torch'))`nexcept Exception:`n    print('')"
        $out = & $VenvPy -c $code
        if ($LASTEXITCODE -ne 0 -or -not $out) { return "" }
        return ([string]$out).Trim()
    }
    if (Test-Path -LiteralPath $VenvPy) { Say "venv: $Venv" } else {
        Do-Step "create the Python $pyVersion venv at $Venv (uv downloads Python if needed)" {
            New-Item -ItemType Directory -Force -Path $ToolDir | Out-Null
            & $uvPath venv $Venv --python $pyVersion --managed-python
            if ($LASTEXITCODE -ne 0) { throw "uv venv failed (exit $LASTEXITCODE)." }
        }
    }
    # uv searches --extra-index-url BEFORE --index-url, so the CUDA index goes in --extra-index-url. The other order
    # resolved PyPI's CPU-only Windows torch (2.15.0, no "+cu") and the probe failed with "torch sees no CUDA device".
    $torchArgs = @("--index-url", "https://pypi.org/simple", "--extra-index-url", $torchIndex)
    $torchNow = Torch-Version
    if ($torchNow -and $torchNow -notmatch '\+cu') {
        Do-Step "the venv has a CPU-only torch ($torchNow): removing it so the CUDA build replaces it" {
            & $uvPath pip uninstall --python $VenvPy torch
            if ($LASTEXITCODE -ne 0) { throw "uv pip uninstall torch failed (exit $LASTEXITCODE)." }
        }
    }
    Do-Step "install CUDA PyTorch from $torchIndex (about 3 GB; skipped by uv when present)" {
        & $uvPath pip install --python $VenvPy @torchArgs torch
        if ($LASTEXITCODE -ne 0) { throw "uv pip install torch failed (exit $LASTEXITCODE)." }
    }
    if (-not $DryRun) {
        $torchNow = Torch-Version
        if ($torchNow -notmatch '\+cu') { throw "torch $torchNow in the venv is not a CUDA build; expected a +cu wheel from $torchIndex." }
        Say "torch $torchNow"
    }
    Do-Step "install build helpers (setuptools, wheel, ninja, numpy, pillow)" {
        & $uvPath pip install --python $VenvPy setuptools wheel ninja numpy pillow
        if ($LASTEXITCODE -ne 0) { throw "uv pip install helpers failed (exit $LASTEXITCODE)." }
    }
    Do-Step "install $ftgsSpec (Apache-2.0; pulls gsplat)" {
        # Same index order as torch, so resolving openftgs never swaps the CUDA torch for PyPI's CPU one.
        & $uvPath pip install --python $VenvPy @torchArgs --no-build-isolation-package gsplat $ftgsSpec
        if ($LASTEXITCODE -ne 0) { throw "uv pip install openftgs failed (exit $LASTEXITCODE)." }
    }


    # The check script that ships with this installer (package root or repo scripts\..), else the one under -Root.
    $checkScript = $null
    foreach ($c in @((Join-Path $PSScriptRoot "tools\splat-spike\ftgs_env_check.py"),
                     (Join-Path (Split-Path -Parent $PSScriptRoot) "tools\splat-spike\ftgs_env_check.py"),
                     (Join-Path $Root "tools\splat-spike\ftgs_env_check.py"))) {
        if (Test-Path -LiteralPath $c) { $checkScript = [System.IO.Path]::GetFullPath($c); break }
    }
    if (-not $checkScript -and -not $DryRun) { throw "tools\splat-spike\ftgs_env_check.py is missing from this package." }
    function Build-Summary([string]$log) {
        # The first real compiler error and the log's last 60 lines; never throws.
        try {
            $s = (& $VenvPy -I $checkScript --summarize-log $log --tail 60 | Out-String)
            if ($LASTEXITCODE -eq 0 -and $s.Trim()) { return $s.Trim() }
        } catch { }
        try { return ((Get-Content -LiteralPath $log -Tail 60) -join "`n") } catch { return "" }
    }
    function Write-BuildCmd([string]$path, [string]$command, [string]$log) {
        # vcvars64 + CUDA environment, then one command with its whole output in $log.
        $cmdLines = @(
            "@echo off",
            ('call "' + $vcvars + '" >nul 2>&1'),
            ('set "CUDA_HOME=' + $cuda + '"'),
            ('set "CUDA_PATH=' + $cuda + '"'),
            ('set "PATH=' + $cuda + '\bin;%PATH%"'),
            ('set "TORCH_EXTENSIONS_DIR=' + $ext + '"'),
            ('set "MAX_JOBS=' + $maxJobs + '"'),
            "set DISTUTILS_USE_SDK=1",
            "set MSSdk=1",
            "set PYTHONIOENCODING=utf-8",
            ($command + ' > "' + $log + '" 2>&1'),
            "exit /b %ERRORLEVEL%")
        Set-Content -LiteralPath $path -Value $cmdLines -Encoding ascii
    }
    # nvcc/cicc take 1-2 GB each on gsplat's big kernels; gsplat's own default (10 jobs) can run a 16 GB laptop out of memory.
    $maxJobs = $env:MAX_JOBS
    if (-not $maxJobs) {
        $ramGb = 8
        try { $ramGb = [math]::Floor((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB) } catch { }
        $maxJobs = [math]::Max(1, [math]::Min([Environment]::ProcessorCount, [math]::Floor($ramGb / 3)))
    }

    # --- gsplat's CUDA extension, compiled into the venv -------------------------------------------------------------
    # PyPI's gsplat wheel is pure Python and JIT-compiles on first use, and on Windows that JIT cannot work: it passes
    # gcc's -Wno-attributes to cl (D8021) and omits WIN32_LEAN_AND_MEAN, so rpcndr.h's "#define small char" breaks
    # torch 2.11's c10/cuda/CUDACachingAllocator.h ("bool small"). gsplat's setup.py handles both, so build it from
    # the sdist against the venv's torch (--no-cache: uv's cache would hand back a wheel built against an older torch).
    # Its result is gsplat\csrc.pyd, which gsplat imports before trying the JIT.
    function Gsplat-Prebuilt {
        if (-not (Test-Path -LiteralPath $VenvPy)) { return $false }
        $code = "import importlib.metadata as m`ntry:`n    f = m.files('gsplat') or []`nexcept Exception:`n    f = []`nprint(any(str(p).replace(chr(92), '/').startswith('gsplat/csrc') and str(p).endswith('.pyd') for p in f))"
        $out = & $VenvPy -I -c $code
        return ($LASTEXITCODE -eq 0 -and ([string]$out).Trim() -eq "True")
    }
    $buildLog = Join-Path $ToolDir "gsplat-build.log"
    if (-not $DryRun -and (Gsplat-Prebuilt)) { Say "gsplat's CUDA extension is already built into the venv" } else {
        Do-Step "compile gsplat's CUDA extension into the venv (MAX_JOBS=$maxJobs, 5-15 min; full log: $buildLog)" {
            $gsv = (& $VenvPy -I -c "import importlib.metadata as m; print(m.version('gsplat'))" | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or -not $gsv) { throw "gsplat is not installed in the venv after the openftgs install." }
            $buildCmd = Join-Path $ToolDir "build-gsplat.cmd"
            $uvLine = '"' + $uvPath + '" pip install -v --no-cache --python "' + $VenvPy + '" --no-deps --no-binary gsplat --no-build-isolation-package gsplat --reinstall-package gsplat gsplat==' + $gsv
            Write-BuildCmd $buildCmd $uvLine $buildLog
            & cmd.exe /d /c $buildCmd
            $buildExit = $LASTEXITCODE
            if ($buildExit -ne 0 -or -not (Gsplat-Prebuilt)) {
                $e = "gsplat $gsv's CUDA extension did not compile (exit $buildExit). Full build log: $buildLog`n" + (Build-Summary $buildLog)
                Write-Failure "gsplat-build" $e
                Write-Host "[ftgs] the gsplat CUDA build failed; no marker written. Full log: $buildLog" -ForegroundColor Red
                exit 3
            }
        }
    }

    if ($DryRun) { Say "dry run: nothing was changed."; exit 0 }

    # --- verify: import, CUDA, and a tiny gsplat render (this is where gsplat's CUDA code compiles) ---------------------
    $envJson = Join-Path $ToolDir "install-check.json"
    $cmdFile = Join-Path $ToolDir "verify.cmd"
    $checkLog = Join-Path $ToolDir "install-check.log"
    Write-BuildCmd $cmdFile ('"' + $VenvPy + '" "' + $checkScript + '" --out "' + $envJson + '"') $checkLog
    Say ("verifying: importing torch + gsplat and compiling gsplat's CUDA code into " + $ext + " (5-15 min the first time)")
    if (Test-Path -LiteralPath $envJson) { Remove-Item -LiteralPath $envJson -Force }
    & cmd.exe /d /c $cmdFile
    $verifyExit = $LASTEXITCODE
    $check = $null
    if (Test-Path -LiteralPath $envJson) { $check = Get-Content -LiteralPath $envJson -Raw | ConvertFrom-Json }
    $ofv = (& $VenvPy -c "import importlib.metadata as m; print(m.version('openftgs'))").Trim()
    if (-not $ofv) { throw "openftgs is not importable from the venv after the install." }
    if (-not ($verifyExit -eq 0 -and $check -and $check.ok)) {
        if ($check -and $check.error) { $e = [string]$check.error } else { $e = "gsplat check failed (exit $verifyExit)`n" + (Build-Summary $checkLog) }
        $e = "Full log: $checkLog`n" + $e
        Write-Failure "gsplat-build" $e
        Write-Host "[ftgs] the gsplat check failed; no marker written. Full log: $checkLog" -ForegroundColor Red
        exit 3
    }
    # not $marker: PowerShell names are case-insensitive, so that would overwrite $Marker (the path)
    $markerInfo = [ordered]@{
        schema = 1
        openftgs = $ofv
        torch = [string]$check.torch
        gsplat = [string]$check.gsplat
        gsplat_backend = [string]$check.gsplat_backend
        cuda_toolkit = [string](Split-Path -Leaf $cuda)
        python = $pyVersion
        ext_dir = $ext
        installed_at = (Get-Date).ToUniversalTime().ToString("o")
        compile_ok = $true
    }
    ($markerInfo | ConvertTo-Json -Depth 3) | Set-Content -LiteralPath $Marker -Encoding ascii
    Say ("ready: openftgs " + $ofv + ", torch " + $markerInfo.torch + ", gsplat " + $markerInfo.gsplat)
    exit 0
} catch {
    $text = [string]$_.Exception.Message
    Write-Failure "install" $text
    Write-Host ("[ftgs] stopped: " + $text) -ForegroundColor Red
    exit 1
}
