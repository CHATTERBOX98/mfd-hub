@echo off
rem First-time setup: Python, firewall, start with Windows, then opens the setup page.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pc\setup-hub.ps1"
echo.
pause
