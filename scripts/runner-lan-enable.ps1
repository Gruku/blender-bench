# User intent: one elevated run on a runner PC opens its console and LAN-sync TLS ports to the
# Private network, so the dev PC can download finished runs directly (runner-agent-014). It reports
# the network profile and never switches Public -> Private by itself.
[CmdletBinding()]
param(
    [int]$Port = 0,
    [int]$TlsPort = 0
)

$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") { throw "This runner script targets Windows." }

# Same root resolution as setup-and-start-runner.ps1 (repo scripts/ or flattened package root).
if (Test-Path (Join-Path $PSScriptRoot "apps\console")) { $Root = $PSScriptRoot } else { $Root = Split-Path -Parent $PSScriptRoot }
$SettingsPath = Join-Path $Root ".runner\settings.json"
$settings = $null
if (Test-Path -LiteralPath $SettingsPath) {
    try { $settings = Get-Content -LiteralPath $SettingsPath -Raw | ConvertFrom-Json } catch { $settings = $null }
}
function Get-SavedPort([string]$Name, [int]$Default) {
    if ($null -ne $settings -and $settings.PSObject.Properties.Name -contains $Name -and [int]$settings.$Name -gt 0) {
        return [int]$settings.$Name
    }
    return $Default
}
if ($Port -le 0) { $Port = Get-SavedPort "port" 8765 }
if ($TlsPort -le 0) { $TlsPort = Get-SavedPort "tls_port" 8767 }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this once from an elevated PowerShell (Run as Administrator): it adds Windows Firewall rules."
}

# Rule names match setup-and-start-runner.ps1 and the console's /api/health lan check.
foreach ($rulePort in @($Port, $TlsPort)) {
    $ruleName = "Blender-Bench Runner TCP $rulePort"
    $existing = @(Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)
    if ($existing.Count -gt 0) {
        $existing | Set-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -Profile Private
        Write-Host "Firewall rule present: $ruleName (Private, inbound allow)." -ForegroundColor Green
    } else {
        New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $rulePort -Profile Private | Out-Null
        Write-Host "Added firewall rule: $ruleName (Private, inbound allow)." -ForegroundColor Green
    }
}

Write-Host ""
Write-Host "Network profiles:"
$profiles = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue)
if ($profiles.Count -eq 0) {
    Write-Warning "No network connection profile found; the LAN path cannot be checked."
}
foreach ($p in $profiles) {
    Write-Host ("  {0} ({1}): {2}" -f $p.InterfaceAlias, $p.Name, $p.NetworkCategory)
}
$public = @($profiles | Where-Object { [string]$_.NetworkCategory -eq "Public" })
if ($public.Count -gt 0) {
    Write-Warning ("These connections are on the Public profile, where the rules above do not apply: " +
        (($public | ForEach-Object { $_.InterfaceAlias }) -join ", ") + ".")
    Write-Warning "This script does not change that. If this is your trusted LAN, switch it yourself: Settings > Network > (connection) > Private, or Set-NetConnectionProfile -InterfaceAlias '<name>' -NetworkCategory Private."
}
Write-Host ""
Write-Host "Restart the runner so the console listens on TLS port $TlsPort (Eval Lab health shows lan.firewall / lan.profile)."
