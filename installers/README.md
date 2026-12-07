# Installation and release packaging

Server deployment files live in `server/`. The native connector is built from
`client/`. Windows has a native tray application, portable ZIP packaging and
per-user setup. Linux has a native connector installer for a systemd user
service. Signed release packages remain a later milestone.

## Server deployment scaffold

`docker compose --env-file .env -f installers/server/compose.yaml up --build -d`
starts the Flask application behind Caddy with a persistent SQLite database.
Configure `.env` first; the application does not ship a default administrator or
password. See the root README for setup and admin creation.

For a server that already has a reverse proxy, use the
[application-only deployment](server/README.md). It adds one container behind
the existing proxy without taking host ports 80/443.

## Linux user service

[Linux installation and operations](linux/README.md) provides per-user install
and uninstall scripts, explicit start/stop/restart/status commands, journal
logs, protected local-password configuration, and optional startup at login.
The service runs the native MiniLang connector as the same ordinary account
as OpenCode. It preserves existing pairing and OpenCode data on upgrades and
uninstall. Startup and lingering are opt-in.

## Windows tray and per-user installation

[Windows packaging and setup](windows/README.md) describes the native
`minicodebridge.exe`, portable ZIP, current-user installation, sign-in startup,
upgrade and uninstall. The application starts its connection automatically,
offers Start/Stop/configuration in the notification area, and shows its actual
portal connection state with a red/green lamp. Existing DPAPI pairing survives
normal upgrades and removal. No Python or Node.js runtime is installed.

## Connector distributions and remaining packages

| Target | Package | User integration |
| --- | --- | --- |
| Windows x64 | Implemented portable ZIP and PowerShell per-user setup | Native tray, Start/Stop/configuration, DPAPI, sign-in Run entry, uninstall |
| Linux x64 (glibc) | Implemented tar.gz with native binary and Bash service installer; Debian package planned | Systemd user service, protected per-user configuration, opt-in login startup, uninstall |

The console connector remains available alongside the Windows tray. Signed
Windows packages, automatic updates and Debian packaging remain future work.
The packages preserve local OpenCode user identity, run as the existing ordinary
account, and never embed account or device secrets. Cross-compilation and
archive checks do not replace execution on the target operating system.

## Release acceptance

- Execute the connector on the target operating system.
- Verify pairing, TLS identity checks, connection recovery and device revocation.
- Check that the installer can be removed without deleting OpenCode projects.
- Publish hashes, license notices and exact compiler/source versions.
