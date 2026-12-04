param([ValidateRange(320,7680)][int]$PhoneWidth = 604, [ValidateRange(320,7680)][int]$PhoneHeight = 1252, [switch]$Configure)
# Installs the vendor's display manager through the exact Microsoft WinGet manifest.
# The vendor UI performs driver installation and Windows handles its administrator prompt.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap {
    $logDirectory = Join-Path $env:LOCALAPPDATA 'Cretli\VirtualDisplayManager\setup'
    [IO.Directory]::CreateDirectory($logDirectory) | Out-Null
    ($_ | Out-String) + $_.ScriptStackTrace | Set-Content -LiteralPath (Join-Path $logDirectory 'last-error.txt')
    break
}
if ([long]$PhoneWidth * $PhoneHeight -gt 16777216) { throw 'Phone resolution is too large.' }
$package = 'VirtualDrivers.Virtual-Display-Driver'
$config = 'C:\VirtualDisplayDriver\vdd_settings.xml'
if ($Configure) {
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $canWrite = $false
    try {
        $file = [IO.File]::Open($config, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
        $file.Dispose()
        $probe = Join-Path (Split-Path -Parent $config) ([Guid]::NewGuid().ToString() + '.tmp')
        [IO.File]::WriteAllText($probe, '')
        [IO.File]::Delete($probe)
        $canWrite = $true
    } catch [UnauthorizedAccessException] { }
    if (-not $admin -and -not $canWrite) {
        Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Configure', '-PhoneWidth', $PhoneWidth, '-PhoneHeight', $PhoneHeight)
        exit
    }
    if (-not (Test-Path -LiteralPath $config)) { throw 'Install the Virtual Display Driver first, then run this script with -Configure.' }
    [xml]$xml = Get-Content -LiteralPath $config -Raw
    if (-not $xml.vdd_settings.resolutions) { throw 'Unsupported Virtual Display Driver settings file.' }
    Copy-Item -LiteralPath $config -Destination ($config + '.cretli-' + (Get-Date -Format 'yyyyMMddHHmmss') + '.bak')
    $sizes = @(@($PhoneWidth,$PhoneHeight), @(360,800), @(390,844), @(412,915), @(480,960), @(540,1200), @(604,1252), @(720,1280), @(720,1600), @(1080,1920))
    foreach ($size in $sizes) {
        foreach ($pair in @($size, @($size[1],$size[0]))) {
            $w = [int]$pair[0]; $h = [int]$pair[1]
            if (@($xml.vdd_settings.resolutions.resolution | Where-Object { [int]$_.width -eq $w -and [int]$_.height -eq $h }).Count) { continue }
            $resolution = $xml.CreateElement('resolution')
            foreach ($entry in @(@('width',$w), @('height',$h), @('refresh_rate',60))) {
                $node = $xml.CreateElement($entry[0]); $node.InnerText = [string]$entry[1]; $resolution.AppendChild($node) | Out-Null
            }
            $xml.vdd_settings.resolutions.AppendChild($resolution) | Out-Null
        }
    }
    $temporary = $config + '.cretli.tmp'; $xml.Save($temporary)
    try {
        [IO.File]::Replace($temporary, $config, ($config + '.cretli.previous.bak'))
    } catch [UnauthorizedAccessException] {
        # Some installations allow writing settings but deny replacing the file itself.
        # The dated backup above remains available if this write is interrupted.
        [IO.File]::WriteAllBytes($config, [IO.File]::ReadAllBytes($temporary))
        [IO.File]::Delete($temporary)
    }
    $count = [Math]::Max(1, [int]$xml.vdd_settings.monitors.count)
    $pipe = New-Object IO.Pipes.NamedPipeClientStream('.', 'MTTVirtualDisplayPipe', [IO.Pipes.PipeDirection]::Out)
    try {
        $pipe.Connect(5000)
        $bytes = [Text.Encoding]::Unicode.GetBytes(('SETDISPLAYCOUNT ' + $count))
        $pipe.Write($bytes,0,$bytes.Length); $pipe.Flush()
    } finally { $pipe.Dispose() }
    Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class CretliSetupSession { [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index); }'
    if ([CretliSetupSession]::GetSystemMetrics(0x1000) -eq 0) {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\DisplaySwitch.exe') -ArgumentList '/extend' -Wait
    } else {
        Write-Host 'An RDP session is active. Virtual monitors are available from the local Windows console session.'
    }
    Write-Host 'Phone resolutions added. In Cretli refresh the displays, select Virtual monitor and choose Match phone.'
    exit
}
if ((Test-Path -LiteralPath $config) -and (Test-Path -LiteralPath '\\.\pipe\MTTVirtualDisplayPipe')) {
    & $PSCommandPath -Configure -PhoneWidth $PhoneWidth -PhoneHeight $PhoneHeight
    exit
}
$manager = $null
$packages = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    & winget.exe install --id $package --version 25.7.23 --exact --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity
    if (Test-Path -LiteralPath $packages) {
        $manager = Get-ChildItem -LiteralPath $packages -Directory -Filter 'VirtualDrivers.Virtual-Display-Driver_*' |
            ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Filter 'VDD Control.exe' -File -Recurse } | Select-Object -First 1
    }
}
if (-not $manager) {
    # Fixed vendor asset and SHA-256 from Microsoft's 25.7.23 WinGet manifest.
    $url = 'https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/download/25.7.23/VDD.Control.25.7.23.zip'
    $sha256 = 'A701F2272E9FCF382849B24F913C6DD07597B3B1116525F2E90182F019609154'
    $directory = Join-Path $env:LOCALAPPDATA 'Cretli\VirtualDisplayManager\25.7.23'
    [IO.Directory]::CreateDirectory($directory) | Out-Null
    $archive = Join-Path $directory 'vendor.zip'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    if (-not (Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha256) {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 180
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha256) { Remove-Item -LiteralPath $archive; throw 'Virtual display manager checksum mismatch.' }
    Expand-Archive -LiteralPath $archive -DestinationPath $directory -Force
    $manager = Get-ChildItem -LiteralPath $directory -Filter 'VDD Control.exe' -File -Recurse | Select-Object -First 1
}
if (-not $manager) { throw 'The verified vendor archive does not contain its manager.' }
Start-Process -FilePath $manager.FullName -WorkingDirectory $manager.Directory.FullName
Write-Host 'In Virtual Display Driver Control, choose Install and approve the Windows administrator prompt.'
Write-Host 'Add a virtual monitor in Extend mode. Return to Cretli, refresh the display list and select Virtual monitor.'

$deadline = (Get-Date).AddMinutes(5)
while ((Get-Date) -lt $deadline) {
    if ((Test-Path -LiteralPath $config) -and (Test-Path -LiteralPath '\\.\pipe\MTTVirtualDisplayPipe')) {
        & $PSCommandPath -Configure -PhoneWidth $PhoneWidth -PhoneHeight $PhoneHeight
        exit
    }
    Start-Sleep -Seconds 2
}
Write-Host 'After installing the driver, run this script again with -Configure to add phone resolutions.'
