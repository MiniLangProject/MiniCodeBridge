# MiniCodeBridge native connector

This component is written in MiniLang and targets **Windows x64** and **Linux x64 with glibc**. The resulting program needs neither Python nor Node.js. Python is used only by the optional build helper and development tests.

## Current functionality

Current native connector version: **`0.1.2`**, wire protocol **1**.

- Register with a short-lived portal pairing code over HTTPS.
- Keep an authenticated, outbound WSS connection to the portal.
- Relay a small allowlist of project/session/chat HTTP operations to a fixed local OpenCode endpoint, preserving its original IDs and ordinary response bodies.
- Read available model names and IDs, select an OpenCode 2 session model, rename a session, and delete a session and its child conversations. OpenCode 1 model choices are carried with prompts.
- Project model catalogs to display fields on the computer before sending them to the portal; provider credentials, headers and request options stay local.
- Validate server certificates and hostnames, mask client WebSocket frames, handle fragmented text frames and Ping/Pong, bound input sizes, and reconnect with backoff.
- Store pairing credentials in an owner-only file on Linux and with per-user Windows DPAPI encryption on Windows.
- Read the local OpenCode password from an environment variable; do not send it to the portal.

**This is the initial RPC connector.** Native forwarding of OpenCode's SSE event stream, automatic background-service discovery, permission/question interactions, installers, and a tray UI are later milestones. The web application currently refreshes through RPC. Do not describe this version as complete OpenCode feature parity or token-by-token streaming.

## Build

Use the matching compiler and standard library from MiniLang 1.3.20 or newer. No toolchain is downloaded by the build scripts.

```sh
python3 build.py --compiler /path/to/MiniLangCompilerPy/mlc_win64.py --target all --test
```

Alternatively use a native compiler:

```sh
python3 build.py --compiler /path/to/mlc --stdlib /path/to/compiler-package --target all --test
```

`--stdlib` is the directory containing `std/`. Outputs are `build/minicodebridge-agent`, `build/minicodebridge-agent.exe`, and a `build-info.json` manifest with compiler revision and SHA-256 values. On Windows run the same helper with `python` or use `build.ps1`. Cross-compilation of a Windows executable is not a Windows runtime test.

Linux TLS/crypto uses `libssl.so.3` and `libcrypto.so.3`, along with the system CA store. Windows uses Schannel and BCrypt. TLS 1.2 is the minimum, with stronger versions negotiated where available. CPU architectures other than x64 and musl distributions are outside this first target matrix.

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
