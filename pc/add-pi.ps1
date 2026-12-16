# =====================================================================
#  add-pi.ps1  -  run via "Add Pi Display.bat"
#  Turns a freshly flashed Raspberry Pi into an MFD display for the hub:
#   - picks which hub screen(s) the Pi shows (main + optional second)
#   - makes an SSH key on this PC (no password needed afterwards)
#   - copies the "pi" folder to the Pi and runs its installer
# =====================================================================
. (Join-Path $PSScriptRoot 'common.ps1')
Say "=== MFD HUB :: ADD A RASPBERRY PI DISPLAY ===" Green
if (-not (Test-OpenSsh)) { exit 1 }

# ---- 1. Hub and its Pi screens -------------------------------------------
if (-not (Start-Hub)) { Fail "Start the MFD Hub first (Start MFD Hub.bat)." }
$cfg = Invoke-RestMethod "$HubUrl/api/config"
$piScreens = @($cfg.displays | Where-Object { $_.type -eq 'pi' })
if (-not $piScreens.Count) {
    Start-Process "http://localhost:8080/setup"
    Fail "No Raspberry Pi screens in the hub setup yet. In the setup page that just opened, add a 'Raspberry Pi screen', press Save, then run this again."
}

# ---- 2. Which Pi ------------------------------------------------------------
$known = @(Get-Pis)
if ($known.Count) {
    Say "Pis already added:"; for ($i = 0; $i -lt $known.Count; $i++) { Say "  $($i + 1)  $($known[$i].name)  ($($known[$i].user)@$($known[$i].host))" }
}
$hostName = (Read-Host "Pi name or IP address (e.g. mfd.local or 192.168.1.50)").Trim()
if (-not $hostName) { Fail "No Pi given." }
$prev = $known | Where-Object { $_.host -eq $hostName } | Select-Object -First 1
$defUser = if ($prev) { $prev.user } else { '' }
$user = (Read-Host "Pi username$(if ($defUser) { " [$defUser]" })").Trim()
if (-not $user) { $user = $defUser }
if (-not $user) { Fail "No username given." }
while (-not (Test-MfdPort $hostName 22)) {
    Say "Can't reach '$hostName' on SSH (port 22). Check: Pi on, first boot finished, SSH turned on in Raspberry Pi Imager." Yellow
    $new = (Read-Host "Type the Pi's IP address (router's device list), or press Enter to try again").Trim()
    if ($new) { $hostName = $new }
}

# ---- 3. Which screens --------------------------------------------------------
Say ""
Say "Hub screens for Raspberry Pis:"
for ($i = 0; $i -lt $piScreens.Count; $i++) {
    $s = $piScreens[$i]; $where = if ($s.screen -eq 2) { 'second screen' } else { 'main screen' }
    Say "  $($i + 1)  $($s.name)  (id $($s.id), set up as $where)"
}
function Pick($prompt, [switch]$Optional) {
    while ($true) {
        $a = (Read-Host $prompt).Trim()
        if (-not $a -and $Optional) { return $null }
        $n = 0
        if ([int]::TryParse($a, [ref]$n) -and $n -ge 1 -and $n -le $piScreens.Count) { return $piScreens[$n - 1] }
        Say "Type a number from the list$(if ($Optional) { ', or press Enter for none' })." Yellow
    }
}
$s1 = Pick "Which one does this Pi's MAIN screen show? (number)"
$s2 = Pick "Second screen on this Pi? (number, or Enter for none)" -Optional
if ($s2 -and $s2.id -eq $s1.id) { Say "Same screen picked twice - using the main screen only." Yellow; $s2 = $null }

# ---- 4. Hub address as the Pi will see it -----------------------------------
$pcIp = Get-LocalIpFor $hostName
if (-not $pcIp) { $pcIp = (Read-Host "This PC's IP address (for the Pi to reach the hub)").Trim() }
$hub = "http://${pcIp}:8080"
Say "The Pi will connect to the hub at $hub"

# ---- 5. SSH key ---------------------------------------------------------------
if (-not (Test-Path $KeyPath)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $KeyPath) | Out-Null
    Start-Process ssh-keygen -ArgumentList "-q -t ed25519 -N `"`" -C mfd-pc -f `"$KeyPath`"" -NoNewWindow -Wait
    if (-not (Test-Path "$KeyPath.pub")) { Fail "Could not create an SSH key at $KeyPath" }
    Say "SSH key created: $KeyPath"
}
cmd /c "ssh-keygen -R $hostName >nul 2>&1"    # a freshly flashed Pi has a new identity

# ---- 6. Copy + install ------------------------------------------------------
$stageParent = $env:TEMP
$stage = Join-Path $stageParent 'mfd-install'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
Copy-Item (Join-Path $Root 'pi') $stage -Recurse
Copy-Item "$KeyPath.pub" (Join-Path $stage 'pc_key.pub')
Get-ChildItem $stage -Recurse -File | ForEach-Object {
    $t = [IO.File]::ReadAllText($_.FullName)
    if ($t.Contains("`r`n")) { [IO.File]::WriteAllText($_.FullName, $t.Replace("`r`n", "`n"), $Utf8NoBom) }
}

Say ""
Say "Copying to the Pi. Type the Pi password if asked (nothing shows while typing)." Cyan
Push-Location $stageParent
& scp -r -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new 'mfd-install' "${user}@${hostName}:"
$code = $LASTEXITCODE
Pop-Location
if ($code -ne 0) { Fail "Copy failed (scp exit $code). Check the username and password." }

Say ""
Say "Installing on the Pi (a few minutes). Type the Pi password again if asked." Cyan
$envArgs = @("MFD_HUB=$hub", "MFD_SCREEN1=$($s1.id)")
if ($s2) { $envArgs += "MFD_SCREEN2=$($s2.id)" }
& ssh -t -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new -i $KeyPath "${user}@${hostName}" sudo env @envArgs bash mfd-install/install.sh
if ($LASTEXITCODE -ne 0) { Fail "The installer on the Pi reported a problem (exit $LASTEXITCODE). Screenshot this window." }

$label = if ($s2) { "$($s1.name) + $($s2.name)" } else { $s1.name }
Add-Pi $label $hostName $user
Say ""
Say "Done. The Pi is rebooting into: $label" Green
Say "Use 'MFD Remote.bat' for remote control, the command window and checks."
Say "Tip: reserve this PC's IP ($pcIp) in your router so the Pi always finds the hub."
