@echo off
rem Sets up a freshly flashed Raspberry Pi as an MFD display (over the network).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pc\add-pi.ps1"
echo.
pause
