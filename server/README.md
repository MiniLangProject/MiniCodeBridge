# MiniCodeBridge server

Server version `0.1.0.dev4` provides accounts, device pairing, an authenticated
connector channel, an allowlisted
OpenCode RPC relay, and browser event subscriptions. Its browser interface
formats chat Markdown, groups tool/reasoning activity, shows and selects models,
and renames or deletes conversations. The corresponding native connector is
version `0.1.1` and lives in the same repository.

The server does not execute OpenCode or clone project directories. A connector
uses the existing OpenCode service under the local user's account. OpenCode
remains the source of truth for projects, sessions, messages, and execution.

## Run locally

Python 3.11 or newer is required. From the repository root:

```sh
python -m pip install -e .
export MCB_SECRET_KEY="$(python -c 'import secrets; print(secrets.token_hex(32))')"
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

Browser JavaScript, Marked and DOMPurify are served from the packaged static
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
pending RPCs, rate-limit buckets, and event queues are process-local. Multiple
workers or multiple replicas need shared routing and a broker before they can
be supported correctly. Persistent browser sessions, accounts, and device
credential hashes live in SQLite.

This version allows one in-flight RPC per device because the native connector
processes local HTTP requests synchronously. The browser serializes its own
requests; a simultaneous request from another browser receives HTTP 429. This
keeps WebSocket Ping/Pong responsive and does not limit OpenCode's own background
execution to the lifetime of an HTTP request.

| Environment variable | Purpose |
| --- | --- |
| `MCB_SECRET_KEY` | Required persistent random Flask signing secret, at least 32 characters. |
| `MCB_DATABASE` | SQLite file path; defaults to Flask's instance directory. |
| `MCB_ALLOW_HTTP` | `1` enables loopback-only HTTP development; absent by default. |
| `MCB_TRUST_PROXY` | `1` trusts exactly one proxy's forwarded address, scheme and host. Enable only when direct access to the backend is blocked. |
| `MCB_PORT` | Port for `python -m minicodebridge`; defaults to `5000`. |

There is currently no `MCB_PUBLIC_URL` setting: browser calls use same-origin
relative URLs, while the connector receives the explicit server URL during
pairing. The reverse proxy handles the public hostname and certificate.

The proxy must allow WebSocket upgrades and long-lived SSE responses. Disable
response buffering for `/api/devices/*/events`. `/healthz` is an unauthenticated,
non-sensitive readiness endpoint; it also works over backend HTTP for container
health checks.

With `MCB_TRUST_PROXY=1`, **only the configured proxy may reach Gunicorn**.
Do not expose its internal port to the internet: an untrusted caller could
otherwise supply its own forwarded headers.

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

SQLite is the initial deployment database. PostgreSQL, schema migrations,
multi-process routing, password recovery, MFA, and production operational
hardening are subsequent work; their presence is not implied by this release.

### Upgrade from an earlier development version

Keep the existing SQLite database, signing secret and device configuration when
rebuilding the server container. Version `0.1.0.dev4` requires no database
migration. Existing accounts and paired-device credentials remain valid.

Rebuild and restart each native connector as `0.1.1` for the new model catalog,
model-change, rename and delete operations. Re-pairing is unnecessary. A
`0.1.0` connector continues to reject these operations under its older allowlist;
the browser disables the corresponding controls and shows an update hint.

## Browser conversation interface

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

## Browser API

Sign in through the HTML form at `/login`. Read `csrf_token` from `GET /api/me`
and send it as `X-CSRF-Token` on every browser mutation. Login and logout forms
also accept a hidden `csrf_token` field. A missing or invalid token is rejected.

| Method | Route | Response / action |
| --- | --- | --- |
| `GET` | `/api/me` | `{id, username, is_admin, csrf_token}` |
| `POST` | `/api/me/password` | Change the signed-in user's password; revoke their browser sessions and unused pairing codes |
| `GET` | `/api/devices` | `{devices: [...]}`; only the signed-in user's devices |
| `POST` | `/api/pairing-codes` | `201 {code, expires_at}`; single-use code, 10-minute lifetime |
| `POST` | `/api/devices/:id/revoke` | Revoke the device credential and close its live connection |
| `POST` | `/api/devices/:id/request` | Relay one allowlisted OpenCode operation |
| `GET` | `/api/devices/:id/events` | SSE `status`, `resync`, and `opencode` events |
| `GET` | `/api/admin/users` | Administrator-only account list, without hashes |
| `POST` | `/api/admin/users` | Create `{username, password, is_admin?}` |
| `PATCH` | `/api/admin/users/:id` | Set `{active: boolean}` |

Timestamps are Unix seconds. Administrators manage accounts but do not
automatically gain access to another user's machines, chats, or events.
Deactivating an account closes its connector connections and invalidates
pending pairing codes. Reactivating it permits still-unrevoked device
credentials to connect again. A device revoked separately remains revoked.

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
session renaming and session deletion. V1 and V2 route families are supported.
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
Permission prompts and additional OpenCode operations require explicit later
protocol additions and UI support.

## Native connector protocol 1

The connector registers through:

```http
POST /api/agent/register
Content-Type: application/json
```

```json
{"code":"ONE_TIME_CODE","name":"My workstation","platform":"linux","version":"0.1.1"}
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
{"type":"hello","protocol":1,"version":"0.1.1","platform":"linux"}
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
- Pending requests: at most one per connected device.
- Browser event subscribers: at most 8 per device, with 32 queued events each.
- Default RPC response deadline: 30 seconds.

A timeout or lost connection can leave delivery **unknown**. An accepted local
prompt may continue running, and a model change, rename or deletion may already
have taken effect. Neither the server nor the connector automatically resends
mutations. Read the actual OpenCode state before deciding whether to submit an
operation again. The current server does not persist or replay pending RPCs
across a restart.

Revocation immediately closes the registered connection and wakes pending
requests. It prevents further authorized access; it cannot undo a command
already accepted by OpenCode. Closing a browser likewise does not request
abortion of local work.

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
