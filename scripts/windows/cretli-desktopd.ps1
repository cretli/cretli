# cretli-desktopd: the SYSTEM side of Cretli's desktop preview.
#
# Runs as a Scheduled Task under SYSTEM (see install-cretli-desktopd.ps1). It owns the named pipe
# \\.\pipe\cretli-desktopd and, for every connection from the configured user, starts the desktop
# helper (cretli-desktop.ps1 from this directory) as SYSTEM inside that user's session. Only such a
# helper can see and operate the secure desktop: UAC prompts and the lock screen.
# Only Cretli may use it: every connection must start with the token whose SHA-256 is in config.json.
# There is no network listener; remote pipe clients are denied by the pipe's DACL.

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$config = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'config.json') | ConvertFrom-Json
if ([string]$config.userSid -notmatch '^S-1-5-21(-\d+){4}$') { throw 'config.json: invalid userSid' }
if ([string]$config.tokenSha256 -notmatch '^[0-9a-f]{64}$') { throw 'config.json: invalid tokenSha256' }

Add-Type -ReferencedAssemblies System.Core -TypeDefinition ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'cretli-desktopd.cs')))
[CretliDesktopd]::Run([string]$config.userSid, [string]$config.tokenSha256, $PSScriptRoot)
