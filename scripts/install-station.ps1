# User intent: put the dev station (bench-runner station) where rebuilding apps/runner never hits a running exe, and
# keep it current without anyone quitting it: with a station running this just asks it to update itself (the same
# build + install + restart the station window's "Update station" button does); with none running it builds, installs
# and starts one. A station too old to update itself gets the new exe installed under it, to be restarted by hand.
# -BuildOnly is the build step the station runs for its own update.
#
#   powershell -File scripts\install-station.ps1            # update the running station, or build, install, start
#   powershell -File scripts\install-station.ps1 -NoStart   # build and install only, even with a station running
#   powershell -File scripts\install-station.ps1 -BuildOnly -OutDir <dir>   # leave bench-runner.exe in <dir>, nothing else
#
# The installed copy lives in %LOCALAPPDATA%\BlenderBench\station\bench-runner.exe (-DestDir elsewhere). The install
# is the exe's own `station-install`, which moves a running exe aside instead of overwriting it, so it never fails
# because the station is running, and records which source the exe was built from.

param(
    [switch]$NoStart,
    [switch]$BuildOnly,
    [string]$OutDir = "",
    [string]$DestDir = "",
    # station.toml to fill the splat_work_dir gap in (default ~/.blender-bench/station.toml).
    [string]$StationConfig = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $root "apps\runner"
if (-not $DestDir) { $DestDir = Join-Path $env:LOCALAPPDATA "BlenderBench\station" }
$destExe = Join-Path $DestDir "bench-runner.exe"
if ($BuildOnly -and -not $OutDir) { throw "-BuildOnly needs -OutDir <folder to leave bench-runner.exe in>" }

# Is a station running that this install would sit under? Only the default install dir is checked against the real
# instance port: a scratch -DestDir must not find (and update) the live station. The env var is the test seam that
# points both at a scratch station.
$stationUp = $false
if (-not $BuildOnly -and (Test-Path -LiteralPath $destExe) -and ($env:BENCH_STATION_INSTANCE_PORT -or -not $PSBoundParameters.ContainsKey("DestDir"))) {
    $port = 47661
    if ($env:BENCH_STATION_INSTANCE_PORT) { $port = [int]$env:BENCH_STATION_INSTANCE_PORT }
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $pending = $client.BeginConnect("127.0.0.1", $port, $null, $null)
        $stationUp = $pending.AsyncWaitHandle.WaitOne(500) -and $client.Connected
        $client.Close()
    } catch { $stationUp = $false }
}

# A running station does its own update (it keeps the console and the site up and hands them to the new process),
# unless -NoStart asked for build and install only. A station too old to know --update, or one that does not answer,
# falls through to a plain build and install: that works under a running exe because the install moves it aside.
if ($stationUp -and -not $NoStart) {
    $asked = $false
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $reply = & $destExe station --update 2>&1
        $asked = ($LASTEXITCODE -eq 0)
    } catch { $asked = $false }
    $ErrorActionPreference = $prev
    if ($asked) {
        Write-Host "asked the running station to update itself; it builds and restarts on its own. Follow it in its window (Station log): a refusal (a build or publish running, a dirty checkout) is only reported there."
        return
    }
    Write-Host "the running station could not be asked to update itself (an older station, or no answer); building and installing over it instead"
}

. (Join-Path $PSScriptRoot "use-cargo.ps1")
Push-Location $runner
try { cargo build --release } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $runner "target" }
$exe = Join-Path $target "release\bench-runner.exe"

if ($BuildOnly) {
    New-Item -ItemType Directory -Force $OutDir | Out-Null
    Copy-Item -LiteralPath $exe -Destination (Join-Path $OutDir "bench-runner.exe") -Force
    Write-Host "built $exe -> $OutDir\bench-runner.exe"
    return
}

& $exe station-install --to $destExe --checkout $root | Out-Host
if ($LASTEXITCODE -ne 0) { throw "could not install $destExe" }

# Splat jobs want ~40 GB of scratch and C: is small: default the splat work folder to D:\bench-splat when D: exists.
$configArgs = @{ Root = $root }
if ($StationConfig) { $configArgs["Config"] = $StationConfig }
& (Join-Path $PSScriptRoot "ensure-station-config.ps1") @configArgs

if ($stationUp) {
    Write-Host "installed over the running station; quit it from its window and start it again to run the new version (nothing was restarted)"
} elseif (-not $NoStart) {
    Start-Process $destExe -ArgumentList "station"
    Write-Host "station started (its window opens without taking focus; tick 'Start with Windows' there to keep it)"
}
