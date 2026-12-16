# Extract the Blender-Bench runner archive, then run this one script.
# It is safe to rerun: machine settings and the DPAPI-encrypted provider keys
# (OpenRouter, Anthropic and OpenAI) are reused for the current Windows user.
[CmdletBinding()]
param(
    [string]$BlenderExe = "",
    [int]$Port = 0,
    # LAN TLS listener for run sync (runner-agent-014); 0 = saved value, else 8767.
    [int]$TlsPort = 0,
    [string]$RunnerToken = "",
    # Data-disk folder for splat job scratch + raw splat PLYs (hundreds of MB per run); "" = inside runs\.
    # Saved like the ports; pass it once, e.g. -SplatWorkDir D:\bench-splat.
    [string]$SplatWorkDir = "",
    [switch]$ResetCredentials,
    [switch]$SkipFirewall
)

$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
    throw "This portable runner setup targets Windows."
}

if (Test-Path (Join-Path $PSScriptRoot "apps\console")) {
    $Root = $PSScriptRoot
} else {
    $Root = Split-Path -Parent $PSScriptRoot
}
$Root = [System.IO.Path]::GetFullPath($Root)
$ConsoleDir = Join-Path $Root "apps\console"
$HarnessDir = Join-Path $Root "harness"
$ConfigPath = Join-Path $HarnessDir "config.toml"
$StateDir = Join-Path $Root ".runner"
$SettingsPath = Join-Path $StateDir "settings.json"
$SecretPath = Join-Path $StateDir "openrouter-key.dpapi"
$AnthropicSecretPath = Join-Path $StateDir "anthropic-key.dpapi"
$OpenAISecretPath = Join-Path $StateDir "openai-key.dpapi"
$GoogleSecretPath = Join-Path $StateDir "google-key.dpapi"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

foreach ($required in @($ConsoleDir, $HarnessDir, $ConfigPath, (Join-Path $Root "tasks"))) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Runner package is incomplete; missing: $required"
    }
}
$OfficialVendorDir = Join-Path $HarnessDir "vendor\blender_mcp_official"
$AddonBundle = Join-Path $OfficialVendorDir "mcp-1.0.0.zip"
$ServerBundle = Join-Path $OfficialVendorDir "blender-1.0.0.mcpb"
$BootstrapPath = Join-Path $HarnessDir "blenderbench\blender\bootstrap.py"
foreach ($required in @($BootstrapPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Runner package is incomplete; missing Blender MCP runtime: $required"
    }
}
New-Item -ItemType Directory -Force -Path $StateDir, (Join-Path $Root "runs"), (Join-Path $Root "data") | Out-Null

$expectedAddonHash = "838c3449f01015c861290658ae67f122f0846f7882f60a5dfda0ef7e6a9b8403"
$expectedServerHash = "93b070b1df82f57b1e7678b88b6bae28d06f105cd23ff6a4e0cc5f538bee2450"
# The runner archive carries provenance only. Verify before installing into the cache.
New-Item -ItemType Directory -Force -Path $OfficialVendorDir | Out-Null
foreach ($bundle in @($AddonBundle, $ServerBundle)) {
    if (Test-Path -LiteralPath $bundle -PathType Leaf) { continue }
    $name = Split-Path -Leaf $bundle
    $expected = if ($bundle -eq $AddonBundle) { $expectedAddonHash } else { $expectedServerHash }
    $temp = "$bundle.$([guid]::NewGuid()).tmp"
    try {
        Invoke-WebRequest "https://projects.blender.org/lab/blender_mcp/releases/download/v1.0.0/$name" -OutFile $temp -UseBasicParsing
        if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $expected) {
            throw "SHA-256 mismatch for $name"
        }
        Move-Item -LiteralPath $temp -Destination $bundle
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    }
}
if ((Get-FileHash -LiteralPath $AddonBundle -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedAddonHash) {
    throw "Official Blender MCP addon bundle failed SHA-256 validation."
}
if ((Get-FileHash -LiteralPath $ServerBundle -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedServerHash) {
    throw "Official Blender MCP server bundle failed SHA-256 validation."
}

$OfficialRuntimeDir = Join-Path $StateDir "blender-mcp-v1.0.0"
$OfficialAddonDir = Join-Path $OfficialRuntimeDir "addon"
$OfficialServerDir = Join-Path $OfficialRuntimeDir "server"
$RuntimeStaging = Join-Path $StateDir ".blender-mcp-v1.0.0.staging-$PID"
$RuntimeBackup = Join-Path $StateDir ".blender-mcp-v1.0.0.previous-$PID"

if ($ResetCredentials) {
    Remove-Item -LiteralPath $SettingsPath, $SecretPath, $AnthropicSecretPath, $OpenAISecretPath, $GoogleSecretPath -Force -ErrorAction SilentlyContinue
}

$settings = $null
if (Test-Path -LiteralPath $SettingsPath) {
    try {
        $settings = Get-Content -LiteralPath $SettingsPath -Raw | ConvertFrom-Json
    } catch {
        throw "Could not read $SettingsPath. Delete it or rerun with -ResetCredentials."
    }
}

function Get-SavedValue([string]$Name) {
    if ($null -ne $settings -and $settings.PSObject.Properties.Name -contains $Name) {
        return $settings.$Name
    }
    return $null
}

# The official Blender Lab MCP addon declares blender_version_min 5.1.0;
# anything older fails at addon load, so gate every resolution path on it.
$MinBlenderVersion = [version]"5.1"
# Every runner uses the same Blender minor so results are comparable across machines.
# Bump both together when the bench moves to a new Blender.
$RequiredBlenderVersion = [version]"5.3"
$BlenderWingetVersion = "5.3.0"

function Test-RequiredBlender($Version) {
    return $null -ne $Version -and $Version.Major -eq $RequiredBlenderVersion.Major -and $Version.Minor -eq $RequiredBlenderVersion.Minor
}

function Get-BlenderVersion([string]$Exe) {
    # Test seam, mirroring BENCH_RUNNER_UV: contract tests drive this script
    # with a stub blender.exe that cannot answer --version.
    if ($env:BENCH_RUNNER_BLENDER_VERSION_OVERRIDE) {
        return [version]$env:BENCH_RUNNER_BLENDER_VERSION_OVERRIDE
    }
    try {
        $output = & $Exe --version 2>$null | Select-Object -First 3
    } catch { return $null }
    foreach ($line in @($output)) {
        if ($line -match 'Blender\s+(\d+)\.(\d+)(?:\.(\d+))?') {
            $patch = if ($Matches[3]) { [int]$Matches[3] } else { 0 }
            return [version]::new([int]$Matches[1], [int]$Matches[2], $patch)
        }
    }
    return $null
}

function Find-Blender {
    $candidates = @()
    $command = Get-Command blender.exe -ErrorAction SilentlyContinue
    if ($command) { $candidates += $command.Source }
    $foundation = Join-Path $env:ProgramFiles "Blender Foundation"
    if (Test-Path -LiteralPath $foundation) {
        $candidates += @(
            Get-ChildItem -LiteralPath $foundation -Directory |
                Sort-Object Name -Descending |
                ForEach-Object { Join-Path $_.FullName "blender.exe" } |
                Where-Object { Test-Path -LiteralPath $_ }
        )
    }
    $best = $null
    $bestVersion = $null
    foreach ($candidate in $candidates) {
        $version = Get-BlenderVersion $candidate
        if (-not (Test-RequiredBlender $version)) { continue }
        if ($null -eq $bestVersion -or $version -gt $bestVersion) {
            $best = $candidate
            $bestVersion = $version
        }
    }
    return $best
}

function Install-Blender {
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) {
        throw "Blender $RequiredBlenderVersion was not found and WinGet is unavailable. Install Blender $BlenderWingetVersion from https://www.blender.org/download/ and rerun."
    }
    # Blender installs minor versions side by side; this adds the newest
    # release next to any older install and never uninstalls it. --force
    # keeps WinGet from skipping because an older Blender is registered.
    Write-Host "Installing Blender $BlenderWingetVersion with WinGet (existing installs are kept)..." -ForegroundColor Cyan
    & $winget.Source install --id=BlenderFoundation.Blender -e --version $BlenderWingetVersion --force --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) { throw "WinGet could not install Blender (exit $LASTEXITCODE)." }
}

if ($BlenderExe) {
    if (-not (Test-Path -LiteralPath $BlenderExe -PathType Leaf)) {
        throw "Blender was not found at -BlenderExe path: $BlenderExe"
    }
    $explicitVersion = Get-BlenderVersion $BlenderExe
    if ($null -eq $explicitVersion -or $explicitVersion -lt $MinBlenderVersion) {
        throw "Blender at $BlenderExe reports version '$explicitVersion'. The official MCP addon requires Blender $MinBlenderVersion+."
    }
} else {
    $saved = [string](Get-SavedValue "blender_exe")
    if ($saved -and (Test-Path -LiteralPath $saved -PathType Leaf)) {
        $savedVersion = Get-BlenderVersion $saved
        if (Test-RequiredBlender $savedVersion) {
            $BlenderExe = $saved
        } else {
            Write-Host "Saved Blender ($saved, $savedVersion) is not $RequiredBlenderVersion; looking for Blender $RequiredBlenderVersion..." -ForegroundColor Yellow
        }
    }
    if (-not $BlenderExe) { $BlenderExe = Find-Blender }
    if (-not $BlenderExe) {
        Install-Blender
        $BlenderExe = Find-Blender
    }
    if (-not $BlenderExe) {
        throw "Blender $RequiredBlenderVersion is still not visible after the WinGet install. Open a new terminal and rerun, or pass -BlenderExe 'C:\Path\to\blender.exe'."
    }
}
$BlenderExe = (Resolve-Path -LiteralPath $BlenderExe).Path
Write-Host "Using Blender $(Get-BlenderVersion $BlenderExe) at $BlenderExe"

if ($Port -le 0) {
    $savedPort = Get-SavedValue "port"
    $Port = if ($savedPort) { [int]$savedPort } else { 8765 }
}
if ($Port -lt 1024 -or $Port -gt 65535) { throw "Port must be between 1024 and 65535." }
if ($TlsPort -le 0) {
    $savedTlsPort = Get-SavedValue "tls_port"
    $TlsPort = if ($savedTlsPort) { [int]$savedTlsPort } else { 8767 }
}
if ($TlsPort -lt 1024 -or $TlsPort -gt 65535 -or $TlsPort -eq $Port) {
    throw "TlsPort must be between 1024 and 65535 and differ from Port."
}

if ($RunnerToken) { $RunnerToken = $RunnerToken.Trim() }
if (-not $RunnerToken) { $RunnerToken = ([string](Get-SavedValue "runner_token")).Trim() }
if (-not $RunnerToken) {
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $RunnerToken = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}
if ($RunnerToken.Length -lt 16 -or $RunnerToken -match '\s|[\x00-\x1f\x7f]') {
    throw "Runner token must be at least 16 characters and contain no whitespace or control characters. Omit -RunnerToken to generate a secure token."
}

# Each provider route has its own DPAPI blob, written only by the runner's
# authenticated /api/settings/<route> endpoint. A missing blob is normal: that
# route's contestants are rejected at launch until the key is saved.
function Read-ProtectedProviderKey([string]$Path, [string]$Label, [string]$UserName) {
    if (-not (Test-Path -LiteralPath $Path)) {
        Write-Host "No $Label key is saved yet; configure it from Eval Lab after pairing." -ForegroundColor Yellow
        return ""
    }
    try {
        $secure = ConvertTo-SecureString (Get-Content -LiteralPath $Path -Raw)
    } catch {
        throw "The saved $Label key cannot be decrypted by this Windows user. Rerun with -ResetCredentials."
    }
    $credential = New-Object System.Management.Automation.PSCredential($UserName, $secure)
    $plain = $credential.GetNetworkCredential().Password
    if ($plain.Length -lt 16 -or $plain.Length -gt 4096 -or
        $plain -match '\s|[\x00-\x1f\x7f]') {
        throw "The saved $Label key is invalid. Rerun with -ResetCredentials, then save it from Eval Lab."
    }
    return $plain
}

$OpenRouterApiKey = Read-ProtectedProviderKey $SecretPath "OpenRouter" "openrouter"
$AnthropicApiKey = Read-ProtectedProviderKey $AnthropicSecretPath "Anthropic" "anthropic"
$OpenAIApiKey = Read-ProtectedProviderKey $OpenAISecretPath "OpenAI" "openai"
$GoogleApiKey = Read-ProtectedProviderKey $GoogleSecretPath "Google" "google"

if ($SplatWorkDir) { $SplatWorkDir = $SplatWorkDir.Trim() }
if (-not $SplatWorkDir) { $SplatWorkDir = ([string](Get-SavedValue "splat_work_dir")).Trim() }
# $SplatWorkDir is what settings.json keeps; $SplatWorkDirActive is what this console uses. A folder that
# is unusable right now (a data disk not mounted yet) is kept in the settings, never replaced by "".
$SplatWorkDirActive = ""
if ($SplatWorkDir) {
    try {
        New-Item -ItemType Directory -Force -Path $SplatWorkDir | Out-Null
        $SplatWorkDir = (Resolve-Path -LiteralPath $SplatWorkDir).Path
        $SplatWorkDirActive = $SplatWorkDir
    } catch {
        Write-Warning "Splat work folder $SplatWorkDir is not usable now ($_); it stays saved, and splat jobs refuse to start unless the runs drive has 40 GB free."
    }
}

$savedSettings = [ordered]@{
    version = 1
    blender_exe = $BlenderExe
    port = $Port
    tls_port = $TlsPort
    runner_token = $RunnerToken
    splat_work_dir = $SplatWorkDir
}
[System.IO.File]::WriteAllText(
    $SettingsPath,
    (($savedSettings | ConvertTo-Json -Depth 3) + [Environment]::NewLine),
    $Utf8NoBom
)

$configText = [System.IO.File]::ReadAllText($ConfigPath)
$tomlBlender = $BlenderExe.Replace("\", "/").Replace('"', '\"')
$blenderLine = 'blender_exe = "' + $tomlBlender + '"'
if ($configText -match '(?m)^blender_exe\s*=.*$') {
    $configText = [regex]::Replace($configText, '(?m)^blender_exe\s*=.*$', $blenderLine, 1)
} else {
    $configText = $blenderLine + [Environment]::NewLine + $configText
}
[System.IO.File]::WriteAllText($ConfigPath, $configText, $Utf8NoBom)

$uv = $null
$uvPath = ""
if ($env:BENCH_RUNNER_UV) {
    if (-not (Test-Path -LiteralPath $env:BENCH_RUNNER_UV -PathType Leaf)) {
        throw "BENCH_RUNNER_UV does not point to a file."
    }
    $uvPath = (Resolve-Path -LiteralPath $env:BENCH_RUNNER_UV).Path
} else {
    $uv = Get-Command uv.exe -ErrorAction SilentlyContinue
}
if (-not $uvPath -and -not $uv) {
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) {
        throw "uv is required and WinGet is unavailable. Install uv from https://docs.astral.sh/uv/getting-started/installation/ and rerun."
    }
    Write-Host "Installing uv with WinGet..." -ForegroundColor Cyan
    & $winget.Source install --id=astral-sh.uv -e --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) { throw "WinGet could not install uv (exit $LASTEXITCODE)." }
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" +
        [Environment]::GetEnvironmentVariable("Path", "User")
    $uv = Get-Command uv.exe -ErrorAction SilentlyContinue
    if (-not $uv) {
        $candidate = Join-Path $env:USERPROFILE ".local\bin\uv.exe"
        if (Test-Path -LiteralPath $candidate) { $uv = Get-Item -LiteralPath $candidate }
    }
}
if (-not $uvPath -and -not $uv) { throw "uv was installed but is not visible in this PowerShell session. Open a new terminal and rerun this script." }
if (-not $uvPath) {
    $uvPath = if ($uv.Source) { $uv.Source } elseif ($uv.FullName) { $uv.FullName } else { $null }
}
if (-not $uvPath) { throw "Could not resolve the uv executable path. Open a new terminal and rerun this script." }

Write-Host "Installing locked runner dependencies..." -ForegroundColor Cyan
Push-Location $ConsoleDir
try {
    & $uvPath sync --frozen --python 3.11 --managed-python
    if ($LASTEXITCODE -ne 0) { throw "uv sync failed (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}

# Runner tools (portable Node, GLB optimizer, Brush, splat-transform): one shared installer, also used standalone by the
# dev-PC station. Flattened in the runner package, so it sits next to this script in both layouts.
. (Join-Path $PSScriptRoot "install-runner-tools.ps1")
Invoke-RunnerToolsInstall

# The Blender MCP runtime (addon + locked server venv) lives in .runner\blender-mcp-v1.0.0. It used to be
# reinstalled on every start; on 2026-11-29 a restart during an eval tried to move it aside while that eval's MCP
# server ran from it, the move stopped half-way outside the rollback, and every later eval died with
# "ModuleNotFoundError: blmcp". Now it is reinstalled only when it fails its check, never while a process runs
# from it, and the swap is all-or-nothing: whatever was there before is restored if any step fails.
# The install record each runtime carries (.bench-runtime.json) names the bundles it came from.
$McpRuntimeIdentity = @{ version = "1.0.0"; addon_sha256 = $expectedAddonHash; server_sha256 = $expectedServerHash }

# Processes whose executable lives under $Dir (the MCP bridge and its venv python run from the runtime). Only
# processes named like an exe in $Dir are inspected: reading every process's path takes seconds on a busy PC.
function Get-ProcessesUnder([string]$Dir) {
    $prefix = [System.IO.Path]::GetFullPath($Dir).TrimEnd('\') + '\'
    $names = @([System.IO.Directory]::EnumerateFiles($Dir, "*.exe", [System.IO.SearchOption]::AllDirectories) |
        ForEach-Object { [System.IO.Path]::GetFileNameWithoutExtension($_) } | Sort-Object -Unique)
    if ($names.Count -eq 0) { return @() }
    return @(Get-Process -Name $names -ErrorAction SilentlyContinue | Where-Object {
        $exe = $null
        try { $exe = $_.Path } catch { }
        $exe -and $exe.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
    })
}

# Every file of $Bundle must be under $Dir with the same size; returns the first that isn't, or $null.
function Find-BundleMismatch([string]$Bundle, [string]$Dir) {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($Bundle)
    try {
        foreach ($entry in $zip.Entries) {
            if (-not $entry.Name) { continue }
            $path = Join-Path $Dir ($entry.FullName.Replace('/', '\'))
            $info = New-Object System.IO.FileInfo($path)
            if (-not $info.Exists -or $info.Length -ne $entry.Length) { return $entry.FullName }
        }
    } finally {
        $zip.Dispose()
    }
    return $null
}

# Why the installed runtime needs reinstalling, or $null when it is this exact version and works. $Python is the
# interpreter for the import check (the runtime's own venv python unless a test passes another).
function Get-McpRuntimeProblem([string]$RuntimeDir, [string]$AddonBundle, [string]$ServerBundle, [hashtable]$Identity, [string]$Python = "") {
    if (-not (Test-Path -LiteralPath $RuntimeDir -PathType Container)) { return "not installed" }
    $markerPath = Join-Path $RuntimeDir ".bench-runtime.json"
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return "no install record" }
    try { $marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json } catch { return "unreadable install record" }
    foreach ($key in @("version", "addon_sha256", "server_sha256")) {
        if ([string]$marker.$key -ne [string]$Identity[$key]) { return "installed from a different bundle ($key)" }
    }
    # Cheap checks first; the walk over every bundle file (about a second) comes last.
    $bridge = Join-Path $RuntimeDir "server\.venv\Scripts\blender-mcp.exe"
    if (-not (Test-Path -LiteralPath $bridge -PathType Leaf)) { return "bridge missing" }
    if (-not $Python) { $Python = Join-Path $RuntimeDir "server\.venv\Scripts\python.exe" }
    if (-not (Test-Path -LiteralPath $Python -PathType Leaf)) { return "venv python missing" }
    $missing = Find-BundleMismatch $AddonBundle (Join-Path $RuntimeDir "addon")
    if ($missing) { return "addon file missing or changed: $missing" }
    $missing = Find-BundleMismatch $ServerBundle (Join-Path $RuntimeDir "server")
    if ($missing) { return "server file missing or changed: $missing" }
    # Native stderr must not turn into a terminating error (Windows PowerShell does that under Stop).
    $ErrorActionPreference = "Continue"
    $null = & $Python -I -c "import blmcp" 2>&1
    if ($LASTEXITCODE -ne 0) { return "the server venv cannot import blmcp (exit $LASTEXITCODE)" }
    return $null
}

# Moves back what a failed install moved aside. $LiveIsNew: $RuntimeDir now holds the new (failed) install, which
# goes. A live folder that still holds part of the old runtime (a move that stopped half-way) gets every missing
# entry back from $Backup.
function Restore-McpRuntime([string]$RuntimeDir, [string]$Backup, [bool]$LiveIsNew) {
    if (-not (Test-Path -LiteralPath $Backup)) { return }
    if ($LiveIsNew -and (Test-Path -LiteralPath $RuntimeDir)) {
        Remove-Item -LiteralPath $RuntimeDir -Recurse -Force
    }
    if (-not (Test-Path -LiteralPath $RuntimeDir)) {
        [System.IO.Directory]::Move($Backup, $RuntimeDir)
        return
    }
    Merge-MissingItems $Backup $RuntimeDir
    Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue
}

function Merge-MissingItems([string]$From, [string]$To) {
    foreach ($item in @(Get-ChildItem -LiteralPath $From -Force)) {
        $dest = Join-Path $To $item.Name
        if (-not (Test-Path -LiteralPath $dest)) {
            if ($item.PSIsContainer) { [System.IO.Directory]::Move($item.FullName, $dest) }
            else { [System.IO.File]::Move($item.FullName, $dest) }
        } elseif ($item.PSIsContainer) {
            Merge-MissingItems $item.FullName $dest
        }
    }
}

# Extracts and validates both bundles into $Staging, swaps them in for $RuntimeDir (the old one goes to $Backup),
# installs the locked server venv and records the install. Any failure after the old runtime was touched restores it.
function Install-McpRuntime([string]$RuntimeDir, [string]$Staging, [string]$Backup, [string]$AddonBundle, [string]$ServerBundle, [string]$UvPath, [hashtable]$Identity) {
    $stateDir = Split-Path -Parent $RuntimeDir
    $leaf = Split-Path -Leaf $RuntimeDir
    # Leftovers of earlier attempts (other PIDs); in use or not, they are never read.
    Get-ChildItem -LiteralPath $stateDir -Force -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like ".$leaf.staging-*" -or $_.Name -like ".$leaf.previous-*" } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    try {
        $stagedAddonDir = Join-Path $Staging "addon"
        $stagedServerDir = Join-Path $Staging "server"
        [System.IO.Compression.ZipFile]::ExtractToDirectory($AddonBundle, $stagedAddonDir)
        [System.IO.Compression.ZipFile]::ExtractToDirectory($ServerBundle, $stagedServerDir)

        $addonManifest = Join-Path $stagedAddonDir "blender_manifest.toml"
        $serverManifest = Join-Path $stagedServerDir "manifest.json"
        $addonText = if (Test-Path -LiteralPath $addonManifest -PathType Leaf) {
            Get-Content -LiteralPath $addonManifest -Raw
        } else { "" }
        if ($addonText -notmatch '(?m)^id\s*=\s*"mcp"' -or
            $addonText -notmatch '(?m)^version\s*=\s*"1\.0\.0"' -or
            $addonText -notmatch '(?m)^maintainer\s*=\s*"Blender Lab"' -or
            $addonText -notmatch '(?m)^blender_version_min\s*=\s*"5\.1\.0"') {
            throw "Official Blender MCP addon manifest identity is invalid."
        }
        if (-not (Test-Path -LiteralPath $serverManifest -PathType Leaf)) {
            throw "Official Blender MCP server manifest is missing."
        }
        $serverMetadata = Get-Content -LiteralPath $serverManifest -Raw | ConvertFrom-Json
        if ($serverMetadata.version -ne "1.0.0" -or
            $serverMetadata.author.name -ne "Blender Lab" -or
            $serverMetadata.repository.url -ne "https://projects.blender.org/lab/blender_mcp") {
            throw "Official Blender MCP server manifest identity is invalid."
        }

        $hadPrevious = Test-Path -LiteralPath $RuntimeDir
        $liveIsNew = $false
        try {
            # Directory.Move is one rename: it moves the whole folder or nothing (Move-Item may not).
            if ($hadPrevious) { [System.IO.Directory]::Move($RuntimeDir, $Backup) }
            [System.IO.Directory]::Move($Staging, $RuntimeDir)
            $liveIsNew = $true
            $serverDir = Join-Path $RuntimeDir "server"
            & $UvPath sync --project $serverDir --frozen --python 3.11 --managed-python | Out-Host
            if ($LASTEXITCODE -ne 0) {
                throw "Official Blender MCP uv sync failed (exit $LASTEXITCODE)."
            }
            $bridge = Join-Path $serverDir ".venv\Scripts\blender-mcp.exe"
            if (-not (Test-Path -LiteralPath $bridge -PathType Leaf)) {
                throw "The locked Blender MCP bridge was not installed at $bridge."
            }
            $record = [ordered]@{ version = $Identity.version; addon_sha256 = $Identity.addon_sha256; server_sha256 = $Identity.server_sha256 }
            [System.IO.File]::WriteAllText((Join-Path $RuntimeDir ".bench-runtime.json"), ($record | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
        } catch {
            $why = $_.Exception.Message
            try {
                Restore-McpRuntime $RuntimeDir $Backup $liveIsNew
            } catch {
                throw "Official Blender MCP install failed ($why), and restoring the previous runtime failed too: $($_.Exception.Message). Parts of it may be in $Backup."
            }
            if ($hadPrevious) {
                throw "Official Blender MCP install failed; the previous working runtime was restored. $why"
            }
            throw
        }
        Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue
    } finally {
        Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Checks the installed runtime and reinstalls it only when it fails the check and nothing runs from it.
# Returns "current", "in-use" (needed reinstalling, left alone) or "installed".
function Update-McpRuntime([string]$RuntimeDir, [string]$Staging, [string]$Backup, [string]$AddonBundle, [string]$ServerBundle, [string]$UvPath, [hashtable]$Identity, [string]$Python = "") {
    $problem = Get-McpRuntimeProblem $RuntimeDir $AddonBundle $ServerBundle $Identity $Python
    if (-not $problem) {
        Write-Host "Blender MCP runtime v$($Identity.version) is installed and passes its check; not reinstalling."
        return "current"
    }
    if (Test-Path -LiteralPath $RuntimeDir) {
        $users = @(Get-ProcessesUnder $RuntimeDir)
        if ($users.Count -gt 0) {
            $list = ($users | ForEach-Object { "$($_.ProcessName) $($_.Id)" }) -join ", "
            Write-Warning "Blender MCP runtime needs reinstalling ($problem), but it is in use by $list; not reinstalling it now. It is reinstalled on the next start with nothing running from it."
            return "in-use"
        }
    }
    Write-Host "Installing official Blender Lab MCP v$($Identity.version) ($problem)..." -ForegroundColor Cyan
    Install-McpRuntime $RuntimeDir $Staging $Backup $AddonBundle $ServerBundle $UvPath $Identity
    return "installed"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$McpRuntimeState = Update-McpRuntime $OfficialRuntimeDir $RuntimeStaging $RuntimeBackup $AddonBundle $ServerBundle $uvPath $McpRuntimeIdentity
$McpBridge = Join-Path $OfficialServerDir ".venv\Scripts\blender-mcp.exe"
$configText = [System.IO.File]::ReadAllText($ConfigPath)
$tomlMcpBridge = $McpBridge.Replace("\", "/").Replace('"', '\"')
$mcpLine = 'mcp_command = ["' + $tomlMcpBridge + '"]'
if ($configText -match '(?m)^mcp_command\s*=.*$') {
    $configText = [regex]::Replace($configText, '(?m)^mcp_command\s*=.*$', $mcpLine, 1)
} else {
    $configText = $configText + [Environment]::NewLine + $mcpLine + [Environment]::NewLine
}
[System.IO.File]::WriteAllText($ConfigPath, $configText, $Utf8NoBom)

if (-not $SkipFirewall) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    # The console port and the LAN TLS port for run sync, Private profile only.
    # Same rule names as runner-lan-enable.ps1, which the console's health check reads.
    if ($isAdmin) {
        foreach ($rulePort in @($Port, $TlsPort)) {
            $ruleName = "Blender-Bench Runner TCP $rulePort"
            if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
                New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $rulePort -Profile Private | Out-Null
                Write-Host "Added Private-network firewall rule for TCP $rulePort." -ForegroundColor Green
            }
        }
    } else {
        Write-Warning "Firewall rules were not added because PowerShell is not elevated. If another PC cannot connect, run runner-lan-enable.ps1 once as Administrator (or allow TCP $Port and $TlsPort on the Private profile)."
    }
}

$env:BENCH_REPO_ROOT = $Root
$env:BENCH_RUNNER_TOKEN = $RunnerToken
$env:BENCH_LAN_TLS_PORT = [string]$TlsPort
$env:BENCH_MCP_ADDON_DIR = $OfficialAddonDir
$env:BENCH_MCP_BRIDGE_VERSION = "1.0.0"
if ($SplatWorkDirActive) {
    $env:BENCH_SPLAT_WORK_DIR = $SplatWorkDirActive
} else {
    Remove-Item Env:BENCH_SPLAT_WORK_DIR -ErrorAction SilentlyContinue
}
if ($OpenRouterApiKey) {
    $env:OPENROUTER_API_KEY = $OpenRouterApiKey
} else {
    Remove-Item Env:OPENROUTER_API_KEY -ErrorAction SilentlyContinue
}
# No fallback between routes: anthropic/* contestants need an Anthropic key.
# The panel-saved key goes into the bench-only variable, which the harness
# prefers over ANTHROPIC_API_KEY; a stray ANTHROPIC_API_KEY inherited by this
# process is dropped so runner keys only ever come from the panel.
Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
if ($AnthropicApiKey) {
    $env:BLENDERBENCH_ANTHROPIC_API_KEY = $AnthropicApiKey
} else {
    Remove-Item Env:BLENDERBENCH_ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
}
# Same rule for openai/* contestants: the panel-saved key goes into the
# bench-only variable the harness prefers over OPENAI_API_KEY, and a stray
# inherited OPENAI_API_KEY is dropped.
Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
if ($OpenAIApiKey) {
    $env:BLENDERBENCH_OPENAI_API_KEY = $OpenAIApiKey
} else {
    Remove-Item Env:BLENDERBENCH_OPENAI_API_KEY -ErrorAction SilentlyContinue
}
# Same rule for google/* contestants (Gemini API key). Both general key
# variables the harness falls back to are dropped. Vertex AI is not set from
# the panel: BLENDERBENCH_GOOGLE_CLOUD_PROJECT (+ gcloud application-default
# credentials) in the runner user's environment selects it when no key is saved.
Remove-Item Env:GEMINI_API_KEY -ErrorAction SilentlyContinue
Remove-Item Env:GOOGLE_API_KEY -ErrorAction SilentlyContinue
if ($GoogleApiKey) {
    $env:BLENDERBENCH_GOOGLE_API_KEY = $GoogleApiKey
} else {
    Remove-Item Env:BLENDERBENCH_GOOGLE_API_KEY -ErrorAction SilentlyContinue
}

# A previous runner can still hold the port: a crashed server Windows has not
# fully released, or a stale instance from the other launch path (double-click
# vs. scheduled task). Binding uvicorn would then fail with "address in use" and
# a double-click of start-runner.cmd appears to do nothing. Free the port first,
# never touching our own process, so the launcher is reliably idempotent.
# The LAN TLS port too: a console orphaned by a crashed agent can keep only
# that listener alive, and the new console then cannot bind it (WinError 10048).
# (bench-runner adopts a console that still answers /api/health instead of
# running this script, so only stale holders reach this point.)
foreach ($heldPort in @($Port, $TlsPort)) {
    try {
        $portHolders = @(Get-NetTCPConnection -LocalPort $heldPort -State Listen -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess -Unique |
            Where-Object { $_ -and $_ -ne $PID })
        foreach ($holderPid in $portHolders) {
            Write-Host "Port $heldPort is still held by PID $holderPid; stopping that stale runner..." -ForegroundColor Yellow
            & taskkill /PID $holderPid /T /F 2>$null | Out-Null
        }
        if ($portHolders) { Start-Sleep -Seconds 1 }
    } catch {
        Write-Warning "Could not free port $heldPort before launch: $($_.Exception.Message)"
    }
}

$addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -ne "127.0.0.1" -and $_.IPAddress -notlike "169.254.*" } |
    Select-Object -ExpandProperty IPAddress -Unique

Write-Host ""
Write-Host "Runner ready. Keep this window open." -ForegroundColor Green
foreach ($address in $addresses) {
    Write-Host "  URL   : http://${address}:$Port"
}
if (-not $addresses) { Write-Host "  URL   : http://<RUNNER-PC-IP>:$Port" }
Write-Host "  Token : $RunnerToken"
Write-Host "Paste the URL and token into Eval Lab -> RUNNER CONNECTION."
if (-not $OpenRouterApiKey -and -not $AnthropicApiKey -and -not $OpenAIApiKey) {
    Write-Host "Then save the OpenRouter, Anthropic and/or OpenAI key there; the runner will protect each with Windows DPAPI." -ForegroundColor Yellow
} else {
    if (-not $OpenRouterApiKey) {
        Write-Host "Save the OpenRouter key there to run models other than anthropic/* and openai/*." -ForegroundColor Yellow
    }
    if (-not $AnthropicApiKey) {
        Write-Host "Save the Anthropic key there to run anthropic/* models." -ForegroundColor Yellow
    }
    if (-not $OpenAIApiKey) {
        Write-Host "Save the OpenAI key there to run openai/* models." -ForegroundColor Yellow
    }
}
Write-Host "Press Ctrl+C to stop the runner."
Write-Host ""

Push-Location $ConsoleDir
try {
    & $uvPath run uvicorn console.app:app --host 0.0.0.0 --port $Port
} finally {
    Pop-Location
}
