#requires -Version 5.1
<#
.SYNOPSIS
Installs the native Windows tray application for the current user.
.DESCRIPTION
Run from an extracted package in an ordinary PowerShell window. Pairing data
remains in LOCALAPPDATA\MiniCodeBridge and is never read or copied by setup.
.PARAMETER NoAutostart
Do not register this installed copy to start when the current user signs in.
.PARAMETER NoStart
Install without starting the tray application now.
#>
[CmdletBinding()]
param(
    [string]$SourceDirectory = $PSScriptRoot,
    [switch]$NoAutostart,
    [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'common.ps1')

$context = Get-McbContext
$package = Read-McbPackage $SourceDirectory
if (Test-McbSamePath $package.Source $context.Root) {
    throw 'Install or upgrade from a separately extracted package, not from the installed application directory.'
}
Assert-McbOwnedInstallation $context -AllowMissing
Assert-McbShortcut $context
Assert-McbUninstallEntry $context
$startupCommand = Get-McbStartupCommand $context
if (-not $NoAutostart -and $startupCommand.Length -gt 260) {
    throw 'The installed path exceeds the Windows Run command limit; rerun with -NoAutostart.'
}

# Only a current-user process at this exact installed path receives the tray's
# dedicated exit message. Its owned worker exits with it; no process is killed.
Stop-McbInstalledTray $context
Assert-McbExecutablesUnlocked $context
[void][IO.Directory]::CreateDirectory($context.Root)
$marker = [ordered]@{
    format = 1; product = 'MiniCodeBridge'; version = $package.Version
    owner_sid = $context.OwnerSid; install_directory = $context.Root
}
[IO.File]::WriteAllText($context.Marker, ($marker | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
foreach ($name in $package.Names) {
    $destination = Join-Path $context.Root $name
    Assert-McbPlainPath $destination
    [IO.File]::Copy((Join-Path $package.Source $name), $destination, $true)
}
# Do not retain a stale optional CLI when upgrading to a GUI-only package.
if ('minicodebridge-agent.exe' -notin $package.Names) {
    [IO.File]::Delete((Join-Path $context.Root 'minicodebridge-agent.exe'))
}
Set-McbShortcut $context
Set-McbUninstallEntry $context $package.Version
Set-McbAutostart $context (-not $NoAutostart) $startupCommand
if (-not $NoStart) {
    $arguments = Get-McbRunArguments $startupCommand $context.Gui
    if ($arguments) { Start-Process -FilePath $context.Gui -ArgumentList $arguments -WorkingDirectory $context.Root }
    else { Start-Process -FilePath $context.Gui -WorkingDirectory $context.Root }
}
Write-Host "Installed MiniCodeBridge $($package.Version) in $($context.Root)."
Write-Host 'Pairing configuration was retained. Open MiniCodeBridge from the Start menu or its notification-area icon.'
