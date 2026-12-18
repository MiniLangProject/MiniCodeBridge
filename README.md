# MiniCodeBridge

**Self-hosted web access to OpenCode and Codex projects and chats on your own computer.**

MiniCodeBridge combines a **Flask server**, a browser interface and a **native
MiniLang connector for Windows and Linux x64**. The connector opens an outbound
TLS connection to your server. The existing OpenCode/Codex runtimes retain their
credentials, repositories, original conversations and execution environments.

This is an independent MiniLangProject project, not affiliated with or endorsed
by the OpenCode team or OpenAI.

## Development status

The current server development version is `0.1.0.dev22`, with native connector
`0.1.9`. It includes account management, self-service password changes, device
pairing and revocation, an authenticated WebSocket relay, and browsing and
continuing existing local OpenCode sessions. Sign-in requires either a passkey
(Face ID, Touch ID or Windows Hello, discoverable and without a user name) or
the password plus an authenticator code; a password alone no longer reaches
devices or conversations, and an authenticator enrolls by scanning a locally
generated QR code. The browser
formats Markdown, groups conversation activity, displays and selects models, and
can rename or delete local sessions. It also shows an image that a conversation already
contains after one explicit click, keeps the selected computer, project and
conversation across reloads, and lists recently visited conversations on the
start page with a per-account count. Each browser tab names the conversation it
shows, and your own turns use a selectable colour palette that sets them apart
from the assistant's answers. The interface also provides light/dark appearance,
English/German controls, complete selected-conversation JSON downloads, and
reported token counts with measured response rates when OpenCode supplies
sufficient data.
Administrators can view persistent server usage and transfer statistics.
Computer cards show compact host CPU, available RAM and active-agent figures.
Removed computers disappear from the inventory. Every account can view its
own computer's resource, project/state and active-volume history in Statistics,
below the administrator's server statistics when those are available.
Computer statistics retain a bounded seven-day history.
New production deployments store portal data in MySQL 8.4 / InnoDB. Existing
SQLite installations have a verified offline import that preserves accounts,
password hashes, browser sessions and paired-device identities. Project files
and chat history stay in the connected OpenCode/Codex runtime.
The main-conversation sidebar displays live activity independently of the
selected chat. OpenCode 2 automations can be inspected, paused and resumed;
their definitions remain read-only.
Native background results, structured tool output, supplied file patches and
highlighted source blocks have dedicated reading views with original data
available for inspection.
The compact workspace adapts to laptop, tablet and phone screens, with a
collapsible conversation list, touch navigation and an automatically growing
message field.
See [validation](docs/VALIDATION.md) for what has actually been executed and
[the roadmap](docs/ROADMAP.md) for remaining work.

This update independently restricts every relayed mutation on the server and
connector, closes administrative authorization races, bounds shared connection
and parsing work, and records content-free mutation outcomes. The
[renewed security review](docs/SECURITY_REVIEW_2026-12-07.md) distinguishes
confirmed issues, fixes, remaining trust assumptions and execution coverage.

The connector now includes a native Windows tray application with Start/Stop,
configuration, a red/green connection lamp and per-user sign-in startup, plus a
Linux systemd user service. Portable Windows packaging and per-user setup scripts
are provided. Signed releases and actual Windows deployment acceptance remain
separate milestones. There are no default accounts, embedded passwords or
preconfigured remote endpoints.

## Repository layout

| Directory | Contents |
| --- | --- |
| [`server/`](server/) | Flask application, account/device storage, web interface and relay |
| [`client/`](client/) | Native MiniLang connector, build scripts and client documentation |
| [`installers/`](installers/) | Server deployment, Windows portable/per-user setup and Linux user-service installation |
| [`docs/`](docs/) | Architecture, wire protocol, roadmap and verification results |
| [`tests/`](tests/) | Server authorization and relay integration checks |

## How it works

1. Sign in to your MiniCodeBridge server.
2. Create a short-lived pairing code and pair the connector on your computer.
3. The connector opens an authenticated outbound WebSocket connection.
4. Choose your computer, then OpenCode or Codex / ChatGPT, a project and a chat.
5. Requests reach the selected existing service through an independent native
   allowlist. Original backend IDs are preserved; the services keep separate
   histories, selections and drafts in the browser.

The computer must be awake and connected to execute work. Browser disconnection
does not intentionally cancel already accepted OpenCode work. An uncertain
request outcome must be reconciled with the local session before resending it.

### Workstation integration

On Windows, start **`minicodebridge.exe`**. It connects automatically and remains
in the notification area. Right-click for **Start**, **Stop**, **Konfiguration**
or **Beenden**; the lamp is green only after the portal confirms the connection,
and red otherwise. Closing/minimizing the settings window keeps the application
in the tray. The configuration window supports first pairing, preserved existing
pairing, an optional DPAPI-protected local password and startup at user sign-in.
See [Windows setup](installers/windows/README.md) and
[tray operation](client/README.md#windows-tray-application).

On Linux, use the [systemd user-service installer](installers/linux/README.md),
then `systemctl --user start minicodebridge-agent.service` or
`systemctl --user stop minicodebridge-agent.service`. The service runs under the
same ordinary account as OpenCode and retains the existing pairing. Login
startup is optional. OpenCode itself continues to use its existing endpoint and
lifecycle.

## OpenCode and Codex on one computer

Enable Codex in connector 0.1.7 to expose both services under the same paired
computer. The service selector sits directly below the computer selector.
Codex attaches to an existing app-server daemon; it does not start a separate
chat runtime or provide access to every ordinary ChatGPT cloud conversation.
Project and conversation pagination, original-thread history/export, model
selection, local chat creation, rename/delete, stop and pending questions or
one-time approvals are supported by the constrained adapter.

Remote work is available only through the runtime that exposes it. Unloaded
chats with unknown execution context remain readable and require opening in the
intended Codex environment before portal continuation. New local chats require
an explicit local directory. Upgrade the server first, then the connector;
existing pairing is retained. Read the [Codex setup and scope](docs/CODEX_COMPATIBILITY.md)
for the experimental runtime requirement and exact limitations.

## Work with your conversations

Pending OpenCode questions appear directly in the conversation, with choices,
custom text, multiple selections and typed form fields. Answer or dismiss the
original request in the browser; a waiting indicator explains why a chat needs
your input. Known subagent questions retain their actual owning session. Update
both the server and connector for this feature; existing pairing is retained.
See [question and form behavior](docs/OPENCODE_COMPATIBILITY.md#questions-and-forms).

The conversation sidebar shows main conversations only. OpenCode child sessions
created for subagent tasks are excluded from its list, search and count, including
after automatic refreshes. Their local data remains in OpenCode. Separate main
conversations keep their original IDs even when they have identical titles or
fork metadata.

Chat text supports headings, emphasis, lists, task lists, tables, links,
blockquotes and fenced code. Use **Copy** on a message to copy its visible text
as Markdown, or copy an individual code block. Consecutive OpenCode records
share a response header; reasoning, tool calls and events appear in compact
expandable activity sections. Running and failed activity stays visible in the
summary, and the original records remain inspectable.

Background shell results appear as compact cards with the process state,
reported exit code and any recognized test-summary failures. A finished process
or exit zero does not establish that its tests passed. Background launch
acknowledgements are distinguished from later results. The command and output
are separated only when the loaded history provides an exact original match;
otherwise the complete source text remains available. Native system context,
compaction and idle records are collapsed, and tasks explicitly identified by
OpenCode's automation metadata have a separate label.

Expand a tool to read its command, file content, typed output blocks or supplied
diffs. Edits without a supplied patch show their original before/after text.
Logs retain line breaks, with wrapping and exact-source copying; terminal
controls can be hidden for display and JSON log strings formatted without
changing their values. Upstream truncation remains visible. Code blocks use
local, bounded syntax highlighting, including classic MiniLang, and retain plain
text when a language or input is unsupported. Formatting changes neither the
OpenCode records nor their JSON export. See
[the rendering boundaries](docs/OPENCODE_COMPATIBILITY.md#rendering-and-current-boundaries).

The workspace gives more of the screen to the conversation. On a laptop, use
the sidebar button beside the conversation title to hide or restore the list;
that desktop preference is remembered. On phones and tablets, the same button
opens a conversation drawer. The top-right menu contains navigation, account,
language and appearance controls. Both drawers close with their close button,
Escape or a tap outside, and choosing a conversation closes its drawer.

Refresh remains beside the title; **Export JSON**, **Rename** and **Delete**
are in the three-dot conversation menu. The message field grows as you type,
with a height limit that leaves room for the chat. The selected model, model
refresh, Stop and Send remain directly available. The model information button
opens further details; model errors and unconfirmed selections remain visible
automatically. Resizing or rotating the screen retains drafts, selections and
expanded source views.

Use the **Language** and **Appearance** controls on the sign-in page or in the
application header/menu. English and German translate the interface, dialogs and
portal notices; conversation text, model names and tool output stay in their
original language. Appearance offers **System**, **Light** and **Dark**. Choices
are saved in the browser, and System follows its operating-system appearance.
Changing these preferences does not require opening a new conversation.

Assistant responses show the output token count reported by OpenCode, with
reasoning tokens listed separately when available. Rate figures use reported
output plus reasoning tokens and OpenCode's own timing fields. **Tokens/s**
uses provider streaming time; **Avg tokens/s** identifies a broader response
average when precise streaming timestamps are absent. Missing data is shown
as unavailable or pending, never estimated from the displayed text. Grouped
responses have expandable individual measurements; see the
[measurement definitions](docs/OPENCODE_COMPATIBILITY.md#token-counts-and-response-rates).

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

### Export a conversation for analysis

Use **Export JSON** in the conversation header. The browser reads every message
page for the selected local session, including history that has not been opened
with **Load earlier messages**. The UTF-8 JSON file preserves original message
IDs, message parts, tool/reasoning records, and token/timing metadata. It also
contains the session metadata, project/device identifiers and export timestamps.

The export is a best-effort snapshot while OpenCode may still be working. Its
metadata records the collection interval and whether session metadata changed
during the read. It covers the selected session; child sessions are separate
conversations, and externally referenced attachments or project files are not
fetched. Data already included in OpenCode's response remains in the JSON.

A download starts only after all pages were read successfully. Cancellation,
disconnects or an exceeded limit do not create a partial file. Collected source
data and the final JSON file are each bounded to **128 MiB** in the browser,
and collection stops at **10,000 pages**;
the connector's existing **4 MiB** limit on each local HTTP response also applies.
See [the export format](docs/OPENCODE_COMPATIBILITY.md#json-conversation-export)
for the schema and consistency fields.

### Server statistics for administrators

Administrators can open **Statistics** to see downloads/uploads, observed
messages and conversations, accepted web prompts, initiated JSON downloads,
and current account/computer counts. Choose the last **7, 30 or 90 UTC days**,
including today; the main counters also show totals since tracking began.
The daily chart and table use the same period. Account and computer inventory
shows current state independently of the selected period.

Transfer figures measure application payload bytes actually read or emitted by
this server. HTTP includes static files, health checks and SSE; connector
WebSocket payloads have their own breakdown. These figures exclude headers,
TLS, framing, compression and other containers on the host. They do not measure
internet billing or confirm receipt by a client.

History counts use each original ID once when it is first observed through the
bridge. An older message read today is counted today; unopened history is not
included, and deleting a local conversation does not remove historical counts.
JSON download totals come from a single browser report after starting a local
download, so they do not prove that the file was saved. No transcript is sent
with that report.

Statistics persist as counters and hashed record identifiers in the selected
database, without storing chat content or credentials for analytics.
Capture failures show a warning that totals may be incomplete. These server
aggregates are administrator-only and do not grant access to another user's chats. See
[the server definitions](server/README.md#administrator-statistics) for details.

### Computer activity and history

Every signed-in user can see compact CPU, available RAM and active OpenCode
session counts directly on their cards under **Computers**. There is no
duplicate monitoring panel below the cards. Child agents contribute to the
counts while the ordinary conversation sidebar continues to show main sessions
only. Removed computers disappear from the cards and computer selectors,
including registrations removed before this update; their old tokens remain
revoked. Valid offline computers stay in the inventory.

Expand **Active agents by project** inside a computer card to see observed
project and execution-state counts. A known global count is shown exactly;
`≥ N` identifies a measured lower bound when OpenCode only exposes part of
the computer's activity. The same distinction applies to history, including
previously recorded samples. Collection failures have a specific explanation
instead of being confused with partial but valid observations.

The computer section of **Statistics** charts CPU usage, used RAM, project/state
counts and used active-volume space for the last hour, 24 hours or seven days.
Memory and disk usage are derived from each sample's total minus available
capacity. Their axes start at zero and use the largest reported capacity in the
selected history; missing measurements remain gaps. The section
follows the existing server statistics and uses the same centered width with
compact charts. Ordinary users still have access to their own history while
the administrator-only server section remains hidden. Recording continues while the connector is online,
without an open browser. Unavailable, incomplete and stale samples are labelled;
a disconnected computer does not produce artificial zero measurements. Upgrade
the connector to `0.1.4` to enable collection. See
[measurement details](docs/OPENCODE_COMPATIBILITY.md#computer-monitoring).

### Upgrade an existing installation

Update **the server to `0.1.0.dev14` and the connector to `0.1.6`** for
question/form replies, computer monitoring and automation controls, alongside the earlier security
corrections and workstation integration. Stop the old `connect` process before replacing its
executable, then reconnect with the same saved configuration and OpenCode
password environment variable. Existing accounts, paired devices, signing
secret and database are retained; re-pairing is not required. The wire version
remains 1. The additive monitoring tables are created automatically.

The compact computer/statistics layout and removal of revoked registrations
from normal lists need only this server update. They do not require re-pairing,
another connector upgrade or a data migration.

The agent-overview correction requires connector **0.1.5** together with server
**0.1.0.dev13**: the connector recognizes current OpenCode 2 server information
and OpenCode 1 HTML fallbacks, while the portal retains partial observations
and project/state counts. Keep the existing saved configuration and pairing.

Question/form interaction additionally requires connector **0.1.6** and server
**0.1.0.dev14**. The browser reads pending requests, preserves source option
values and original identities, and sends an answer or cancellation only after
an explicit action. Unknown delivery is reconciled with reads, never replayed.

The main-conversation list and its activity indicators need only the server
update; an existing `0.1.3` connector remains compatible. Computer monitoring
and automation controls require connector `0.1.4`; an upgrade hint appears for
older versions. The newer connector also works with older protocol-1 servers,
which do not request monitoring samples. Follow the [desktop/service upgrade](client/README.md#upgrade-to-the-desktopservice-connector)
to retain the same pairing. No repeated admin initialization is required.

Before updating a reverse-proxy deployment, configure **`MCB_TRUSTED_PROXIES`**
with the actual proxy source addresses/CIDRs and **`MCB_TRUSTED_HOSTS`** with the
public hostname plus the local health-check host. `MCB_TRUST_PROXY=1` alone now
trusts only loopback peers. The existing-proxy Compose files require these
values before startup; the standalone Compose deployment supplies a dedicated
backend network and exact Caddy address. An existing shared-network Caddy whose
IP changes needs its trusted address updated. Follow the
[deployment upgrade instructions](installers/server/README.md) for the actual
proxy topology before recreating the application container.

For installations created by the older existing-Caddy helper, run
`sudo python3 installers/server/migrate_proxy_trust.py --apply` after checking out
the reviewed update. It verifies the saved domain's Caddy route and exact proxy
addresses, then supplements the existing `.env` with a private backup. Running
without `--apply` previews the values. The helper does not install or restart a
container; follow it with the existing Compose update command.

Reload the browser after the server update. Free password choice, original
OpenCode identities, existing UI features and the no-automatic-replay rule are
preserved. See the [connector instructions](client/README.md#security-upgrade-from-010-or-011)
and [server limits](server/README.md#limits-and-delivery-semantics).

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

Requires Python 3.11 or newer. This isolated development example explicitly
uses SQLite. Production MySQL deployment and migration follow below.
From the repository root:

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[test,production]'
export MCB_SECRET_KEY="$(python -c 'import secrets; print(secrets.token_urlsafe(48))')"
export MCB_DATABASE_BACKEND=sqlite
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
application and MySQL containers. It supports a host proxy or an existing Docker network.

The standalone deployment runs one threaded Gunicorn worker and MySQL 8.4
behind Caddy. Caddy terminates TLS and is the only service with publicly
published ports. For a **new installation**:

```sh
cp .env.example .env
python3 installers/server/setup_mysql.py --fresh
# Edit .env: set MCB_DOMAIN to the server's real DNS name; retain generated secrets.
docker compose --env-file .env -f installers/server/compose.yaml config --quiet
docker compose --env-file .env -f installers/server/compose.yaml build
docker compose --env-file .env -f installers/server/compose.yaml up -d --wait --wait-timeout 180 mysql
docker compose --env-file .env -f installers/server/compose.yaml run --rm --no-deps server \
  flask --app minicodebridge create-admin --username admin
docker compose --env-file .env -f installers/server/compose.yaml up -d --wait --wait-timeout 180
```

Point the configured DNS name to this server and make ports 80/443 reachable.
The named volume `mysql-data` holds portal state. MySQL has a dedicated internal
network, no published host port and a separate non-root application account.
The retained `bridge-data` volume holds the legacy SQLite source and import
backups. Back up the database together with the private deployment environment;
do not remove volumes during updates. The application does not copy local
OpenCode provider credentials to this database.

For an **existing installation**, keep its `.env`, signing secret and volume
names. Follow the [offline SQLite-to-MySQL migration](installers/server/README.md#migrate-an-existing-sqlite-installation-to-mysql):
prepare MySQL settings, stop the application, create a private verified backup
and import into an empty MySQL database, then explicitly select MySQL and
restart. Importing preserves existing passwords, sessions, revocation and
pairing; no new administrator or connector pairing is needed. The update does
not perform this operational cutover automatically. SQLite remains available
until migration is complete.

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
browser modules directly; Markdown and highlighting dependencies are vendored with licenses and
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
