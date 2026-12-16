# User intent: the station's Update and Publish cards run our build scripts from a process whose PATH may lack rustup's
# ~\.cargo\bin (started at login or from a shortcut); dot-source this so "cargo" resolves anyway, or fail saying why.
#   . (Join-Path $PSScriptRoot "use-cargo.ps1")

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    $candidates = @()
    if ($env:CARGO_HOME) { $candidates += (Join-Path $env:CARGO_HOME "bin") }
    $candidates += (Join-Path $env:USERPROFILE ".cargo\bin")
    $found = $candidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ "cargo.exe") } | Select-Object -First 1
    if (-not $found) {
        throw "cargo not found: not on PATH and not in $($candidates -join ' or '). Install Rust with rustup (https://rustup.rs), then retry."
    }
    $env:PATH = "$found;$env:PATH"
    Write-Host "cargo was not on PATH; using $found\cargo.exe"
}
