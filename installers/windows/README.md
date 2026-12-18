# Windows native tray package

Package version **`0.1.9`**. The Windows x64
package contains a native MiniLang GUI executable, `minicodebridge.exe`, and
optionally the console connector, `minicodebridge-agent.exe`. The tray starts
its own native connection worker. Python, Node.js, and PowerShell are not
connector runtimes; PowerShell is used only for installation and removal.

The target is **Windows 10 version 1703 or newer, and Windows 11, x64**. The
native GUI uses the corresponding per-monitor DPI APIs. A GitHub release or
tag is not published by this packaging workflow.

### Settings layout in 0.1.9

The settings window has separate **Verbindung**, **OpenCode**, and **Codex**
tabs, a shared connection status and fixed Save/Close actions. Optional
password-environment and socket settings are under **Erweitert**. The update
retains saved credentials and pairing. Exit the old tray using **Beenden**
before replacing the executable. Server 0.1.0.dev16 contains the matching
web-interface cleanup; the connector remains compatible with server dev15.

### OpenCode and Codex on the same computer

Upgrade the portal to **0.1.0.dev15 first**, then replace the connector with
**0.1.7**. Older strict servers reject the new service capability hello.
See [Codex requirements and scope](https://github.com/MiniLangProject/MiniCodeBridge/blob/main/docs/CODEX_COMPATIBILITY.md) for the
experimental runtime target and detailed setup.

Connector **0.1.7** with server **0.1.0.dev15** adds a separate **Codex / ChatGPT**
service choice beneath the computer selector. In the native configuration
window, enable **Codex / ChatGPT** and select the installed native
`codex.exe`. The default `codex` value searches only absolute directories in
this user's PATH for `codex.exe`; `.cmd` wrappers are not run through a shell.
For an npm installation, select its bundled native Codex executable explicitly
if `codex.exe` is not on PATH. The optional control socket selects an existing
Codex App Server instance; leave it empty for Codex's default.

Codex must already be running under the same Windows account and support
`codex app-server proxy` and the experimental project/thread/environment APIs.
The bridge attaches to that runtime and does not create another one. If it is
not available, the service displays an error while the paired portal connection
and any enabled OpenCode service remain usable. The green tray lamp still
means the portal connection was accepted, not that both local services are
available.

Saving service settings preserves the original device identity and OpenCode
password. Both services can remain enabled, or disable **OpenCode** for a
Codex-only computer. One service must remain enabled. No new pairing code or
**Neu koppeln** is needed when changing the enabled services.

History is scoped to the connected Codex runtime. Unloaded threads stay
readable but must first be opened locally in their intended execution
environment before browser continuation is allowed. Existing environment IDs,
working directories and workspace roots are checked during attachment.
Ordinary ChatGPT website chats are outside this adapter. Windows transport and
GUI changes have been cross-compiled; actual target execution remains a
separate acceptance step.

### Question and form interaction

Connector 0.1.7 with server 0.1.0.dev15 lets the browser display and answer
existing OpenCode questions/forms, including original choices and custom text.
Exit the previous tray instance with **Beenden**, update this package and start
the new `minicodebridge.exe`. Keep the same saved configuration and pairing;
this upgrade does not need a new pairing code or **Neu koppeln**.

### Agent overview correction

Connector 0.1.5 recognizes current OpenCode 2 server information and OpenCode 1
installations that return their HTML app for an unknown API route. Use server
0.1.0.dev13 for partial counts and compact project/state details. Exit the old
tray instance through **Beenden**, replace the package and start the new
`minicodebridge.exe`. Keep the existing saved configuration; a working pairing
does not require another pairing code or the **Neu koppeln** checkbox.

### Windows field-reading repair build

This build fixes the original 0.1.3 GUI's handling of empty text fields.
In particular, leaving the optional local password empty no longer turns
**Speichern** into a generic desktop error. The field repair remains included in
connector/protocol version 0.1.7/1. This package also adds service capabilities,
so upgrade the server to 0.1.0.dev15 before connecting it.

Exit the previous tray instance with **Beenden**, extract this package to a
new directory, and start its `minicodebridge.exe`. For a revoked device, obtain
a fresh portal pairing code, select **Neu koppeln** if the old configuration
is loaded, and save. Use **Start** after successful saving if it remains
stopped. The old credential stays revoked; reusing its display name is allowed.

The empty-field regression and re-pairing flow were executed with native
Linux fixtures, and the Windows binaries were cross-compiled. Actual Windows
GUI, DPAPI, Schannel and installer execution still require target validation.

These are **unsigned build artifacts and PowerShell setup scripts**. There is
no signed MSI, Authenticode signing step, automatic updater, or service running
as SYSTEM. Package hashes describe the files that were built; they do not
authenticate a publisher. Windows may show an unknown-publisher or SmartScreen
prompt. Follow your organization's software and script policies.

## Build and create a package

From the repository root, build with an explicitly selected matching MiniLang
compiler and standard library, then run the development packaging helper:

```powershell
python client/build.py --compiler C:/toolchain/mlc.exe --stdlib C:/toolchain --target windows-x64
python installers/windows/package.py
```

The build produces `client/build/minicodebridge.exe`, the optional CLI, and
`client/build/build-info.json`. The packaging helper requires the GUI binary,
checks the build manifest's hashes and sizes, and checks x64 PE32+ headers:
Windows GUI subsystem 2 for the tray and console subsystem 3 for the CLI.
It does not execute either executable. If the CLI is absent, a GUI-only package
is valid. A present CLI must match the same build manifest.

Output is `client/build/packages/MiniCodeBridge-native0.1.9-windows-x64.zip`
and its `.zip.sha256` sidecar. `--build-dir` and `--output-dir` select other
development directories. The ZIP contains only the named executables, setup
scripts, this README, license notices, build provenance, and a package hash
manifest. It never searches for or includes `agent.json`, pairing tokens,
OpenCode data, environment files, or logs. It includes no Python runtime.

The same ZIP is both a portable distribution and input to the per-user
installer. No release upload is performed by either helper.

## Install for the current Windows user

Use the same ordinary Windows account as OpenCode, in a **non-administrator,
64-bit PowerShell** window. Installation rejects an elevated administrator or
service account. Windows PowerShell 5.1 or newer is required.

Verify the ZIP against the expected SHA-256 from the release source, review the
scripts, and extract the package. If a reviewed download is blocked by its
Internet zone marker, `Unblock-File` can be applied to that ZIP before extraction:

```powershell
Get-FileHash -LiteralPath .\MiniCodeBridge-native0.1.9-windows-x64.zip -Algorithm SHA256
Unblock-File -LiteralPath .\MiniCodeBridge-native0.1.9-windows-x64.zip
Expand-Archive -LiteralPath .\MiniCodeBridge-native0.1.9-windows-x64.zip -DestinationPath .\MiniCodeBridge-package
Set-Location .\MiniCodeBridge-package\MiniCodeBridge-native0.1.9-windows-x64
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1
```

`RemoteSigned` in these commands applies to that PowerShell process. Setup does
not change the machine or user's persistent execution policy, and cannot
override an organization's Group Policy. See Microsoft's documentation for
[execution policies](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies)
and [Unblock-File](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.utility/unblock-file).

Setup verifies package integrity before changing the installation. It:

1. Installs the application at `%LOCALAPPDATA%\Programs\MiniCodeBridge`.
2. Adds a **MiniCodeBridge** shortcut to the current user's Start menu and an
   entry in the current user's installed-apps list.
3. Enables launch at sign-in by default through
   `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `MiniCodeBridge`.
   The default command is the quoted, complete installed `minicodebridge.exe` path.
4. Starts the tray application. Use its notification-area menu to open settings
   and pair the device, or reuse the existing pairing configuration.

Use `-NoAutostart` to omit sign-in startup, and `-NoStart` to omit immediate
launch. These switches can be combined:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -NoAutostart -NoStart
```

The tray's **Bei Windows-Anmeldung starten** setting uses the same Run value. This is
startup **after this user signs in**, not an unattended machine service.
Enabling startup from another portable copy replaces the product's shared Run
value. Uninstall removes that value only if its quoted executable still points
to the installed copy. Microsoft's
[Run-key documentation](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys)
specifies a 260-character command limit; setup rejects a longer autostart
command and supports `-NoAutostart` in that case.

Setup never asks for, reads, or prints a pairing token or OpenCode password.
It creates no transcript. Pairing remains in the connector's existing
`%LOCALAPPDATA%\MiniCodeBridge\agent.json`, protected with the current user's
DPAPI. The application installation directory contains no pairing data.

## Use the tray application

The application automatically tries to connect when launched with an existing
pairing. Its menu labels are German:

| Menu item | Action |
| --- | --- |
| **Start** | Start the connection worker and its reconnect loop |
| **Stop** | Stop the connection worker while leaving the tray available |
| **Konfiguration** | Open connection, pairing, password, and sign-in startup settings |
| **Beenden** | Exit the tray and its owned connection worker |

The icon turns **green only after the portal acknowledges the authenticated
connection**. It is red while disconnected, connecting, stopped, or in an
error state. Green does not certify local OpenCode health or completion of an
OpenCode operation. Closing or minimizing the configuration window hides it
in the notification area; use **Beenden** to exit the application.

In **Konfiguration**, enter the HTTPS portal address, the actual loopback API
URL of the existing local OpenCode service, a device name, and a fresh one-use
portal pairing code for the initial pairing. The sample port `4096` must be
replaced with the service's real port when different. Select **Speichern** to
save. Ordinary settings changes keep the device identity; selecting **Neu
koppeln (ersetzt Geräteidentität)** with a fresh code explicitly replaces it.

The optional local OpenCode password can be saved inside the same current-user
DPAPI-protected configuration. It is used only for local OpenCode authentication,
and is not sent to the portal. A nonempty named password environment variable
(by default `OPENCODE_PASSWORD`) takes precedence over that saved password.
Leaving the password field empty keeps the saved value; **Gespeichertes
Passwort löschen** explicitly clears it. Passwords and pairing codes are not
placed in worker command lines or installation metadata.

## Portable use

Extract the ZIP to an ordinary local directory and run `minicodebridge.exe`
directly. No installer is needed. The GUI starts its native connection worker
and reuses the same default pairing location and current-user DPAPI protection.
Configuration is **not** stored beside the portable executable. A separately
selected `--config` path remains an explicit alternative.

The portable GUI can enable sign-in startup for its own full executable path.
Disable that option before moving or deleting a portable copy. A fixed Run
command cannot follow a moved executable. Running the installer later makes
the installed path the default sign-in application unless `-NoAutostart` is used.

The optional `minicodebridge-agent.exe` keeps the command-line workflows
(`pair`, `connect`, `status`, and `version`) available. The tray uses its own
worker and does not require the CLI binary to be present.

## Upgrade and remove

Run the new extracted package's `install.ps1` again as the same user. The
installer requires an ownership marker for an existing installation, validates
the fixed paths, and rejects junctions and symbolic links in managed paths.
It does not overwrite another application's Start menu shortcut or uninstall
registration. Source packages must be separate from the installed directory.
The same install switches control startup after each upgrade; use
`-NoAutostart` again when it should stay disabled.
If the installed copy already has a Run command with a custom `--config`, setup
preserves that command for sign-in and immediate launch. Otherwise installation
uses the default configuration; custom configuration files are never moved or
deleted by an upgrade. Native arguments are passed directly to the executable,
without a command shell or evaluation as PowerShell code.
Only the documented optional `--config "absolute-file"` form is preserved;
unsupported flags, traversal components, device namespaces, and alternate data
streams cause setup to stop before modifying the installation.

Before replacement or removal, setup requests a graceful exit **only** from
the installed tray executable at the complete expected path, owned by this
user and running in this session. It holds process handles, verifies the image
and owner, finds the `MiniCodeBridge.Desktop.v1` window, and sends the registered
`MiniCodeBridge.Desktop.Exit.v1` message. The tray closes its owned worker.
Setup does not kill processes by name or PID, terminate a separately located
portable copy, or force-kill a hung application. If shutdown fails, choose
**Beenden** in that tray instance and retry. Close a separately running portable
copy yourself before starting the installed copy.
An independently started installed CLI `connect` process must also be stopped
before replacing or removing its executable; setup does not terminate it.

To remove the installation, use its entry in Windows installed apps, or run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "$env:LOCALAPPDATA\Programs\MiniCodeBridge\uninstall.ps1"
```

Removal deletes only the known installed payload, the matching Start menu
shortcut, and matching per-user startup/uninstall entries. It retains unknown
files in the installation directory, along with the ownership marker if those
files prevent removal of the directory. It does not recursively remove trees,
touch OpenCode projects, or change configuration outside this installation.
**The default pairing configuration is retained**, so reinstalling as the same
user does not require pairing again.

Pass `-RemoveConfig` explicitly to also delete the default
`%LOCALAPPDATA%\MiniCodeBridge\agent.json`. Custom configuration paths are
retained. Removing local credentials does not revoke the portal's device
record; revoke that device in the portal when retiring it permanently.

## Validation and release acceptance

The packaging tests create synthetic PE fixtures, check GUI/console subsystem
and build-hash rejection, verify the ZIP allowlist, and ensure unrelated files
cannot enter the package. If `pwsh` or `powershell` is available, additional
tests parse the scripts, compile the shutdown helper without calling Win32,
and exercise the pure Run-command ownership predicate. They do not execute
installation or modify startup settings.

```text
python -m unittest discover -s client/tests -p test_windows_packaging.py -v
```

Linux cross-compilation, archive inspection, and these fixtures **are not
Windows runtime tests**. Before treating a package as a validated Windows
release, execute it on supported x64 Windows and record:

| Check | Expected result |
| --- | --- |
| Fresh install as a standard user | No elevation; tray and Start menu shortcut work |
| First pairing and saved pairing | DPAPI configuration remains outside the application directory |
| Sign out/in | Tray connects after sign-in; the checkbox and installer share one Run value |
| `-NoAutostart -NoStart` | No immediate launch or matching installed startup entry |
| Upgrade with tray and worker running | Only the installed current-session copy exits; pairing remains |
| A portable copy or another session | Setup never force-stops that process |
| Path with spaces, apostrophes, or brackets | Shortcut, launch, Run command, and uninstall work |
| Uninstall and reinstall | Default pairing survives; unrelated files and OpenCode projects survive |
| Uninstall with `-RemoveConfig` | Only the default pairing file is additionally removed |
| Junction or symlink in a managed path | Setup rejects it before changing files |

Actual Windows shell, Schannel/DPAPI, notification-area, sign-in, installer, and
uninstaller execution must be validated on Windows. The source and a compiled
Windows executable alone do not establish that runtime coverage.
