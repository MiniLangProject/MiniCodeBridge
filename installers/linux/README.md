# Linux systemd user service

Connector **0.1.8** includes an installer for a **systemd user service**. The
service runs the native MiniLang executable's existing `connect --config FILE`
command as your ordinary Linux account. It uses your existing pairing identity
and the same explicit local OpenCode endpoint you paired with. It neither
starts another OpenCode backend nor copies its projects or conversations.

For browser question/form replies, use connector **0.1.7** together with server
**0.1.0.dev15**. Restart the upgraded connector with the existing configuration;
pairing and local OpenCode authentication settings remain valid.

The target remains Linux x64 with glibc, OpenSSL 3 (`libssl.so.3` and
`libcrypto.so.3`), and the system CA store. Installation needs Bash, GNU
coreutils and a reachable systemd user manager. The running connector does
not need Python, Node.js or a shell wrapper. Run these commands from the
repository root as **the account that owns your existing OpenCode service**.
The installer refuses root; do not use `sudo`.

## Use the prebuilt archive

The native archive already contains the executable and service scripts; no
compiler or Python runtime is needed to install it. Extract it, enter its
top-level directory, and use the same commands as the repository layout:

```sh
tar -xzf MiniCodeBridge-native0.1.8-linux-x64.tar.gz
cd MiniCodeBridge-native0.1.8-linux-x64
./installers/linux/install.sh --binary "$PWD/client/build/minicodebridge-agent"
```

The archive includes build provenance and a `package-manifest.json` mapping
payload paths to SHA-256 values. A `.tar.gz.sha256` sidecar is generated with
the archive. Developers can reproduce it after the native build with
`python3 installers/linux/package.py`; the builder checks the ELF and build
manifest and packages only an explicit allowlist, without user configuration.

## Install and pair

Build the native executable using [the connector build instructions](../../client/README.md#build).
Then install it:

```sh
./installers/linux/install.sh --binary "$PWD/client/build/minicodebridge-agent"
```

This copies the executable, creates the user unit and an empty protected
environment file, and reloads the user manager. A first installation stays
stopped and disabled. Reinstalling keeps the existing enablement state and
does not restart an already running process unless `--start` is requested.

The installer prints its selected paths. Defaults are:

| File | Default location |
| --- | --- |
| Native executable | `$HOME/.local/bin/minicodebridge-agent` |
| Pairing configuration | `${XDG_CONFIG_HOME:-$HOME/.config}/minicodebridge/agent.json` |
| Local authentication environment | `${XDG_CONFIG_HOME:-$HOME/.config}/minicodebridge/service.env` |
| User service | `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/minicodebridge-agent.service` |
| Installation record | The unit directory's `.minicodebridge-agent.install` |

If you are already paired, keep the same configuration. Otherwise, find the
API URL of the **existing service used by your local OpenCode client**, then
probe and pair with a one-use code from the portal:

```sh
"$HOME/.local/bin/minicodebridge-agent" probe --opencode http://127.0.0.1:4096

"$HOME/.local/bin/minicodebridge-agent" pair \
  --server https://bridge.example.com \
  --code CODE_FROM_PORTAL \
  --name "Linux workstation" \
  --opencode http://127.0.0.1:4096
```

Port 4096 is an example, not discovery. Inspect `opencode service status` when
your OpenCode version supports it. If you selected `--config` during install,
pass that same path to `pair`, foreground `connect`, and `status` as described
in the [connector README](../../client/README.md#pair-and-run). Pairing is an
explicit interactive setup step; the installer does not obtain a new identity,
replace a token or contact the portal.

Stop any previously launched foreground `connect` process before starting the
service, so only one connector uses the pairing identity. Starting the service
does not change the original OpenCode service's lifecycle or account.

## Enable the existing Codex runtime

Upgrade the portal to **0.1.0.dev15 before connector 0.1.7**. Older strict
servers reject the new service capability hello. See [Codex compatibility](https://github.com/MiniLangProject/MiniCodeBridge/blob/main/docs/CODEX_COMPATIBILITY.md)
for the experimental runtime target and exact local/remote history scope.

Connector **0.1.7** and server **0.1.0.dev15** can expose OpenCode and Codex
under the same paired computer. The bridge attaches to the existing Codex App
Server through `codex app-server proxy`; it does not create another runtime.
The installed Codex must support that command and the experimental project,
thread, environment and question APIs. Start or open Codex locally under the
same user first. A missing daemon is shown as unavailable without falling back
to a new app server.

Enable Codex on an already paired installation, then restart the bridge:

```sh
"$HOME/.local/bin/minicodebridge-agent" configure \
  --codex --codex-executable "$(command -v codex)"
systemctl --user restart minicodebridge-agent.service
```

This retains the existing device token, OpenCode URL and local password. Use
an absolute path to the native Codex executable if its launcher depends on
Node.js or a shell PATH unavailable to your user service. `--codex-socket
/absolute/path/to/control.sock` selects a non-default existing control socket;
use only the socket for the intended local Codex runtime. An empty socket
setting uses Codex's own default. The executable and socket are configured
locally and cannot be changed through the portal.

Add `--no-opencode` to `configure` for a Codex-only computer; use
`--enable-opencode` or `--opencode http://127.0.0.1:PORT` to enable it again.
At least one service must remain enabled. `pair` accepts the same service
options for a new computer, including `--codex --no-opencode` without an
OpenCode endpoint. None of these settings logs the user into Codex.

The portal can read the projects and persisted threads returned by that
runtime. A thread with an unknown or unloaded execution environment stays
readable, but must be opened locally in its intended Codex environment before
it can be continued from the browser. The adapter verifies the observed
working directory, selected environments and workspace roots before and after
attachment. It does not expose unrelated ChatGPT website chats or treat a
project's roots as an automatically selected remote execution target.

## Local OpenCode password

If local OpenCode requires authentication, the foreground `probe`/`pair`
commands need the appropriate environment variable in their own shell. The
background connector needs it in the installed environment file. A variable
exported in a terminal after login is not a reliable way to configure the
systemd user manager.

Open the printed `service.env` path in a local editor and add the variable
selected at pairing time, for example:

```ini
OPENCODE_PASSWORD='your local OpenCode password'
```

Use the custom variable name if you paired with `--password-env NAME`. This
file uses systemd `EnvironmentFile=` syntax: one assignment per line, no
`export`, no command substitution, and no shell-variable expansion. Single
quotes preserve characters literally except a single quote itself. For a
password containing a single quote, use double quotes and escape embedded
double quotes and backslashes as documented in
[systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#EnvironmentFile=).
Put comments on separate lines.

The installer creates this file with mode **0600**, preserves existing contents
on upgrades, and refuses an existing file with broader permissions, another
owner, multiple hard links or a symlink. It never prints or sources its
contents. Keep the file private when editing it; if your editor changes its
mode, restore `chmod 600 /absolute/path/to/service.env`. Do not put a device
token or a portal password in the unit or on its command line. The pairing
token remains in the connector's existing protected configuration.

Restart the service after changing this file. The same account can read its
own environment and configuration, and this service does not create an
additional account or an OpenCode sandbox.

## Start, stop, restart, status and logs

| Action | Command |
| --- | --- |
| Start now | `systemctl --user start minicodebridge-agent.service` |
| Stop now | `systemctl --user stop minicodebridge-agent.service` |
| Restart after an update or password edit | `systemctl --user restart minicodebridge-agent.service` |
| Inspect process state | `systemctl --user status minicodebridge-agent.service --no-pager` |
| Follow logs | `journalctl --user -u minicodebridge-agent.service -f` |
| Recent logs | `journalctl --user -u minicodebridge-agent.service -n 100 --no-pager` |

`Restart=on-failure` restarts a failed process after five seconds, subject to a
five-starts-per-minute limit. A `systemctl --user stop` is an explicit stop and
does **not** trigger this automatic restart. The native connector also retains
its own network reconnect backoff; neither layer replays earlier mutations.
These restart semantics are specified in
[systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#Restart=).

An active process is not proof of an authenticated portal connection: it may
be reconnecting or waiting for the local OpenCode endpoint. Check the portal's
device state and the journal. Native `minicodebridge-agent status` displays
the saved configuration without its token; it is not a service-state command.
After fixing a repeated startup failure, clear the start-rate limit and start
again:

```sh
systemctl --user reset-failed minicodebridge-agent.service
systemctl --user start minicodebridge-agent.service
```

## Optional startup at login and after logout

Enable startup when your user manager starts, normally at login:

```sh
systemctl --user enable minicodebridge-agent.service
```

Use `enable --now` to also start immediately. If pairing and local password
setup are already complete, the installer accepts the equivalent choices:

```sh
./installers/linux/install.sh --enable --start
```

`--enable` and `--start` are independent. `--start` starts or restarts now and
requires an existing protected pairing file. To stop now and remove automatic
startup on subsequent user-manager starts:

```sh
systemctl --user disable --now minicodebridge-agent.service
```

Without lingering, the user's services normally stop after the last login
session ends. **Lingering is optional and is never enabled by these scripts.**
If you want this account's user manager to start at boot and remain running
after logout, review your machine's policy and explicitly request:

```sh
loginctl enable-linger
```

This may require administrator authorization on the host. It affects the
account's user manager and its other enabled services, not just MiniCodeBridge.
It also does not keep a separately managed OpenCode backend alive: arrange
OpenCode's own lifecycle under the same account if it must remain reachable.
To reverse the choice, use `loginctl disable-linger`; uninstall does not change
it. See the official
[loginctl documentation](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html#enable-linger%20%5BUSER%E2%80%A6%5D).

## Custom paths and upgrades

The installer accepts paths containing spaces. For example:

```sh
./installers/linux/install.sh \
  --binary "$PWD/client/build/minicodebridge-agent" \
  --bin-dir "$HOME/Applications/MiniCodeBridge bin" \
  --config "$HOME/Private config/bridge agent.json" \
  --env-file "$HOME/Private config/bridge service.env"
```

It normalizes paths to absolute paths and records the explicit `--config` in
the unit. Existing bin, configuration and environment paths are remembered
on reinstall when those options are omitted. Changing the binary destination
requires uninstalling the old managed service first; pairing and password
files survive that operation. Use the same `XDG_CONFIG_HOME` for install,
service management and uninstall; it must also be the configuration base used
by your running systemd user manager.

The installer refuses symlink path components, hard-linked managed files,
directories belonging to another ordinary account, and group/world-writable
non-sticky ancestors. Newly created directories are private. It does not
overwrite an unrelated executable or unit. Systemd does not accept quotes or
backslashes in an executable path, so `--bin-dir` cannot contain those
characters. An environment-file path cannot contain wildcard characters
`* ? [ ]`, backslashes or trailing spaces; control characters are rejected in
all paths. Literal dollar signs and percent signs are handled without shell
or systemd variable expansion. None of the paths are evaluated as shell code.

To upgrade, build connector 0.1.7 or later, then replace only the executable and
unit using the same account:

```sh
systemctl --user stop minicodebridge-agent.service
./installers/linux/install.sh --binary "$PWD/client/build/minicodebridge-agent"
systemctl --user start minicodebridge-agent.service
```

The installer uses atomic file replacements. If you reinstall while the
service is active, its old executable continues until you restart it. Existing
pairing and environment-file bytes remain intact; no `--replace`, re-pairing,
database migration or OpenCode data copy is needed.

## Uninstall

```sh
./installers/linux/uninstall.sh
```

This stops and disables the user service, removes its managed unit and
installation record, and removes its installed binary only if it still has
the recorded SHA-256. A binary changed outside the installer is preserved.
`--keep-binary` preserves even an unchanged executable. A failed stop or
disable leaves the installation files available for recovery.

The pairing configuration, local password environment file, deployment CA
files, all OpenCode data, user-written systemd drop-ins and journal history
remain. Remove secrets yourself only when you intend to discard them. Revoke
the device separately in the portal if you no longer want the saved identity
to be accepted. Uninstall never changes lingering or OpenCode's service.

## Validation and current limits

Run the isolated installer checks from the repository root:

```sh
python3 -m unittest discover -s client/tests -p test_linux_service.py -v
```

They use a temporary home and a fake `systemctl` to check activation choices,
updates, custom paths, secret-file permissions, unsafe paths, uninstall data
preservation and failures. When `systemd-analyze` is installed, an additional
check parses the generated unit with the real user-unit parser and verifies
the exact environment-file path. It does not start a host service manager,
enable lingering or run a real host service. The scripts do not install a system-wide
daemon, a Debian package, automatic updates, or an OpenCode backend.
