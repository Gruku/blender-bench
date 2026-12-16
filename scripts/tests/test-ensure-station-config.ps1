# User intent: prove ensure-station-config.ps1 fills the splat_work_dir gap and never overwrites the user's settings.
$ErrorActionPreference = "Stop"
$script = Join-Path (Split-Path -Parent $PSScriptRoot) "ensure-station-config.ps1"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("station-cfg-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force $tmp | Out-Null
$drive = Join-Path $tmp "datadrive"
New-Item -ItemType Directory -Force $drive | Out-Null
$fails = 0
function Check([bool]$ok, [string]$what) { if (-not $ok) { Write-Host "FAIL: $what"; $script:fails++ } }

# 1. an existing config without the key gets it, first, and keeps everything else
$cfg = Join-Path $tmp "a.toml"
Set-Content -LiteralPath $cfg -Value "checkout = 'C:/bb'`r`nlan = true" -Encoding ascii
& $script -Config $cfg -DataDrive $drive -Root $tmp | Out-Null
$t = Get-Content -LiteralPath $cfg -Raw
Check ($t -match "(?m)^splat_work_dir = '.*bench-splat'") "key added"
Check ($t -match "checkout = 'C:/bb'" -and $t -match "lan = true") "user keys kept"
Check ($t.IndexOf("splat_work_dir") -lt $t.IndexOf("checkout")) "key goes before other keys"

# 2. rerun and a user-set value: nothing changes
$before = Get-Content -LiteralPath $cfg -Raw
& $script -Config $cfg -DataDrive $drive -Root $tmp | Out-Null
Check ((Get-Content -LiteralPath $cfg -Raw) -eq $before) "idempotent"
$cfg2 = Join-Path $tmp "b.toml"
Set-Content -LiteralPath $cfg2 -Value "checkout = 'C:/bb'`r`nsplat_work_dir = 'E:/mine'" -Encoding ascii
$before = Get-Content -LiteralPath $cfg2 -Raw
& $script -Config $cfg2 -DataDrive $drive -Root $tmp | Out-Null
Check ((Get-Content -LiteralPath $cfg2 -Raw) -eq $before) "user value untouched"

# 3. no config: created with a checkout and the key; no data drive: nothing written
$cfg3 = Join-Path $tmp "sub\c.toml"
& $script -Config $cfg3 -DataDrive $drive -Root $tmp | Out-Null
$t = Get-Content -LiteralPath $cfg3 -Raw
Check ($t -match "checkout = '" -and $t -match "splat_work_dir = ") "new config has checkout and key"
$cfg4 = Join-Path $tmp "d.toml"
& $script -Config $cfg4 -DataDrive (Join-Path $tmp "no-such-drive") -Root $tmp | Out-Null
Check (-not (Test-Path -LiteralPath $cfg4)) "no data drive, no file"

Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($fails -gt 0) { Write-Host "$fails check(s) failed"; exit 1 }
Write-Host "all station config tests passed"
