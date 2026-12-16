# =====================================================================
#  common.ps1  -  shared by the MFD Hub PC scripts
# =====================================================================
$Root      = Split-Path -Parent $PSScriptRoot           # the extracted MFD-Hub folder
$HubPy     = Join-Path $Root 'hub\mfd_hub.py'
$PyPathTxt = Join-Path $PSScriptRoot 'python-path.txt'
$PisPath   = Join-Path $PSScriptRoot 'pis.json'
$KeyPath   = Join-Path $env:USERPROFILE '.ssh\id_ed25519'
$HubUrl    = 'http://127.0.0.1:8080'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Fail($text) { Write-Host ""; Write-Host "[X] $text" -ForegroundColor Red; exit 1 }

# ---- Python (3.8 or newer) ------------------------------------------
function Find-Python {
    if (Test-Path $PyPathTxt) {
        $p = (Get-Content $PyPathTxt -Raw).Trim()
        if ($p -and (Test-Path $p)) { return $p }
    }
    $probe = 'import sys;assert sys.version_info>=(3,8);print(sys.executable)'
    foreach ($cmd in 'py', 'python', 'python3') {
        $c = Get-Command $cmd -ErrorAction SilentlyContinue
        if (-not $c) { continue }
        if ($cmd -eq 'py') { $out = & $c.Source -3 -c $probe 2>$null } else { $out = & $c.Source -c $probe 2>$null }
        if ($LASTEXITCODE -eq 0 -and $out) {
            $p = ([string]($out | Select-Object -Last 1)).Trim()
            if ($p -and (Test-Path $p)) { return $p }
        }
    }
    foreach ($glob in "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe", "$env:ProgramFiles\Python3*\python.exe") {
        $f = Get-ChildItem $glob -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
        if ($f) { return $f.FullName }
    }
    return $null
}

# ---- Hub --------------------------------------------------------------
function Get-HubInfo {
    try { return Invoke-RestMethod "$HubUrl/api/info" -TimeoutSec 2 } catch { return $null }
}

function Start-Hub {
    if (Get-HubInfo) { return $true }
    $py = Find-Python
    if (-not $py) { Say "Python not found - run 'Setup MFD Hub.bat' first." Yellow; return $false }
    Start-Process -FilePath $py -ArgumentList "`"$HubPy`"" -WorkingDirectory (Split-Path $HubPy) -WindowStyle Minimized
    for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if (Get-HubInfo) { return $true } }
    Say "The hub didn't start. Open the minimised 'MFD Hub' window (or run python hub\mfd_hub.py) to see why." Yellow
    return $false
}

# ---- Pis known to this PC -------------------------------------------
function Get-Pis {
    if (-not (Test-Path $PisPath)) { return @() }
    # (Windows PowerShell returns a JSON array as one object: unroll it.)
    try { $data = ConvertFrom-Json (Get-Content $PisPath -Raw); return @($data | ForEach-Object { $_ }) } catch { return @() }
}
function Save-Pis($list) {
    [IO.File]::WriteAllText($PisPath, (ConvertTo-Json @($list) -Depth 3), $Utf8NoBom)
}
function Add-Pi($name, $hostName, $user) {
    $list = @(Get-Pis | Where-Object { $_.host -ne $hostName })
    $list += [pscustomobject]@{ name = $name; host = $hostName; user = $user }
    Save-Pis $list
}

# ---- Network / SSH ----------------------------------------------------
function Test-MfdPort([string]$TargetHost, [int]$Port, [int]$Ms = 3000) {
    $client = New-Object Net.Sockets.TcpClient
    try { $t = $client.ConnectAsync($TargetHost, $Port); return ($t.Wait($Ms) -and $client.Connected) }
    catch { return $false }
    finally { $client.Close() }
}

# This PC's address as seen from the Pi (the network card that reaches it).
function Get-LocalIpFor([string]$TargetHost) {
    try {
        $ip = [Net.Dns]::GetHostAddresses($TargetHost) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1
        $u = New-Object Net.Sockets.UdpClient
        $u.Connect($ip, 9)
        $local = $u.Client.LocalEndPoint.Address.ToString()
        $u.Close()
        return $local
    } catch { return $null }
}

# SSH options. Call ssh at script level so prompts show:  $a = Get-SshArgs $pi; & ssh @a mfd status
function Get-SshArgs($Pi, [switch]$Interactive) {
    $a = @('-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new')
    if ($Interactive) { $a += '-t' } else { $a += @('-o', 'BatchMode=yes') }
    if (Test-Path $KeyPath) { $a += @('-i', $KeyPath) }
    $a += "$($Pi.user)@$($Pi.host)"
    return ,$a
}

function Test-OpenSsh {
    foreach ($exe in 'ssh', 'scp', 'ssh-keygen') {
        if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) {
            Say "[X] '$exe' not found. Install Windows' OpenSSH Client:" Red
            Say "    Settings > System > Optional features > View features > OpenSSH Client"
            return $false
        }
    }
    return $true
}

function Find-VncViewer {
    foreach ($p in (Join-Path $env:ProgramFiles 'TigerVNC\vncviewer.exe'), (Join-Path ${env:ProgramFiles(x86)} 'TigerVNC\vncviewer.exe')) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    $portable = Get-ChildItem -Path $Root -Filter 'vncviewer*.exe' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
    if ($portable) { return $portable.FullName }
    return $null
}
