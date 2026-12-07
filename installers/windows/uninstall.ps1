#requires -Version 5.1
<#
.SYNOPSIS
Removes the current user's installed MiniCodeBridge application.
.PARAMETER RemoveConfig
Also delete the default DPAPI-protected agent.json for this user. Custom
configuration files and the portal's device record are not changed.
#>
[CmdletBinding()]
param([switch]$RemoveConfig)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'common.ps1')

$context = Get-McbContext
Assert-McbOwnedInstallation $context
if ($RemoveConfig) { Assert-McbPlainPath $context.Config }
Stop-McbInstalledTray $context
Assert-McbExecutablesUnlocked $context

Set-McbAutostart $context $false
Remove-McbShortcut $context
Remove-McbUninstallEntry $context
# Delete only known application files. A modified marker cannot supply paths,
# and unknown files are retained; there is deliberately no recursive removal.
foreach ($name in $script:McbPayloadNames) {
    $path = Join-Path $context.Root $name
    Assert-McbPlainPath $path
    [IO.File]::Delete($path)
}
if ([IO.Directory]::GetFileSystemEntries($context.Root).Length -eq 1) {
    [IO.File]::Delete($context.Marker)
    [IO.Directory]::Delete($context.Root, $false)
} else {
    Write-Host 'Additional files and the setup ownership marker in the application directory were retained.'
}
if ($RemoveConfig) {
    if ([IO.File]::Exists($context.Config)) { [IO.File]::Delete($context.Config) }
    $configurationDirectory = [IO.Path]::GetDirectoryName($context.Config)
    if ([IO.Directory]::Exists($configurationDirectory) -and [IO.Directory]::GetFileSystemEntries($configurationDirectory).Length -eq 0) {
        [IO.Directory]::Delete($configurationDirectory, $false)
    }
    Write-Host 'Removed MiniCodeBridge and the default pairing configuration. Custom configuration files were retained.'
} else {
    Write-Host 'Removed MiniCodeBridge. The existing pairing configuration was retained for reinstall.'
}
