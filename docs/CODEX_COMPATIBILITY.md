# Codex / ChatGPT integration

Server **0.1.0.dev15** and native connector **0.1.7** add a second service on an
existing paired computer. The workspace selects **Computer**, then **Service**
(`OpenCode` or `Codex / ChatGPT`), then a project and conversation. Both services
use the same computer registration; enabling Codex does not replace its token.

The Codex adapter connects to an **existing Codex app-server daemon** belonging
to the connector's operating-system user. It does not automate the ChatGPT
window, import cloud history, or start a separate model runtime. The service
label describes the Codex runtime, including ChatGPT-backed Codex sessions that
this runtime exposes. It is not a promise of access to every ChatGPT chat.

## Runtime requirements and setup

The implemented contract was checked against the locally installed
`codex-cli 0.172.0-alpha.2` experimental JSON schema and the corresponding public
OpenAI app-server source. It requires `codex app-server proxy`, the local daemon
control socket, and the project/thread/environment APIs described below.
This is an experimental compatibility target, not a declaration that all older
Codex or ChatGPT desktop versions expose this interface.

1. Upgrade the portal to server 0.1.0.dev15 before upgrading the connector.
   The new connector advertises services in its protocol-1 hello; older strict
   servers do not understand that additional field. Older OpenCode-only
   connectors remain compatible with the new server.
2. Stop the old connector and replace it with 0.1.7 under the same OS account.
   On Windows use **Beenden** in the notification-area menu before replacing
   the executable. Closing the configuration window only hides that window.
3. Use a Codex installation that already owns the intended daemon and history.
   Open the intended local/remote conversation there when it is not loaded.
   Do not launch an unrelated standalone `codex app-server` merely to make the
   portal connect; that does not establish access to the desktop's live work.
4. Enable Codex in the connector configuration and select its executable.
   Leave OpenCode enabled to use both. Leave the Codex socket blank for that
   executable's normal local daemon, or supply the existing daemon's exact
   control-socket path. Restart the connector after a CLI configuration change.
5. In the web workspace select the computer, then **Codex / ChatGPT**. A missing
   executable, daemon, socket or required API is reported explicitly.

For an already paired Linux connector installed in the usual user location:

```sh
systemctl --user stop minicodebridge-agent.service
"$HOME/.local/bin/minicodebridge-agent" configure \
  --codex --codex-executable /absolute/path/to/codex
systemctl --user start minicodebridge-agent.service
```

Replace the executable path with the installed native Codex binary. If a custom
connector configuration is in use, pass its existing `--config /absolute/path`
as well. The `configure` command changes service settings without re-pairing.
Use `--no-opencode` for a Codex-only computer; use `--opencode URL` to enable
OpenCode again. `--no-codex` disables Codex. `--codex-socket PATH` selects an
existing nondefault local control socket. No browser request can alter any of
these machine-local settings.

On Windows the connector executes a native `.exe` directly, without `cmd.exe`,
PowerShell or a shell wrapper. Its default `codex` lookup searches for
`codex.exe`. If a package manager installed only a `codex.cmd` launcher on PATH,
select the native Codex executable supplied by that installation in the tray
configuration. The connector does not execute `.cmd` or `.bat` wrappers.

The connector launches `codex app-server proxy [--sock PATH]` as an owned child
and performs a WebSocket upgrade over its standard-input/output byte stream.
This command attaches to the existing daemon; it does not start the daemon.
Disconnecting MiniCodeBridge closes its proxy child, not Codex's daemon or
accepted model work. Credentials remain with the local Codex installation.

## What is available

| Data or action | Implemented behavior |
| --- | --- |
| Projects | Paginated `project/list`, retaining original project IDs and roots. Equal display names do not merge projects. |
| Conversations | Paginated `thread/list` for the connected runtime and current account, with all documented source kinds/providers, project filters and a separate archived-history option. |
| Conversations without a project | Separate view, as well as an all-conversations view. No fabricated project identity is sent upstream. |
| History | Original `thread/read`, paginated turns/items and JSON export of the returned history. |
| Continue an existing chat | Attach to the original thread when the runtime can establish its currently loaded execution context. No copied chat is created. |
| Create a local chat | Requires explicit absolute local directory confirmation. The native connector verifies the reserved `local` environment and selects it for this new thread. Optional project assignment remains metadata. |
| Models | Projected model IDs/names and supported reasoning choices. Provider credentials and raw configuration are not returned. |
| Rename / delete / stop | Target original upstream IDs. Mutations are never automatically replayed after an uncertain result. |
| Questions and approvals | Original pending callbacks, choices, custom answers, supported primitive forms and explicit one-time command/file decisions. |
| Host metrics | Existing host CPU/RAM measurements. The agent-count/history collector remains explicitly OpenCode-scoped; no Codex agent total is invented. |

The browser uses bounded snapshot refresh, not a lossless token stream. A very
large single response can exceed the bridge's transport budget even though list
and history endpoints support pagination. Unsupported content retains its raw
display/export representation where supplied by the app server; this is not
complete parity with all native Codex features.

## Local and remote execution

A Codex project ID is an organizational identity. It does **not** by itself
select a computer, SSH host or execution directory. The adapter therefore never
interprets a project's name or opaque metadata as an executable remote target.

Already loaded threads expose their selected execution environments. The
connector uses the original thread identity and protects that context instead
of accepting a browser-supplied environment, working directory, permission
profile or sandbox override. Context is checked before/after attachment and
before new work. The upstream API has no atomic expected-environment condition
against a simultaneous change in another local client. If an old/unloaded
thread has no available
environment context, history remains readable but continuation is refused with
`codex_thread_requires_local_resume`. Open that chat in the intended Codex
environment first, then refresh it in the portal. In the upstream contract,
resuming such a cold thread can choose the runtime's current defaults; assuming
those defaults are its historic remote environment would be unsafe.

For a new local chat, the explicitly chosen directory is sent only to the
reserved host environment `local`, after checking its availability. An empty
environment list would disable selected execution environments; it is not a
local fallback. If that local environment is missing or unavailable, creation
fails without trying another remote/default environment.

Remote projects and chats are visible when the **connected runtime** exposes
them. Continuing remote work also requires that runtime's original environment
to remain available. A project on a separate SSH/remote app-server daemon is
not automatically part of the local daemon. Run/pair a connector under the
appropriate account on that remote computer to expose its own runtime.

Ordinary ChatGPT cloud conversations, cloud-only projects, unrelated accounts,
other operating-system users and every arbitrary directory on a computer are
outside this inventory. A directory can be explicitly used for a new local
Codex chat; the bridge does not add a general filesystem explorer.

## Questions, approvals and reconnects

Codex requests input through server-to-client JSON-RPC requests. The connector
keeps their original numeric/string ID type and binds them to the connection
generation, thread and turn. The browser receives a separate opaque reply token
and the supported display fields. It cannot answer an arbitrary RPC ID.

- Choice/custom-text questions preserve original question IDs and values.
  Nonblocking questions do not disable the ordinary composer.
- Command and file-change approval offers explicit one-time decisions. Exact
  command/context or the associated file-change item is displayed for review.
  Persistent session grants and policy amendments are not exposed.
- Supported MCP forms preserve primitive values; external URL steps require
  explicit user acknowledgement. Unknown or richer request types show that
  local action is needed instead of guessing an answer.
- Filesystem/network permission grants remain local. The portal may explicitly
  decline an unsupported permission request with an empty turn-scoped grant.

Replies are written once. A successful write means **forwarded to Codex**, not
that the requested tool or model work finished. A timeout/lost connection can
leave delivery unknown. The UI refreshes pending state and never automatically
repeats an answer or approval. A reconnect invalidates old reply tokens;
attaching the original loaded thread allows app-server callback replay. Requests
resolved by another client disappear on reconciliation.

## Trust boundary and sources

The browser cannot choose an executable, socket, shell command, account,
credential or arbitrary RPC. Independent server and MiniLang allowlists admit
only the implemented operations. Codex project/thread/model/environment
metadata is projected on the computer before forwarding. The portal operator
can still read relayed conversation data, as with OpenCode; transport TLS does
not make the portal blind to that content.

Source contracts checked on 2026-12-08:

- [Official app-server API](https://learn.chatgpt.com/docs/app-server)
- [Official remote connections](https://learn.chatgpt.com/docs/remote-connections)
- [Codex proxy implementation](https://github.com/openai/codex/blob/04710249572b1a54fd7a1cf568d53cc34e9c13a3/codex-rs/cli/src/app_server_proxy.rs)
- [Reserved local environment](https://github.com/openai/codex/blob/04710249572b1a54fd7a1cf568d53cc34e9c13a3/codex-rs/exec-server/src/environment.rs)
- [Environment selection](https://github.com/openai/codex/blob/04710249572b1a54fd7a1cf568d53cc34e9c13a3/codex-rs/core/src/environment_selection.rs)
- [Loaded and cold thread environment tests](https://github.com/openai/codex/blob/04710249572b1a54fd7a1cf568d53cc34e9c13a3/codex-rs/app-server/tests/suite/v2/thread_environments.rs)
- [Thread/project assignment](https://github.com/openai/codex/blob/04710249572b1a54fd7a1cf568d53cc34e9c13a3/codex-rs/app-server/src/request_processors/thread_processor.rs)

See [validation](VALIDATION.md) for executed fixtures and target-platform limits,
and [protocol](PROTOCOL.md#codex-service) for the bridge wire contract.
