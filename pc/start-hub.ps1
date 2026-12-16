# =====================================================================
#  start-hub.ps1  -  run via "Start MFD Hub.bat"
#  Starts the hub (a minimised window - close it to stop the hub).
#  The hub opens your pre-made MFD screens itself if set up to.
# =====================================================================
param([switch]$OpenSetup)
. (Join-Path $PSScriptRoot 'common.ps1')

if (Get-HubInfo) {
    Say "The MFD Hub is already running." Green
} elseif (-not (Start-Hub)) {
    Start-Sleep -Seconds 8
    exit 1
} else {
    Say "MFD Hub started (minimised window 'python' - close it to stop the hub)." Green
}
if ($OpenSetup) { Start-Process "http://localhost:8080/setup" }
Start-Sleep -Seconds 2
