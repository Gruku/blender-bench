@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not exist "bench-runner.exe" (
  echo Extract the Station ZIP first. For a source checkout see docs\start.md.
  goto fail
)
where uv >nul 2>nul || goto fail
where node >nul 2>nul || goto fail
where npm >nul 2>nul || goto fail
if not exist "apps\web\node_modules\next\dist\bin\next" (
  pushd apps\web || goto fail
  call npm ci || goto fail
  popd
)
uv sync --locked --project apps\console || goto fail
if not exist ".runner" mkdir ".runner"
if not exist ".runner\portable.toml" powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $p=Join-Path $pwd '.runner\portable.toml'; $s='checkout = '+(ConvertTo-Json -Compress -InputObject $pwd.Path)+[Environment]::NewLine+'lan = false'+[Environment]::NewLine+'tools = false'; [IO.File]::WriteAllText($p,$s,[Text.UTF8Encoding]::new($false))" || goto fail
".\bench-runner.exe" station --config ".runner\portable.toml" %*
if errorlevel 1 goto fail
exit /b 0
:fail
echo Station could not start. Check Node.js 22, npm, uv and the installation steps in docs\start.md.
if not defined BENCH_REHEARSAL pause
exit /b 1
