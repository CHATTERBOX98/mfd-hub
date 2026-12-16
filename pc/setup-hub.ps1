# =====================================================================
#  setup-hub.ps1  -  run via "Setup MFD Hub.bat" (once)
#   1. Python (installs it with winget if needed)
#   2. Windows Firewall: let screens on your network reach the hub
#   3. Optional: start the hub with Windows
#   4. Starts the hub and opens the setup page
# =====================================================================
. (Join-Path $PSScriptRoot 'common.ps1')
Say "=== MFD HUB :: SETUP ===" Green

# ---- 1. Python --------------------------------------------------------
$py = Find-Python
if (-not $py) {
    Say "Python 3 is needed (free, from python.org)." Yellow
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        if ((Read-Host "Install Python 3.12 now with winget? (Y/N)").Trim().ToUpper() -eq 'Y') {
            winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
            $py = Find-Python
        }
    }
    if (-not $py) {
        Start-Process "https://www.python.org/downloads/windows/"
        Fail "Install Python 3 from the page that just opened (tick 'Add python.exe to PATH'), then run this again."
    }
}
[IO.File]::WriteAllText($PyPathTxt, $py, $Utf8NoBom)
Say "Python: $py"

# ---- 2. Firewall --------------------------------------------------------
$rule = Get-NetFirewallRule -DisplayName 'MFD Hub' -ErrorAction SilentlyContinue
if ($rule) {
    Say "Firewall rule 'MFD Hub' already there."
} else {
    Say "Adding a Windows Firewall rule so Pis and phones can reach the hub (TCP 8080, home networks only)."
    Say "Windows will ask for permission - click Yes." Cyan
    $cmd = "New-NetFirewallRule -DisplayName 'MFD Hub' -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private,Domain | Out-Null"
    try {
        Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -Command $cmd"
        if (Get-NetFirewallRule -DisplayName 'MFD Hub' -ErrorAction SilentlyContinue) { Say "Firewall rule added." Green }
        else { Say "Firewall rule not added. Screens on other devices may not connect." Yellow }
    } catch { Say "Firewall rule skipped (permission refused)." Yellow }
}
$public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
if ($public.Count) {
    Say "Your network '$($public[0].Name)' is set to Public, which blocks Pis and phones." Yellow
    Say "Fix: Settings > Network & internet > (your connection) > Network profile type: Private" Yellow
}

# ---- 3. Start with Windows ----------------------------------------------
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'MFD Hub.lnk'
if ((Read-Host "Start the MFD Hub automatically when Windows starts? (Y/N)").Trim().ToUpper() -eq 'Y') {
    $sh = New-Object -ComObject WScript.Shell
    $lnk = $sh.CreateShortcut($startup)
    $lnk.TargetPath = Join-Path $Root 'Start MFD Hub.bat'
    $lnk.WorkingDirectory = $Root
    $lnk.WindowStyle = 7
    $lnk.Save()
    Say "Added to Windows start-up." Green
} elseif (Test-Path $startup) {
    Remove-Item $startup
    Say "Removed from Windows start-up."
}

# ---- 4. Start + open setup ------------------------------------------------
if (Start-Hub) {
    Say "Hub running. Opening the setup page..." Green
    Start-Process "http://localhost:8080/setup"
} else {
    Fail "The hub could not start."
}
