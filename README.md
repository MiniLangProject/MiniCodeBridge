# MiniCodeBridge

**Self-hosted web access to the OpenCode projects and chats on your own computer.**

MiniCodeBridge combines a **Flask server**, a browser interface and a **native
MiniLang connector for Windows and Linux x64**. The connector opens an outbound
TLS connection to your server. OpenCode, model-provider credentials, repositories
and execution remain on the local computer.

This is an independent MiniLangProject project, not affiliated with or endorsed
by the OpenCode team.

## Development status

The current server development version is `0.1.0.dev4`, with native connector
`0.1.1`. It includes account management, self-service password changes, device
pairing and revocation, an authenticated WebSocket relay, and browsing and
continuing existing local OpenCode sessions. The browser formats Markdown,
groups conversation activity, displays and selects models, and can rename or
delete local sessions.
See [validation](docs/VALIDATION.md) for what has actually been executed and
[the roadmap](docs/ROADMAP.md) for remaining work.

Native installers and a production release will follow after the connector has
been exercised on both target operating systems. There are no default accounts,
embedded passwords or preconfigured remote endpoints.

## Repository layout

| Directory | Contents |
| --- | --- |
| [`server/`](server/) | Flask application, account/device storage, web interface and relay |
| [`client/`](client/) | Native MiniLang connector, build scripts and client documentation |
| [`installers/`](installers/) | Server deployment files and future client packaging |
| [`docs/`](docs/) | Architecture, wire protocol, roadmap and verification results |
| [`tests/`](tests/) | Server authorization and relay integration checks |

## How it works

1. Sign in to your MiniCodeBridge server.
2. Create a short-lived pairing code and pair the connector on your computer.
3. The connector opens an authenticated outbound WebSocket connection.
4. Choose your computer, project and existing chat in the browser.
5. Requests reach your existing local OpenCode service. Responses return through
   the connector; original session IDs and project locations are preserved.

The computer must be awake and connected to execute work. Browser disconnection
does not intentionally cancel already accepted OpenCode work. An uncertain
request outcome must be reconciled with the local session before resending it.

## Work with your conversations

Chat text supports headings, emphasis, lists, task lists, tables, links,
blockquotes and fenced code. Use **Copy** on a message to copy its visible text
as Markdown, or copy an individual code block. Consecutive OpenCode records
share a response header; reasoning, tool calls and events appear in compact
expandable activity sections. Running and failed activity stays visible in the
summary, and the original records remain inspectable.

The model control beside the composer reads available models from the selected
computer and groups them by provider. OpenCode 2 saves a selection in the local
session for the next model call. OpenCode 1 applies the selection to messages
sent from this browser; it does not change the local application's default.
The interface distinguishes that choice from the model last used in the
history. Provider configuration and credentials remain in local OpenCode.
Catalogs follow each session's directory, including separate worktrees. If a
model change has an uncertain result, the browser reads the session again;
sending stays disabled if the actual model still cannot be confirmed.

Use **Rename** in the conversation header to update its actual OpenCode title.
**Delete** asks for confirmation, then removes that local conversation and its
child conversations, including their chat history. There is no undo in the
bridge. See [OpenCode compatibility](docs/OPENCODE_COMPATIBILITY.md) for API
differences and the remaining limits of the mirror.

### Upgrade an existing installation

Update the server and rebuild the native connector as version `0.1.1` to enable
model selection, renaming and deletion. Connector `0.1.0` rejects those newly
exposed operations, and the browser shows an update hint. Stop the old
`connect` process before replacing its executable, then start `connect` again
with the same configuration and local OpenCode password environment variable.
See the [connector upgrade instructions](client/README.md#upgrade-from-010).

This update requires no database migration or re-pairing. Keep the existing
server database, signing secret and connector configuration. Markdown and the
chat layout are served with the server update; the new local operations also
require the connector update.

## Change your password

After signing in, select **Account** in the top navigation to open **Change
password**. Enter your current password and the password you want twice. You
choose your password freely: short passwords and reusing the current password
are allowed. A password must be entered, and the two entries must match exactly.
The same free choice applies when an administrator creates an account.

A successful change signs you out of every browser. Sign in again with your
new password. Unused pairing codes are invalidated; already paired computers
retain their credentials and connections. This is available to every account,
including administrators. The fresh installer's private
`instance/deployment-admin.json` retains only the original setup credentials;
it is not updated when you change your password.

## Run the server locally

Requires Python 3.11 or newer. From the repository root:

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[test,production]'
export MCB_SECRET_KEY="$(python -c 'import secrets; print(secrets.token_urlsafe(48))')"
export MCB_DATABASE="$PWD/instance/minicodebridge.sqlite3"
export MCB_ALLOW_HTTP=1
flask --app minicodebridge create-admin --username admin
flask --app minicodebridge run --host 127.0.0.1 --port 5000
```

The admin command asks for a password interactively. `MCB_ALLOW_HTTP=1` is an
explicit local-development setting. Internet-facing deployment uses HTTPS/WSS.
Keep the same secret key between restarts; store deployment values in a local
file or secret manager, never in the repository.

Open `http://127.0.0.1:5000`, sign in, and use **Pair computer**. See the
[connector README](client/README.md) for its build and pairing commands.

For native Windows server development use the corresponding PowerShell
environment-variable syntax; Gunicorn is a Linux deployment dependency.

## Deploy the server with Docker Compose

If the server already hosts other sites, use the
[existing-proxy deployment](installers/server/README.md) to add only the
application container. It supports a host proxy or an existing Docker network.

The deployment scaffold runs one threaded Gunicorn worker behind Caddy. Caddy
terminates TLS and is the only service with publicly published ports.

```sh
cp .env.example .env
# Edit .env: set a DNS name and a long random MCB_SECRET_KEY.
docker compose --env-file .env -f installers/server/compose.yaml build
docker compose --env-file .env -f installers/server/compose.yaml run --rm server \
  flask --app minicodebridge create-admin --username admin
docker compose --env-file .env -f installers/server/compose.yaml up -d
```

Point the configured DNS name to this server and make ports 80/443 reachable.
The named volume `bridge-data` holds account/device state. Back up that volume
together with your deployment secret. The application does not copy local
OpenCode provider credentials to this database.

**Use a single server worker in this version.** Active connector connections and
pending relay requests are owned by that process. Multiple workers require a
shared routing layer and are a later milestone.

## Development and verification

```sh
python -m pip install -e '.[test]'
pytest
npm ci
npm test
```

The JavaScript checks require a Node.js version matching `package.json`:
`^22.22.2 || ^24.15.0 || >=26.0.0`. Node.js and the installed npm dependencies
are development tools. The running Flask application serves the committed
browser modules directly; Markdown dependencies are vendored with licenses and
do not load from a runtime CDN.

For the optional Chromium check of the actual Flask UI, see
[browser acceptance checks](tests/browser/README.md). It covers model and
session operations, failure recovery and desktop/mobile layout with controlled
local responses.

Connector compilation is separate from the Python server. A MiniLang compiler
and its matching `std/` library are needed to build it; the built connector does
not require Python. Linux TLS uses OpenSSL 3; Windows TLS uses Schannel.

## Design and references

- [Architecture](docs/ARCHITECTURE.md)
- [Bridge protocol](docs/PROTOCOL.md)
- [OpenCode compatibility and current interface limits](docs/OPENCODE_COMPATIBILITY.md)
- [Roadmap](docs/ROADMAP.md)
- [Validation record](docs/VALIDATION.md)
- [OpenCode API](https://opencode.ai/docs/build/api)
- [OpenCode service and web access](https://opencode.ai/docs/cli/web)
- [MiniLang compiler](https://github.com/MiniLangProject/MiniLangCompilerML)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
