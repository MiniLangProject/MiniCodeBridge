#requires -Version 5.1
# Shared setup helpers. Loading this file does not install or stop anything.
Set-StrictMode -Version Latest

$script:McbRunKey = 'Software\Microsoft\Windows\CurrentVersion\Run'
$script:McbRunName = 'MiniCodeBridge'
$script:McbUninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\MiniCodeBridge'
$script:McbMarkerName = 'minicodebridge-install.json'
$script:McbPayloadNames = @(
    'minicodebridge.exe', 'minicodebridge-agent.exe', 'build-info.json',
    'package-manifest.json', 'install.ps1', 'uninstall.ps1', 'common.ps1',
    'README.md', 'LICENSE', 'NOTICE'
)

function Get-McbCanonicalPath {
    param([Parameter(Mandatory = $true)][string]$Path)
    if ($Path -match '[\x00-\x1f"]') { throw 'Paths must not contain control characters or quotes.' }
    $result = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    # Local drive paths only: no UNC, device paths, alternate streams, or providers.
    if ($result -notmatch '^[A-Za-z]:\\' -or $result.Substring(2).Contains(':')) {
        throw 'Setup requires an ordinary absolute path on a local Windows drive.'
    }
    return $result
}

function Test-McbSamePath {
    param([string]$Left, [string]$Right)
    return [String]::Equals($Left, $Right, [StringComparison]::OrdinalIgnoreCase)
}

function Assert-McbPlainPath {
    param([Parameter(Mandatory = $true)][string]$Path)
    Initialize-McbNative
    # GetFileAttributesW inspects the link itself, including a dangling link.
    # Test-Path / File.Exists alone would miss some non-existent link targets.
    [MiniCodeBridge.Setup.Native]::AssertPlainPath($Path)
}

function Get-McbContext {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This script runs on Windows only.' }
    if (-not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess) {
        throw 'Use 64-bit PowerShell on x64 Windows to install MiniCodeBridge.'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
            $identity.User.Value -in @('S-1-5-18', 'S-1-5-19', 'S-1-5-20')) {
            throw 'Run this per-user setup in an ordinary, non-administrator PowerShell window as your OpenCode user.'
        }
        $ownerSid = $identity.User.Value
    } finally { $identity.Dispose() }
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $programs = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
    if (-not $local -or -not $programs) { throw 'The current user does not have local application and Start menu folders.' }
    $root = Get-McbCanonicalPath (Join-Path $local 'Programs\MiniCodeBridge')
    $shortcut = Get-McbCanonicalPath (Join-Path $programs 'MiniCodeBridge.lnk')
    $config = Get-McbCanonicalPath (Join-Path $local 'MiniCodeBridge\agent.json')
    Assert-McbPlainPath $root
    Assert-McbPlainPath $shortcut
    return [pscustomobject]@{
        Root = $root; Gui = (Join-Path $root 'minicodebridge.exe'); Shortcut = $shortcut
        Config = $config; OwnerSid = $ownerSid; Marker = (Join-Path $root $script:McbMarkerName)
    }
}

function Read-McbJson {
    param([string]$Path)
    Assert-McbPlainPath $Path
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSIsContainer -or $item.Length -gt 1048576) { throw "Invalid setup metadata: $Path" }
    return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json -ErrorAction Stop)
}

function Assert-McbOwnedInstallation {
    param($Context, [switch]$AllowMissing)
    if (-not (Test-Path -LiteralPath $Context.Root)) {
        if ($AllowMissing) { return }
        throw 'MiniCodeBridge is not installed for this user.'
    }
    if (-not (Test-Path -LiteralPath $Context.Marker -PathType Leaf)) {
        throw "The installation directory has no MiniCodeBridge ownership marker; no files were changed: $($Context.Root)"
    }
    $marker = Read-McbJson $Context.Marker
    if ($marker.product -ne 'MiniCodeBridge' -or $marker.format -ne 1 -or
        $marker.owner_sid -ne $Context.OwnerSid -or -not (Test-McbSamePath $marker.install_directory $Context.Root)) {
        throw 'The installation marker does not identify this user and installation directory.'
    }
    foreach ($name in ($script:McbPayloadNames + $script:McbMarkerName)) {
        $path = Join-Path $Context.Root $name
        Assert-McbPlainPath $path
        if ((Test-Path -LiteralPath $path) -and -not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "An installed file has been replaced by a directory: $path"
        }
    }
}

function Assert-McbPe {
    param([string]$Path, [int]$Subsystem)
    $raw = [IO.File]::ReadAllBytes($Path)
    if ($raw.Length -lt 64 -or $raw[0] -ne 77 -or $raw[1] -ne 90) { throw 'The package executable is not PE.' }
    $pe = [BitConverter]::ToUInt32($raw, 60)
    if ($pe -lt 64 -or ([long]$pe + 94) -gt $raw.Length -or [BitConverter]::ToUInt32($raw, $pe) -ne 17744) {
        throw 'The package executable has an invalid PE header.'
    }
    $optionalSize = [BitConverter]::ToUInt16($raw, $pe + 20)
    if ($optionalSize -lt 70 -or ([long]$pe + 24 + $optionalSize) -gt $raw.Length -or
        [BitConverter]::ToUInt16($raw, $pe + 4) -ne 34404 -or
        [BitConverter]::ToUInt16($raw, $pe + 24) -ne 523 -or
        [BitConverter]::ToUInt16($raw, $pe + 92) -ne $Subsystem) {
        throw 'The package must contain native x64 GUI and optional console executables.'
    }
}

function Read-McbPackage {
    param([string]$SourceDirectory)
    $source = Get-McbCanonicalPath $SourceDirectory
    Assert-McbPlainPath $source
    $metadata = Read-McbJson (Join-Path $source 'package-manifest.json')
    if ($metadata.format -ne 1 -or $metadata.project -ne 'MiniCodeBridge' -or $metadata.version -notmatch '^\d+\.\d+\.\d+$') {
        throw 'The package manifest does not describe a supported MiniCodeBridge release.'
    }
    $names = @($script:McbPayloadNames | Where-Object { $_ -ne 'minicodebridge-agent.exe' })
    if (Test-Path -LiteralPath (Join-Path $source 'minicodebridge-agent.exe')) { $names += 'minicodebridge-agent.exe' }
    $expectedHashes = @($names | Where-Object { $_ -ne 'package-manifest.json' } | Sort-Object)
    $manifestNames = @($metadata.files.PSObject.Properties.Name | Sort-Object)
    if (@(Compare-Object $expectedHashes $manifestNames -CaseSensitive).Count -ne 0) {
        throw 'The package manifest must list exactly the supported payload files.'
    }
    foreach ($name in $names) {
        $path = Join-Path $source $name
        Assert-McbPlainPath $path
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing package file: $name" }
        if ($name -ne 'package-manifest.json') {
            $expected = $metadata.files.PSObject.Properties[$name].Value
            $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
            if ($expected -notmatch '^[a-fA-F0-9]{64}$' -or $actual -ne $expected) { throw "Package integrity check failed: $name" }
        }
    }
    $build = Read-McbJson (Join-Path $source 'build-info.json')
    if ($build.project -ne 'MiniCodeBridge' -or $build.version -ne $metadata.version) { throw 'Build and package metadata disagree.' }
    foreach ($name in @('minicodebridge.exe', 'minicodebridge-agent.exe')) {
        if ($name -notin $names) { continue }
        $entry = @($build.artifacts | Where-Object { $_.file -ceq $name })
        $path = Join-Path $source $name
        if ($entry.Count -ne 1 -or $entry[0].target -ne 'windows-x64' -or
            $entry[0].bytes -ne (Get-Item -LiteralPath $path).Length -or
            $entry[0].sha256 -ne $metadata.files.PSObject.Properties[$name].Value) {
            throw "The native build manifest does not match $name."
        }
        $subsystem = 2
        if ($name -eq 'minicodebridge-agent.exe') { $subsystem = 3 }
        Assert-McbPe $path $subsystem
    }
    return [pscustomobject]@{ Source = $source; Version = $metadata.version; Names = $names }
}

function Test-McbOwnedRunCommand {
    param($Value, [string]$Executable)
    if ($Value -isnot [string]) { return $false }
    $prefix = '"' + $Executable + '"'
    if (-not $Value.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    # The GUI can append --config for a custom configuration. The complete,
    # quoted executable must still match; a basename or path prefix is not enough.
    return ($Value.Length -eq $prefix.Length -or $Value[$prefix.Length] -eq ' ' -or $Value[$prefix.Length] -eq "`t")
}

function Get-McbStartupCommand {
    param($Context)
    $command = '"' + $Context.Gui + '"'
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($script:McbRunKey)
    if ($null -ne $key) {
        try {
            $current = $key.GetValue($script:McbRunName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if (Test-McbOwnedRunCommand $current $Context.Gui) {
                # Preserve an installed copy's registered --config on upgrade.
                # This string is data for the native executable, never script.
                $null = Get-McbRunArguments $current $Context.Gui
                $command = $current
            }
        } finally { $key.Dispose() }
    }
    return $command
}

function Get-McbRunArguments {
    param([string]$Command, [string]$Executable)
    if (-not (Test-McbOwnedRunCommand $Command $Executable)) { throw 'The startup command belongs to another executable.' }
    if ($Command.Length -gt 32767 -or $Command -match '\p{Cc}') { throw 'The startup command contains unsupported characters or is too long.' }
    $arguments = $Command.Substring($Executable.Length + 2).Trim(' ')
    if (-not $arguments) { return '' }
    # Accept only the GUI's documented grammar: zero arguments, or one quoted
    # absolute configuration filename. Never forward arbitrary worker/CLI flags.
    $match = [regex]::Match($arguments, '^--config +"([^"\x00-\x1f\x7f]+)"$')
    if (-not $match.Success) { throw 'The installed startup command must contain only an optional --config "absolute-file" argument.' }
    $configuration = $match.Groups[1].Value
    if ($configuration -match '[<>|?*]' -or $configuration.EndsWith('\') -or $configuration.EndsWith('/') -or
        $configuration -match '(^|[\\/])\.{1,2}([\\/]|$)') {
        throw 'The startup configuration must be an ordinary absolute filename without traversal or wildcard components.'
    }
    foreach ($component in ($configuration -split '[\\/]')) {
        if ($component.EndsWith('.') -or $component.EndsWith(' ')) {
            throw 'Startup configuration path components cannot end with a dot or space.'
        }
    }
    if ($configuration -match '^[A-Za-z]:[\\/].+') {
        if ($configuration.Substring(2).Contains(':')) { throw 'A startup configuration cannot name an alternate data stream.' }
    } elseif ($configuration -notmatch '^\\\\[^\\/:]+\\[^\\/:]+\\[^:]+$') {
        throw 'The startup configuration must use an absolute drive or UNC filename.'
    }
    return $arguments
}

function Set-McbAutostart {
    param($Context, [bool]$Enabled, [string]$Command = '')
    if ($Enabled) {
        if (-not $Command) { $Command = '"' + $Context.Gui + '"' }
        if (-not (Test-McbOwnedRunCommand $Command $Context.Gui)) { throw 'The startup command belongs to another executable.' }
        if ($Command.Length -gt 260) { throw 'The installed path exceeds the Windows Run command limit; install with -NoAutostart.' }
        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($script:McbRunKey)
        try { $key.SetValue($script:McbRunName, $Command, [Microsoft.Win32.RegistryValueKind]::String) }
        finally { $key.Dispose() }
    } else {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($script:McbRunKey, $true)
        if ($null -ne $key) {
            try {
                $current = $key.GetValue($script:McbRunName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                if (Test-McbOwnedRunCommand $current $Context.Gui) { $key.DeleteValue($script:McbRunName, $false) }
            } finally { $key.Dispose() }
        }
    }
}

function Assert-McbShortcut {
    param($Context)
    if (Test-Path -LiteralPath $Context.Shortcut) {
        $shell = New-Object -ComObject WScript.Shell
        try {
            $shortcut = $shell.CreateShortcut($Context.Shortcut)
            if (-not (Test-McbSamePath $shortcut.TargetPath $Context.Gui)) {
                throw 'The MiniCodeBridge Start menu shortcut points to another installation; move it before running setup.'
            }
        } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
    }
}

function Set-McbShortcut {
    param($Context)
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Context.Shortcut))
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($Context.Shortcut)
        $shortcut.TargetPath = $Context.Gui
        $shortcut.Arguments = ''
        $shortcut.WorkingDirectory = $Context.Root
        $shortcut.IconLocation = $Context.Gui + ',0'
        $shortcut.Description = 'MiniCodeBridge connection and settings'
        $shortcut.Save()
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
}

function Remove-McbShortcut {
    param($Context)
    if (-not (Test-Path -LiteralPath $Context.Shortcut)) { return }
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($Context.Shortcut)
        if (Test-McbSamePath $shortcut.TargetPath $Context.Gui) { [IO.File]::Delete($Context.Shortcut) }
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
}

function Assert-McbUninstallEntry {
    param($Context)
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($script:McbUninstallKey)
    if ($null -ne $key) {
        try {
            if (-not (Test-McbSamePath ($key.GetValue('InstallLocation', '')) $Context.Root)) {
                throw 'The current-user uninstall entry belongs to a different installation.'
            }
        } finally { $key.Dispose() }
    }
}

function Set-McbUninstallEntry {
    param($Context, [string]$Version)
    $powershell = Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::System)) 'WindowsPowerShell\v1.0\powershell.exe'
    $command = '"' + $powershell + '" -NoProfile -ExecutionPolicy RemoteSigned -File "' + (Join-Path $Context.Root 'uninstall.ps1') + '"'
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($script:McbUninstallKey)
    try {
        $key.SetValue('DisplayName', 'MiniCodeBridge')
        $key.SetValue('DisplayVersion', $Version)
        $key.SetValue('DisplayIcon', $Context.Gui)
        $key.SetValue('InstallLocation', $Context.Root)
        $key.SetValue('UninstallString', $command)
        $key.SetValue('NoModify', 1, [Microsoft.Win32.RegistryValueKind]::DWord)
        $key.SetValue('NoRepair', 1, [Microsoft.Win32.RegistryValueKind]::DWord)
    } finally { $key.Dispose() }
}

function Remove-McbUninstallEntry {
    param($Context)
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($script:McbUninstallKey)
    if ($null -ne $key) {
        try { $owned = Test-McbSamePath ($key.GetValue('InstallLocation', '')) $Context.Root }
        finally { $key.Dispose() }
        if ($owned) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($script:McbUninstallKey, $false) }
    }
}

function Initialize-McbNative {
    if ($null -eq ('MiniCodeBridge.Setup.Native' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace MiniCodeBridge.Setup {
    public static class Native {
        private delegate bool EnumWindowProc(IntPtr window, IntPtr parameter);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr parameter);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int maximum);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern uint RegisterWindowMessage(string name);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern uint GetFileAttributes(string path);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int length);
        [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        private sealed class Lease {
            internal uint Pid;
            internal IntPtr Handle;
        }

        public static void AssertPlainPath(string path) {
            string current = path;
            while (!String.IsNullOrEmpty(current)) {
                uint attributes = GetFileAttributes(current);
                if (attributes == UInt32.MaxValue) {
                    int error = Marshal.GetLastWin32Error();
                    if (error != 2 && error != 3) { // Only FILE_NOT_FOUND/PATH_NOT_FOUND are acceptable.
                        throw new System.ComponentModel.Win32Exception(error, "Cannot inspect setup path: " + current);
                    }
                } else if ((attributes & 1024) != 0) {
                    throw new InvalidOperationException("Setup will not follow a junction, symbolic link, or reparse point: " + current);
                }
                string parent = Path.GetDirectoryName(current);
                if (parent == current) break;
                current = parent;
            }
        }

        private static bool SameOwner(IntPtr process, string sid) {
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) return false;
            try {
                using (WindowsIdentity identity = new WindowsIdentity(token)) {
                    return identity.User != null && identity.User.Value == sid;
                }
            } finally { CloseHandle(token); }
        }

        public static void StopInstalledTray(string executable, string sid) {
            int session;
            using (Process self = Process.GetCurrentProcess()) { session = self.SessionId; }
            List<Lease> leases = new List<Lease>();
            try {
                foreach (Process candidate in Process.GetProcesses()) {
                    IntPtr handle = IntPtr.Zero;
                    try {
                        uint pid;
                        try { pid = (uint)candidate.Id; }
                        catch (InvalidOperationException) { continue; }
                        catch (System.ComponentModel.Win32Exception) { continue; }
                        // Hold the exact process handle through image/owner checks and exit.
                        // Neither a basename nor a PID read from a file authorizes shutdown.
                        handle = OpenProcess(0x00101000, false, pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
                        if (handle == IntPtr.Zero) continue;
                        StringBuilder path = new StringBuilder(32768);
                        int length = path.Capacity;
                        if (!QueryFullProcessImageName(handle, 0, path, ref length) ||
                            !String.Equals(path.ToString(), executable, StringComparison.OrdinalIgnoreCase) ||
                            !SameOwner(handle, sid)) continue;
                        uint candidateSession;
                        if (!ProcessIdToSessionId(pid, out candidateSession)) {
                            if (WaitForSingleObject(handle, 0) == 0) continue;
                            throw new InvalidOperationException("Cannot verify the installed process's Windows session. Exit it and retry.");
                        }
                        if (candidateSession != (uint)session) {
                            throw new InvalidOperationException("MiniCodeBridge is running in another Windows session. Exit it in that session and retry.");
                        }
                        leases.Add(new Lease { Pid = pid, Handle = handle });
                        handle = IntPtr.Zero;
                    } finally {
                        if (handle != IntPtr.Zero) CloseHandle(handle);
                        candidate.Dispose();
                    }
                }
                if (leases.Count == 0) return;
                uint exitMessage = RegisterWindowMessage("MiniCodeBridge.Desktop.Exit.v1");
                if (exitMessage == 0) throw new InvalidOperationException("Cannot register the tray shutdown message.");
                bool sent = false;
                bool postFailed = false;
                EnumWindowProc callback = delegate(IntPtr window, IntPtr ignored) {
                    uint pid;
                    GetWindowThreadProcessId(window, out pid);
                    StringBuilder name = new StringBuilder(128);
                    if (GetClassName(window, name, name.Capacity) == 0 || name.ToString() != "MiniCodeBridge.Desktop.v1") return true;
                    foreach (Lease lease in leases) {
                        if (lease.Pid != pid || WaitForSingleObject(lease.Handle, 0) != 258) continue;
                        uint checkedPid;
                        GetWindowThreadProcessId(window, out checkedPid);
                        if (checkedPid != lease.Pid) continue;
                        if (!PostMessage(window, exitMessage, IntPtr.Zero, IntPtr.Zero)) postFailed = true;
                        else sent = true;
                    }
                    return true;
                };
                if (!EnumWindows(callback, IntPtr.Zero) || postFailed) {
                    throw new InvalidOperationException("Cannot request tray shutdown. Choose Beenden (Exit) in the installed tray application, then retry.");
                }
                Stopwatch wait = Stopwatch.StartNew();
                foreach (Lease lease in leases) {
                    if (WaitForSingleObject(lease.Handle, 0) == 0) continue;
                    if (!sent) throw new InvalidOperationException("The installed executable is running without a managed tray window. Close it and retry.");
                    uint remaining = (uint)Math.Max(0L, 12000L - wait.ElapsedMilliseconds);
                    if (WaitForSingleObject(lease.Handle, remaining) != 0) {
                        throw new InvalidOperationException("MiniCodeBridge did not exit. Choose Beenden (Exit) in its tray menu and retry; setup will not force-kill it.");
                    }
                }
            } finally {
                foreach (Lease lease in leases) CloseHandle(lease.Handle);
            }
        }
    }
}
'@
    }
}

function Stop-McbInstalledTray {
    param($Context)
    Initialize-McbNative
    [MiniCodeBridge.Setup.Native]::StopInstalledTray($Context.Gui, $Context.OwnerSid)
}

function Assert-McbExecutablesUnlocked {
    param($Context)
    foreach ($name in @('minicodebridge.exe', 'minicodebridge-agent.exe')) {
        $path = Join-Path $Context.Root $name
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            try {
                $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
                $stream.Dispose()
            } catch {
                throw "An installed executable is still in use. Close that installed copy and retry: $path"
            }
        }
    }
}
