@echo off
rem Starts the MFD Hub (runs in a minimised window - close that window to stop it).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pc\start-hub.ps1" %*
