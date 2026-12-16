:: User intent: one double-click starts the whole eval stack reachable from a
:: phone on the same Wi-Fi — browse, vote, and launch runs from the couch.
@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0dev-stack.ps1" -Lan %*
pause
