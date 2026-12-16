# =====================================================================
#  mfd-remote.ps1  -  run via "MFD Remote.bat"
#  One menu for the hub and the Raspberry Pi displays.
# =====================================================================
. (Join-Path $PSScriptRoot 'common.ps1')
$sshOk = Test-OpenSsh
$pis = @(Get-Pis)
$pi = if ($pis.Count) { $pis[0] } else { $null }

function Pause-Menu { [void](Read-Host "`nPress Enter for the menu") }
function Need-Pi { if (-not $pi) { Say "No Pi added yet - run 'Add Pi Display.bat' first." Yellow; return $false }; if (-not $sshOk) { return $false }; return $true }

function Send-TestData([int]$Seconds = 15) {
    $udp = New-Object Net.Sockets.UdpClient
    $t0 = Get-Date
    Say "Sending test data to the hub for $Seconds s - watch your MFD screens..."
    try {
        while (((Get-Date) - $t0).TotalSeconds -lt $Seconds) {
            $t = ((Get-Date) - $t0).TotalSeconds
            $d = [ordered]@{
                hdg  = [math]::Round(($t * 20) % 360, 1); ias = [math]::Round(90 + 20 * [math]::Sin($t / 3), 1)
                gs   = [math]::Round(85 + 18 * [math]::Sin($t / 3), 1); alt = [math]::Round(1500 + 300 * [math]::Sin($t / 5))
                ralt = [math]::Round(400 + 250 * [math]::Sin($t / 5)); vs = [math]::Round(600 * [math]::Cos($t / 5))
                rpm  = [math]::Round(100 + 2 * [math]::Sin($t), 1); tq = [math]::Round(70 + 25 * [math]::Sin($t / 2), 1)
                tot  = [math]::Round(700 + 80 * [math]::Sin($t / 4)); fuel = [math]::Round([math]::Max(0, 80 - $t), 1)
            }
            $bytes = [Text.Encoding]::UTF8.GetBytes(($d | ConvertTo-Json -Compress))
            [void]$udp.Send($bytes, $bytes.Length, '127.0.0.1', 49098)
            Start-Sleep -Milliseconds 50
        }
    } finally { $udp.Close() }
    Say "Done."
}

while ($true) {
    Clear-Host
    $hub = Get-HubInfo
    Say "  ===  MFD HUB  ::  REMOTE  ===" Green
    Say ("  Hub: " + $(if ($hub) { "running (version $($hub.version))" } else { "NOT running" }))
    Say ("  Pi : " + $(if ($pi) { "$($pi.name)  ($($pi.user)@$($pi.host))" } else { "none added" }))
    Say ""
    Say "   1  Remote control of the Pi (VNC window)"
    Say "   2  Command window on the Pi (SSH)"
    Say "   3  Hub setup page"
    Say "   4  Send test data (15 s)"
    Say "   5  Reload all MFD screens"
    Say "   6  Restart the MFD display on the Pi"
    Say "   7  Pi status"
    Say "   8  Reboot the Pi"
    Say "   9  Shut down the Pi"
    Say "   H  Start the hub"
    Say "   P  Switch Pi"
    Say "   Q  Quit"
    Say ""
    $choice = (Read-Host "  Choose").Trim().ToUpper()
    switch ($choice) {
        '1' {
            if (-not $pi) { Say "No Pi added yet." Yellow; Pause-Menu; break }
            $v = Find-VncViewer
            if ($v) { Start-Process $v -ArgumentList "$($pi.host)::5900" }
            else { Say "TigerVNC Viewer not found - install it from https://sourceforge.net/projects/tigervnc/files/stable/" Yellow; Pause-Menu }
        }
        '2' {
            if (Need-Pi) {
                $a = "-o StrictHostKeyChecking=accept-new"; if (Test-Path $KeyPath) { $a += " -i `"$KeyPath`"" }
                Start-Process ssh -ArgumentList "$a $($pi.user)@$($pi.host)"
            } else { Pause-Menu }
        }
        '3' { if (Start-Hub) { Start-Process "http://localhost:8080/setup" } else { Pause-Menu } }
        '4' { if ($hub) { Send-TestData 15 } else { Say "Start the hub first (H)." Yellow }; Pause-Menu }
        '5' {
            try { Invoke-RestMethod -Method Post "$HubUrl/api/reload" -TimeoutSec 3 | Out-Null; Say "All MFD screens reloading." Green }
            catch { Say "Hub not running." Yellow }
            Pause-Menu
        }
        '6' { if (Need-Pi) { $a = Get-SshArgs $pi; & ssh @a mfd restart }; Pause-Menu }
        '7' { if (Need-Pi) { $a = Get-SshArgs $pi; & ssh @a mfd status }; Pause-Menu }
        '8' {
            if ((Need-Pi) -and (Read-Host "Reboot the Pi? (Y/N)").Trim().ToUpper() -eq 'Y') { $a = Get-SshArgs $pi -Interactive; & ssh @a sudo systemctl reboot }
            Pause-Menu
        }
        '9' {
            if ((Need-Pi) -and (Read-Host "Shut down the Pi? (Y/N)").Trim().ToUpper() -eq 'Y') {
                $a = Get-SshArgs $pi -Interactive; & ssh @a sudo systemctl poweroff
                Say "Wait for the green light to stop flashing before unplugging."
            }
            Pause-Menu
        }
        'H' { if (Start-Hub) { Say "Hub running." Green }; Pause-Menu }
        'P' {
            $pis = @(Get-Pis)
            if (-not $pis.Count) { Say "No Pis added yet." Yellow; Pause-Menu; break }
            for ($i = 0; $i -lt $pis.Count; $i++) { Say "  $($i + 1)  $($pis[$i].name)  ($($pis[$i].host))" }
            $n = 0
            if ([int]::TryParse((Read-Host "Number").Trim(), [ref]$n) -and $n -ge 1 -and $n -le $pis.Count) { $pi = $pis[$n - 1] }
        }
        'Q' { exit 0 }
    }
}
