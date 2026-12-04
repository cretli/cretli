param([switch]$RestoreWatchdog, [string]$StatePath, [int]$OwnerPid)
# Private desktop helper. JSON lines over stdio only; no listener or persisted captures.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Web.Extensions
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$sources = @((Join-Path $PSScriptRoot 'cretli-desktop-display.cs'))
if (-not $RestoreWatchdog) { $sources += (Join-Path $PSScriptRoot 'cretli-desktop-worker.cs') }
$references = @('System.Drawing', 'System.Windows.Forms', 'System.Web.Extensions', 'PresentationCore', 'WindowsBase', 'System.Xaml')
# Compiling the C# sources costs seconds on every connect (csc plus antivirus scans), so keep
# one DLL per source revision in the user's profile and fall back to in-memory compilation.
function Import-CretliTypes {
    $cacheDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Cretli\Desktop\bin'
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        $text = ($sources | ForEach-Object { [IO.File]::ReadAllText($_) }) -join "`n--`n"
        $hash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text + $PSVersionTable.CLRVersion)) | Select-Object -First 12 | ForEach-Object { $_.ToString('x2') })
        $dll = Join-Path $cacheDir ("cretli-desktop-$hash.dll")
        if (-not (Test-Path -LiteralPath $dll)) {
            [IO.Directory]::CreateDirectory($cacheDir) | Out-Null
            $temp = Join-Path $cacheDir ([Guid]::NewGuid().ToString('N') + '.tmp.dll')
            Add-Type -ReferencedAssemblies $references -Path $sources -OutputAssembly $temp -OutputType Library
            try { [IO.File]::Move($temp, $dll) } catch { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
        }
        if (-not ('CretliDisplay' -as [type])) { Add-Type -Path $dll }
        if (('CretliDisplay' -as [type]) -and ($RestoreWatchdog -or ('CretliDesktop' -as [type]))) { return }
    } catch { }
    if (-not ('CretliDisplay' -as [type])) { Add-Type -ReferencedAssemblies $references -Path $sources }
}
Import-CretliTypes
if ($RestoreWatchdog) {
    try {
        $owner = [Diagnostics.Process]::GetProcessById($OwnerPid)
        $seen = $false
        while (-not $owner.WaitForExit(1000)) {
            if (Test-Path -LiteralPath $StatePath) {
                $seen = $true
                if (((Get-Date).ToUniversalTime() - (Get-Item -LiteralPath $StatePath).LastWriteTimeUtc).TotalSeconds -gt 35) { break }
            } elseif ($seen) { exit }
        }
    } catch { }
    try { [CretliDisplay]::RestoreFile($StatePath) | Out-Null } catch { }
    exit
}
$recoveryDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Cretli\Desktop'
[IO.Directory]::CreateDirectory($recoveryDir) | Out-Null
$StatePath = Join-Path $recoveryDir (([Guid]::NewGuid().ToString('N')) + '.restore')
[CretliDisplay]::StatePath = $StatePath
$guardian = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -PassThru -ArgumentList @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'),
    '-RestoreWatchdog', '-StatePath', ('"' + $StatePath + '"'), '-OwnerPid', $PID
)
# The command loop runs in C# (see CretliDesktop.Run); it returns when stdin closes.
[CretliDesktop]::Run()
