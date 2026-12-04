param([ValidateRange(320,7680)][int]$PhoneWidth, [ValidateRange(320,7680)][int]$PhoneHeight)
$ErrorActionPreference = 'Stop'
$directory = Join-Path $env:LOCALAPPDATA 'Cretli\VirtualDisplayManager\setup'
[IO.Directory]::CreateDirectory($directory) | Out-Null
# Keep the elevated process independent of WSL network-share access.
$script = Join-Path $directory 'install-cretli-display.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install-cretli-display.ps1') -Destination $script -Force
Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Normal -ArgumentList @(
    '-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $script + '"'), '-PhoneWidth', $PhoneWidth, '-PhoneHeight', $PhoneHeight
)
[Console]::WriteLine('{"started":true}')
