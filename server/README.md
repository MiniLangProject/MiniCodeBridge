# MiniCodeBridge server

Server version `0.1.0.dev21` provides accounts, device pairing, an authenticated
connector channel, an allowlisted
OpenCode RPC relay, and browser event subscriptions. Its browser interface
formats chat Markdown, groups tool/reasoning activity, shows and selects models,
and renames or deletes conversations. Each browser tab names the conversation it
shows, and a browser-side chat palette keeps your own turns apart from the
answers in light and dark. Appearance and language preferences,
complete selected-session JSON exports, and reported usage/rate displays are
implemented in the same interface. Statistics includes owned-computer resource
and agent history for every account; its administrator-only section reports
server usage, payload transfers and current account/computer inventory.
Native activity cards, structured tools/logs, supplied diffs and source-code
highlighting use the same original history responses.
The workspace has compact laptop spacing and automatic phone/tablet drawers,
touch controls and a bounded, automatically growing composer.
The native connector remains version
`0.1.9` and lives in the same repository.

Pending OpenCode questions/forms are shown above the chat composer, with an
explicit waiting state, original choices, custom input and typed fields. Reply
and cancellation use the existing owner-authorized relay, without storing a
parallel conversation or automatically replaying an uncertain answer.

The server does not execute OpenCode or clone project directories. A connector
uses the existing OpenCode service under the local user's account. OpenCode
remains the source of truth for projects, sessions, messages, and execution.

## Sign-in security in 0.1.0.dev22

An account signs in with either of two paths:

- A **passkey** (WebAuthn discoverable credential) with user verification:
  Face ID or Touch ID on Apple devices, Windows Hello on Windows. The ceremony
  starts without a user name; the server resolves the account from the
  credential ID. A passkey is bound to the portal's host name, so a different
  domain or port needs a new enrollment. Apple devices need Safari 16 or newer
  (iOS/iPadOS 16, macOS 13) because earlier versions cannot store passkeys.
- The **password plus an authenticator code** (RFC 6238 defaults: HMAC-SHA1,
  six digits, thirty-second steps, one step of tolerated clock drift in either
  direction) or one of ten one-time backup codes. The setup page renders the
  setup QR code locally, so the secret does not have to be typed and no
  external image service is contacted.

A password alone never reaches devices or conversations. An account without a
confirmed factor is held on `/account/security` until it enrolls a passkey or
an authenticator, and a passkey-only account rejects password sign-in entirely.

Enrollment secrets are sealed with AES-256-GCM under a key derived from
`MCB_SECRET_KEY`. Changing that key makes existing secrets unreadable and
requires recovery.

Changing factors reauthenticates with the current password plus a live code
while an authenticator is active; a passkey-only account uses its signed-in
passkey session. The last remaining factor cannot be removed, so the portal
never falls back to password-only access. After an upgrade, every existing
account must enroll on its next sign-in. Paired connectors are unaffected:
device tokens, browser sessions of already enrolled accounts and stored
conversations are untouched.

Passkeys need HTTPS; loopback is the only exception, for development and tests.
The relying party ID and expected origin follow the request by default.
`MCB_WEBAUTHN_RP_ID` and `MCB_WEBAUTHN_ORIGIN` pin them when a reverse proxy
rewrites Host or scheme, for example `MCB_WEBAUTHN_RP_ID=minicode.example.org`
and `MCB_WEBAUTHN_ORIGIN=https://minicode.example.org`.

When the authenticator, backup codes and every passkey are lost, recover
locally on the server:

```sh
docker exec -it minicodebridge-server-1 flask --app minicodebridge reset-mfa <username>
```

The command removes every factor, clears the account's browser sessions and
lets the next sign-in enroll again. It is deliberately unavailable over HTTP.

## Resource history in 0.1.0.dev19

Statistics now shows used RAM and used disk space, calculated from each recorded
sample's total minus available capacity. Charts, tooltips and exact measurement
rows use the same values. Axes run from zero to the largest reported capacity
for the selected resource and period; missing capacity leaves a gap.
Existing history needs no conversion. Computer cards retain available RAM,
and the connector remains **0.1.8** with no new pairing required.

## MySQL storage in 0.1.0.dev18

New Compose installations use MySQL **8.4 / InnoDB** with `utf8mb4`. Accounts,
browser sessions, pairing/device credentials, login limits, audit records,
monitoring and statistics all use the selected database. Chat content and
project files remain in the connected OpenCode/Codex runtime.

Existing SQLite installations require an explicit offline migration. The
standalone importer creates a private consistent backup, verifies table row
counts and content digests, and commits all copied rows and its completion
record together. It preserves IDs, hashes and pairing, refuses a populated
target, and never retries an uncertain database write. The application blocks
MySQL startup if a legacy SQLite file is present without a completed import.
See the [complete migration procedure](../installers/server/README.md#migrate-an-existing-sqlite-installation-to-mysql).
The native connector remains **0.1.8**; this change requires no new pairing.

The MySQL service has its own persistent volume and private Docker network,
with no published database port. The application uses a dedicated non-root
account; the root password is supplied only to MySQL. Keep using **one threaded
application worker** because live connector routing remains process-local.

## Concurrent browser requests in 0.1.0.dev17

Overlapping requests from multiple browser tabs or a reloaded page now wait in
a bounded queue for the same live connector. The one-request native wire window
is retained. Temporary workspace read errors disappear only after the same
resource recovers; action warnings and uncertain mutation delivery are preserved.
This is a server/browser update and requires no connector replacement or pairing.

## Interface in 0.1.0.dev16

The sign-in page is a single compact form with language and appearance controls.
Promotional headings, decorative feature lists and repeated introductions have
been removed from the workspace and management pages. Functional status,
validation and action-consequence messages remain available. No relay,
authentication, account or storage contract changes accompany this cleanup.

## Codex service on an existing computer

Connector 0.1.7 advertises OpenCode, Codex or both in its authenticated hello.
The server preserves this bounded service list in an additive device column;
older connectors default to OpenCode. The workspace provides the second
selection below the computer. Service state, original IDs and browser drafts
remain separate. Upgrade this server before the new connector.

`POST /api/devices/<id>/codex` admits only the explicit Codex method/parameter
schemas and uses the same ownership, CSRF, revocation, capacity, no-replay and
content-free audit boundary as the existing OpenCode relay. The connector
repeats validation and attaches to its already configured local daemon.
No general JSON-RPC, process-launch, filesystem or credential tunnel is exposed.
See [Codex compatibility](../docs/CODEX_COMPATIBILITY.md) and the
[wire contract](../docs/PROTOCOL.md#codex-service).

## Run locally

Python 3.11 or newer is required. This isolated development example uses SQLite;
production MySQL setup is described below. From the repository root:

```sh
python -m pip install -e .
export MCB_SECRET_KEY="$(python -c 'import secrets; print(secrets.token_hex(32))')"
export MCB_DATABASE_BACKEND=sqlite
export MCB_DATABASE="$PWD/var/bridge.sqlite3"
export MCB_ALLOW_HTTP=1
flask --app minicodebridge create-admin --username admin
python -m minicodebridge
```

The development server listens on `127.0.0.1:5000`. `create-admin` asks for the
password twice without echoing it. It does not accept a password as a command
line argument. There is no default account and no public sign-up endpoint.
Usernames have 3–64 ASCII letters, digits, dots, underscores or hyphens;
passwords are freely chosen nonempty strings. There are no password-specific
length, complexity, or reuse rules; whitespace and Unicode are preserved.

`MCB_ALLOW_HTTP=1` is an explicit development setting. Unencrypted requests are
then accepted only from loopback addresses. The native connector has its own
separate loopback-only development switch. Do not publish the development
server or enable this setting in a deployment.

Keep the production secret stable across restarts and store it outside source
control. The example above generates a new development secret for that shell.

Browser JavaScript, Marked, DOMPurify and Prism are served from the packaged static
files. Production startup requires neither Node.js nor a CDN connection.
Dependency versions, upstream locations and licenses are recorded in
[`static/vendor/README.md`](minicodebridge/static/vendor/README.md).

## Deployment configuration

Use the repository's deployment configuration for TLS termination. A direct
Gunicorn invocation behind a dedicated reverse proxy is:

```sh
gunicorn --bind 127.0.0.1:8000 --workers 1 --threads 32 \
  --timeout 120 'minicodebridge:create_app()'
```

The deployment must use **one worker process**. The live connector registry,
pending RPCs, non-login rate-limit buckets, and event queues are process-local. Multiple
workers or multiple replicas need shared routing and a broker before they can
be supported correctly. Persistent browser sessions, accounts, and device
credential hashes, login-throttle windows and mutation audits live in the
selected persistent database, MySQL in the supplied production deployment.

This version allows one in-flight RPC per device because the native connector
processes local requests synchronously. The browser serializes its own requests;
the server admits up to three additional callers to a bounded FIFO for the
same live connection. Concurrent browser tabs therefore wait their turn instead
of immediately receiving HTTP 429. The existing global and per-user RPC budgets
still apply. Queueing, writer admission and the response share one deadline;
expired unsent work is removed and never replayed after reconnect. This keeps
WebSocket Ping/Pong responsive and does not limit OpenCode's own background
execution to the lifetime of an HTTP request.

| Environment variable | Purpose |
| --- | --- |
| `MCB_SECRET_KEY` | Required persistent random Flask signing secret, at least 32 characters. |
| `MCB_DATABASE_BACKEND` | `mysql` or `sqlite`. Compose requires an explicit selection; direct development startup defaults to `sqlite` for legacy compatibility. |
| `MCB_DATABASE` | SQLite file path; defaults to Flask's instance directory. Retained as the legacy-source guard when MySQL is selected. |
| `MCB_MYSQL_HOST` / `MCB_MYSQL_PORT` | MySQL host and port; direct defaults `127.0.0.1` / `3306`, Compose host `mysql`. |
| `MCB_MYSQL_DATABASE` / `MCB_MYSQL_USER` | Dedicated schema and non-root application account; both default to `minicodebridge`. |
| `MCB_MYSQL_PASSWORD` | Required nonempty password when MySQL is selected; never put it in a command-line argument or source control. |
| `MCB_MYSQL_SSL_CA` | Optional trusted CA file for direct/external MySQL connections; enables certificate and hostname verification. Mount and configure explicitly when using an external database. |
| `MCB_ALLOW_HTTP` | `1` enables loopback-only HTTP development; absent by default. |
| `MCB_TRUST_PROXY` | `1` enables one-hop forwarded address/scheme/host processing only for peers listed in `MCB_TRUSTED_PROXIES`. |
| `MCB_TRUSTED_PROXIES` | Comma- or whitespace-separated proxy IPs/CIDRs. Defaults to `127.0.0.1/32,::1/128`; Docker proxies require their actual source addresses. |
| `MCB_TRUSTED_HOSTS` | Comma- or whitespace-separated accepted public/health hostnames, using Flask host matching. Supplied Compose deployments set this explicitly. |
| `MCB_MAX_STREAMS` / `MCB_MAX_STREAMS_PER_USER` | Combined SSE/WebSocket admission limits; defaults `16` / `8`. |
| `MCB_MAX_RPCS` / `MCB_MAX_RPCS_PER_USER` | Shared body-read and relay-wait limits; defaults `8` / `4`. Global stream and request budgets must total at most `24` for the supported 32-thread worker. |
| `MCB_PORT` | Port for `python -m minicodebridge`; defaults to `5000`. |

There is currently no `MCB_PUBLIC_URL` setting: browser calls use same-origin
relative URLs, while the connector receives the explicit server URL during
pairing. The reverse proxy handles the public hostname and certificate.

The proxy must allow WebSocket upgrades and long-lived SSE responses. Disable
response buffering for `/api/devices/*/events`. `/healthz` is an unauthenticated,
non-sensitive readiness endpoint; it also works over backend HTTP for container
health checks. It executes a database probe and returns HTTP 503 with no database
details if the configured database is unavailable.

With `MCB_TRUST_PROXY=1`, only explicitly trusted network peers can supply
forwarded headers. The original socket peer is checked before any address
rewrite; headers from other sources are ignored. Keep Gunicorn private as well.
The standalone deployment uses a dedicated internal backend network and exact
Caddy address. Existing-proxy deployments require explicit addresses and hosts
before container startup. See [proxy upgrade instructions](../installers/server/README.md).

Production browser cookies are `Secure`, `HttpOnly`, and `SameSite=Lax`.
Browser sessions are also tracked in the database with a 12-hour absolute
lifetime. Logout deletes the session record, and account deactivation deletes
all of that user's browser sessions. A signed cookie copied before logout
cannot revive the deleted session.

Every signed-in user can open **Account → Change password**, enter the current
password and confirm their chosen password. Short passwords and reuse of the
current password are allowed; an empty password is rejected. A
successful change replaces the password hash and invalidates all of that user's
browser sessions and unused pairing codes in one transaction. The browser
returns to sign-in. Existing paired computers and other users are unaffected.

Login attempts are limited in persistent database windows: ten attempts per IP
and twenty per case-insensitive account name in ten minutes. Rejected attempts
do not extend a window, and active entries are never evicted to admit new keys.
Only hashed bucket identifiers and timestamps are stored; expired rows are
removed. A shared four-slot budget bounds simultaneous password hashing across
login, password changes and administrator account creation. Busy requests
receive HTTP 429 without holding another hash slot. Free password choice is
unchanged.

Administrative mutations recheck the active account, current session and admin
role inside the writing transaction. Account creation and its audit event are
atomic. Device revocation also rechecks the owner session inside its transaction;
repeating an already completed revocation does not append another audit row.
The ordinary computer directory (`GET /api/devices`) includes only the owner's
non-revoked computers, whether online or offline. Revocation removes a computer
from this directory and the browser's selectors. Previously revoked entries
are also omitted without a database migration. Their identities, audit records
and retained monitoring history remain stored, and their tokens remain invalid.
A fresh pairing may reuse the display name while receiving a new ID and token.
On POSIX, the SQLite database and existing journal/WAL/SHM files must be
regular files owned by the server user with one hardlink; they receive mode
0600 before SQLite opens them. Keep their containing directory private and
trusted. This does not claim Windows ACL protection or safety in an
attacker-writable directory.

MySQL writes, including standalone logout updates, share a transaction-scoped
InnoDB writer lock. Authorization checks run after lock acquisition using READ
COMMITTED. Multi-query statistics and monitoring reads use a consistent
read-only snapshot. An uncertain COMMIT invalidates its connection; no database
or remote mutation is automatically replayed. MySQL opaque IDs use NO PAD
comparisons, and login validates the same ASCII account-name format as account
creation before its case-insensitive lookup.

PostgreSQL, general-purpose schema migration history, multi-process routing,
password recovery and MFA remain subsequent work; this release supplies the
specific verified SQLite-to-MySQL import and explicit MySQL schema.

### Upgrade from an earlier development version

Keep the existing database, signing secret and device configuration when
rebuilding the server container. For a SQLite deployment moving to **dev18**,
first follow the [offline migration](../installers/server/README.md#migrate-an-existing-sqlite-installation-to-mysql)
or explicitly retain `MCB_DATABASE_BACKEND=sqlite` after preparing the new
environment. An ordinary image update does not import data or select MySQL.
Version `0.1.0.dev9` created additive
`login_attempts` and `relay_audit` tables automatically. Existing accounts,
statistics and paired-device credentials remain valid.

Configure `MCB_TRUSTED_PROXIES` and `MCB_TRUSTED_HOSTS` for the actual deployment
before upgrading an existing reverse-proxy container. The existing-proxy
Compose files reject missing values. If an exact Caddy IP later changes, update
the trusted address instead of broadening trust to a shared network.
For an original existing-Caddy deployment whose `.env` lacks these settings,
`sudo python3 installers/server/migrate_proxy_trust.py --apply` verifies the
stored hostname and current Caddy route, adds the missing values and privately
backs up the original file. See the [deployment update procedure](../installers/server/README.md#update-an-existing-installation).

Upgrade the connector executable to `0.1.4` for computer monitoring and
automation pause/resume, including the earlier independent mutation
validation, bounded parsing, desktop/service integration and durable Linux
credential installation.
Restart it with the same configuration; re-pairing is not required. Protocol 1
and the existing UI routes remain compatible. Reload the browser after the
server update.

### Content-free mutation audit

The `relay_audit` table records a random operation ID, actor/device/session IDs,
operation kind, timestamps, outcome and upstream status. It never stores prompt
text, titles, directories, model configuration, credentials or response bodies.
Ordinary reads/polling do not create audit entries.

An `unknown` intent is committed before dispatch. If this write fails, the
mutation is not sent. A returned 2xx acknowledgement records `accepted`, while
an upstream error response records `upstream_error`; neither means that model
execution has finished. A proven pre-dispatch failure is `rejected`. Timeouts,
disconnects or crashes retain uncertainty. Failure to record completion does
not convert an already accepted mutation into a retryable transport error.

Entries expire after 90 days when another mutation is admitted, with a ceiling
of 100,000 rows. Older completed rows are pruned first at capacity; unfinished
intents are retained until expiry. If capacity is entirely occupied by
unfinished intents, new mutations fail before dispatch. No new public audit API
or access to another user's chat is introduced.

## Browser conversation interface

### Activity, automations and computer monitoring

Main conversations have independently refreshed activity badges: busy/running,
retry, or unknown when a fresh authoritative status is unavailable. Selecting a
different chat does not reset the computer's activity cache. Worktree-scoped
OpenCode 1 reads remain separate; OpenCode 2 has a global active-session map.

**Automations** has its own computer selector and displays the full original
schedule, time zone, action, target and reported run information. Only pause
and resume are exposed. Each control first rereads the source definition, asks
for confirmation, and sends one mutation. An uncertain result causes at most a
read-only reconciliation. Pausing does not cancel work already accepted;
resuming an overdue schedule can start work immediately. Older connectors and
OpenCode services without the automation API show an explicit availability
message. Definitions are read-only because the upstream API has no update
operation.

**Computers** shows compact CPU, available RAM and active-session counts inside
each computer card. The former full-width current-monitoring panel is removed.
**Statistics** shows the selected owned computer's resource, project/state and
active-volume history for one hour, 24 hours or seven days. This compact section
follows the existing server statistics and shares their centered 1200-pixel
maximum width. It remains available to ordinary users for their own devices;
the existing global account/traffic statistics remain administrator-only.

Server 0.1.0.dev13 preserves partial observations: `≥ N` means that N active
agents were observed while the exact global total is unknown. A compact
disclosure in each computer card lists bounded project/state counts without
additional local HTTP requests. Fixed diagnostics distinguish incomplete
coverage from an unreachable or unrecognized OpenCode API. The same lower-bound
semantics work with old history records. Use connector 0.1.5 to correct API
detection for OpenCode 2 server information and OpenCode 1 HTML fallbacks;
existing pairing credentials remain valid.

Connector `0.1.4` responds to authenticated server monitoring requests about
every 15 seconds without a browser connection. Latest samples and one sample
per minute are persisted in the selected database. History expires after
seven days and also has global ceilings of 100,000 samples and 128 MiB of
sample payload; older samples may be pruned sooner at capacity. Longer chart
ranges use the last recorded point in each display bucket. Offline/missing
measurements leave gaps, not fabricated zero values. Staleness begins after
45 seconds or immediately when the connection is unavailable.
Latest detail snapshots have a separate global ceiling of 512 computers;
capture prunes the oldest snapshots and expired history as new samples arrive.

Monitoring uses the existing device ownership boundary. It does not expose
another user's host details to an administrator. Metric-storage failures do
not cause accepted OpenCode operations to be retried. Historical records
contain aggregate project/state and volume values, without individual agent
names, session IDs, prompts or transcript content. The latest detail sample
does include bounded source session titles and working directories for the
owner's current overview. See [protocol limits](../docs/PROTOCOL.md#computer-monitoring).

The conversation list contains main sessions only. A session with a parent ID
is a child conversation and is excluded from the sidebar, its count and search.
Automatic refreshes apply the same filter. Existing OpenCode records remain
unchanged; independent forks without a parent relationship remain main sessions.
The server update is sufficient for this presentation change; the native
connector and protocol do not change.

The desktop workspace uses a narrow, collapsible conversation sidebar, compact
headers and a wider transcript. Only the desktop sidebar preference is persisted
in local storage. The responsive mode is selected from viewport width and the
primary pointer, rather than a user-agent string: up to 1024 CSS pixels, or up
to 1366 CSS pixels with a coarse pointer. Native modal drawers then hold the
existing navigation/sidebar controls, giving them focus containment and leaving
the chat full width when closed. Resizing back restores those same nodes and
their handlers; forms and conversation controls are not duplicated.

The three-dot menu holds export, rename and delete. The composer keeps its model
picker and send/stop actions available while growing to fit a draft within the
available height. Ordinary repeated model details are optional; model failures,
uncertain selections and relevant loading states stay visible. Layout changes
do not submit messages or change a selected model. Available mobile viewport
height and safe-area insets are respected; pinch zoom is not disabled.

The selected session is still the authoritative local OpenCode conversation.
Markdown text is formatted with headings, lists, tables, quotes and code blocks.
Message copying preserves the visible source Markdown; code blocks have their
own copy action. Raw HTML is displayed as text, generated HTML is sanitized, and
Markdown images are explicit links rather than automatically fetched resources.

Consecutive assistant records share a header. Tool calls, reasoning and status
events are grouped into expandable activity; running and failed activity stays
visible in its summary. Original message IDs, order and unknown record content
remain available. Polling preserves open activity sections. This presentation
does not rewrite the local transcript.

Synthetic shell results are identified from native source metadata. A unique
preceding shell tool in the loaded history supplies the exact command used to
split a matching background-result wrapper. Missing, ambiguous or mismatched
origins retain the complete original text instead of guessing its structure.
The result card separates process completion, numeric exit code and explicitly
reported test-summary rows. An invocation that returned after starting a
background process is a historical launch acknowledgement; a matching later
result is linked separately. Upstream truncation is identified in both headers
and expanded content.

Typed tool text parts are rendered in order. Commands, file content, supplied
patches, nested tool calls and unknown data each remain inspectable. An edit
with no supplied patch shows the original before/after strings. JSON-encoded
log strings are indented from their original lexemes, retaining duplicate keys,
number text and escapes; terminal controls are hidden for display without
changing the text copied to the clipboard. Every tool retains an original-record
view, including fields that its dedicated view does not recognize.

Code blocks have wrapping, independent scrolling and exact-source copy
controls. Self-hosted Prism grammars and a classic MiniLang lexical subset
highlight explicitly identified languages or known file extensions. Work is
bounded, and highlighting inside closed disclosures waits until they are opened.
Unsupported or large input remains complete plain text. This is presentation,
not code execution or validation. Native system/compaction/idle context stays
collapsed; source automation metadata labels automated tasks without classifying
ordinary user messages from their wording. See
[rendering definitions and limits](../docs/OPENCODE_COMPATIBILITY.md#rendering-and-current-boundaries).

English/German interface controls and System/Light/Dark appearance selectors
are available on the sign-in page and in the application header or compact
navigation drawer. Preferences are retained by the browser. German labels,
dialogs and portal messages do not
translate original conversation text, provider/model names or tool output.
Language changes also update date and number formatting. System appearance
follows operating-system changes; an explicit Light or Dark selection overrides
that preference.

Assistant responses show reported output and reasoning tokens. Rates use
OpenCode timestamps, with a separate label for response averages when provider
streaming timestamps are unavailable. Incomplete/missing usage is identified,
and text length or browser polling is never used as a token or rate estimate.
Expandable per-response details remain available when several assistant
records share a visual turn. See
[the exact definitions](../docs/OPENCODE_COMPATIBILITY.md#token-counts-and-response-rates).

The composer shows the selected model and provider, with the last-used model
reported separately when OpenCode will choose a default. OpenCode 2 model
selection updates the local session and applies to its next model call.
OpenCode 1 attaches the browser's selection to the next prompt and subsequent
prompts until changed; it does not save a global or session-default setting.
The available model list comes from that computer's configured OpenCode service.
The connector sends a projection of display fields, not provider settings or
credentials.

**Rename** saves a title in the real local session. **Delete** names the target
in a confirmation dialog and warns that the session and its child conversations
will be deleted with their chat history. The bridge provides no undo or backup
of this data. Rename, model changes and deletion are sent once; an uncertain
result must be checked against OpenCode before trying again.

A confirmed session change invalidates older in-flight list/detail snapshots.
In particular, a multi-page list that started before a rename cannot restore the
old title after the confirming detail read. Detail responses must contain the
requested original session ID; an inconsistent response is reported while the
existing selection and records are retained. Titles never determine identity,
and distinct sessions with identical titles remain distinct.

**Export JSON** reads the complete selected session through the existing
authenticated relay, independently of visible pagination. It preserves original
message metadata and parts, including structured tools, reasoning and reported
token/timing fields. The browser constructs a local UTF-8 JSON download only
after collecting every page. The server stores no export copy and no new
filesystem, provider configuration or credential API is exposed.

Exports cover one session, excluding separate descendant sessions and external
attachment/project-file contents. Start/end metadata identifies the best-effort
collection interval and a session-metadata change flag; OpenCode is not frozen
during the export. Cancelled, failed or oversized collections produce no partial
download. Collected source data and the final JSON file each have a 128 MiB
browser ceiling, and collection has a 10,000-page limit. The connector's 4 MiB
limit per local HTTP response also applies. See
[the JSON format](../docs/OPENCODE_COMPATIBILITY.md#json-conversation-export).

## Administrator statistics

The server-wide section of **Statistics** is available only to administrators.
The owned-computer history above it is available to every signed-in user.
The administrator section presents server
payload transfers, observed message/session counts, accepted web prompts,
browser-reported JSON downloads and current account/computer inventory.
Aggregates cover all accounts without exposing their conversations, messages,
device names or credentials. Existing device ownership checks still apply to
every chat, relay, event and export-report operation.

Select **7, 30 or 90 days**, including today. Daily buckets and period totals use
UTC; lifetime totals cover the database's recorded tracking interval. The page
shows when tracking began and when the snapshot was generated, refreshes while
visible, and formats numbers/dates in the selected interface language. Inventory
is current rather than historical: active accounts are enabled accounts, and
active computers are unrevoked devices belonging to enabled accounts. Neither
count represents live browser sign-ins; online computers reflect live connector
connections.

**Transfer accounting** measures HTTP request-body bytes actually read by the
application and response-body chunks emitted by it, including static files,
health checks and SSE. Accepted WebSocket upgrades are excluded from HTTP
accounting; complete connector WebSocket application-message payloads are
counted separately. Downloads are bytes emitted by the server, and uploads are
bytes read/received by it. HTTP headers, unread request bodies, TLS, protocol
framing, compression, WebSocket control frames and traffic from other containers
are excluded. Emitting bytes does not confirm their receipt by a remote client.
These are application counters, not a host/network billing meter.

The daily transfers chart stacks each day's download and upload bars by
function: web portal (HTTP/SSE), chat relay, monitoring and connection
messages over the connector WebSocket, plus an unclassified remainder. The
`relay_`, `monitor_` and `link_` byte counters attribute connector payloads
by wire message type (`request`/`response`/`event`/`codex` to relay,
`monitor`/`telemetry` to monitoring, `hello`/`welcome`/`heartbeat`/`ping` to
connection); unknown or unparseable types remain in the WebSocket totals and
in the chart's unclassified remainder, so traffic recorded before this
version stays visible. Tooltips, the legend and the counting notes are
translated; the channel, daily and lifetime tables are unchanged.

**Observed history** deduplicates original session/message IDs in successful
history and session reads, scoped to the paired device and session. Counts are
assigned to the day of first observation, so an old message first read today
is counted today. Unopened history, records without valid original IDs and
activity not observed through the bridge are not included. Repeated polling
does not count the same record again, and local deletions do not subtract from
historical counters. Accepted web prompts count successful local OpenCode
acknowledgements; they do not mean the response completed.

**JSON downloads** are produced in the browser. After collecting all pages and
initiating the local download, the browser sends one metadata-only report with its export UUID,
file size, message count and page count. A duplicate UUID for the same device
is counted once. This report is not retried automatically, contains no transcript
or project/session details, and cannot confirm the user saved the file. Reported
JSON byte totals are separate from server payload transfer totals.

Counters and hashed deduplication identifiers persist in the selected
database across restarts. No chat content or credentials are stored for
statistics; there is currently no reset or automatic retention purge. Capture
errors do not fail or repeat OpenCode operations. A degradation warning flags
potentially incomplete totals, with failure metadata persisted on the next
successful write. A capture gap lost in a process crash cannot be reconstructed.

## Browser API

Sign in through the HTML form at `/login`. Read `csrf_token` from `GET /api/me`
and send it as `X-CSRF-Token` on every browser mutation. Login and logout forms
also accept a hidden `csrf_token` field. A missing or invalid token is rejected.

| Method | Route | Response / action |
| --- | --- | --- |
| `GET` | `/api/me` | `{id, username, is_admin, csrf_token}` |
| `POST` | `/api/me/password` | Change the signed-in user's password; revoke their browser sessions and unused pairing codes |
| `GET` | `/api/me/recent` | `{limit, items: [{device_id, service, project_id, session_id, title, visited_at}]}`; identifier-only start-page list, newest first |
| `POST` | `/api/me/recent` | `{device_id, service, project_id, session_id, title}`; record one visited conversation (title only, server-side timestamp) for an owned device |
| `POST` | `/api/me/preferences` | `{recent_limit}`; per-account start-page count, integer `1..20`, default 5 |
| `GET` | `/api/devices` | `{devices: [...]}`; only the signed-in user's unrevoked devices, including offline computers |
| `GET` | `/api/devices/:id/monitoring?hours=24` | Owner-only latest host sample and history; `hours` is `1`, `24` or `168` |
| `POST` | `/api/pairing-codes` | `201 {code, expires_at}`; single-use code, 10-minute lifetime |
| `POST` | `/api/devices/:id/revoke` | Revoke the device credential and close its live connection |
| `POST` | `/api/devices/:id/request` | Relay one allowlisted OpenCode operation |
| `GET` | `/api/devices/:id/events` | SSE `status`, `resync`, and `opencode` events |
| `POST` | `/api/devices/:id/exports` | Owner-only, CSRF-protected metadata report for an initiated JSON download; `202 {recorded: boolean}` |
| `GET` | `/api/admin/statistics?days=30` | Administrator-only aggregate snapshot; `days` accepts `7`, `30` or `90` and defaults to `7` when omitted |
| `GET` | `/api/admin/users` | Administrator-only account list, without hashes |
| `POST` | `/api/admin/users` | Create `{username, password, is_admin?}` |
| `PATCH` | `/api/admin/users/:id` | Set `{active: boolean}` |

Timestamps are Unix seconds. Administrators manage accounts but do not
automatically gain access to another user's machines, chats, or events.
Deactivating an account closes its connector connections and invalidates
pending pairing codes. Reactivating it permits still-unrevoked device
credentials to connect again. A device revoked separately remains revoked.

The export-report body contains exactly `export_id`, `bytes`, `messages` and
`pages`. The ID is a canonical UUID; bytes must be `1..134217728`, messages
`0..2147483647`, and pages `1..10000`, all integer counts. The owned device may
be offline when reporting. This endpoint neither exports a conversation nor
uploads a file; it only records the client's initiated-download metadata.

### Password changes

`POST /api/me/password` requires the existing authenticated session and
`X-CSRF-Token`. Send a JSON object with exactly `current_password`,
`new_password`, and `confirm_password`, all strings. The current password must
be correct; the chosen password must be nonempty and match its confirmation.
Short passwords, the current password, and passwords longer than 1024 characters
are accepted. Whitespace and Unicode are preserved without truncation. These
same rules apply to account creation and sign-in; the application's general
HTTP request size limits still apply.

Success returns `200 {"changed": true, "reauthenticate": true}` and clears the
current login session. All browser sessions belonging to that user, including
other devices and copied cookies, are invalidated. Pending pairing codes are
deleted, while existing connector credentials remain valid. The web interface
displays a confirmation on the sign-in page.

Invalid input or an incorrect current password returns `400`; a missing or
revoked session returns `401`; an invalid CSRF token returns `403`. A shared
per-user limit permits five attempts in ten minutes, with `429` beyond that
limit. Hashing occurs outside a short write transaction. The transaction
rechecks the session and password before committing. Login and pairing-code
issuance likewise recheck their state so that an already running request cannot
issue a new session from a stale credential check or a pairing code from a revoked
session after the password change completes.

### OpenCode requests

For example, the relay accepts:

```json
{
  "method": "POST",
  "path": "/api/session/session123/prompt",
  "body": "{\"text\":\"Continue the task\"}"
}
```

`body` is a raw JSON string or `null`. The successful relay response is
`{status, body}`, where `status` is the OpenCode HTTP status and `body` is the
upstream response text, except for the model catalog projection described below.
The relay's own HTTP status is `200`; authorization,
offline, timeout, and protocol errors use their corresponding HTTP error
statuses and an `{error: "..."}` object. A local `401` or `500` therefore must
be handled from the envelope's `status`.

The allowlist exposes the documented project/session reads, session creation,
prompts, interrupt/abort, model catalogs, V2 session model selection, title-only
session renaming, session deletion and existing question/form interaction.
V1 and V2 route families are supported.
It also exposes exactly one single-message read
(`GET /session/{id}/message/{messageID}` or
`GET /api/session/{id}/message/{messageID}`) so that an already recorded image
can be shown after an explicit click; that route is the only one whose relayed
response keeps embedded base64 payloads.
These are local OpenCode operations carried by the existing browser relay, not
separate portal storage APIs. The server and connector independently check
routes, queries and mutation bodies. See [the protocol](../docs/PROTOCOL.md) for
the exact new route and body constraints.

Before a model catalog leaves the computer, the connector reduces it to model
IDs, provider IDs, names, enabled flags and variant IDs. Provider credentials,
headers, request options and other raw catalog fields are omitted. Catalog error
bodies are replaced with a generic message, retaining the upstream error status.

Credential, configuration, arbitrary shell, filesystem, and arbitrary URL proxy
operations are not exposed by this protocol.
Separate permission-policy endpoints, form creation and undocumented global
elicitations remain outside this allowlist. Session questions/forms require
connector 0.1.6; see [their browser behavior](../docs/OPENCODE_COMPATIBILITY.md#questions-and-forms)
and [exact relay schemas](../docs/PROTOCOL.md#existing-questions-and-forms).

## Native connector protocol 1

The connector registers through:

```http
POST /api/agent/register
Content-Type: application/json
```

```json
{"code":"ONE_TIME_CODE","name":"My workstation","platform":"linux","version":"0.1.4"}
```

The response is `201 {device_id, device_token}`. The pairing code is consumed
atomically with device creation; concurrent requests cannot reuse it. Only
credential hashes are persisted. The device token is returned once and must be
stored securely by the connector.

Open `wss://SERVER/api/agent/connect` with
`Authorization: Bearer DEVICE_TOKEN`. The server validates device credentials
before upgrading the connection. Native clients normally omit `Origin`.
If an origin is supplied, it must match the server origin.

The server sends:

```json
{"type":"welcome","protocol":1}
```

The connector must send its hello within 10 seconds:

```json
{"type":"hello","protocol":1,"version":"0.1.4","platform":"linux"}
```

The authenticated connector is then available for requests:

```json
{"type":"request","id":"REQUEST_ID","method":"GET","path":"/api/project","body":null}
```

It returns:

```json
{"type":"response","id":"REQUEST_ID","status":200,"body":"[]"}
```

When supported by the connector, an upstream OpenCode event is sent as:

```json
{"type":"event","payload":"{\"type\":\"session.updated\",\"properties\":{}}"}
```

The server republishes the parsed document as an SSE `opencode` event.
`{"type":"heartbeat"}` is accepted but optional. Native clients must handle
WebSocket Ping/Pong; the server sends protocol pings every 25 seconds.

### Limits and delivery semantics

- WebSocket messages: at most 8 MiB including the JSON envelope.
- Outbound OpenCode JSON request body: at most 1 MiB.
- Inbound OpenCode response body: at most 4 MiB, also subject to envelope size.
- Event payload: at most 1 MiB.
- Requests sent to a connector: at most one per connected device.
- Additional callers waiting for that connection: at most three, in FIFO order.
- Combined live SSE/WebSocket streams: at most 16 globally and 8 per user.
- Agent handshakes: at most 2 per device, including a replacing connection.
- Waiting relay HTTP requests: at most 8 globally and 4 per user.
- Browser event subscribers: at most 8 per device, with 32 queued events and
  4 MiB serialized payload per subscriber; either bound triggers resync.
- Default total RPC deadline: 30 seconds, including queue and writer waits.

JSON body reads and login/logout form reads share the relay-wait budget, with
admission before reading. This prevents a slow upload from bypassing the wait
limit. API CSRF checks use only the header, so an unauthenticated or invalid-CSRF
API request cannot force form-body parsing. Login/logout retain their form-token
support.

A timeout before dispatch rejects and removes the unsent operation. A timeout
after dispatch or a lost connection can leave delivery **unknown**. An accepted local
prompt may continue running, and a model change, rename or deletion may already
have taken effect. Neither the server nor the connector automatically resends
mutations. Read the actual OpenCode state before deciding whether to submit an
operation again. The current server does not persist or replay pending RPCs
across a restart.

Revocation closes the registered connection and wakes pending and queued requests.
An active response timeout also closes that connection before any queued work
can be sent behind an operation whose delivery is unknown.
Authorization is checked again after a writer wait, at final dispatch admission.
It prevents new authorized work; it cannot undo a command already admitted or
accepted by OpenCode. Closing a browser likewise does not request abortion of
local work. Auditing never adds mutation retries.

SSE subscriptions are live views, not a durable event log. Connecting a
browser, reconnecting an agent, or overflowing a subscriber queue emits
`resync`. The browser must reread the authoritative project/session/message
state. The initial client may refresh state with repeated RPCs while native
OpenCode event forwarding is being implemented.

## Verification

From the repository root, with the development dependencies installed:

```sh
python -m pytest -q tests/test_server.py
npm ci
npm test
```

The JavaScript suite uses the Node.js engine range in `package.json`, currently
`^22.22.2 || ^24.15.0 || >=26.0.0`. It covers the API adapter, Markdown safety and
formatting, and conversation rendering. These npm dependencies are development
dependencies and are not needed by the running server.

The focused checks cover authentication and CSRF, session replay after logout,
owner isolation including administrator accounts, atomic pairing redemption,
pairing expiration, device and account revocation, request allowlisting,
unknown delivery without automatic retries, event overflow recovery, and
explicit proxy/HTTPS configuration.

These tests establish the server invariants exercised by the test suite. An
actual OpenCode installation, both native connector builds, and a real TLS
deployment still need integration verification for a release.
