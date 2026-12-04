# Installs, reinstalls or removes the Cretli secure-desktop service (cretli-desktopd).
#
# Run in PowerShell **as Administrator**:
#   .\install-cretli-desktopd.ps1 -TokenSha256 <hex>               install for the signed-in user
#   .\install-cretli-desktopd.ps1 -TokenSha256 <hex> -User DOMAIN\name  trust another account
#   .\install-cretli-desktopd.ps1 -TokenSha256 <hex> -Reinstall    replace scripts, task and configuration
#   .\install-cretli-desktopd.ps1 -Uninstall         remove the service
#   .\install-cretli-desktopd.ps1 -Pause             keep the window open at the end (used by the Cretli UI)
#
# What it does: copies the desktop helper and the service to %ProgramData%\Cretli\desktopd (writable
# only by Administrators and SYSTEM) and registers a Scheduled Task that runs cretli-desktopd.ps1 as
# SYSTEM at startup and at logon. The service starts the desktop helper as SYSTEM in the user's
# session, so Cretli's desktop preview also shows and controls UAC prompts and the lock screen.
#
# Only Cretli may use the service: Cretli (Devices -> Desktop) runs this installer with the SHA-256 of
# a random token it keeps in its own data directory, and the service starts a helper only for a
# connection that presents that token. Installing from Cretli is the normal way; -Uninstall removes it.

param(
    [string]$User,
    [string]$TokenSha256,
    [switch]$Reinstall,
    [switch]$Uninstall,
    [switch]$Yes,
    [switch]$Pause
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# Progress for the Cretli UI, which cannot read this elevated window (see install-cretli-netd.ps1).
$script:StepStart = Get-Date
$script:StepLog = Join-Path $PSScriptRoot 'install-progress.log'
function Write-Step {
    param([string]$Message, [string]$Color = 'Cyan')
    $elapsed = [int]((Get-Date) - $script:StepStart).TotalSeconds
    $line = '[{0}] (+{1}s) {2}' -f (Get-Date -Format 'HH:mm:ss'), $elapsed, $Message
    Write-Host $line -ForegroundColor $Color
    try { Add-Content -LiteralPath $script:StepLog -Value $line -Encoding UTF8 } catch { }
}

function Wait-BeforeClose {
    param([int]$Seconds)
    if (-not $Pause) { return }
    Write-Host "This window closes in $Seconds s (press any key to close now)." -ForegroundColor DarkGray
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        try { if ([Console]::KeyAvailable) { return } } catch { Start-Sleep -Seconds $Seconds; return }
        Start-Sleep -Milliseconds 200
    }
}

try { $Host.UI.RawUI.WindowTitle = 'Cretli: secure desktop service installer' } catch { }
Write-Step 'Cretli secure desktop service installer started.'

trap {
    try { Set-Content -LiteralPath (Join-Path $PSScriptRoot 'install-error.log') -Value $_.Exception.Message -Encoding UTF8 } catch { }
    Write-Host ''
    Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Step 'Failed.' 'Red'
    Wait-BeforeClose 120
    exit 1
}

$TaskName = 'Cretli desktopd'
$InstallDir = Join-Path $env:ProgramData 'Cretli\desktopd'
$Files = @('cretli-desktopd.ps1', 'cretli-desktopd.cs', 'cretli-desktop.ps1', 'cretli-desktop-worker.cs', 'cretli-desktop-display.cs')
$SidSystem = 'S-1-5-18'
$SidAdministrators = 'S-1-5-32-544'

function Assert-Admin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this script from an elevated PowerShell (Run as administrator).'
    }
}

function Confirm-Action {
    param([string]$Message)
    if ($Yes) { return }
    $answer = Read-Host "$Message Type 'yes' to continue"
    if ($answer -ne 'yes') { throw 'Cancelled.' }
}

function Get-InteractiveUserSid {
    # The owner of explorer.exe is the signed-in desktop user, not the account that elevated.
    $explorer = Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Select-Object -First 1
    if (-not $explorer) { throw 'No interactive session found (explorer.exe is not running). Use -User.' }
    return (Invoke-CimMethod -InputObject $explorer -MethodName GetOwnerSid).Sid
}

function Set-InstallDirAcl {
    # Read for users (the UI compares the installed scripts), write only for Administrators and SYSTEM:
    # these scripts run as SYSTEM.
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
    $none = [Security.AccessControl.PropagationFlags]::None
    foreach ($entry in @(@($SidSystem, 'FullControl'), @($SidAdministrators, 'FullControl'), @('S-1-5-32-545', 'ReadAndExecute'))) {
        $sid = New-Object Security.Principal.SecurityIdentifier($entry[0])
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, $entry[1], $inherit, $none, 'Allow')))
    }
    $acl.SetOwner((New-Object Security.Principal.SecurityIdentifier($SidAdministrators)))
    Set-Acl -Path $InstallDir -AclObject $acl
}

function Remove-Task {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
}

Write-Step 'Checking administrator rights...'
Assert-Admin

if ($Uninstall) {
    Write-Step 'Removing the scheduled task (running helpers stop when their pipe closes)...'
    Remove-Task
    Write-Step 'Deleting the install directory...'
    for ($i = 0; $i -lt 10 -and (Test-Path $InstallDir); $i++) {
        try { Remove-Item -Recurse -Force $InstallDir } catch { Start-Sleep -Milliseconds 500 }
    }
    if (Test-Path $InstallDir) { throw "Could not delete $InstallDir; a helper may still be running. Try again in a few seconds." }
    Write-Host 'The secure desktop service was removed.' -ForegroundColor Green
    Write-Step 'Done.' 'Green'
    Wait-BeforeClose 15
    return
}

Write-Step 'Checking for an existing installation...'
if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) -and -not $Reinstall) {
    throw 'The service is already installed. Use -Reinstall to replace it or -Uninstall to remove it.'
}

if ($TokenSha256 -notmatch '^[0-9a-f]{64}$') { throw 'Missing -TokenSha256: install the service from Cretli (Devices > Desktop > UAC prompts and lock screen).' }

Write-Step 'Resolving the user to trust...'
if ($User) {
    $userSid = (New-Object Security.Principal.NTAccount($User)).Translate([Security.Principal.SecurityIdentifier]).Value
    $label = $User
} else {
    $userSid = Get-InteractiveUserSid
    $label = (New-Object Security.Principal.SecurityIdentifier($userSid)).Translate([Security.Principal.NTAccount]).Value
}
Confirm-Action "Cretli running as $label ($userSid) will be able to see and control the secure desktop (UAC prompts, lock screen)."

if ($Reinstall) { Write-Step 'Removing the previous scheduled task...'; Remove-Task }
Write-Step "Creating $InstallDir with a restricted ACL..."
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Set-InstallDirAcl

Write-Step 'Copying the service and the desktop helper...'
foreach ($file in $Files) { Copy-Item -Force (Join-Path $PSScriptRoot $file) (Join-Path $InstallDir $file) }
$config = [ordered]@{ v = 1; userSid = $userSid; tokenSha256 = $TokenSha256 }
$config | ConvertTo-Json | Set-Content -Path (Join-Path $InstallDir 'config.json') -Encoding UTF8
# Re-apply the ACL so files created above inherit the protected entries.
Set-InstallDirAcl

Write-Step 'Registering the scheduled task (runs as SYSTEM at startup and logon)...'
$script = Join-Path $InstallDir 'cretli-desktopd.ps1'
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`""
$triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogOn -User $label))
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings | Out-Null
Write-Step 'Starting the service...'
Start-ScheduledTask -TaskName $TaskName

Write-Host "Installed to $InstallDir for $label." -ForegroundColor Green
Write-Host 'Remove it any time with: .\install-cretli-desktopd.ps1 -Uninstall'
Write-Step 'Done. The secure desktop service is installed and started.' 'Green'
Wait-BeforeClose 15
