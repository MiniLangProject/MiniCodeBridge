# Installation and release packaging

Server deployment files live in `server/`. The native connector is built from
`client/`; Windows and Linux installers are a later release milestone.

## Server deployment scaffold

`docker compose --env-file .env -f installers/server/compose.yaml up --build -d`
starts the Flask application behind Caddy with a persistent SQLite database.
Configure `.env` first; the application does not ship a default administrator or
password. See the root README for setup and admin creation.

For a server that already has a reverse proxy, use the
[application-only deployment](server/README.md). It adds one container behind
the existing proxy without taking host ports 80/443.

## Planned connector distributions

| Target | Package | User integration |
| --- | --- | --- |
| Windows x64 | Installer plus portable ZIP | Per-user configuration, pairing, optional logon task, uninstall |
| Linux x64 (glibc) | tar.gz and Debian package | Per-user configuration, optional systemd user unit, uninstall |

The first native build is a command-line connector. A tray application, signed
Windows installer, automatic updates and release binaries are not yet provided.
The packaging must preserve local OpenCode user identity, never run it as
Windows SYSTEM or root by default, and never embed account or device secrets.

## Release acceptance

- Execute the connector on the target operating system.
- Verify pairing, TLS identity checks, connection recovery and device revocation.
- Check that the installer can be removed without deleting OpenCode projects.
- Publish hashes, license notices and exact compiler/source versions.
