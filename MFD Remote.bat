@echo off
rem Menu: remote control (VNC), command window (SSH), test data, reload, restart, reboot.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pc\mfd-remote.ps1"
