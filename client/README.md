# MiniCodeBridge native connector

This component is written in MiniLang and targets **Windows x64** and **Linux x64 with glibc**. The resulting program needs neither Python nor Node.js. Python is used only by the optional build helper and development tests.

## Current functionality

Current native connector version: **`0.1.9`**, wire protocol **1**.

- Register with a short-lived portal pairing code over HTTPS.
- Advertise OpenCode, Codex or both on one paired computer; keep existing identity when service settings change.
- Attach to the configured existing Codex daemon through a native no-shell proxy and independently restricted JSON-RPC adapter, including original-history reads and one-time callback replies.
- Keep an authenticated, outbound WSS connection to the portal.
- Relay a small allowlist of project/session/chat HTTP operations to a fixed local OpenCode endpoint, preserving its original IDs and ordinary response bodies. Embedded base64 `data:` attachment payloads are removed from relayed JSON so image-heavy pages stay within the body limits; the attachment name, MIME type and JSON structure remain. Reading one original message (`/session/{id}/message/{messageID}`) is the documented exception, so the browser can show that message's own image.
- Read available model names and IDs, select an OpenCode 2 session model, rename a session, and delete a session and its child conversations. OpenCode 1 model choices are carried with prompts.
- Project model catalogs to display fields on the computer before sending them to the portal; provider credentials, headers and request options stay local.
- Validate server certificates and hostnames, mask client WebSocket frames, handle fragmented text frames and Ping/Pong, bound input sizes, and reconnect with backoff.
- Store pairing credentials in an owner-only file on Linux and with per-user Windows DPAPI encryption on Windows.
- Read the local OpenCode password from an environment variable; do not send it to the portal.
- Run a native Windows notification-area application with Start/Stop, configuration, automatic connection at launch, optional sign-in startup, and a red/green connection lamp.
- Run the Linux connector as a startable/stoppable systemd user service with optional login startup.
- List and inspect OpenCode 2 automations and pause/resume their existing schedules, with an independent native operation allowlist.
- Read and answer existing OpenCode 1 questions and OpenCode 2 session forms, or explicitly dismiss them, with bounded original answer values and independent route/body validation.
- Report host CPU usage, available RAM, active OpenCode sessions by project and state, and free space on their working volumes to the paired server.

Native forwarding of OpenCode's SSE event stream, automatic background-service discovery, and separate permission-policy controls remain later milestones. The web application currently refreshes through RPC, including pending questions. Do not describe this version as complete OpenCode feature parity or token-by-token streaming.

## Build

Use the matching compiler and standard library from MiniLang 1.3.20 or newer. No toolchain is downloaded by the build scripts.

```sh
python3 build.py --compiler /path/to/MiniLangCompilerPy/mlc_win64.py --target all --test
```

Alternatively use a native compiler:

```sh
python3 build.py --compiler /path/to/mlc --stdlib /path/to/compiler-package --target all --test
```

`--stdlib` is the directory containing `std/`. Outputs are:

| File | Purpose |
| --- | --- |
| `build/minicodebridge-agent` | Linux native command-line connector and service process |
| `build/minicodebridge-agent.exe` | Windows native command-line connector |
| `build/minicodebridge.exe` | Windows native GUI/tray application; no console window |
| `build/build-info.json` | Compiler revision, artifact roles, sizes and SHA-256 values |

`--test` also builds and executes the native connector and desktop IPC protocol checks on the host. On Windows run the same helper with `python` or use `build.ps1`. Cross-compilation of a Windows executable is not a Windows runtime test.

Linux TLS/crypto uses `libssl.so.3` and `libcrypto.so.3`, along with the system CA store. Windows uses Schannel and BCrypt. TLS 1.2 is the minimum, with stronger versions negotiated where available. CPU architectures other than x64 and musl distributions are outside this first target matrix.

## Windows tray application

Connector 0.1.9 groups settings into **Verbindung**, **OpenCode**, and **Codex**
tabs. The connection status and Start/Stop controls stay visible above the
selected page; Save/Close remain below it. Optional password-environment and
Codex-socket fields are under **Erweitert**. Switching pages retains unsaved
input. Configuration storage, pairing and request forwarding are unchanged.

Run **`minicodebridge.exe`** on Windows 10 version 1703 or newer, or Windows 11,
x64. It uses native Windows controls and the same MiniLang connector code as
the console application. Existing pairing is loaded from the same per-user
DPAPI configuration; stop a previously launched console `connect` process
before using the tray. The tray contains its own worker, so the console EXE is
optional for GUI operation.

An existing valid configuration starts the connection automatically and leaves
the window hidden in the notification area. A fresh installation opens the
configuration window. The native bridge icon has a small status lamp:

- **Green:** the portal has accepted the authenticated WebSocket and sent its
  valid protocol welcome.
- **Red:** stopped, connecting, reconnecting, disconnected, or an error. Process
  exit also clears the green state. A silent network loss is detected by the
  existing bounded transport timeout, not instantly at physical disconnection.

The lamp reports the portal connection; local OpenCode availability is checked
when a request reaches it. The tooltip and window also show the state in text.
Right-click the icon for **Start**, **Stop**, **Konfiguration**, and **Beenden**.
Double-click or keyboard activation opens configuration. Closing, minimizing,
or pressing Escape hides that window while the tray remains active. **Beenden**
exits both the tray and its owned connection worker. **Stop** disconnects the
bridge until Start is selected; local OpenCode work already accepted can
continue under OpenCode's normal lifecycle.

The configuration window edits the portal HTTPS URL, the existing loopback
OpenCode URL, a device name used at pairing, and the password environment
variable name. A one-use portal pairing code is needed for initial pairing.
Ordinary edits keep the device identity/token. Changing portals or intentionally
replacing a pairing requires **Neu koppeln** and a fresh code. Revoke an old
device registration separately when replacing it.

The optional local password field saves a fallback in the existing **per-user
DPAPI-encrypted configuration**. A nonempty value in the selected environment
variable takes precedence. Leave the password field empty to retain a saved
password, or explicitly select its deletion checkbox. This makes sign-in
startup possible without first opening a terminal to export a password. No
local OpenCode password or device token appears in worker command lines or is
sent to the portal. The pairing code and password travel to the configuration
worker through private inherited pipes. The field contents are cleared after
submission; the GUI snapshot contains only a `password_saved` boolean.

Saving stops the active worker, applies the change, then reconnects only after
confirmed success if the connection was previously started. Errors and a
configuration-worker timeout leave the connection stopped. The UI remains
available while the worker performs network requests. An owned Windows Job
closes the worker when the GUI exits; no process-name-wide termination is used.

**Bei Windows-Anmeldung starten** controls startup after this user signs in.
The per-user installer enables it by default; a portable copy can enable it in
the window. Moving a portable EXE requires updating that setting. The GUI
allows one instance per Windows user. `--config` accepts an absolute drive or
UNC file path and retains it in that instance's startup command.

See [Windows packaging and installation](../installers/windows/README.md) for
the portable ZIP, per-user setup, upgrades and removal. Windows execution is a
separate acceptance step from the Linux-hosted cross-compilation checks.

### Repairing a revoked pairing and empty-field errors

A revoked device credential cannot connect again. Current portals hide the
removed registration from the ordinary computer list. A fresh
one-use code creates a new device identity; the new device may use the same
name. The old entry does not prevent registration and does not need to be
removed from the database.

The original Windows 0.1.3 GUI could report a generic desktop error when
**Speichern** read an empty field, including the optional local password.
The UTF-16 decoder returned `void` for empty input and the form failed before
sending its configuration to the worker. Renaming the configuration file or
changing the computer name could not fix that input-reading defect.
The field-reading repair explicitly returns an empty string and validates
nonempty conversion results. An empty password continues to retain the saved
password; its deletion checkbox remains an explicit separate choice.

Exit the old application through **Beenden** before replacing its executable.
Start the repaired build, obtain a fresh portal code, and select **Neu koppeln**
when an old configuration is still present. Save first; once saving succeeds,
select **Start** if the connection is stopped. A fresh configuration does not
require the re-pair checkbox. Existing OpenCode projects and history are not
part of this pairing operation.

## Linux user service

Install and manage the connector with your existing Linux/OpenCode account:

```sh
./installers/linux/install.sh --binary "$PWD/client/build/minicodebridge-agent"
systemctl --user start minicodebridge-agent.service
systemctl --user stop minicodebridge-agent.service
systemctl --user restart minicodebridge-agent.service
systemctl --user status minicodebridge-agent.service
journalctl --user -u minicodebridge-agent.service -f
```

Run the installation command from the repository root. Pair the device first
if no configuration exists. Put a required local OpenCode password in the
installer's protected `service.env` file; a terminal-only environment setting
is not reliably inherited by the user manager. Enable login startup with
`systemctl --user enable minicodebridge-agent.service`, optionally with `--now`.
The installer leaves a first installation stopped unless `--start` is passed.
Manual Stop remains stopped; a failed process can restart automatically.
Pairing, passwords and OpenCode data are preserved on uninstall.

See [Linux installation and operations](../installers/linux/README.md) for
custom paths, the environment-file syntax and optional lingering for service
operation after logout. Neither the installer nor this change enables lingering
on the user's behalf.

## Upgrade to the desktop/service connector

Connector **0.1.7** keeps protocol 1 and the saved pairing but adds service
capabilities to hello. **Upgrade the server to 0.1.0.dev15 first**: older strict
servers reject that additional hello field. The new server still accepts older
OpenCode-only connectors. Use the matched versions for both services and Codex
questions/approvals. Existing OpenCode question/form and monitoring behavior
remains available.
Stop the old connector, replace the binaries, and use the same OS account and
configuration. On Windows start `minicodebridge.exe`; on Linux install the user
service or continue using the CLI. Existing 0.1.0–0.1.2 configurations load
without re-pairing. The optional saved password and device display name are
additive local fields; normal configuration edits preserve existing device
credentials and deployment CA settings.

## Codex / ChatGPT service

Enable Codex alongside OpenCode in the Windows tray configuration or with
`minicodebridge-agent configure --codex --codex-executable /absolute/path/to/codex`.
The existing pairing is preserved. `--codex-socket PATH` selects an existing
nondefault daemon; `--no-opencode` makes this a Codex-only computer. Restart an
existing CLI/service process after configuration changes. Windows requires the
native `codex.exe`, not a `.cmd` launcher. The connector owns and closes only
its proxy process, not the existing Codex daemon.

The current target is the experimental `codex-cli 0.172.0-alpha.2` app-server
contract. No shell, API key, new runtime or cloud-history import is introduced.
Read [Codex compatibility and setup](https://github.com/MiniLangProject/MiniCodeBridge/blob/main/docs/CODEX_COMPATIBILITY.md) before
enabling it, particularly the loaded-thread/remote-environment restrictions
and explicit new-local-chat directory requirement.

## Questions and forms

Connector 0.1.6 and server 0.1.0.dev14 relay pending OpenCode 1 questions and
OpenCode 2 session forms. The portal displays their original choices and custom
fields, then forwards an explicit reply or cancellation to the original request.
The connector does not create forms, infer an answer, change permission policies
or acknowledge an external step automatically.

Question/form reads and mutations have separate route/body checks on both ends.
Replies retain UTF-8 content and decimal spelling, with bounded keys, fields,
selections, text and numeric range. Credentials are supplied only through the
existing local OpenCode authentication configuration. No new runtime or pairing
is needed. Stop the old process, replace the binary, then reconnect using the
same configuration. Older connectors explicitly reject these new routes.

A lost reply can already have been accepted locally. The connector never
replays it, and the browser reconciles the pending list or V2 detail state before
offering an explicit retry. See [protocol limits](../docs/PROTOCOL.md#existing-questions-and-forms)
and [browser compatibility](../docs/OPENCODE_COMPATIBILITY.md#questions-and-forms).

## Computer monitoring

The server requests a bounded, read-only sample about every 15 seconds while
the connector is connected. No browser needs to remain open for collection.
The native process measures the local host, not the relay server. CPU is an
interval measurement; the first sample has no CPU value. Memory reports space
available for applications. Only volumes containing an active OpenCode
session's reported working directory are queried for free space.

Active agents mean OpenCode execution sessions, including child sessions;
configured agent profiles and idle chat history are not counted. OpenCode 2
provides a global active-session map. OpenCode 1 status is directory scoped,
so incomplete discovery is explicitly marked and never presented as a known
zero. Metadata lookup and local HTTP work are bounded; incomplete samples
keep their coverage warning. No prompts, message contents or credentials are
collected for monitoring.

Connector 0.1.5 fixes API detection for the current OpenCode 2 `ServerInfo`
response (which has no required `id`) and OpenCode 1 installations that return
their HTML application with HTTP 200 for an unknown `/api/info` route. The
legacy adapter is selected only after a successful `/global/health` check;
authentication, transport and server failures do not select another adapter.
Server 0.1.0.dev13 displays observed counts as lower bounds when the global
total is unknown, and offers compact project/state details in each computer
card. Update both components for these corrections; the saved pairing remains
valid and no new pairing code is required.

The server keeps the latest sample and up to seven days of numeric history.
History stores project/state counts and volume measurements without per-agent
titles or session IDs. Disconnected or old samples are labelled stale. Read
the exact [monitoring contract](../docs/PROTOCOL.md#computer-monitoring) and
[measurement limits](../docs/OPENCODE_COMPATIBILITY.md#computer-monitoring).

## Security upgrade from 0.1.0 or 0.1.1

Server `0.1.0.dev9` and connector `0.1.2` independently enforce minimal schemas
for every relayed mutation. Upgrade both components to retain the independent
connector protection if portal validation is bypassed. Connector `0.1.2` also
bounds fragmented-message work, JSON duplicate-key checking and model-catalog
projection, and synchronizes the Linux credential directory after replacement.
These are compatible with the browser's existing text-chat operations.

Model selection and conversation management were introduced with connector
`0.1.1`; `0.1.0` deliberately rejects those routes under its earlier allowlist.

Stop the existing `connect` process before replacing its executable, especially
on Windows where a running executable cannot normally be overwritten. Update
the source checkout and rebuild with the commands above. Check the resulting
version, then restart the connector:

```sh
./build/minicodebridge-agent version
./build/minicodebridge-agent connect
```

On Windows, run `client\build\minicodebridge-agent.exe version` and
`client\build\minicodebridge-agent.exe connect` from the repository root.
Use the same `--config` option if you previously selected a custom file, and
restore the local OpenCode password environment variable in the new process.
Keep the existing configuration and run as the same operating-system user.
No re-pairing, `--replace`, token reset or manual database migration is needed.
The server creates its additive login-throttle and mutation-audit tables at startup.

## Pair and run

First find the API URL of the **same OpenCode service used by your local client**. For current OpenCode versions, inspect `opencode service status`; older versions may require an explicitly configured local server. Run the connector as the same operating-system user. This first version requires an explicit endpoint rather than guessing a service or starting a second backend.

```sh
./build/minicodebridge-agent probe --opencode http://127.0.0.1:4096

./build/minicodebridge-agent pair \
  --server https://bridge.example.com \
  --code CODE_FROM_PORTAL \
  --name "Workstation" \
  --opencode http://127.0.0.1:4096

./build/minicodebridge-agent connect
```

Port `4096` is an example, not automatic service discovery. Use the actual URL reported by your installation. `OPENCODE_PASSWORD` supplies local Basic authentication if set; `--password-env NAME` selects another environment variable at pairing time. Set the same variable in the environment of the subsequent `connect` process.

`status` prints the saved configuration without the token. It does not claim that a background connection is online. `--config /absolute/path/agent.json` selects a different configuration for all commands. Pairing again requires `--replace`; revoke the previous device in the portal when replacing its identity.

Default configuration locations:

| System | Location and protection |
| --- | --- |
| Linux | `$XDG_CONFIG_HOME/minicodebridge/agent.json`, falling back to `$HOME/.config/minicodebridge/agent.json`; mode 0600, current owner, symlinks rejected on read |
| Windows | `%LOCALAPPDATA%\MiniCodeBridge\agent.json`; DPAPI encryption tied to the current Windows user |

On Linux, `--ca-file /path/to/ca.pem` at pairing time configures an additional deployment CA. It is also used for subsequent WSS connections. Schannel uses the Windows certificate store; import your deployment CA there instead. There is deliberately no `--insecure` switch.

For a local development server only, pairing with `--allow-http-loopback` permits HTTP/WS to **`localhost` or `127.0.0.1`**. The option is persisted explicitly and cannot enable cleartext connections to other hosts. The OpenCode endpoint itself must also be on one of those two loopback names. IPv6 and HTTP proxies are not supported in this initial transport.

## Execution and delivery rules

The connector processes one RPC at a time; the matching server must allow only one in-flight request per device. Local TCP connects time out after three seconds. Once connected, each HTTP exchange has a ten-second absolute I/O deadline and shorter per-call timeouts, so the connector returns to WebSocket Ping/Pong handling promptly. Large or slow replies fail with an explicit error. The UI should use OpenCode's asynchronous prompt endpoint for long-running work.

An HTTP or WSS failure never replays a mutation. A local failure after sending may mean that OpenCode already accepted a prompt, model change, rename or deletion. The response reports unknown delivery, and the caller must reload the actual session state before deciding to send anything again. Ordinary reconnects re-establish only the transport.

Limits: 64 KiB HTTP headers, 4 MiB local HTTP response bodies and projected model catalogs, 1 MiB relayed request bodies, 8 MiB complete WebSocket messages, 4096 data fragments per message, 128-character identifiers, and bounded JSON envelope nesting. An incomplete frame has a 15-second absolute deadline from its first byte; fragmented messages share that deadline across all continuations and interleaved controls. Ordinary idle Ping/Pong behavior remains supported. The server and connector independently reject credential/configuration routes, arbitrary URLs, encoded path traversal, unsupported methods and unsupported query parameters.

Session updates accept only a nonempty `title` of at most 4096 UTF-8 bytes,
without control characters. They cannot modify upstream permission or other
session settings. V2 model changes accept only a model reference with `id`,
`providerID` and an optional `variant`. A deletion has no request body and
removes the real local session and its descendants; the browser asks for
confirmation before dispatch. The exact routes and limits are in
[the bridge protocol](../docs/PROTOCOL.md).

Creation accepts an optional title and, for V2 only, an optional
`location: {directory}`. Prompts accept plain text only: V2 uses `{text, id?}`;
V1 uses text `parts` with optional `model: {providerID, modelID}`, `variant` and
`messageID`. Message IDs must start with `msg_`. Unknown top-level or nested
fields, permission/tool/agent overrides and file attachments are rejected.
Stop accepts null or an empty object, with an optional V2 `resume=false` query;
`resume=true` is not exposed. The independent policy also rejects malformed
JSON and duplicate keys before any local HTTP request is sent.

Both model catalog routes are projected into a common list of selectable model
IDs, provider IDs, names and variant IDs. Disabled/non-chat models and legacy
providers that are not connected are omitted. Raw provider options, API headers,
credentials, model request bodies and pricing metadata are never forwarded by
these catalog operations. The 4 MiB local response limit still applies, and the
projected catalog is also bounded to 4 MiB to prevent repeated provider fields
from amplifying its size. An invalid or excessive catalog fails with
`model_catalog_invalid`; upstream catalog errors keep
their HTTP status but use a generic body.

## Development checks

`build.py --test` executes native JSON, Unicode, URL, route-policy, header-boundary and WebSocket-handshake checks. The repository's `tests/test_native_integration.py` additionally runs the actual Linux executable through HTTPS pairing, a verified TLS WebSocket, authenticated local OpenCode fixtures and revocation. These fixture tests do not establish compatibility with every real OpenCode release.
