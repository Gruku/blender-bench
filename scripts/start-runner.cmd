@echo off
rem Double-clickable launcher for the Blender-Bench portable runner.
rem Batch files are not subject to PowerShell execution policy, so this works
rem even when the extracted files still carry the Mark-of-the-Web and
rem setup-and-start-runner.ps1 alone is refused as "not digitally signed".
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-and-start-runner.ps1" %*
if errorlevel 1 (
    echo.
    echo Runner setup exited with an error. Review the output above.
    pause
)
endlocal
