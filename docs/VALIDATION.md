# Validation record

First implementation checked on **2026-12-06**. A compiled Windows artifact is
not evidence that it has been executed on Windows. Local fixtures are not a real
user's OpenCode history.

## Passkey sign-in and QR authenticator enrollment – 2026-12-18

**Two sign-in paths.** An account now signs in either with a WebAuthn passkey
(Face ID, Touch ID or Windows Hello) or with the password plus an authenticator
or backup code. A password login is refused for an account that owns a passkey,
including before enrollment; an account without any factor still receives the
existing restricted session that can only open `/account/security` and enroll.
The passkey path does not ask for a user name: registration requires a
discoverable credential (`residentKey=required`) and the browser returns the
account handle, so the server resolves the row from the credential ID.

**Ceremonies.** `server/minicodebridge/passkeys.py` wraps `py_webauthn` 3.1.0.
The relying party ID and expected origin follow `request.host` / `request.host_url`
unless `MCB_WEBAUTHN_RP_ID` and `MCB_WEBAUTHN_ORIGIN` pin them; the values are
validated (domain name only, no path or query, HTTPS unless loopback). Each
challenge is random, stored in the signed session cookie, bound to the ceremony
and account, expires after five minutes and is consumed before verification, so
a failed or replayed attempt cannot be retried with the same state. User
presence and user verification are both required for registration and sign-in;
origin, RP ID, type, challenge, signature (ES256/EdDSA/RS256) and the counter are
checked by the library. The counter update is monotonic in the database, and
`last_used_at` is recorded. Registration excludes already registered credentials.

**Enrollment and removal.** A passkey can be added on `/account/security`; while
an authenticator is active the request must include the password and a live
code, whereas a passkey-only account uses its passkey-authenticated session. The
last remaining factor cannot be removed, so the portal never falls back to a
password. The credential name is trimmed to 80 characters, transports are
restricted to the WebAuthn values, and the credential ID, COSE public key and
sign counter are stored in the existing `webauthn_credentials` table (SQLite and
MySQL) with a SHA-256 `id_hash`. Audit events are `mfa.passkey_added` and
`mfa.passkey_removed`; no challenge, assertion or key material is logged.

**Limits.** Options run at 30 requests per five minutes per address, verification
at 20 per five minutes per address and 10 per five minutes per credential.
`login_csrf`/`g.user.csrf_token` protect every JSON endpoint, and the CSP stays
`script-src 'self'; connect-src 'self'` because `static/passkeys.mjs` is served
locally. Passkeys are bound to the portal's host name; another domain or port
needs a new enrollment, and a proxy that rewrites Host/scheme must pin the two
environment variables.

**QR enrollment.** `totp.qr_data_uri()` renders the `otpauth://` URI locally with
`segno` 1.6.6 as an inline SVG data URI; the page still shows the base32 secret and
the setup link for manual entry. No external QR service is contacted and the
existing `img-src 'self' data:` policy already allows the image. Dependencies are
`webauthn>=3.1,<4` (adding `cbor2`, `pyOpenSSL`, `pyasn1`, `pyasn1-modules`) and
`segno>=1.6,<2`.

Executed on Windows (Python 3.11 virtual environment, Node 24.14.1, Chromium
from Playwright):

- `python -m pytest -q tests/test_passkeys.py tests/test_mfa.py` – **21 passed**.
  The new software authenticator builds a "none" attestation and ES256
  assertions (CBOR + `cryptography`) and covers: registration and usernameless
  sign-in, refusal of password sign-in for a passkey account, required user
  verification at registration and assertion, wrong origin and RP ID, a stale
  challenge, a failed attempt consuming the challenge, replay in another
  session, counter regression, reauthentication for adding a passkey, exclusion
  of existing credentials, refusal to remove the last factor, removal after an
  authenticator exists, both sign-in paths on one account, the QR/SVG output and
  the relying-party validation.
- `python -m pytest -q` – **732 passed, 58 skipped, 1 failed**. The single
  failure is the pre-existing Windows-only backup-directory permission check in
  `tests/test_migration.py` (also fails at the previous commit).
- `node --test tests/test_passkeys.mjs tests/test_i18n.mjs tests/test_theme.mjs
  tests/test_security_browser.mjs` – **21 passed**, including five new jsdom
  cases (option decoding, assertion serialization, cancellation, server errors,
  hidden block without WebAuthn, enrollment payload) and the existing template
  translation check for the new labels.
- Browser fixtures: `layout` – **17/17**, `selection` – **16/16**.

Not executed: a real iPhone/Safari Face ID ceremony, Windows Hello, a Chromium
virtual-authenticator run, a MySQL in-place upgrade of an existing installation,
and a deployment with rewritten Host/scheme. Those remain device or deployment
checks; the actual Face ID prompt can only be confirmed by the account owner on
the device.

## Selectable chat palette and conversation names in the tab – 2026-12-18

**Chat palette.** Your own turns and the assistant's answers were told apart only
by alignment and one fixed dark bubble, so they were hard to recognise at a
glance. The browser now offers five chat palettes - Standard, Blue, Violet,
Amber and High contrast - in the existing preferences row next to language and
appearance. The choice is a per-browser reading preference stored only in
`localStorage` under `mcb.chat-colors`. `theme-init.js` sets
`data-chat-colors` on the document element before the first paint, exposes a
frozen `window.MCBChatColors` (`getPreference`, `getSchemes`, `setPreference`)
and dispatches `mcb:chatcolorchange`; the key is validated against the known
schemes, an unknown saved value falls back to Standard, and another tab's
change is applied through the `storage` event. No prompt, title or message
content is stored, and neither the server nor the connector sees the choice.

**Stronger role distinction.** `themes.css` now defines the palette as CSS
variables (`--chat-user-bg`, `--chat-user-line`, `--chat-user-text`,
`--chat-user-rule`, `--chat-user-avatar-bg`, `--chat-user-avatar-text`,
`--chat-ai-avatar-bg`, `--chat-ai-avatar-text`, `--chat-ai-rule`,
`--chat-ai-label`) for the dark and light appearances plus each scheme, so the
palette is independent of light/dark. `chat.css` uses them for your avatar, the
accent edge and background of its bubble, and the role label. In addition, the
answer's content column carries its own quieter scheme-coloured left rule, and
the hard-coded light-mode chat colours were replaced by the same variables with
a body-text override that keeps your turn readable. This is a styling change
only; message rendering and stored records are untouched.

**Conversation name in the tab.** The browser tab now reads
`<title> · MiniCodeBridge` while a conversation is open, shortened to 80
characters with an ellipsis, and returns to `MiniCodeBridge` on the start page,
when the conversation is cleared and when no conversation is open. The title is
updated when a conversation is selected, when its details load, when it is
renamed, and when the session list reports a changed title.

The server version is now `0.1.0.dev21`; the connector remains **0.1.9** and
needs no change for either feature.

Executed on Windows (Python 3.11 virtual environment, Node 24.14.1):

- `node --test tests/test_theme.mjs` - **8 passed**: the pre-existing
  appearance cases plus an independent palette choice surviving an
  appearance change, stored and announced via `mcb:chatcolorchange`, rejected
  unknown values, a frozen controller, a fallback for unknown saved palettes,
  and cross-tab synchronisation that keeps the palette when only the appearance
  changes (and vice versa when storage is cleared).
- `python -m pytest -q tests/test_i18n.py tests/test_statistics.py` - **23
  passed**, with the new `data-i18n` keys for the palette present in the German
  catalogue. `node --test tests/test_theme.mjs tests/test_i18n.mjs
  tests/test_opencode.mjs` - **33 passed** in one run, including the static
  translation check of the template; `node --test --test-name-pattern
  "image|data URI" tests/test_chat_view.mjs` - **3 passed** unchanged.
- `python -m pytest -q` - **724 passed, 58 skipped, 1 failed**. The only failure
  is the pre-existing Windows-only `tests/test_migration.py` private-backup test
  (`os.open` with `O_DIRECTORY`/`O_NOFOLLOW` on Windows); it fails identically at
  unmodified `HEAD`. MySQL-backed tests remain skipped here because no MySQL
  server is reachable from this workstation.
- Chromium acceptance with Playwright 1.62.1 against the local fixture server:
  `MCB_BROWSER_SCENARIO=layout` - **17 checks passed** in the new
  `tests/browser/layout.mjs` scenario (header fits 1280 and 1100 pixels with all
  three preferences on screen; the compact menu at 1024 and 390 pixels carries
  language, appearance and chat palette; an opened conversation takes the amber
  palette for your own turn, keeps the accent edge and gives the answer column
  its matching quieter rule; the light appearance then uses the light amber
  tint). `MCB_BROWSER_SCENARIO=selection` - **16 checks passed**, extended with
  the tab title naming the open conversation, the palette stored as a browser
  preference, the blue bubble and answer rule applied, the palette surviving a
  reload, and the title returning to `MiniCodeBridge` on the start page. The
  screenshots `chat-standard-1280.png`, `chat-1280.png` and
  `chat-light-1280.png` were written and inspected.

Not executed: a real OpenCode history, a tablet or phone browser, any production
deployment, and the connector on a user's computer. The palette is verified in
Chromium only; other browsers use the same CSS variables and `localStorage`
path but were not exercised here.

## Workspace continuity, recent chats and original images – 2026-12-18

**Remembered workspace selection.** Opening the menu or switching views already
kept the selected computer, service, project and conversation; a page reload
did not. The browser now stores only the original identifiers
(`deviceID`, `service`, `projectID`, `sessionID`, archived flag) in
`localStorage` under a per-account key (`mcb.workspace.selection.<username>`).
No title, prompt or message content is stored. Restoring a reload uses the
ordinary `selectDevice`/`selectProject`/`selectSession` paths and ignores any
identifier the refreshed computer or project inventory no longer reports, so a
revoked computer or deleted conversation cannot be revived.

**Recently visited conversations.** A per-account table
`recent_conversations` stores original identifiers plus the conversation title
(no prompts or message content), recorded best-effort when a conversation is
opened and removed when its computer is revoked. `users.recent_limit` is a
per-account start-page count between 1 and 20 (default 5), editable in the
account dialog through `POST /api/me/preferences`; `GET /api/me/recent` reads the
list and `POST /api/me/recent` records one visited conversation for an owned
device. Retention keeps the newest 50 rows per account and
never evicts the conversation just visited. The start page lists the newest
entries first only when computers exist and no conversation is selected; the
"connect a computer" hint appears only while no computer is paired. SQLite and
MySQL schemas and the SQLite importer create or upgrade the new column and
table.

**Showing an original image.** Relayed message pages still lose embedded base64
payloads, so the browser can neither display nor export them. Server and
connector now independently allow exactly one additional read,
`GET /session/{sessionID}/message/{messageID}` (with the original `directory`
for OpenCode 1) and `GET /api/session/{sessionID}/message/{messageID}` for
OpenCode 2, with `msg_[A-Za-z0-9_-]{1,124}`. Connector **0.1.9** skips its
payload removal only for that exact route and query scope. A record that carries
the stripped marker shows an **Image attachment** hint and a **Show images**
button in its expanded details; only that click reads the single original
message. The browser renders `data:` images from that message, keeps the
recorded file name for saving, and forgets them when another conversation opens.
The existing CSP remains `img-src 'self' data:`; remote URLs, HTML and other
attachment types are not rendered. Connectors older than 0.1.9 answer 403, and
the view then asks to update that computer's connector.

Executed on Windows (Python 3.11 virtual environment, Node 24.14.1, MiniLang
1.3.30 Python compiler):

- `python -m pytest -q tests/test_recent.py tests/test_mfa.py tests/test_server.py tests/test_i18n.py` – **118 passed**, including the new recent-list
  tests (default and per-account limit, ordering, retention, device revocation,
  CSRF, identifier-only storage) and the new single-message route acceptance and
  rejection cases (collections, subpaths, encoded segments, extra queries,
  mutations).
- `python -m pytest -q` – **724 passed, 58 skipped, 1 failed**. The only failure is
  the pre-existing Windows-only `tests/test_migration.py` private-backup test,
  which calls `os.open` with `O_DIRECTORY`/`O_NOFOLLOW` on a Windows path
  (`PermissionError`); it fails identically at unmodified `HEAD`. MySQL-backed
  tests remain skipped here because no MySQL server is reachable from this
  workstation.
- `node --test tests/test_opencode.mjs` – **19 passed**, including the new
  `message` operation for both API versions and every rejected identifier.
- `node --test --test-name-pattern "image|data URI" tests/test_chat_view.mjs` –
  **3 passed**: the three new image tests (explicit fetch instead of an automatic
  download, rendering of the original data URI with its recorded name, a failed
  fetch staying retryable and explained, and ordinary prose that merely mentions
  a data URI offering nothing). The rest of that file is locale-dependent on this
  German-locale workstation and fails identically at `HEAD`; that is a
  pre-existing test-environment condition, not a result of this change.
- `client/tests/policy.ml` compiled and passed natively with MiniLang 1.3.30
  (accepted v1/v2 detail routes, rejected mutations, subpaths, encoded and
  oversized identities, and `messageDetail` returning true only for the accepted
  route and query scope).
- `python client/build.py --target all --test --output-dir <temporary>` –
  **all native checks passed** (protocol, desktop protocol, monitoring, Codex
  policy, media, policy, desktop text); Windows and Linux artifacts were
  cross-compiled. The running tray instance holds
  `client/build/minicodebridge.exe` open, so that one file is still the previous
  build; the connector binaries and `build-info.json` in `client/build` were
  refreshed, and the new tray binary was placed beside the locked one as
  `client/build/minicodebridge.exe.0.1.9-new` for replacement after the tray is
  closed.
- Chromium acceptance with Playwright 1.62.1, focused scenarios:
  `tests/browser/selection.mjs` – **10 checks passed** (menu, view switch,
  reload restore, start page, per-account count, reopen);
  `tests/browser/media.mjs` – **16 checks passed** (no automatic download, the
  badge, the activity summary naming the image, one exact read per click for
  both API versions, the decoded original image, the recorded name, and open
  details retained).
  The `workspace.mjs` and `questions.mjs` scenarios were not green here and fail
  at the same assertions at unmodified `HEAD` (a quoted-multiline assertion and
  a disabled refresh control in the fixture), so they are not claimed.

Not executed: a real conversation containing an image from an actual OpenCode
store (none was available locally; the fixture serves the stripped marker and
the original payload separately), upgrading the connector on the user's own
computer, executing the Linux artifact, and any production deployment. The
server version remains `0.1.0.dev20`; the connector is now **0.1.9**.

## Password-only sign-in removed; authenticator enrollment required – 2026-12-17

The portal accepted a password as the only factor. Sign-in is now two-step for
every account. After a correct password without a confirmed second factor, the
account is held on `/account/security`; devices, conversations, exports and the
relay answer 403 (API) or redirect (HTML) until enrollment completes. Only the
security page, `/api/me`, the password-change endpoint and sign-out stay open.

Accounts enroll an RFC 6238 authenticator (HMAC-SHA1, six digits, thirty-second
steps, one step of tolerated drift in each direction) and confirm it with a
generated code. Confirmation returns ten one-time backup codes, shown once in
the POST response and stored only as SHA-256 hashes; each code is consumed in
the same transaction that accepts it. A correct password now leads to a
120-second signed challenge instead of a session. Wrong codes are throttled at
five attempts per five minutes per account and ten per address. Enrollment
secrets are sealed with AES-256-GCM under a key derived from `MCB_SECRET_KEY`.
`users.mfa_enrolled_at` plus three tables (`user_totp`, `totp_backup_codes`,
`webauthn_credentials`) are created or upgraded automatically in SQLite and
MySQL; the SQLite importer treats the new column as optional.

Removing or replacing the authenticator reauthenticates with the password and a
live code. Removal is refused while no other factor exists, so the portal cannot
fall back to passwords. The local `reset-mfa` CLI command clears every factor
and the account's browser sessions as the recovery path. WebAuthn passkeys were
not part of this change; the credential table and the security page were
prepared then and passkey support followed on 2026-12-18 (see above).

Executed on Windows (Python 3.11 virtual environment, Node 24.14.1):
`python -m pytest -q tests/test_mfa.py` – **13 passed** (RFC 6238 reference
vectors, drift and replay window, sealed secrets, backup-code normalization,
password-only gate, two-step login, one-time backup codes, CSRF, rate limit,
authenticator replacement and `reset-mfa`). The full non-MySQL suite reported
**708 passed, 17 skipped, 1 failed**; the failure is the pre-existing
Windows-only `test_migration.py` backup-directory permission check, unrelated to
this change. Node `tests/test_i18n.mjs` – **6 passed**, with `login-mfa.html`
and `security.html` added to the static translation check; workspace layout and
Markdown security tests – **17 passed**.
Real WebAuthn ceremonies, a real authenticator application and an in-place
MySQL upgrade were not executed; those remain fixture-only or pending.

## Statistics daily transfers are split by function – 2026-12-17

The administrator statistics chart drew one download and one upload bar per
day without attributing the traffic. The daily transfers chart now stacks
each bar by function — web portal (HTTP/SSE), chat relay, monitoring and
connection messages over the connector WebSocket, plus an unclassified
remainder — with a five-item legend, per-segment tooltips, an updated
accessible chart description and a direction hint, in English and German.
The channel, daily and summary tables are unchanged.

Six content-free WebSocket byte counters (`relay_sent_bytes`,
`relay_received_bytes`, `monitor_sent_bytes`, `monitor_received_bytes`,
`link_sent_bytes`, `link_received_bytes`) are recorded by `MeteredSocket`
from the wire message type: `request`/`response`/`event`/`codex` to relay,
`monitor`/`telemetry` to monitoring, `hello`/`welcome`/`heartbeat`/`ping` to
connection. Unknown or unparseable payloads still count in the WebSocket
totals and appear as the chart's unclassified remainder, so traffic recorded
before this version remains visible. The `statistics_daily` key-value schema
needs no migration, and the snapshot totals/period/measurement notes expose
the new counters like the existing ones.

Executed on Windows (Python 3.11 virtual environment, Node 24.14.1):
`python -m pytest -q tests/test_statistics.py` — **19 passed**, including the
extended WebSocket handshake test (welcome/hello attributed to connection)
and the new wire-function split test covering every mapped type plus unknown
types and unparseable payloads. `node --test tests/test_monitoring_view.mjs
tests/test_statistics_view.mjs tests/test_i18n.mjs` — **28 passed**,
including the new stacked-segment test and the pre-split unclassified
remainder case; the German catalog test verifies the new template labels.
The full suites were compared against a clean HEAD worktree: pytest passed
**695** with one pre-existing Windows-only failure in
`test_private_backup_contains_committed_wal_rows_and_preserves_source`
(temporary-directory permission check; file untouched by this change), and
the full Node suite fails on exactly the same ten pre-existing files as
HEAD (CRLF checkout versus LF-expecting `new Function` source rewriting in
workspace tests) — no new failures. `tests/browser/workspace.mjs` chart
assertions were updated to the stacked segments and syntax-checked with
`node --check`; the Chromium acceptance scenario was **not executed** here,
consistent with its documented status.

## Image-heavy conversation no longer drops the connector — 2026-12-17

A real Windows conversation could not be opened through the bridge. Its newest
50 messages contained nine base64 images from `read` tool calls on generated PNG
files and weighed **7,937,276 bytes**. The connector serialized that page into
one response above the server's **4 MiB** body limit, so the server rejected the
frame and closed the WebSocket; the browser retried the same page every three
seconds and the chat never rendered. The model turn itself had succeeded.

Native connector **0.1.8** (wire protocol 1) now removes embedded base64
payloads from relayed JSON strings: a string that ends with at least 1024
base64 characters after `data:<type>;base64,` keeps everything except those
characters, so `uri` becomes `data:image/png;base64,`. Names, MIME fields, all
other body content and data URIs shorter than the threshold are unchanged, and
OpenCode's stored records are not modified. The same page measures
**278,876 bytes** after stripping; the largest single record is 49,100 bytes.
The repository's existing data is unchanged, and model-catalog projection and
allowlists are untouched.

The new `client/tests/media.ml` covers payload removal, repeated payloads,
parameters before `;base64,`, the full base64 alphabet, unterminated strings,
Unicode text after a payload, the 1024-character threshold, prose that merely
mentions a data URI, and non-string bodies. `client/build.py --test` now also
builds it. **All native Windows x64 checks passed** (protocol, 55 desktop
protocol checks, monitoring metrics, Codex policy, media, 8 desktop-text
checks) with the MiniLang 1.3.30 Python compiler. The self-hosted 1.3.28
compiler rejects the unmodified `tests/codex_policy.ml` with "Missing required
argument 'method' for callback", and 1.3.32 rejects
`import bridge.transport as memory` because its new `std._native_memory`
package collides with that alias; 1.3.30 was therefore used to rebuild both
`minicodebridge.exe` and `minicodebridge-agent.exe`.

No production deployment, real-browser acceptance or Linux artifact build was
executed for this change. The connector remains **0.1.8** and the server version
is unchanged.

## Resource history shows consumption — 2026-12-09

Server **0.1.0.dev19** changes Statistics RAM and disk charts from available to
used bytes. The browser derives usage from each historical sample's total minus
available capacity, preserving the original telemetry and database records.
Chart headings, accessible SVG names, tooltips and recent exact measurements
agree in English and German. Axes use the largest reported capacity for the
selected resource and period. CPU and computer-card summaries are unchanged.

**27 focused JavaScript/DOM tests passed**, with no failures or skips:

```sh
node --test tests/test_monitoring_view.mjs tests/test_statistics_view.mjs tests/test_i18n.mjs
```

The focused usage regression verifies asymmetric values, genuine zero/full
usage, either missing RAM capacity field, changing historical totals, selected
drive capacity, absent-drive gaps, matching table/tooltips and unchanged source
data. Existing tests also cover stale responses, revoked devices, localization
and administrator statistics. Independent source review found no issues.
These are Node/JSDOM checks; no production deployment or real-browser acceptance
was executed for this change. The native connector remains **0.1.8**.

## Server update launcher from any working directory — 2026-12-08

The earlier pasted update block assumed it was already inside the existing Git
checkout. A reported invocation from `/root` failed before fetching code,
stopping containers or touching the database. The new standard-library Python
bootstrap discovers the existing checkout from the regular server container's
Compose metadata before invoking Git. It recognizes the original installer's
`installers/server` working directory and validates the saved Compose files,
environment path and retained data volume.

Git runs as the checkout owner and only fast-forwards `main` to a selected
commit in the fetched main history. Dirty checkouts, divergent commits,
unexpected origins and conflicting deployment metadata are preserved and
rejected. The lifecycle runs from a private temporary copy in the discovered
checkout; it retains the verified MySQL migration, explicit cutover and
no-automatic-rollback behavior, and checks the updated source's server version.

**132 focused tests passed**: 35 new discovery/Git/launcher fixtures, 10 new
actual-Bash lifecycle fixtures using the real dotenv helpers, and 87 existing
deployment/proxy/MySQL-environment regressions. Cases include `/root` as the
calling directory, stopped containers, paths with spaces, repository ownership,
private backups, stdin handling, preserved credentials, failed imports,
unhealthy MySQL and failed health checks after cutover. Shell syntax and Python
compilation passed. These tests use controlled Docker/Git responses; no actual
Docker deployment or production migration was executed here. The application
and connector versions remain **0.1.0.dev18** and **0.1.8**.

## MySQL storage and verified SQLite migration — 2026-12-08

Server **0.1.0.dev18** adds explicit MySQL **8.4 / InnoDB** storage and makes it
the standard for new Compose deployments. All 14 portal data tables use the
selected backend: accounts, sessions, login limits, pairing/device identities,
audit records, monitoring and statistics. SQLite remains available for legacy
installations and development until an explicit offline cutover. No connector
wire format, credential, local project or chat storage changes are required;
native connector **0.1.8** remains unchanged.

MySQL write transactions and standalone updates share an InnoDB writer lock.
Authorization after a lock wait uses READ COMMITTED; consistent multi-query
reads use a read-only REPEATABLE READ snapshot. Lost connections or uncertain
commits are never automatically replayed. Variable opaque IDs use NO PAD
comparisons, and login validates the ASCII username grammar before lookup.
The readiness endpoint returns HTTP 503 without database details when its
database probe fails.

The standalone migration module opens the stopped SQLite source read-only,
makes a new private durable backup including committed WAL data, and verifies
each table using row counts and content digests. Source IDs, hashes, session
cookies, pairing, revocation and pruned autoincrement high-water marks survive
the import. Copied rows and the completion marker commit together. Unsupported
source data/schema, source changes, populated targets, unrelated target tables,
triggers and non-InnoDB tables stop the import. Existing backups are not
overwritten. The application rejects a MySQL startup that would bypass an
unimported retained SQLite source. Keeping every source writer stopped is an
operational prerequisite, even with the additional source-change checks.

Executed checks:

- **791 tests passed** in the complete default server/deployment suite, with
  **44 skipped**: the 40 opt-in MySQL tests described below and four native
  integration cases without a supplied connector executable. This includes
  SQLite compatibility, existing authorization regressions, private deployment
  environment preparation, proxy installation/upgrade, 22 SQLite/CLI import
  checks and simulated lost-COMMIT outcomes.
- **40 additional tests passed against actual MySQL 8.4.13**, using the
  official portable MySQL distribution: seven adapter/transaction tests,
  seven store/capacity tests, seven application tests using real HTTPX TCP
  requests to a threaded HTTP server, and 19 SQLite-to-MySQL migration tests.
  Each uses a disposable randomly named `mcb_test_` database. These are the
  same 40 skipped in the default run, so **831 distinct tests passed** across
  the two runs; four native cases remain unexecuted for this server-only change.
- MySQL concurrency checks include logout waiting for an authorizing writer,
  fresh authorization after a lock wait, consistent read snapshots, 40
  concurrent login admissions with exactly 20 accepted, and two simultaneous
  pairing redemptions with exactly one success. HTTP checks cover cookie replay
  after logout, owner/admin isolation, revocation/deactivation and invalid
  username/ID aliases.
- The importer was exercised across all 14 tables with independently compared
  row multisets and digests, Unicode and payloads above 64 KiB, committed WAL
  records, retained password/session/device hashes, explicit ID zero, deleted
  high sequence values, legacy service defaults, mid-import failures, marker
  atomicity, source changes and corrupted verification results. Nonempty or
  unsafe targets remain unimported.
- Real MySQL monitoring tests fill the actual **100,000-row** and **128-MiB**
  history limits and successfully capture subsequent samples while pruning
  the oldest necessary records. The test exposed a full-table window-pruning
  timeout; index-backed bounded deletion and a covering index corrected it.
  The original 100-ms monitoring timeout remains unchanged.
- All **60 application files** in the built wheel match source. All **42
  static HTTP resources** match the packaged bytes. Import from the extracted
  wheel, readiness/version, English/German login rendering, the importer module,
  the wheel CRC and the SHA-256 sidecar passed.
- Independent read-only reviews of storage, application integration, migration
  and deployment instructions found no remaining blocking issues. Compose
  structure was parsed and installer commands tested with fixtures; **Docker
  was unavailable**, so no real Compose startup or production cutover is claimed.

The deployment uses a private MySQL network, no published database port, a
separate application user and a root credential supplied only to MySQL. Keep
one application worker; live relay routing remains process-local. Existing
production data must still be backed up, imported while stopped and verified
by the operator using the [migration procedure](../installers/server/README.md#migrate-an-existing-sqlite-installation-to-mysql).
JavaScript and the native connector were not changed or rebuilt for this task.

To repeat the MySQL gate, supply `MCB_TEST_MYSQL_HOST`, `MCB_TEST_MYSQL_PORT`,
`MCB_TEST_MYSQL_USER` and `MCB_TEST_MYSQL_PASSWORD` for an isolated MySQL 8.4
instance with create/drop/table privileges on disposable `mcb_test_` databases:

```sh
python -m pytest -q tests/test_mysql_storage.py tests/test_mysql_stores.py \
  tests/test_mysql_application.py tests/test_mysql_migration.py
```

## Concurrent browser relay requests and error recovery — 2026-12-08

Server **0.1.0.dev17** fixes normal overlap being rejected immediately with
`Device has too many pending requests.` The previous behavior was reproduced
against the unmodified relay: while one status read waited for its response,
a second question read received HTTP 429. No leaked pending entry was needed.
Independent browser tabs, or a new page while an old server request is still
running, can produce this overlap. This reproduces the code path, not the exact
caller combination on the user's production server.

The server now keeps one on-wire request and at most three unsent FIFO waiters
per live connector. Queueing, writer admission and the response share one
monotonic deadline. Authorization is checked at dispatch. Admission expiry
rejects unsent work; an active timeout closes the connection atomically before
queued work can proceed. A replacement socket inherits no requests, and
possibly accepted mutations are never replayed. Monitoring gives waiting
interactive work priority. Global/per-user request budgets remain unchanged.

The browser removes a temporary workspace read error only when the same
resource, page and computer/service/project/session context recovers. It keeps
newer action feedback and mutation warnings. An older success notice does not
hide a subsequent genuine read failure. Refresh does not assert that a mutation
with unknown delivery completed, and does not resend it.

Executed checks:

- **719 server tests passed; four native integration tests skipped** because
  no native executable was supplied in this environment. The full server suite
  includes the **12 new queue regression cases** and the targeted 172-test run;
  these counts are not added together. Coverage includes FIFO/overflow,
  OpenCode/Codex sharing, total deadlines, revocation after waiting, connection
  replacement, late replies, send failure, wakeup before a blocking close,
  unsent-mutation audit outcomes and two authenticated Flask browser sessions
  with foreign-owner denial. The monitoring priority regression also passed.
- **288 JavaScript/DOM tests passed**, including **18 new recovery cases** for
  resource/context/pagination boundaries, late reads, notice priority,
  `mutation unknown → failed poll → successful poll`, retained drafts, old
  success messages followed by real failures, Codex and authorization errors.
- All **57 application files** in the built wheel match source. All **42 static
  HTTP resources** match the packaged bytes. The application imported from the
  extracted wheel passed health/version and English/German login rendering;
  the wheel CRC and SHA-256 checksum passed.
- Independent read-only review of the final relay and browser changes found
  no remaining functional or security issues.

Native connector **0.1.8**, wire envelopes, pairing and configuration storage are
unchanged. No connector rebuild, actual Windows execution, live-account test or
production deployment is claimed for this server/browser fix. DOM fixtures
are not a visual browser acceptance test.

## Settings layout and web copy cleanup — 2026-12-08

Server **0.1.0.dev16** replaces the two-column promotional login screen with
one compact sign-in card. Promotional headings, sidebar/footer claims, feature
badges and repeated introductions are removed throughout the web interface,
including dynamically rendered empty states. Functional errors, authentication
fields, action consequences and concise measurement limits remain available.
Statistics counting notes are collapsed by default; automations no longer
display several simultaneous empty panels.

Connector **0.1.8** separates native settings into **Verbindung**, **OpenCode**
and **Codex** tabs, with a shared status/header and fixed Save/Close actions.
Optional environment/socket fields are under **Erweitert**; pairing-code fields
appear for initial or explicitly requested replacement pairing. The client
area is 704×548 logical pixels, compared with 654×672 previously. Codex paths
use 632-pixel fields. Tab changes retain input, and field errors reveal/focus
the corresponding page without enabling a service or requesting re-pairing.
Normal connection state is shown once; save/error feedback remains separate.

Executed web checks:

- **270 existing JavaScript/DOM tests passed**, covering production workspace,
  management, question/approval, localization, theme and responsive-controller
  behavior. The existing browser fixture's login-heading assertion was updated;
  that file was not executed in a real browser for this change.
- **Six focused server tests passed** for English/German rendering, login,
  session/logout CSRF and password-action authorization. This includes the
  four localization tests also run during the frontend check; they are not
  counted twice.
- The extracted server wheel matches all **57 source application files**.
  All **42 static HTTP resources** match packaged bytes. Packaged English and
  German login rendering, actual temporary-account sign-in, health/version,
  CSRF rejection and authorized logout/session invalidation passed.

Executed native and package checks:

- MiniLang **1.3.20**, compiler commit
  `bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`, built the Linux connector and
  cross-compiled both Windows CLI and GUI/tray executables. Fresh protocol,
  **55 desktop protocol**, monitoring/host-metric and Codex policy checks passed.
- **10 existing desktop regression tests passed** with the actual Linux
  executable: nine worker/configuration/snapshot/credential-preservation tests
  in `client/tests/test_desktop.py` and the UTF-16/empty-field regression in
  `client/tests/test_desktop_text.py`. The selection was
  `python3 -m unittest discover -s client/tests -p 'test_desktop*.py' -v`, with
  `MCB_NATIVE_CLIENT`, `MINILANG_COMPILER` and `MINILANG_STDLIB` configured.
  The final Linux executable matches the one used for these tests.
- Linux and Windows archives passed their allowlisted payload manifests
  (**10 and 9 files**, respectively), SHA-256 sidecars and byte comparisons with
  final build/source inputs. Package builders checked ELF64/x64 and
  PE32+/AMD64 GUI/console roles; the ZIP and wheel passed CRC checks.

No protocol, database, credential-storage or backend operation contract was
changed. Windows GUI behavior has source review and cross-compilation coverage,
not execution on Windows. The existing environment has no usable Chromium,
Wine or Windows desktop, so no visual screenshots or target-system acceptance
are claimed. Previous successful connector/runtime fixture checks remain
recorded below and are not represented as newly repeated for a presentation edit.

## Codex as a second computer service — 2026-12-08

Server **0.1.0.dev15** and connector **0.1.7** add a Codex adapter beside
OpenCode on the same paired computer. The runtime contract was checked against
the experimental schema generated by installed `codex-cli 0.172.0-alpha.2`
and OpenAI source at commit `04710249572b1a54fd7a1cf568d53cc34e9c13a3`.
No real user account, Codex daemon or model prompt was used in these checks.

Executed checks:

- **707 server/security tests passed**, covering the existing application and
  97 new Codex policy/relay cases. They include owner/CSRF/revocation isolation,
  strict fields and sizes, additive service migration, service dispatch without
  fallback, exact decimal responses, cross-service identity separation and
  one dispatch after unknown delivery.
- **270 JavaScript/DOM tests passed**, including 24 Codex adapter, callback and
  workspace regressions. Production modules exercise service/draft/model
  isolation, late responses, project/history pagination, original remote IDs,
  cold/archived history without implicit continuation, explicit local creation,
  exact file-change review, nonblocking questions, unsupported callbacks and
  no automatic replay after an uncertain answer.
- The native-client Python fixture suite completed **96 tests: 92 passed and
  four skipped**. The host prohibits one `strace` durability observation and
  has no PowerShell for three helper/parser checks. All **15 new Codex
  integration cases** execute the actual Linux connector against a controlled
  raw-proxy/WebSocket fixture. They cover masked HTTP Upgrade, fragmentation,
  idle Ping/Pong without discarding pending tokens, original numeric/string
  request IDs, changed/stale/cross-thread callback denial, missing executable,
  independent RPC policy, reserved-local creation, cold-thread/context-change
  guards and uncertain delivery without replay.
- **Four existing native/server integration cases passed** using the same
  Linux executable: verified TLS pairing/hostname rejection, original OpenCode
  history and prompting, desktop configuration and revoked-device repair.
  An initial version assertion still expected 0.1.6; after updating it to 0.1.7
  and checking the OpenCode service capability, that case passed on rerun.
- MiniLang **1.3.20**, compiler commit
  `bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`, built Linux CLI and Windows
  CLI/tray targets. Fresh native protocol, **55 desktop protocol checks**,
  monitoring/actual-host metrics and Codex policy checks passed. The final
  Linux binary matches the one used by the fixture suite. The final Windows
  GUI rebuild only reduced the new settings window to a 672-pixel client height.
- Linux and Windows packages passed their allowlisted payload manifests
  (**10 and 9 files**, respectively), SHA-256 sidecars and byte comparisons with
  final build/source inputs. Package builders validate Linux ELF64/x64 and
  Windows PE32+/AMD64 GUI/console roles. No installed configuration is packaged.
- All **57 application files** in the server wheel match frozen source. All
  **42 static HTTP resources** match packaged bytes. A temporary application
  imported solely from the extracted wheel passed health/version, English and
  German service-selector rendering, original Unicode Codex callback relay,
  persisted service capabilities, owner/CSRF denial, forbidden RPC rejection
  and content-free audit checks.

The Codex fixture uses an owned test-only raw pipe proxy and synthetic
loopback daemon. This host forbids AF_UNIX creation, so it does not exercise
Codex's real Unix/Windows daemon-control socket. Production control-socket
access belongs to the configured native Codex executable, not a Python runtime.

Windows targets were **cross-compiled, not executed on Windows**. Windows pipe
transport, GUI, DPAPI, Schannel and installer execution still need target
acceptance. No live portal or user computer was deployed by these checks.
Chromium visual acceptance was unavailable: Playwright's browser is missing,
the system Chromium launcher points to a missing executable, and the normal
official browser download returned HTTP 403. DOM tests are not screenshots or
visual browser acceptance.

The adapter checks the currently observed loaded execution context. It cannot
claim an atomic environment-generation guarantee absent from the upstream
API. Cold threads remain readable and require opening in the intended Codex
environment before continuation. Ordinary ChatGPT cloud history and a separate
remote daemon are not implicitly imported. See [Codex compatibility](CODEX_COMPATIBILITY.md).

## Questions and forms in conversations — 2026-12-08

Server **0.1.0.dev14** and connector **0.1.6** add original OpenCode 1 question
and OpenCode 2 form interaction. The V2 source contract uses typed session
forms, not the legacy question route. No actual user question was answered by
these checks; fixtures use temporary accounts, databases and invented content.

Executed relay and native checks:

- **246 JavaScript/DOM tests passed**, including eleven new regressions for
  original choices/IDs, V1 custom and multiple answers, V2 typed/conditional
  fields, explicit external acknowledgement, other-client resolution, stale
  navigation and one-write timeout reconciliation. Ctrl/Meta+Enter and direct
  composer submission cannot consume the ordinary draft while a question is
  pending; after resolution that same draft targets the original session.
- **144 question/form security tests passed**: original routes/answer bytes,
  strict fields/types/counts/text/Unicode, exact decimal bounds, owner/CSRF and
  revoked-device denial, content-free audit, upstream errors and one dispatch
  after uncertain delivery. A test-only initial audit expectation was corrected
  to the existing `upstream_error` outcome after checking the relay call site.
- **258 existing server, relay-security, automation and statistics tests passed**.
  The question suite plus four server localization checks also passed together
  (**148 tests**) after the final opaque-field-key compatibility correction.
- **12 native question/monitoring tests and 27 subtests passed** on the freshly
  built Linux 0.1.6 binary. New question tests exercise the actual native
  HTTP/WebSocket relay, byte-identical UTF-8/decimal answers, HTTP 204 and 404,
  and rejection before local HTTP when portal validation is bypassed.
- **Four existing native TLS/session/catalog, desktop-configuration and
  revoked-pairing integration tests passed** against the same executable.
- Native protocol checks, **55 desktop protocol checks**, and the monitoring
  protocol/actual-host-metric checks were freshly compiled and executed with
  MiniLang 1.3.20. Default integer-only wire parsing remains unchanged.
- Windows x64 console/tray programs were cross-compiled. Windows GUI, DPAPI,
  Schannel and installer execution was not performed in this environment.
- The final Windows ZIP passed CRC, all nine payload-manifest hashes, the
  external SHA-256 sidecar, source/build byte comparisons and AMD64 PE32+
  GUI/console subsystem checks. No target execution is implied.
- All **54 server-wheel application files** match frozen source (ten Python,
  four templates and forty static resources). All forty static HTTP responses
  matched packaged bytes. Isolated extracted-wheel health/version, login,
  English/German question-panel rendering and an original owner form reply
  with Unicode/fractional values and empty 204 acknowledgement passed, along
  with owner/CSRF isolation, content-free auditing and administrator-only data.

A focused production-Flask/Playwright question scenario was implemented and
syntax-checked, but **no Chromium assertions or screenshots were executed**.
The installed launcher points to a missing browser binary; the normal official
Playwright browser download returned HTTP 403. The fixture and DOM checks do
not establish visual browser acceptance or execution on the user's actual
OpenCode installation. No live deployment was changed by these checks.
An independent HTTP-only smoke of the same controlled browser fixture passed
19 assertions for V1/V2 list/detail/reply/cancel, other-owner denial, settled
state and the two real relay-timeout modes. Its subprocess stub replaced only
the unavailable Chromium launch; it made no DOM, layout or visual assertions.

## Agent discovery and partial computer overview — 2026-12-08

Server **0.1.0.dev13** and connector **0.1.5** correct two reproduced discovery
failures and the loss of valid partial observations in the computer cards.
Current OpenCode 2 server information has no required `id`; OpenCode 1 may
serve HTML with status 200 for an absent `/api/info` route. Both cases produced
`opencode_unsupported` and unavailable agent data with the original 0.1.4
Linux binary, despite valid host memory readings. A baseline run of three
regressions had two expected failures; the authentication/server-error guard
already passed.

The corrected collector recognizes the current ServerInfo shape and positively
checks legacy health when needed. It retains existing HTTP/time limits and does
not fall back after 401/403/500 or transport errors. V1 observations remain a
partial lower bound: their exact global total stays null, including after an
active-to-empty directory snapshot. Server cards and history retain the
observed count, bounded project/state aggregates and fixed diagnostics without
adding session IDs/titles to the summaries or changing telemetry schema 1.

Executed checks for this correction:

- **235 JavaScript/DOM tests passed**, including partial and empty observed
  scopes, German labels, fixed diagnostics, history lower bounds and legacy
  samples, and preservation of disclosure state, keyboard focus and list
  scroll position across reordered device refreshes without extra requests.
  Both changed production JavaScript modules also passed syntax checks.
- **67 backend monitoring tests passed**, including partial counts reaching
  owner cards/history, scoped project states, unavailable versus zero, summary
  privacy, existing access controls and storage bounds.
- **22 native integration/worker tests and 29 subtests passed** on the freshly
  built Linux 0.1.5 connector. They include all ten monitoring cases, both new
  successful discovery paths, no-fallback error guards, desktop worker behavior,
  TLS/relay monitoring, configuration and revoked-device re-pairing.
- Native protocol tests, **55 desktop protocol checks**, and the monitoring
  protocol/actual-host-metric checks were freshly compiled and executed.
- Windows x64 console and tray executables were cross-compiled with
  MiniLang 1.3.20; the package version and HTTP/WebSocket client identifiers
  are 0.1.5. Windows GUI, DPAPI, Schannel and installer execution was not
  performed in this environment.
- The Windows ZIP passed all CRC and nine payload-manifest hash checks.
  Both binaries match the build manifest and use AMD64 PE32+ with the expected
  GUI (2) and console (3) subsystems. Source setup scripts and documentation
  match the package; the SHA-256 sidecar matches the ZIP.
- All **51 wheel package files** match frozen source: ten Python files, four
  templates and 37 static resources. Every static response from the extracted
  wheel matched its packaged bytes. Isolated health/version, login, English
  and German rendering, partial owner overview/history (unknown exact total,
  observed count and partial project states), owner isolation and non-admin
  statistics denial passed against the packaged server.

These are controlled local fixtures and Linux execution, not a claim that the
user's live OpenCode installation or Windows desktop was accessed. Full visual
browser acceptance remains unexecuted in this environment.

## Compact computer views and directory cleanup — 2026-12-07

Server/package **0.1.0.dev12** presents current resource summaries inside the
computer cards and keeps computer history in **Statistics**, removing the
separate current-details panel and selector. Revoked computers are omitted
from the ordinary owner directory, cards, counts and management selectors.
Offline computers with valid pairing remain available. Database identities,
revocation enforcement, audit records and retained monitoring history remain
intact; no database purge or migration is required.

| Area | Executed result |
| --- | --- |
| Focused backend and native integration suite | **244 passed** in 40.59 seconds: server, monitoring, bridge security, statistics and actual Linux connector TLS integration |
| Complete JavaScript/DOM suite | **231 passed**, including compact card/history behavior and revoked-device removal |
| Native re-pairing regressions | **2 passed** against the `0.1.0.dev12` server: replacement of a revoked identity and fresh pairing after renaming its configuration, using the original display name |
| Production wheel | All **51** package files matched worktree bytes: **10** Python files, **4** templates and **37** static resources. Every static resource was served byte-identically from the extracted wheel |
| Isolated package smoke | Imported only the extracted package; `/healthz` reported `0.1.0.dev12`; login, authenticated English/German application rendering, an empty owner directory and denial of administrator statistics to an ordinary user passed |
| Source consistency | `git diff --check` passed |

Backend regressions cover already-revoked entries after a server restart,
same-name re-pairing with a new ID/token, rejected old credentials, owner
isolation, unchanged audit/history records, and cancellation of pending RPCs
when a live computer is revoked. Native re-pairing preserves existing local
session/message data and exercises an empty optional password with environment
authentication. Those native checks run on Linux, not Windows.

The production controller and monitoring views execute under JSDOM with
controlled transport. Cases cover removal from every management selector,
preserved workspace drafts, stale list/detail responses that cannot restore a
removed computer, independently selected history, unknown/stale measurements
and localization. Computer cards do not issue separate detail requests.

**Execution limits:** no full browser or visual-layout acceptance was completed.
The cloud browser could not reach the local preview, and a usable local
Chromium binary was unavailable. JSDOM and Flask template rendering do not
establish visual correctness. The packaged smoke used temporary local files
and accounts; no user's production deployment or OpenCode installation was
accessed. Python emitted the existing AnyIO/pytest deprecation warning.

## Windows empty-field and revoked-pairing repair — 2026-12-07

This repair was reproduced on `df05dfb4b876259d2b496ab1d25f61eedbaf5a84`
and integrated with `2410d704d3dee6b52ac20a1e74ec9b5714eeb273`. It retains
native connector **0.1.4**, server **0.1.0.dev11** and wire protocol 1.
It changes the Windows field reader and desktop status presentation. No server
or local OpenCode data migration is required.

The original `win.text()` returned the result of `decodeUtf16Z()` unchecked.
The MiniLang 1.3.20 inline conversion passes zero input length to
`WideCharToMultiByte` for an empty field; the API rejects this and the decoder
returns `void`. The form then fails on `len(password)` before sending the
configuration to its worker. Microsoft documents the zero-length failure in
[WideCharToMultiByte](https://learn.microsoft.com/en-us/windows/win32/api/stringapiset/nf-stringapiset-widechartomultibyte).
The field reader now returns an explicit empty string for an empty control,
checks the read length, and rejects invalid nonempty conversion results.

The regression executes the production field-reader body as native Linux
code, substituting only its Win32 extern library names with a small C fixture.
Linux's unimplemented UTF-16 conversion also returns failure, which matches
Windows for the empty-input case; this fixture does not establish nonempty
Windows Unicode conversion behavior. Before the fix, **6 of 8 checks failed**.
With the fix, all **8 pass**. A separate Windows test creates real hidden EDIT
controls and checks empty, cleared, ASCII and Unicode values; it was
cross-compiled but has not been executed on Windows. `build.py --test` includes
that test when running on a Windows host.

| Area | Executed result |
| --- | --- |
| Native bridge and monitoring protocols | Passed with the rebuilt Linux connector toolchain, including actual host metric checks |
| Native desktop IPC protocol | **55 checks passed**, including absent, malformed and bounded connection-error messages |
| Desktop worker and field reader | **9 tests passed** in 2.65 seconds against the final 0.1.4 build, including the 8 native field-reader checks |
| Native TLS/relay, desktop configuration and revoked-device re-pairing | **4 tests passed** against the final 0.1.4 build: 3 in 6.97 seconds and the desktop integration in 2.02 seconds |
| Windows package builder | **11 passed, 3 skipped**; optional PowerShell checks unavailable on this host |
| Native output | Linux ELF built and executed; Windows x64 console and GUI PE files cross-compiled with subsystem 3 and 2 respectively |
| Source consistency | `git diff --check` passed |

The two new TLS repair cases revoke an existing device, then register a fresh
identity using the same display name, both with the original configuration
present and after it has been renamed. A consumed code fails without changing
the saved configuration or its backup. A fresh code succeeds, the old token
remains rejected, and existing local conversations/messages remain unchanged.
The renamed-configuration case leaves the optional local password empty and
uses the named environment variable. No configuration secrets appear in worker
output. All services are local fixtures, not the user's portal or computer.

The desktop now retains a bounded worker connection-error message after process
exit. An accepted new connection attempt replaces the previous error hint;
unexpected GUI errors show only a numeric code and a fixed operation label.
Arbitrary exception text and form contents are not included in that diagnostic.

Compiler: **MiniLang 1.3.20**, commit
`bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`. The repair package records its
source commit, build variant, artifact sizes and SHA-256 values in
`build-info.json`. The Linux and Windows CLI binaries match the previously
validated main-branch 0.1.4 hashes; only the Windows GUI binary changes.
Actual Windows GUI/DPAPI/Schannel, installer and sign-in
execution remain unverified here because no Windows runtime is available.

## Chat activity, automations and computer monitoring — 2026-12-07

Server/package **0.1.0.dev11** and native connector **0.1.4** add independent
main-chat activity indicators, OpenCode 2 automation inspection and confirmed
pause/resume, and owned-computer resource/agent monitoring with bounded history.
Protocol 1, existing pairing and original project/session identities remain
unchanged. Automation definitions remain read-only; creation, replacement,
deletion and run-now are not exposed.

| Area | Executed result |
| --- | --- |
| Complete server/Python suite | **464 passed**, zero skipped, in 87.66 seconds, including actual Linux connector TLS integration |
| Final monitoring backend run | **64 passed** after the last native/backend UTF-8 label alignment; includes authenticated WebSocket capture, persistence, owner isolation and offline staleness |
| Complete JavaScript/DOM suite | **227 passed**, zero failed or skipped; real application integration plus activity, automation, monitoring, chart gaps and localization |
| Production wheel | `0.1.0.dev11` built offline; **41** static/template and **10** Python files matched source bytes, **37** static resources were served byte-identically, and isolated authentication, owned monitoring/history, administrator isolation and German application smoke passed |
| Complete connector/installer/package unittest gate | **70 passed, 4 explicitly skipped**, 74 total in 37.923 seconds; includes seven live native monitoring scenarios and the independent native automation gate |
| Final native TLS/desktop integration rerun | **2 passed**, separately in 3.52 and 2.04 seconds against the final Linux artifact, including persisted monitoring/history and preserved configuration/password behavior |
| Final native protocol executables | Bridge protocol passed, **46 desktop checks** passed, and the new monitoring/actual-host-metric executable passed |
| Final native builds | Linux ELF executed; Windows x64 CLI/tray cross-compiled and PE console/GUI subsystems checked; final Linux SHA-256 exactly matches the complete client-gate binary |
| Distribution archives | Windows ZIP and Linux tar.gz membership and every payload checksum verified; the extracted Linux executable reported **0.1.4** |
| Source consistency | `git diff --check`, Python syntax compilation and JavaScript module syntax checks passed |

Activity tests cover both the directory-scoped V1 status map and global V2
active map, stale/unknown results, delayed scope changes, coalesced background
requests and preservation of the selected chat. Main lists still hide child
sessions. The computer inventory includes active children under their original
IDs and labels their source project and reported execution state.

Automation checks exercise the independent server and native operation
allowlists, owner/CSRF checks, fresh detail reads, confirmation, pause/resume
audit categories and uncertain outcomes. A possibly accepted POST is never
replayed; an optional read-only reconciliation cannot create a second write.
Detail focus and output scroll positions survive ordinary device refreshes.

Monitoring checks cover nonce/connection binding, version gating, revoked and
replaced connections, strict telemetry schemas and UTF-8 byte limits, bounded
retention and downsampling, capture failures and stale states. The actual Linux
collector is exercised against controlled local OpenCode peers while using
real host CPU, available memory and filesystem capacity. Fixtures cover
original parent/child identities, worktrees, bounded metadata, large active
maps, invalid metadata and delayed HTTP reads. A slow local API returns control
to the connector rather than triggering mutations.

The production UI modules run under JSDOM with controlled transport. Current
computer selection is independent of the workspace and preserves its draft.
Statistics tests cover project/state and volume filters, actual timestamps,
unknown values, missing buckets and sample expiry even while refresh is
pending. Ordinary users can view only their owned computers; server-wide
statistics remain restricted to administrators. History excludes per-agent
session IDs, titles and transcript content.

Native review also corrected subsecond Linux socket timeouts: the pinned
standard library's timeval conversion did not accept a fractional-second
remainder. A connector-local integer seconds/microseconds helper preserves the
remaining request budget without modifying the compiler or its standard
library. The monitored HTTP path and existing relay path share that fix.

Windows hosts with multiple processor groups use a persistent PDH total-CPU
query without changing the worker's thread affinity. The first collection is
unknown; later values require successful API and counter-data status, and the
query closes on errors or disconnect. This branch received independent source
review against Microsoft's [processor-group behavior](https://learn.microsoft.com/en-us/windows/win32/procthread/processor-groups),
[language-neutral counter API](https://learn.microsoft.com/en-us/windows/win32/api/pdh/nf-pdh-pdhaddenglishcounterw)
and [formatted counter values](https://learn.microsoft.com/en-us/windows/win32/api/pdh/nf-pdh-pdhgetformattedcountervalue).
Actual multi-group Windows execution remains unverified.

**Execution limits:** the Linux connector and controlled TLS/HTTP/WebSocket
peers were executed. No Windows runtime, Wine or PowerShell is available here,
so Windows binaries are cross-compiled and structurally checked, not executed
on Windows. The installed Chromium command has no browser binary behind it;
the updated browser fixture was not run. Existing historical Chromium results
below do not establish acceptance of this update. No user OpenCode installation
or production Docker server was accessed.

The four native unittest skips are the existing unavailable syscall-tracing
observation and three PowerShell-only checks. Python emitted the existing
AnyIO/pytest deprecation warning. No failed assertion was treated as a skip.

OpenCode 1 exposes directory-scoped status, so incomplete worktree discovery is
explicit and cannot be reported as a complete global zero. Known network or
unsupported filesystem scopes remain unavailable. Filesystem driver calls do
not have a hard end-to-end wall-clock limit, even though OpenCode HTTP work is
bounded. First CPU samples are unknown, and collection failures remain
unknown/stale rather than fabricated zeros.

Compiler: **MiniLang 1.3.20**, commit
`bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`. Final artifact sizes and hashes are
recorded in [build-info-0.1.4.json](build-info-0.1.4.json). Existing pairing and
configuration are retained by the Windows and Linux package upgrade paths.

## Main-conversation lists and legacy proxy migration — 2026-12-07

Server/package **0.1.0.dev10** excludes subagent child sessions from the normal
conversation list and adds an explicit migration helper for the two trust
settings absent from the original existing-Caddy installer's `.env`. Native
connector **0.1.3**, protocol 1 and existing device pairing remain unchanged.

| Area | Executed result |
| --- | --- |
| Complete JavaScript/DOM suite | **166 passed**, including 11 new adapter/controller regressions |
| Complete Python suite | **318 passed, 2 initially skipped** in 69.49 seconds; the two native checks require an explicit binary environment variable and were then executed below |
| Actual native connector integration | **2 passed** in 5.26 seconds with `MCB_NATIVE_CLIENT` set to the existing 0.1.3 Linux artifact; together the runs cover all **320** Python tests |
| Legacy proxy migration | **39 passed**, included in the Python total; temporary files and simulated Docker responses |
| Existing deployment security plus migration | **60 passed**, included above |
| Actual Caddy adaptation | Official **v2.11.9** adapted a temporary legacy site block; the selector accepted its bridge domain and rejected unrelated/unknown domains without starting a server |
| Production wheel | `0.1.0.dev10` built without downloading build dependencies; **35** packaged static/template files matched source bytes, the three changed browser assets were served byte-identically, and isolated `/healthz` reported `0.1.0.dev10` |
| Source consistency | `git diff --check` passed |

The production controller is exercised through JSDOM with transport replaced at
its request boundary. Mixed V1/V2 lists omit children from list/search/count
while preserving root identities, same-title conversations and independent
forks. Child-only V2 pages retain their opaque cursors, repeated cursors fail
without replacing the prior snapshot, and background refresh does not grow the
automatic scan budget. A selected session later identified as a child is
cleared with its draft saved under the original ID and outstanding reads
invalidated. No automatic parent retargeting or upstream deletion occurs.

Migration cases cover read-only preview, original signing-secret preservation,
private backups, exact IPv4/IPv6 trust, idempotency, quoted single-line values,
ambiguity, host/upstream separation, conflicting custom settings, file links,
concurrent edits and changed proxy attachments. Multiline or unterminated dotenv
quotes are rejected before assignment parsing; apparent trust keys inside a
secret therefore cannot be rewritten. Caddy `--config=`/`--adapter=` overrides
and `--resume` are rejected before adapting a potentially different file.
Errors do not print captured Docker/Caddy configuration or credential values.

The migration helper changes only the verified `.env` and its private backup.
It does not build, start, stop or reload containers; the operator subsequently
runs the documented Compose update. It verifies Caddy's specified file
configuration, not a separately modified in-memory configuration from its admin
API. Live Docker execution and the user's actual server were not available in
this validation environment.

The existing Chromium acceptance fixture now checks hidden child rows and
unchanged source records, and uses an independent root conversation for its
separate-worktree model-catalog case. Those browser assertions were updated but
not executed: Chromium is unavailable here. The 166 JavaScript/DOM checks and
packaged Flask smoke above were executed. Python emitted only the existing
AnyIO/pytest deprecation warning.

## Native Windows tray and Linux user service — 2026-12-07

Connector **0.1.3** adds a native Windows notification-area application,
configuration and per-user sign-in startup, plus Linux systemd user-service
installation and portable package builders. It retains server **0.1.0.dev9**,
wire protocol 1 and existing pairing. The CLI and tray worker share
`client/src/bridge/agent.ml`; desktop-specific Win32 code is under
`client/src/desktop/`.

| Area | Executed result |
| --- | --- |
| Complete server/Python suite | **281 passed** in 76.87 seconds, including the new actual native desktop-configuration/TLS integration |
| Final native TLS integration rerun | **2 passed** in 5.46 seconds against the final Linux artifact: existing relay/revocation coverage plus saved-password precedence and explicit re-pairing |
| Final connector/installer/package unittest suite | **62 passed, 4 explicitly skipped**, 66 total in 23.69 seconds |
| Native bridge protocol executable | Built and executed successfully |
| Native desktop protocol executable | **46 checks passed**, including quoting, Unicode/absolute Windows paths, strict status/configuration results and safe snapshots |
| Linux service installer | **22 passed**, included in the unittest total; temporary home, fake service commands and actual systemd **257.13** user-unit parsing |
| Windows ZIP builder | **11 passed**, included above; exact membership, hashes, deterministic archive, wrong architecture/subsystem and tampering rejection |
| Linux tar.gz builder | **13 passed**, included above; exact membership/permissions, deterministic archive, ELF/manifest/path/tampering rejection |
| Native builds | Linux ELF executed; Windows CLI and tray cross-compiled; PE subsystem **3** and **2** respectively |
| Actual distribution archives | Every payload checksum verified; extracted Linux binary executed `--version` and reported **0.1.3** |

The eight new native desktop-worker checks execute real binaries, covering
configuration edits without identity/token replacement, saved-password
keep/set/clear, malformed/oversized input, private-file permissions, legacy
configuration loading, and a connection lamp event only after the actual
WebSocket welcome. A controlled peer that closes before sending welcome, or
offers an incompatible protocol, never produces a connected event.

The actual TLS integration uses the same protected configuration and verifies
that a nonempty selected environment variable overrides a saved local password.
It then removes that environment value and confirms authenticated local HTTP
using the saved fallback. Ordinary edits preserve the device ID/token and CA;
explicit re-pairing with a fresh code creates a new identity. No credentials
appear in worker output or safe configuration snapshots. These are controlled
local services, not the user's OpenCode installation.

Independent Win32 source review identified and corrected synchronous UNC/DPAPI
loading on the window thread, reliance on an advisory pipe size, unchecked zero
registered-message IDs, and icon AND-mask alignment. Snapshots now run in an
owned worker. Setup input is preloaded only after the actual empty-pipe capacity
is verified; the child joins its kill-on-close Job before it is resumed. The
re-review found the identified source issues resolved. The bounded input,
non-secret snapshot, explicit identity replacement and no-replay boundaries
remain independently enforced in the shared connector.

Compiler: **MiniLang 1.3.20**, commit
`bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`. Exact artifact sizes and hashes are
recorded in [build-info-0.1.3.json](build-info-0.1.3.json). The Windows tray is a
native GUI executable with only Windows system-DLL imports; its worker is the
same executable, and the optional console executable is separate. The running
application needs no Python, Node.js or .NET runtime. PowerShell/.NET are used
by the optional Windows setup scripts only.

**Target execution limits:** no Windows runtime, Wine or PowerShell is available
on this host. Therefore the actual tray/window, Explorer restart, DPI changes,
Windows DPAPI/Schannel, sign-in startup, installer/uninstaller and shutdown
helper have **not** been executed here. Three optional PowerShell parser/helper
checks are explicitly skipped. The fourth skipped check is the existing
Linux `strace` durability observation because this host forbids syscall tracing.
An actual Linux host user manager was not started or changed: service lifecycle
commands are tested through fixtures, and the real systemd parser verifies the
unit. Neither host lingering nor startup settings were modified.

No browser code changed in this workstation update; its previous browser
validation record is retained below. Target acceptance procedures accompany
the [Windows package](../installers/windows/README.md#validation-and-release-acceptance)
and [Linux service](../installers/linux/README.md#validation-and-current-limits).

Relevant primary Win32 references used for the native interface review:
[notification data](https://learn.microsoft.com/en-us/windows/win32/api/shellapi/ns-shellapi-notifyicondataw),
[anonymous pipe behavior](https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-createpipe),
[actual pipe capacity](https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-getnamedpipeinfo),
and [bitmap scanline alignment](https://learn.microsoft.com/en-us/windows/win32/api/wingdi/nf-wingdi-createbitmap).

## Renewed security review and corrections — 2026-12-07

Reviewed baseline: `b0c4a750584abfb154e4a38181c37cd35f02133c`, including the
appearance/export/usage/statistics, rich rendering, responsive-layout and
session-identity additions. Corrected versions are server/package
**`0.1.0.dev9`** and native connector **`0.1.2`**, wire protocol 1. Findings,
conditions, dispositions and code references are in the
[security review](SECURITY_REVIEW_2026-12-07.md).

| Area | Result |
| --- | --- |
| Complete final Python suite | **280 passed**, zero skipped, including actual Linux connector TLS/pairing/relay/revocation integration; 74.53 seconds |
| Complete JavaScript suite | **155 passed**, including the Markdown workload limits and existing rendering/export/identity tests |
| Native WebSocket/security suite | **8 passed**, **1 explicitly skipped** syscall-tracing test; 17.68 seconds |
| Native protocol executable | Built and executed successfully, including 16,384-key objects, 16,384-provider catalogs, mutation schemas, projected-output bounds and variant-error propagation |
| Native builds | Linux ELF executed; Windows x64 PE cross-compiled; both report connector `0.1.2` in their build metadata |
| Deployment regressions | **21 passed**, included in the Python total; recovery identity/content checks, partial appends, file modes, prevalidation, secret output and exact proxy addresses |
| Actual Caddy CLI | Official **v2.11.9** executed: **10 real adapt/validate calls** covering stdin, relative imports, runtime TLS paths and failure cases; no server started |
| Production wheel | `0.1.0.dev9` built without downloading build dependencies; **44 packaged application files** byte-matched source, **31 static responses** matched packaged bytes; isolated authentication/statistics/pairing/schema smoke passed |
| Source checks | `git diff --check` passed; Python modules exercised by the suites and JavaScript modules parsed/executed by Node |

Baseline negative controls established the defects before correction. Five
admin/audit cases reproduced stale-authority creation, non-atomic audit failure
and mutually disabling administrators. Four server-validator probes accepted
permission/runtime/file/stop options outside the intended contract. A native
`0.1.1` rebuild matched its recorded hash and forwarded the permission override
when a controlled portal bypassed Flask validation; corrected `0.1.2` rejects
the same request before local HTTP. These tests use synthetic credentials and
controlled services, not a user's live OpenCode installation.

The final server suite also covers persisted account/IP login windows, active
bucket retention, four concurrent blocked password checks, hash-slot cleanup,
stream/RPC admission, slow WSGI body reads, API CSRF checks without form parsing,
owner-session revocation races, idempotent revocation audit, final-dispatch
authorization, malformed/ambiguous JSON, queue byte overflow, bounded mutation
audit with unknown outcomes, proxy-source/host restrictions, and SQLite
database/journal ownership, permissions and hardlinks. Existing password-choice,
ownership, exports, statistics and no-replay regressions remain green.

Native tests run an actual connector against controlled HTTP/WebSocket peers,
including a portal that deliberately sends disallowed operations. They cover
fragment floods, absolute trickle deadlines, UTF-8, masking, interleaved Ping/Pong,
invalid close reasons and declared frame sizes. The optional `strace` check of
file-fsync/rename/directory-fsync ordering is skipped because the host does not
permit syscall tracing. Ordinary native pairing and credential storage execute
successfully in the TLS integration; no tracing-policy workaround was attempted.

The pinned compiler is **MiniLang 1.3.20**, commit
`bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`; actual artifact sizes and hashes are
recorded in [build-info-0.1.2.json](build-info-0.1.2.json). The Windows binary was
**not executed on Windows**. Cross-compilation does not establish Schannel,
DPAPI or installation acceptance there.

The standalone Caddy check uses the unmodified installer validation function
with local equivalents of the container's two working directories. Relative
imports, including a nested import, produce identical stdin/file adaptations;
JSON validation retains relative runtime certificate paths. Wrong working
directories, invalid additions and differing original adaptation are rejected
without changing the original fixture file. It is reproducible with:

```sh
python tests/caddy_cli_probe.py --caddy /absolute/path/to/caddy
```

Docker engine execution, an actual container bind mount, live Caddy reload and
public certificate provisioning were **not** exercised. The source-level and
filesystem recovery tests plus real CLI validation do not establish deployment
acceptance on a particular host.

The Chromium workspace run was attempted but could not start: the executable
was absent, and Playwright's browser download returned HTTP 403 from the
environment. Thus this review does **not** claim a new pass of the 233 browser
assertions documented in the historical record below. The 155 JavaScript/DOM
tests and isolated wheel/Flask smoke ran successfully. The Python suite emitted
only the existing AnyIO/pytest deprecation warning; npm emitted its environment
configuration warning. Neither caused a test failure.

Upgrade both components and configure explicit proxy addresses/hosts before
recreating an existing proxy deployment. Accounts, signing secret, original
OpenCode identities and pairing credentials are retained. The server adds login
attempt and mutation-audit tables automatically. See
[upgrade instructions](../README.md#upgrade-an-existing-installation).

## Rename refresh ordering and original session identity — 2026-12-07

Server/package `0.1.0.dev8` prevents session snapshots collected before a
confirmed metadata change from replacing the newer state. It also checks the
requested original ID before adopting a session-detail response. Native
connector `0.1.1`, wire protocol 1 and the database schema are unchanged.

The investigation demonstrated two specific frontend defects. A list refresh
spanning three pages could interleave a rename and its confirming detail read,
then restore the old title when its earlier snapshot was committed. This kept
one original session ID; it did not create another local session. Separately,
an inconsistent detail reply containing another session's ID could replace the
selection and duplicate that other record in the displayed list, also changing
the next prompt target. The latter requires a mismatched response; it was
tested as an explicit fault, not observed against a user's local OpenCode.

The correction invalidates earlier list/detail reads after a successful
metadata write in the same computer/project. Switching to another chat within
that project remains protected. A pending write finishing on another workspace
does not invalidate the current workspace's first list. Mismatched detail IDs
are rejected before selection, list records, headings or model-uncertainty state
can change. No session is merged or deleted by title, and mutations are not
automatically replayed.

| Area | Result |
| --- | --- |
| Complete JavaScript regression suite | **153 passed**, including four new adapter cases |
| Focused adapter/queue and language tests | **23 passed**, included in the JavaScript total |
| Actual Flask UI in Chromium **158.0.8127.0** | **233 assertions passed**: all 208 preceding checks plus 25 session-identity/refresh checks; no browser JavaScript errors or external runtime requests |
| Production wheel | **175 smoke assertions passed**; all 41 packaged application files byte-matched source and all 31 static responses matched the packaged bytes |
| Source checks | JavaScript syntax and `git diff --check` passed |

The adapter cases cover raw V1 and wrapped V2 responses, requested-ID checks,
untouched source records, distinct same-title IDs, original fork/parent metadata,
and the original prompt address/directory/text after a rename. Isolated probes
using the actual application functions confirmed the two- and three-page race
fix, retained prompt targeting after a rejected detail ID, and preservation of
an unrelated workspace's fresh initial list.

The browser fixture now retains authoritative per-session history when a prompt
is accepted, including the exact submitted V2 message ID. Rename followed by
send, explicit refresh, the real periodic list/detail refresh and a browser
reload retain the original session, previous history and accepted prompt; the
request trace contains no create or replay. The ordinary V2 lifecycle also
passed against the unchanged preceding version, so it is not presented as a
reproduction of extra-session creation. V1 identity and directory retention are
checked independently. Different IDs with equal titles remain separate.

A separate regression loads 105 invented sessions in three pages, publishes an
actual fixture SSE update, holds page one's snapshot, and queues a rename. On
the isolated preceding commit, the observed order was page one, rename, page
two, confirming detail read, page three; the final visible title reverted while
the original session ID remained unchanged. The fixed version discards that
obsolete snapshot. An explicitly malformed detail reply verifies both unchanged
selection/list identities and the subsequent original prompt target. A delayed
model write on computer A completing while computer B's first list is held
verifies that unrelated workspace reads survive.

Previously completed touch/administrator browser contexts are closed before
these isolated cases so their background queues do not compete for the same
device. The actual one-request-per-device limit is retained. Browser fixtures
contain invented records; no user's exported conversation is used by these
regressions. They do not establish the source of a separate local automation,
child or fork session.

The wheel smoke verifies module/distribution/health version `0.1.0.dev8`,
authentication, German templates and the new error translation, the 543-entry
catalog, production cookies/headers, static MIME types, all three vendor
hashes/licenses and administrator statistics. Packaging uses six Python modules,
31 static assets and four templates. No native executable or production runtime
dependency changes. No live-server deployment is established by these checks.

## Compact laptop and responsive touch workspace — 2026-12-07

Server/package `0.1.0.dev7` reduces fixed workspace chrome, adds a remembered
desktop sidebar preference, and automatically moves the existing navigation and
conversation controls into modal drawers on compact/touch layouts. The message
field grows within a bounded height. Native connector `0.1.1`, wire protocol 1,
the database schema and source-message/export formats are unchanged.

| Area | Result |
| --- | --- |
| Complete Python regression suite | **152 passed**, zero skipped, with the existing actual native `0.1.1` Linux connector |
| JavaScript adapters, rendering and layout | **149 passed**, including 15 focused layout cases |
| Actual Flask UI in Chromium **158.0.8127.0** | **208 assertions passed**: all 143 preceding checks plus 65 responsive checks; no browser JavaScript errors or external runtime requests |
| Production wheel | **173 smoke assertions passed**; all 41 packaged application files byte-matched source, and all 31 static responses matched the packaged bytes |
| Source checks | JavaScript syntax and `git diff --check` passed |

The measured chat viewport heights below compare the committed `0.1.0.dev6`
layout with `0.1.0.dev7` using the browser fixtures at the same CSS viewport
sizes. Touch rows use a separate coarse-pointer browser context. These are
layout measurements, not measurements from a user's live installation.

| Viewport and input | Previous chat height | New chat height |
| --- | ---: | ---: |
| 1366 × 768, laptop | 362 px | 564 px |
| 1280 × 720, laptop | 286 px | 516 px |
| 1366 × 600, short laptop | 194 px | 396 px |
| 320 × 568, touch phone | 69 px | 367 px |
| 390 × 844, touch phone | 392 px | 643 px |
| 844 × 390, touch landscape | 0 px | 204 px |
| 768 × 1024, touch tablet | 555 px | 823 px |
| 1024 × 768, touch tablet | 334 px | 567 px |
| 1280 × 800, touch tablet | 366 px | 599 px |

The ordinary composer measures 96 px on laptops, 104 px in the touch layout and
97 px in the tested landscape layout. Every touch send target measures at least
44 × 44 px, remains inside the viewport, and the document has no horizontal
overflow. Laptop, narrow phone, landscape, tablet, conversation-drawer and
administrator-menu screenshots were inspected in light/German and dark/English
layouts. Test records, commands and output are invented fixtures.

The layout controller tests and browser flow check that only the original
navigation/sidebar nodes move between their existing desktop anchors and native
dialogs. Controls, model selection, drafts, source output and disclosures survive
breakpoint changes. Desktop collapse persists across reloads without controlling
the compact drawer's open state. Escape, backdrop and selection dismissal,
visible focus restoration and resizing open panels are covered. Browser chrome
can receive Tab focus, but background application controls remain inert while a
native modal is open. Account and other dialogs replace the navigation drawer
without queued close events stealing their focus.

The textarea grows, shrinks and retains its exact draft, selection and reading
position. Reducing the available viewport to 390 × 420 while it is focused keeps
the send target reachable. A separate CSS scenario injects invented long model
and workspace diagnostic strings, verifies that their complete text remains
independently scrollable and keyboard accessible with positive chat space, then
restores the original display state. Important model failures/uncertain outcomes
stay visible while routine repeated details are optional. Source mutations and
prompt counts remain unchanged during navigation and layout checks.

The isolated production wheel includes six Python modules, 31 static assets
and four templates, including the new layout stylesheet/controller and SVG
macro. Module, distribution and health versions are `0.1.0.dev7`. The extracted
package smoke checks authentication, production cookies and headers, German
login/application rendering, the 542-entry catalog, all static responses,
30 relevant MIME types, all three vendor manifest hashes/licenses and the
administrator statistics endpoint. No production Node dependency is added.

The Python/native suite took 46.00 seconds and emitted only the previously known
upstream AnyIO/pytest deprecation warning. The existing Linux executable was
reused. Touch pointer behavior and reduced available heights were emulated in
Chromium; this does not establish native iOS/Android soft-keyboard behavior on
real hardware. No Windows execution, Docker image execution or live-server
deployment is established by these checks. See the
[repeatable browser flow](../tests/browser/README.md).

## Rich native activity, logs and source views — 2026-12-07

Server/package `0.1.0.dev6` adds source-backed background-result cards,
structured tool/log/JSON views, supplied file patches, bounded code highlighting,
and compact native context and automation records. Native connector `0.1.1`,
wire protocol 1, database schema and the original-record JSON export format are
unchanged. This update changes presentation of existing history responses.

| Area | Result |
| --- | --- |
| Complete Python regression suite | **152 passed**, zero skipped, with the existing actual native `0.1.1` Linux connector |
| JavaScript adapters, activity, rendering and existing features | **134 passed** |
| Actual Flask UI in Chromium **158.0.8127.0** | **143 assertions passed**, including all 116 preceding browser checks; no browser JavaScript errors or external runtime requests |
| Production wheel | Built outside the repository; all 38 packaged application files byte-matched the source snapshot, with 15 static HTTP responses checked against packaged bytes |
| Source checks | Python compilation, JavaScript syntax and `git diff --check` passed |

The new pure-data and DOM tests use invented fixtures. They require original
synthetic-shell provenance and a unique preceding shell tool before separating
a background wrapper. Literal quotes, multiline commands, redirections and
tag-shaped output do not require XML parsing. Missing, ambiguous, crossed or
partial source data keeps its complete raw fallback; original identities,
record order and fields are retained. The user's diagnostic export was inspected
privately and was not copied into repository fixtures or documentation.

Process completion, numeric exit code and explicit reported test-summary rows
are checked independently. Five reported compilation failures remain visible
even with exit zero. Historical launch acknowledgements do not stay falsely
marked as running, matching results are reachable, and nonzero exits and
upstream truncation remain visible with details closed. Quoted examples, unknown
summary formats and bounded-work failures do not invent result totals.

Tool regressions cover typed text order, commands/directories, source writes,
supplied patches, before/after fallback, nested calls, unknown parts and complete
original records. JSON log formatting retains numeric lexemes, duplicate keys,
escapes and field order; terminal presentation cleanup preserves the exact
original clipboard string. Markup, paths and source-language labels remain
inert. Highlighting covers explicit languages, classic MiniLang and diff tokens,
with size/line/token/depth fallbacks and deferred work inside closed disclosures.
Copy/manual-copy, wrapping, focus and internal scrolling are checked through
polling and language changes. Invalid native dates cannot abort chat rendering.

The additional browser scenario runs after the existing exact export and
administrator-statistics checks. It exercises a quoted multiline background
command, exit-zero compilation failures, raw fallback, ANSI/caret output,
lossless JSON, supplied patches, native context and explicit automation metadata.
Actual clipboard text is compared with the original fixture strings. Desktop
dark/English and light/German screenshots, plus expanded activity and diff
views at 320 pixels, were inspected; the document has no horizontal overflow.

The isolated wheel smoke verifies package/distribution/health version `0.1.0.dev6`,
login protection, German login and authenticated application rendering, new
stylesheet links, the 30-day administrator API, static bytes/MIME types, the
vendored Prism hash/license and the 534-entry German catalog. All runtime assets
remain self-hosted; no production Node dependency is added.

The Python/native suite took 45.20 seconds and emitted only the previously known
upstream AnyIO/pytest deprecation warning. The existing Linux executable was
reused. No new Windows execution, Docker image execution or live-server
deployment is established by these checks. See the
[repeatable browser flow](../tests/browser/README.md).

## Appearance, export, language, usage and administrator statistics — 2026-12-07

Server/package `0.1.0.dev5` adds System/Light/Dark appearance, English/German
interface preferences, complete selected-session JSON downloads, reported
response usage/rates, and administrator statistics. Native connector `0.1.1`
and wire protocol 1 are unchanged. Existing accounts, sessions and device
credentials are retained; additive statistics tables initialize automatically
in the existing SQLite database.

| Area | Result |
| --- | --- |
| Complete Python regression suite | **152 passed**, zero skipped, with the existing actual native `0.1.1` Linux connector |
| JavaScript adapters, rendering, preferences, export and statistics | **76 passed** |
| Actual Flask UI in Chromium **158.0.8127.0** | **116 assertions passed**, no browser JavaScript errors or external runtime requests |
| Focused statistics/server regressions | **102 passed**, including **18 new statistics cases**; included in the complete Python total |
| Production wheel | Built in an isolated temporary directory; 14 selected files byte-matched source, all 9 new static resources served, German login/application and 30-day admin API smoke passed |
| Source checks | Python compilation, JavaScript module syntax and `git diff --check` passed |

The browser flow preserves the previous chat/model/session-control coverage and
uses the actual Flask authentication, CSRF, templates, modules and relay, with
controlled OpenCode responses. It checks system-theme changes, explicit light
and dark choices, persistence across reloads/login, and in-place English/German
switching. Original conversation/model text, selected sessions, drafts and
nested activity/usage disclosures remain intact. Numbers and dates change locale.
Desktop and 390/320-pixel screenshots were inspected, including light/German,
dark/English, response usage and the administrator page. The mobile navigation
and wide statistics tables scroll within their containers without page overflow.

An actual JSON download collects all 60 original records from two pages even
when the older page is absent from the visible transcript. Tests compare IDs,
ordering, original project/session metadata, tool/reasoning content and raw
token/timing fields, and exclude bridge credential fields. A failed second page
and cancellation during an in-flight read produce no partial download. Unit
coverage additionally checks V1 order/directory, page overlap, malformed/repeated
cursors, concurrent session metadata changes, source/final UTF-8 size limits,
and an endless sequence of different empty cursors. The export is a documented
best-effort observation, not an atomic freeze of local OpenCode.

Usage fixtures distinguish output from reasoning, exclude input/cache from
generation rates, and use reported stream timestamps before tool settlement.
Per-response and grouped rates are checked, including the labelled V1
full-response average, incomplete or invalid data, live initial zero counters,
and repeated snapshots without double counting. No text-length estimate or
browser polling interval is used as a substitute for provider measurements.

Statistics tests exercise administrator access and ordinary-user denial,
current inventory, UTC zero-filled periods and first-observation dates,
deduplication by original device/session/message identity, accepted prompts and
failed requests without mutation replay. Actual HTTP body consumption, UTF-8
sizes, unread bodies, static/HEAD/204/SSE output and streaming cleanup are
checked separately from authenticated WebSocket application payloads and
rejected HTTP handshakes. Owner/CSRF checks, strict metadata bounds, duplicate
export reports, restart persistence and capture-failure degradation are covered.
The browser validates one initiated 60-message/two-page JSON download report
with the exact generated file size, administrator cards/range changes and the
absence of raw transcript data from the aggregate API. Browser fixtures attach
controlled connectors directly; they do not themselves establish WebSocket wire
traffic. The separate native integration runs over its local TLS fixture.

All deployed assets remain self-hosted. The isolated wheel contains the shared
German catalog, Python locale/statistics modules, templates and new static
modules/styles. Its extracted-package smoke includes authenticated German
rendering and the administrator endpoint. No Node/browser dependency is added
to the production server or MiniLang connector runtime.

The Python run took 45.74 seconds and emitted only the previously observed
upstream AnyIO/pytest deprecation warning. The existing native executable was
reused; no new Windows execution or Docker image execution is claimed. These
checks do not deploy the update or establish acceptance against a particular
live OpenCode installation. See [the repeatable browser flow](../tests/browser/README.md).

## Chat, model and session controls — 2026-12-07

Server/package `0.1.0.dev4` and native connector `0.1.1` add Markdown rendering,
compact activity, model display/selection, title changes and confirmed deletion
of local sessions. The wire protocol remains 1. Existing credentials and the
database schema are retained; an authenticated connector hello refreshes its
stored version/platform so upgrades do not require pairing again.

| Area | Result |
| --- | --- |
| Complete Python regression suite | **130 passed**, zero skipped, with the freshly built native Linux connector |
| JavaScript adapters, queue, Markdown and chat rendering | **36 passed** |
| Actual Flask UI in Chromium **158.0.8127.0** | **45 assertions passed**, no browser JavaScript errors or external runtime requests |
| Native WebSocket wire fixture | **1 passed** |
| MiniLang protocol executable | Passed natively on Linux |
| Native binaries | Linux ELF built and executed; Windows PE x64 cross-compiled as `0.1.1` |
| Production wheel | Built; modules, styles, vendor code/licenses/manifest and templates packaged and served successfully |
| Source checks | JavaScript module syntax and `git diff --check` passed |

The browser flow uses the actual Flask authentication, templates, static modules,
CSRF and relay endpoint, with controlled OpenCode responses. It covers Markdown
headings/lists/tables, code copying, grouped activity, retained disclosure state,
historical and selected models, drafts across refresh/session switches, and
desktop (1440×1100) and narrow (390×844) viewports. Screenshots were inspected;
the narrow page has no horizontal overflow and its send control remains visible.
The reproducible flow is in [tests/browser](../tests/browser/README.md).

The model scenarios cover V2 persisted selection and V1 next-prompt selection,
separate worktree catalogs, and catalog failures without offering the previous
worktree's models. A model change accepted before an HTTP 500 response is
reconciled by reading the session, without replaying the mutation. If that read
also fails, the UI shows an unknown model and blocks sending until a successful
refresh. Rename and deletion checks include cancellation, exact Unicode titles,
inert HTML-like titles, recursive child removal and preservation of other
sessions. An older connector remains able to display formatted messages while
the new controls explain that an update is needed.

DOM regressions cover malicious Markdown/URLs, partial answers with V1/V2 error
and retry metadata, and disclosure/focus/internal-scroll preservation. The
native TLS integration additionally exercises a 300-entry V2 catalog and a V1
provider catalog, projects display metadata before it leaves the computer, and
rejects private runtime options even when the Flask allowlist is bypassed.
Real HTTP 204 responses for model changes, renames and deletions are handled.
Server tests retain ownership, CSRF, revocation and no-replay coverage for the
new mutations. Thirteen handshake/metadata cases exercise upgrades, malformed
metadata, authorization changes and replacement-connection races.

Build sizes and hashes are recorded in [build-info-0.1.1.json](build-info-0.1.1.json).
The Python suite emitted only the previously observed upstream AnyIO pytest
deprecation warning. The Windows executable was not run on Windows in this
verification environment, and no Docker engine was available for executing the
updated container. Browser/native fixtures do not establish acceptance of these
new features against a particular live OpenCode installation.

## Free password choice — 2026-12-07

Server/package version `0.1.0.dev3` removes the password length and reuse rules
introduced in the original password-change implementation. Every entry point
accepts a freely chosen, nonempty valid Unicode password: account creation,
password changes, sign-in and the `create-admin` command. General HTTP request
limits remain in place. No database or connector migration is required.

| Area | Result |
| --- | --- |
| Full Python regression suite | **82 passed**, zero skipped; includes the existing real native Linux connector integration |
| JavaScript OpenCode adapters and request queue | **7 passed** |
| Password form and live Flask HTTP flow | **27 assertions passed** using jsdom and the actual application module, templates, cookies and API |
| Source/module checks | JavaScript module syntax and `git diff --check` passed |

New regressions cover one-character and whitespace passwords, Unicode, reuse
of the current password, creating accounts and administrators, and subsequent
sign-in and password changes. A password of 2048 emoji is accepted in full;
its truncated prefix cannot authenticate. Empty, malformed and mismatched
inputs remain rejected. Existing session-revocation, CSRF, isolation and
transactional race/rollback checks continue to pass.

The form/HTTP checks also exercised short, reused and long passwords through
the real API, sign-in afterward, rate-limit errors, duplicate-submit blocking,
field clearing and a concurrent stale-session response. This remains a DOM
check with a dialog shim, not a visual browser test. The native regression
reused the existing Linux connector. The same upstream AnyIO deprecation
warning remained; no Docker engine was available for running the new image.

## Password-change update — 2026-12-07

Server/package version `0.1.0.dev2` adds self-service password changes without a
database migration or connector protocol change.

Its original password-choice restrictions were superseded by `0.1.0.dev3`
above; the following is the historical verification record for `0.1.0.dev2`.

| Area | Result |
| --- | --- |
| Full Python regression suite | **64 passed**, zero skipped; includes the existing real native Linux connector integration |
| JavaScript OpenCode adapters and request queue | **7 passed** |
| Password form and live Flask HTTP flow | **24 assertions passed** using jsdom and the actual application module, templates, cookies and API |
| Source/module checks | JavaScript module syntax and `git diff --check` passed |

Password regression coverage includes current-password verification, exact
confirmation, Unicode bounds and whitespace preservation, ordinary/admin
accounts, CSRF, a shared per-user rate limit, revocation of all own sessions and
unused pairing codes, preservation of other users and existing devices, stale
login/pairing requests, concurrent password changes/logout, and transactional
rollback on a write failure.

The form/HTTP check exercised normal-user navigation, validation, cancellation,
wrong-password errors, duplicate-submit blocking, server rate limiting, exact
Unicode limits, clearing of password fields, and successful sign-in with the
new password. It also reproduced an old-session background response arriving
after password rotation: the form retained navigation control and the sign-in
page still displayed the success notice. No password data was written to browser
local/session storage.

The DOM check used jsdom with a dialog-method shim, **not a rendering browser**;
it does not establish visual layout, native dialog accessibility, or password
manager behavior. The native regression reused the previously built Linux
connector rather than rebuilding it. No Docker engine was available for running
the updated container here. The Python run retained the same upstream AnyIO
deprecation warning noted below.

## Initial implementation checks — 2026-12-06

| Area | Result |
| --- | --- |
| Python server and native integration suite | **37 passed**, including the actual native connector integration; no skipped tests in this run |
| JavaScript OpenCode adapters and per-device request queue | **7 passed** |
| Native WebSocket wire fixture | Passed: masked client frames, fragmented welcome, interleaved Ping/Pong and close |
| MiniLang protocol checks | Passed natively on Linux: JSON/Unicode, URLs, query/route policy, HTTP line boundary and WebSocket accept proof |
| Native Linux connector | Built and executed successfully |
| Native Windows connector | Cross-compiled successfully; PE x64 and required native imports checked |
| Gunicorn deployment command | Gunicorn **25.3.0** started; health, login and authenticated WebSocket upgrade passed |
| Python distribution | Wheel built with Flask templates, styles and ES modules included |
| Flask interface rendering | Login, CSRF sign-in, workspace and static modules returned the expected responses and MIME types |

The Python run emitted one deprecation warning from the environment's preinstalled
AnyIO pytest plugin. It did not cause test failures.

## What the real native integration verifies

`tests/test_native_integration.py` starts a controlled local OpenCode HTTP peer
and a real HTTPS Flask endpoint with a temporary CA certificate. It then executes
the MiniLang Linux binary and verifies:

1. Rejection of an untrusted TLS certificate before a pairing code is consumed.
2. Rejection of a trusted certificate for the wrong hostname.
3. HTTPS pairing and storage of the resulting configuration with mode 0600.
4. An authenticated WSS connection and idle WebSocket Ping/Pong.
5. Local OpenCode Basic authentication without moving its password to the portal.
6. Original project, session and message IDs from a pre-existing local chat.
7. Sending one Unicode/emoji prompt into that same session and reading its reply.
8. Rejection of an unexposed credential route before it reaches OpenCode.
9. Device revocation and rejection of subsequent relay requests.

The server suite also covers owner isolation, admin boundaries, CSRF, logout
session replay, atomic pairing redemption, expiry, revocation of active links,
bounded single-request delivery, no timeout retry, replacement-connection races,
SSE overflow resynchronization, origin checks and explicit proxy handling.

## Toolchain and artifacts

- MiniLang compiler: **1.3.20**.
- Compiler repository: `MiniLangProject/MiniLangCompilerPy`.
- Compiler commit: `bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`.
- Validation host: Linux x86-64, Python 3.12.
- Flask **3.1.3**, Flask-Sock **0.7.0**.
- Initial native sizes and SHA-256 values: [build-info-0.1.0.json](build-info-0.1.0.json).
- Updated connector sizes and SHA-256 values: [build-info-0.1.1.json](build-info-0.1.1.json).
- Current connector/tray sizes and SHA-256 values: [build-info-0.1.4.json](build-info-0.1.4.json).

The build outputs are not committed and are not installer releases. They can be
recreated with the pinned compiler and `client/build.py`.

## Reproduce

```sh
python -m pip install -e '.[test,production]'
python client/build.py --compiler /path/to/MiniLangCompilerPy/mlc_win64.py --target all --test
MCB_NATIVE_CLIENT="$PWD/client/build/minicodebridge-agent" pytest -q
MCB_NATIVE_CLIENT="$PWD/client/build/minicodebridge-agent" python -m unittest discover -s client/tests -v
npm ci
npm test
```

Optional real-browser acceptance:

```sh
npx playwright-core install chromium
npm run test:browser
```

See [browser acceptance checks](../tests/browser/README.md) for executable,
system-library and screenshot options. Browser tests are separate from the
Python/native suite and do not require access to any real OpenCode account.

Without `MCB_NATIVE_CLIENT`, the native integration test is explicitly skipped;
server-only success must not be reported as a native end-to-end pass.

## Not yet verified

- The current `0.1.4` Windows CLI/tray executables have **not** been executed in
  this verification environment. Schannel/DPAPI, host metrics, desktop behavior
  and installation need a native Windows acceptance run.
- The new features have **not** been independently exercised against the user's
  installed OpenCode service. V1/V2 adapters use documented contracts and
  controlled responses; real-version acceptance remains a milestone.
- Historical Chromium desktop/mobile-size checks passed as recorded above;
  Chromium was unavailable for the latest update. Safari, Firefox and physical
  mobile-device acceptance have not been performed.
- Docker/Caddy configuration is supplied; this environment had no Docker engine,
  so a full container deployment and public certificate provisioning were not run.
- Native OpenCode event forwarding, complete permission/form interactions and
  signed release installers remain planned work; native tray/user-service
  packages are implemented. See the compatibility document and roadmap.
