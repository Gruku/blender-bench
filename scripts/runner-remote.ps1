# User intent: manage the LAN runner PC entirely over SSH from the dev machine -
# start/stop/restart/status/logs via the Scheduled-Task bridge, one-time task
# registration, and per-file deploy - so the runner never needs hands-on access.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet("start", "stop", "restart", "status", "logs", "register", "deploy")]
    [string]$Command,

    [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
    [string[]]$Path = @(),

    [string]$RunnerHost = "192.168.50.20",
    [string]$User = "operator",
    [string]$KeyFile = (Join-Path $HOME ".ssh\id_ed25519_runner"),
    [string]$RunnerRoot = "C:/Users/operator/Tools/blender-bench-runner-windows",
    [int]$Tail = 60,
    [string]$TaskName = "BlenderBench-Runner"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

# Quoting through ssh into remote PowerShell is hopeless (nested quotes arrive
# literally); -EncodedCommand sidesteps it entirely.
function Invoke-RemotePs([string]$Script) {
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($Script))
    $output = & ssh -i $KeyFile "$User@$RunnerHost" powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded 2>&1 6>$null
    # Remote powershell mirrors progress/information records to stderr as
    # CLIXML; the readable lines already arrived on stdout. Depending on the
    # local host that stderr shows up rehydrated (ErrorRecord) or as a raw
    # blob - drop both, but keep real errors for when the command fails.
    $remoteErrors = @()
    foreach ($line in $output) {
        if ($line -is [System.Management.Automation.ErrorRecord]) {
            $remoteErrors += "$line"
            continue
        }
        $text = "$line"
        if ($text -eq "#< CLIXML") { continue }
        if ($text.StartsWith("<Objs ")) {
            foreach ($errMatch in [regex]::Matches($text, '<S S="Error">([^<]*)</S>')) {
                $remoteErrors += [System.Net.WebUtility]::HtmlDecode($errMatch.Groups[1].Value).TrimEnd("_")
            }
            continue
        }
        $text
    }
    if ($LASTEXITCODE -ne 0) {
        foreach ($remoteError in $remoteErrors) { Write-Host $remoteError -ForegroundColor Red }
        throw "Remote command failed (ssh exit $LASTEXITCODE)."
    }
}

# The runner archive flattens scripts/ and docs/runner/README.md to the package
# root; deploy mirrors that mapping so repo paths land where the runner expects.
function Get-RemoteRelativePath([string]$RepoRelative) {
    $normalized = $RepoRelative.Replace("\", "/")
    if ($normalized.StartsWith("./")) { $normalized = $normalized.Substring(2) }
    if ($normalized -eq "docs/runner/README.md") { return "README.md" }
    if ($normalized -like "scripts/*") { return $normalized.Substring("scripts/".Length) }
    return $normalized
}

switch ($Command) {
    "register" {
        Invoke-RemotePs ("& '{0}/register-runner-task.ps1' -TaskName '{1}'" -f $RunnerRoot, $TaskName)
    }
    "deploy" {
        if (-not $Path) {
            throw "deploy needs repo-relative file paths, e.g.: runner-remote.ps1 deploy harness/blenderbench/runners/oneshot.py scripts/runner-ctl.ps1"
        }
        foreach ($item in $Path) {
            $local = Join-Path $RepoRoot $item
            if (-not (Test-Path -LiteralPath $local -PathType Leaf)) {
                throw "Not a file in the repo: $local"
            }
            $remote = "{0}/{1}" -f $RunnerRoot, (Get-RemoteRelativePath $item)
            & scp -i $KeyFile $local "${User}@${RunnerHost}:$remote"
            if ($LASTEXITCODE -ne 0) { throw "scp failed for $item (exit $LASTEXITCODE)." }
            Write-Host "deployed $item -> $remote"
        }
        Write-Host "Restart the runner to load new code: .\scripts\runner-remote.ps1 restart"
    }
    default {
        Invoke-RemotePs ("& '{0}/runner-ctl.ps1' {1} -Tail {2} -TaskName '{3}'" -f $RunnerRoot, $Command, $Tail, $TaskName)
    }
}
