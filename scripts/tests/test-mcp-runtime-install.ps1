# User intent: prove the runner setup script can never leave the Blender MCP runtime half-moved (2026-11-29: a
# reinstall under a live eval split .runner\blender-mcp-v1.0.0 and every later eval died with "No module named
# blmcp"). Runs the setup script's own runtime functions against temp folders; no Pester, no uv, no Blender.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\tests\test-mcp-runtime-install.ps1 [-WorkDir D:\scratch]
[CmdletBinding()]
param([string]$WorkDir = "")

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$setup = Join-Path $repo "scripts\setup-and-start-runner.ps1"
if (-not $WorkDir) { $WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) "bench-mcp-runtime-test" }
$WorkDir = Join-Path $WorkDir ("run-" + $PID)

# Load only the runtime functions; running the script itself would start a runner.
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($setup, [ref]$null, [ref]$parseErrors)
if ($parseErrors) { throw "setup script does not parse: $parseErrors" }
$wanted = @("Get-ProcessesUnder", "Find-BundleMismatch", "Get-McpRuntimeProblem", "Restore-McpRuntime", "Merge-MissingItems", "Install-McpRuntime", "Update-McpRuntime")
$defs = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | Where-Object { $wanted -contains $_.Name }
foreach ($def in $defs) { . ([scriptblock]::Create($def.Extent.Text)) }
foreach ($name in $wanted) { if (-not (Get-Command $name -ErrorAction SilentlyContinue)) { throw "setup script has no function $name" } }
Add-Type -AssemblyName System.IO.Compression.FileSystem
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null

# Small stand-ins for the official bundles, with the manifest identity Install-McpRuntime checks. The real ones hold
# about 4,500 files, and the many installs below took minutes with them on a loaded PC; the console's contract tests
# install the real bundles through the whole setup script.
function New-Bundle([string]$Path, [hashtable]$Files) {
    $zip = [System.IO.Compression.ZipFile]::Open($Path, "Create")
    try {
        foreach ($name in $Files.Keys) {
            $writer = New-Object System.IO.StreamWriter($zip.CreateEntry($name).Open())
            try { $writer.Write($Files[$name]) } finally { $writer.Dispose() }
        }
    } finally { $zip.Dispose() }
}
$addonBundle = Join-Path $WorkDir "mcp-1.0.0.zip"
$serverBundle = Join-Path $WorkDir "blender-1.0.0.mcpb"
New-Bundle $addonBundle @{
    "blender_manifest.toml" = 'id = "mcp"' + "`n" + 'version = "1.0.0"' + "`n" + 'maintainer = "Blender Lab"' + "`n" + 'blender_version_min = "5.1.0"' + "`n"
    "__init__.py" = "# addon"
    "ops/run.py" = "# addon op"
}
New-Bundle $serverBundle @{
    "manifest.json" = '{"version": "1.0.0", "author": {"name": "Blender Lab"}, "repository": {"url": "https://projects.blender.org/lab/blender_mcp"}}'
    "pyproject.toml" = "[project]"
    "blmcp/__init__.py" = "# server"
    "blmcp/tools/a.py" = "# tool"
    "blmcp/data/api/b.rst" = "doc"
}

$identity = @{
    version = "1.0.0"
    addon_sha256 = (Get-FileHash -LiteralPath $addonBundle -Algorithm SHA256).Hash.ToLowerInvariant()
    server_sha256 = (Get-FileHash -LiteralPath $serverBundle -Algorithm SHA256).Hash.ToLowerInvariant()
}
# Stand-ins: uv writes the bridge exe (or fails when FAKE_UV_FAIL is set); python "imports" blmcp or not.
$fakeUv = Join-Path $WorkDir "fake-uv.ps1"
[System.IO.File]::WriteAllText($fakeUv, @'
$project = $null
for ($i = 0; $i -lt $args.Count; $i++) { if ($args[$i] -eq "--project") { $project = $args[$i + 1] } }
if ($env:FAKE_UV_FAIL -eq "1") { exit 23 }
$bridge = Join-Path $project ".venv\Scripts\blender-mcp.exe"
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $bridge) | Out-Null
[System.IO.File]::WriteAllText($bridge, "fake bridge")
exit 0
'@)
$goodPython = Join-Path $WorkDir "python-ok.cmd"
$badPython = Join-Path $WorkDir "python-bad.cmd"
[System.IO.File]::WriteAllText($goodPython, "@exit /b 0" + [Environment]::NewLine)
[System.IO.File]::WriteAllText($badPython, "@exit /b 1" + [Environment]::NewLine)

$failures = 0
function Test-Case([string]$Name, [scriptblock]$Body) {
    try {
        & $Body
        Write-Host "PASS $Name" -ForegroundColor Green
    } catch {
        $script:failures++
        Write-Host "FAIL $Name : $($_.Exception.Message) $($_.InvocationInfo.PositionMessage)" -ForegroundColor Red
    }
}
function Assert-That([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }

$case = 0
# A fresh state dir with an installed runtime; returns its paths.
function New-Installed {
    $script:case++
    $state = Join-Path $WorkDir "case$script:case\.runner"
    New-Item -ItemType Directory -Force -Path $state | Out-Null
    $p = @{
        State = $state
        Runtime = Join-Path $state "blender-mcp-v1.0.0"
        Staging = Join-Path $state ".blender-mcp-v1.0.0.staging-$PID"
        Backup = Join-Path $state ".blender-mcp-v1.0.0.previous-$PID"
    }
    $r = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython
    if ($r -ne "installed") { throw "fresh install returned '$r'" }
    return $p
}
function Get-FileCount([string]$Dir) { return @(Get-ChildItem -LiteralPath $Dir -Recurse -Force -File).Count }
function Assert-NoLeftovers($p) {
    $left = @(Get-ChildItem -LiteralPath $p.State -Force -Directory | Where-Object { $_.Name -like ".blender-mcp-v1.0.0.*" })
    Assert-That ($left.Count -eq 0) "left behind: $($left.Name -join ', ')"
}

Test-Case "a fresh install records itself and passes its check" {
    $p = New-Installed
    Assert-That (Test-Path (Join-Path $p.Runtime ".bench-runtime.json")) "no install record"
    $problem = Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $identity $goodPython
    Assert-That ($null -eq $problem) "check failed: $problem"
    Assert-NoLeftovers $p
}

Test-Case "a runtime that passes its check is left alone" {
    $p = New-Installed
    $sentinel = Join-Path $p.Runtime "server\sentinel.txt"
    [System.IO.File]::WriteAllText($sentinel, "keep")
    $before = (Get-Item -LiteralPath $p.Runtime).CreationTimeUtc
    $r = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython
    Assert-That ($r -eq "current") "returned '$r'"
    Assert-That ((Get-Content -LiteralPath $sentinel -Raw) -eq "keep") "runtime was replaced"
    Assert-That ((Get-Item -LiteralPath $p.Runtime).CreationTimeUtc -eq $before) "runtime folder was recreated"
}

Test-Case "the check catches a split runtime, a changed file, a foreign bundle and a broken venv" {
    $p = New-Installed
    $chk = { Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $identity $goodPython }
    $init = Join-Path $p.Runtime "server\blmcp\__init__.py"
    $saved = [System.IO.File]::ReadAllBytes($init)
    Remove-Item -LiteralPath $init
    Assert-That ((& $chk) -like "server file missing or changed: blmcp/__init__.py") "missing file not caught: $(& $chk)"
    [System.IO.File]::WriteAllText($init, "tampered, other size")
    Assert-That ((& $chk) -like "server file missing*") "changed file not caught"
    [System.IO.File]::WriteAllBytes($init, $saved)
    Assert-That ($null -eq (& $chk)) "restored file still fails: $(& $chk)"
    $other = $identity.Clone(); $other.server_sha256 = "0" * 64
    Assert-That ((Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $other $goodPython) -like "installed from a different bundle*") "foreign bundle not caught"
    Assert-That ((Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $identity $badPython) -like "*cannot import blmcp*") "import failure not caught"
    Remove-Item -LiteralPath (Join-Path $p.Runtime ".bench-runtime.json")
    Assert-That ((& $chk) -eq "no install record") "missing record not caught"
}

Test-Case "a runtime in use is never reinstalled, even when it fails its check" {
    $p = New-Installed
    Remove-Item -LiteralPath (Join-Path $p.Runtime "server\blmcp\__init__.py")
    # A process running from inside the runtime, like the MCP bridge of a live eval.
    $exe = Join-Path $p.Runtime "server\.venv\Scripts\stand-in-bridge.exe"
    Copy-Item -LiteralPath (Join-Path $env:SystemRoot "System32\PING.EXE") -Destination $exe
    $proc = Start-Process -FilePath $exe -ArgumentList "-n", "60", "127.0.0.1" -WindowStyle Hidden -PassThru
    try {
        Start-Sleep -Milliseconds 300
        $users = @(Get-ProcessesUnder $p.Runtime)
        Assert-That ($users.Id -contains $proc.Id) "Get-ProcessesUnder missed pid $($proc.Id)"
        $r = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython 3>$null
        Assert-That ($r -eq "in-use") "returned '$r'"
        Assert-That (-not (Test-Path (Join-Path $p.Runtime "server\blmcp\__init__.py"))) "runtime was touched"
        Assert-NoLeftovers $p
    } finally {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $proc.WaitForExit(5000) | Out-Null
    }
}

Test-Case "a locked file blocks the move aside and the old runtime stays whole" {
    $p = New-Installed
    Remove-Item -LiteralPath (Join-Path $p.Runtime "addon\__init__.py")
    $count = Get-FileCount $p.Runtime
    # An open handle without delete sharing (what an antivirus scan or another user's process can hold, which
    # Get-ProcessesUnder cannot see) makes the folder rename fail.
    $lock = [System.IO.File]::Open((Join-Path $p.Runtime "server\manifest.json"), "Open", "Read", "Read")
    $message = $null
    try {
        try {
            $null = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython
        } catch { $message = $_.Exception.Message }
    } finally { $lock.Dispose() }
    Assert-That ($null -ne $message) "the install went ahead despite the lock"
    Assert-That ($message -like "*previous working runtime was restored*") "unexpected error: $message"
    Assert-That ((Get-FileCount $p.Runtime) -eq $count) "runtime lost files: $(Get-FileCount $p.Runtime) of $count"
    Assert-NoLeftovers $p
    # With the lock gone the next start repairs it.
    $r = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython
    Assert-That ($r -eq "installed") "repair returned '$r'"
    Assert-That ($null -eq (Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $identity $goodPython)) "repair did not pass the check"
}

Test-Case "a failed venv install puts the previous runtime back" {
    $p = New-Installed
    Remove-Item -LiteralPath (Join-Path $p.Runtime ".bench-runtime.json")
    $keep = Join-Path $p.Runtime "previous-runtime.marker"
    [System.IO.File]::WriteAllText($keep, "keep")
    $env:FAKE_UV_FAIL = "1"
    $message = $null
    try {
        try { $null = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython } catch { $message = $_.Exception.Message }
    } finally { Remove-Item Env:FAKE_UV_FAIL }
    Assert-That ($message -like "*previous working runtime was restored*uv sync failed*") "unexpected error: $message"
    Assert-That ((Get-Content -LiteralPath $keep -Raw) -eq "keep") "previous runtime not restored"
    Assert-NoLeftovers $p
}

Test-Case "a move that stopped half-way is merged back" {
    $p = New-Installed
    $count = Get-FileCount $p.Runtime
    # What 2026-11-29 left: part of the runtime in the backup folder, part still in place.
    New-Item -ItemType Directory -Force -Path (Join-Path $p.Backup "server") | Out-Null
    [System.IO.Directory]::Move((Join-Path $p.Runtime "server\blmcp"), (Join-Path $p.Backup "server\blmcp"))
    [System.IO.Directory]::Move((Join-Path $p.Runtime "addon"), (Join-Path $p.Backup "addon"))
    Assert-That ($null -ne (Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $identity $goodPython)) "split not detected"
    Restore-McpRuntime $p.Runtime $p.Backup $false
    Assert-That ((Get-FileCount $p.Runtime) -eq $count) "merge lost files: $(Get-FileCount $p.Runtime) of $count"
    Assert-That (-not (Test-Path -LiteralPath $p.Backup)) "backup folder left behind"
    Assert-That ($null -eq (Get-McpRuntimeProblem $p.Runtime $addonBundle $serverBundle $identity $goodPython)) "merged runtime fails its check"
}

Test-Case "stale staging and backup folders of earlier attempts are cleared on install" {
    $p = New-Installed
    $stale = Join-Path $p.State ".blender-mcp-v1.0.0.previous-99999"
    New-Item -ItemType Directory -Force -Path (Join-Path $stale "server") | Out-Null
    Remove-Item -LiteralPath (Join-Path $p.Runtime ".bench-runtime.json")
    $r = Update-McpRuntime $p.Runtime $p.Staging $p.Backup $addonBundle $serverBundle $fakeUv $identity $goodPython
    Assert-That ($r -eq "installed") "returned '$r'"
    Assert-NoLeftovers $p
}

Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
if ($failures) { Write-Host "$failures test(s) failed" -ForegroundColor Red; exit 1 }
Write-Host "all MCP runtime install tests passed" -ForegroundColor Green
