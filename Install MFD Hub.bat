@echo off
rem =====================================================================
rem  Install MFD Hub.bat  -  installs or updates the MFD Hub in one go.
rem  Download this one file, double-click it, and follow the window.
rem  Run it again at any time to update. Your screens and settings are kept.
rem  https://github.com/CHATTERBOX98/mfd-hub
rem =====================================================================
setlocal
set "MFDI_SELF=%~f0"
rem Everything runs from this one line, so updating this file while it runs is safe.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText($env:MFDI_SELF); $i=$s.IndexOf([string][char]35+'PS'+'-BEGIN'); Invoke-Expression $s.Substring($i)" & echo. & pause & exit /b

#PS-BEGIN
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$RepoZip   = 'https://github.com/CHATTERBOX98/mfd-hub/archive/refs/heads/main.zip'
$PythonExe = 'https://www.python.org/ftp/python/3.13.17/python-3.13.17-amd64.exe'
$Dest      = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'MFD-Hub'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Step($n, $text) { Write-Host ""; Write-Host "[$n/7] $text" -ForegroundColor Cyan }
function Fail($text) {
    Write-Host ""
    Write-Host "[X] $text" -ForegroundColor Red
    Write-Host "    Nothing else was changed. Fix the above, then run this file again." -ForegroundColor Red
    exit 1
}

function Find-Python {
    $probe = 'import sys;assert sys.version_info>=(3,8);print(sys.executable)'
    foreach ($cmd in 'py', 'python', 'python3') {
        $c = Get-Command $cmd -ErrorAction SilentlyContinue
        if (-not $c) { continue }
        try {
            if ($cmd -eq 'py') { $out = & $c.Source -3 -c $probe 2>$null } else { $out = & $c.Source -c $probe 2>$null }
        } catch { continue }
        if ($LASTEXITCODE -eq 0 -and $out) {
            $p = ([string]($out | Select-Object -Last 1)).Trim()
            if ($p -and (Test-Path $p)) { return $p }
        }
    }
    foreach ($glob in "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe", "$env:ProgramFiles\Python3*\python.exe", "C:\Python3*\python.exe") {
        $f = Get-ChildItem $glob -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
        if ($f) { return $f.FullName }
    }
    return $null
}

function Get-HubInfo {
    try { return Invoke-RestMethod 'http://127.0.0.1:8080/api/info' -TimeoutSec 2 } catch { return $null }
}

function New-Shortcut($path, $target, $workDir, $minimised) {
    $sh = New-Object -ComObject WScript.Shell
    $lnk = $sh.CreateShortcut($path)
    $lnk.TargetPath = $target
    $lnk.WorkingDirectory = $workDir
    if ($minimised) { $lnk.WindowStyle = 7 }
    $lnk.Save()
}

Clear-Host
Say "==============================================================" Green
Say "  MFD HUB - INSTALL / UPDATE" Green
Say "  Extra MFD screens for Arma Reforger (RMWS mod)" Green
Say "==============================================================" Green
Say "This puts the MFD Hub in: $Dest"
Say "It downloads the hub (and Python if you don't have it), sets up"
Say "Windows for it, adds shortcuts and starts it. Takes a few minutes."
$update = Test-Path (Join-Path $Dest 'hub\mfd_hub.py')
if ($update) { Say "An MFD Hub is already installed there: it will be updated. Your screens and settings are kept." Yellow }

# ---- 1. Stop a running hub (it is restarted at the end) ------------------
Step 1 "Checking for a running MFD Hub"
$running = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like '*mfd_hub.py*' })
if ($running.Count) {
    foreach ($p in $running) { try { Stop-Process -Id $p.ProcessId -Force } catch {} }
    Start-Sleep -Seconds 2
    Say "Stopped the running hub. It starts again at the end."
} else {
    Say "Not running."
}

# ---- 2. Download and copy the hub ----------------------------------------
Step 2 "Downloading the MFD Hub"
$tmp = Join-Path $env:TEMP ('mfd-hub-install-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$zip = Join-Path $tmp 'mfd-hub.zip'
try { Invoke-WebRequest -Uri $RepoZip -OutFile $zip -UseBasicParsing } catch { Fail "Could not download the MFD Hub. Check your internet connection. ($($_.Exception.Message))" }
try { Expand-Archive -Path $zip -DestinationPath $tmp -Force } catch { Fail "Could not unpack the download. ($($_.Exception.Message))" }
$src = Get-ChildItem $tmp -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'hub\mfd_hub.py') } | Select-Object -First 1
if (-not $src) { Fail "The download did not contain the hub." }
New-Item -ItemType Directory -Path $Dest -Force | Out-Null
Copy-Item -Path (Join-Path $src.FullName '*') -Destination $Dest -Recurse -Force
Get-ChildItem $Dest -Recurse -File | Unblock-File -ErrorAction SilentlyContinue
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
Say "Installed in $Dest" Green

# ---- 3. Python ------------------------------------------------------------
Step 3 "Python (the hub runs on it)"
$py = Find-Python
if ($py) {
    Say "Found: $py"
} else {
    Say "Python is not installed. Installing it now (free, from python.org) - this can take a minute or two..."
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        try { winget install -e --id Python.Python.3.13 --scope user --silent --accept-package-agreements --accept-source-agreements | Out-Host } catch {}
        $py = Find-Python
    }
    if (-not $py) {
        $pyInst = Join-Path $env:TEMP 'python-installer.exe'
        try {
            Invoke-WebRequest -Uri $PythonExe -OutFile $pyInst -UseBasicParsing
            Start-Process -FilePath $pyInst -ArgumentList '/quiet InstallAllUsers=0 PrependPath=1 Include_test=0' -Wait
        } catch { Say "Python download or install failed: $($_.Exception.Message)" Yellow }
        Remove-Item $pyInst -Force -ErrorAction SilentlyContinue
        $py = Find-Python
    }
    if (-not $py) {
        Start-Process 'https://www.python.org/downloads/windows/'
        Fail "Python could not be installed automatically. Install it from the page that just opened (tick 'Add python.exe to PATH'), then run this file again."
    }
    Say "Python installed: $py" Green
}
[IO.File]::WriteAllText((Join-Path $Dest 'pc\python-path.txt'), $py, $Utf8NoBom)

# ---- 4. Windows Firewall ----------------------------------------------------
Step 4 "Letting phones and Raspberry Pis on your network reach the hub"
if (Get-NetFirewallRule -DisplayName 'MFD Hub' -ErrorAction SilentlyContinue) {
    Say "Already set up."
} else {
    Say "Windows will now ask for permission. Click YES." Yellow
    $cmd = "New-NetFirewallRule -DisplayName 'MFD Hub' -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private,Domain | Out-Null"
    try { Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -Command $cmd" } catch {}
    if (Get-NetFirewallRule -DisplayName 'MFD Hub' -ErrorAction SilentlyContinue) { Say "Done." Green }
    else { Say "Skipped (permission refused). Screens on this PC still work; phones and Pis may not connect. Run this file again to retry." Yellow }
}
$public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
if ($public.Count) {
    Say "Your network '$($public[0].Name)' is set to Public, which blocks phones and Pis." Yellow
    Say "To fix: Settings > Network & internet > your connection > Network profile type: Private" Yellow
}

# ---- 5. Shortcuts -------------------------------------------------------------
Step 5 "Adding shortcuts"
$startBat = Join-Path $Dest 'Start MFD Hub.bat'
New-Shortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'MFD Hub.lnk') $startBat $Dest $true
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'MFD Hub'
New-Item -ItemType Directory -Path $menu -Force | Out-Null
New-Shortcut (Join-Path $menu 'MFD Hub.lnk') $startBat $Dest $true
New-Shortcut (Join-Path $menu 'Add a Raspberry Pi screen.lnk') (Join-Path $Dest 'Add Pi Display.bat') $Dest $false
New-Shortcut (Join-Path $menu 'MFD Remote (Raspberry Pi).lnk') (Join-Path $Dest 'MFD Remote.bat') $Dest $false
New-Shortcut (Join-Path $menu 'Update MFD Hub.lnk') (Join-Path $Dest 'Install MFD Hub.bat') $Dest $false
New-Shortcut (Join-Path $menu 'MFD Hub folder.lnk') $Dest $Dest $false
[IO.File]::WriteAllText((Join-Path $menu 'MFD Hub setup page.url'), "[InternetShortcut]`r`nURL=http://localhost:8080/setup`r`n", $Utf8NoBom)
Say "Desktop: 'MFD Hub'.  Start menu: 'MFD Hub' folder." Green

# ---- 6. Start with Windows -------------------------------------------------------
Step 6 "Start with Windows"
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'MFD Hub.lnk'
$answer = (Read-Host "Start the MFD Hub automatically when Windows starts? Press Enter for YES, or type N").Trim().ToUpper()
if ($answer -ne 'N') {
    New-Shortcut $startup $startBat $Dest $true
    Say "Yes - it will start with Windows." Green
} else {
    if (Test-Path $startup) { Remove-Item $startup -Force }
    Say "No - start it with the 'MFD Hub' shortcut on your desktop."
}

# ---- 7. Start the hub ---------------------------------------------------------------
Step 7 "Starting the MFD Hub"
$hubPy = Join-Path $Dest 'hub\mfd_hub.py'
Start-Process -FilePath $py -ArgumentList "`"$hubPy`"" -WorkingDirectory (Split-Path $hubPy) -WindowStyle Minimized
$info = $null
for ($i = 0; $i -lt 30 -and -not $info; $i++) { Start-Sleep -Milliseconds 500; $info = Get-HubInfo }
if (-not $info) { Fail "The hub didn't start. Open the minimised 'MFD Hub' window on the taskbar to see why." }
Start-Process 'http://localhost:8080/setup'

Write-Host ""
Say "==============================================================" Green
Say "  DONE - the MFD Hub is running (minimised 'MFD Hub' window)." Green
Say "==============================================================" Green
Say "The setup page has opened in your browser. Next:"
Say "  1. Add your screens there (phone / tablet, Raspberry Pi, or a pre-made MFD)."
if ($info.ips) { Say "     Phones and tablets: open  http://$(@($info.ips)[0]):8080  on the same Wi-Fi." }
Say "  2. In Arma Reforger: Settings > Radar & MWS (press Q / E if you can't see the tab):"
Say "       Show radar and MFD on = External screens"
Say "       External screens      = how many screens you use"
Say "       Hub address           = leave blank"
Say "To update later: Start menu > MFD Hub > Update MFD Hub."
