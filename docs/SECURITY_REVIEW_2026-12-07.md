# Security review and remediation — 2026-12-07

This review covers MiniCodeBridge's current account, relay, native connector,
browser-rendering and deployment boundaries. The reviewed baseline is commit
[`b0c4a750584abfb154e4a38181c37cd35f02133c`](https://github.com/MiniLangProject/MiniCodeBridge/commit/b0c4a750584abfb154e4a38181c37cd35f02133c),
server **0.1.0.dev8**, connector **0.1.1**. The corrections described here ship
as server **0.1.0.dev9** and connector **0.1.2**. The connector wire protocol
remains version 1.

The renewed review includes the changes added since the earlier audit. It
distinguishes confirmed weaknesses, additional hardening, intentional limits
and product features. It does not assert that every earlier observation was an
exploitable vulnerability, or that passing these checks proves the absence of
other vulnerabilities. Completed suite results and platform-specific execution
evidence are recorded in [VALIDATION.md](VALIDATION.md).

## Trust model and scope

- An authenticated browser controls **its owner's paired devices**. Being a
  portal administrator does not grant another user's OpenCode transcript or
  device access. Administrator statistics are aggregates; their 7/30/90-day
  views do not change this ownership boundary.
- The connector uses the existing local OpenCode service and its operating
  system permissions. Original project, session and message identities remain
  authoritative. The bridge does not add an OS sandbox, provider billing
  enforcement, or a separate conversation database.
- Normal prompts can invoke tools allowed by local OpenCode. Rejecting explicit
  permission or runtime overrides closes an extra API surface; it does not make
  an allowed prompt harmless or override the owner's local permissions.
- Browser inputs, connector messages, local HTTP responses and rendered
  transcript data are checked at their respective boundaries. The native
  operation/body allowlist remains independent of the portal's validation, so
  a portal-side validation failure alone must not expose arbitrary local APIs.
- TLS, device ownership, revocable database-backed browser sessions and CSRF
  checks remain required. Local plaintext transport is limited to the explicit
  loopback development mode. Local OpenCode credentials stay on the connector.
- The supported deployment has **one 32-thread worker**. Its live routing and
  admission state are process-local. Multiple workers or replicas require a
  shared routing/admission design; adding worker processes is not this fix.
- The database, configuration, deployment journal and their containing paths
  must be controlled by the server/operator. File-mode and link checks do not
  establish safety in directories or ancestors that an attacker can replace.

See [ARCHITECTURE.md](ARCHITECTURE.md), [PROTOCOL.md](PROTOCOL.md) and
[OPENCODE_COMPATIBILITY.md](OPENCODE_COMPATIBILITY.md) for the full contracts.

## Confirmed findings and corrections

### S01 / S04 — mutation bodies exposed additional upstream controls

**Condition and effect.** The baseline constrained relay methods and paths but
accepted arbitrary JSON objects for several POST operations. An authenticated
owner, or a portal acting toward a paired connector, could submit fields beyond
the implemented browser contract, including permission/runtime settings and
non-text prompt parts. The exact upstream effect depends on the OpenCode
version and configuration; this finding is not an unauthenticated or
cross-account execution claim.

**Correction.** Both the server and connector now validate the complete
operation-specific body and query contract. Session creation accepts only the
supported title and, for V2, `location.directory`. Prompts accept supported text,
message identity and version-specific model/variant fields. Stop operations
cannot introduce body options or turn `resume` on. Unknown nested model fields,
file parts, synthetic parts, permission changes and other unexposed settings
are rejected. Existing rename/model validation remains in force.

The server additionally rejects duplicate JSON keys, malformed Unicode,
non-finite extensions and excessive parsed structures at its JSON trust
boundaries. Input rejection happens before RPC admission and transmission.
The connector retains its independent bounded parser and schema checks.

**Evidence.** Four direct baseline server-validator probes accepted these
otherwise unexposed mutations:

| Route | Unexpected content accepted by the baseline |
| --- | --- |
| `POST /api/session` | `permissions` with an allow-all rule |
| `POST /api/session/s/prompt` | `agent` and `system` alongside text |
| `POST /session/s/prompt_async` | A file part with a `file://` URL and MIME type |
| `POST /api/session/s/interrupt?resume=true` | A resume query and an extra body field |

These were validator negative controls, not commands run against the user's
live OpenCode installation. Separately, a rebuilt baseline connector 0.1.1
whose hash matched the recorded artifact forwarded a permission-override body
to a controlled local peer: the peer's `200` response appeared where the new
security test required a `400`. Connector 0.1.2 rejects that request before it
reaches the peer. The same fixture also verifies that supported requests retain
their original Unicode, paths, model selections and message identities.

Implementation: [server validator](../server/minicodebridge/bridge.py),
[native policy](../client/src/bridge/policy.ml).
Regression coverage: [relay tests](../tests/test_security_bridge.py),
[native security peer](../client/tests/test_security.py),
[native protocol checks](../client/tests/protocol.ml).

### S02 / S03 — shared availability and authentication budgets

**Condition and effect.** Long-lived SSE/WebSocket handlers could consume the
worker's threads without a global account-aware stream budget. Per-device
limits alone did not protect other HTTP work. Password hashing also needed a
shared concurrency limit, and login throttling was only process-local and
per-IP. The existing generic limiter could evict an active bucket when new
keys filled its storage.

**Correction.** Nonblocking admission now limits streams to 16 globally and
eight per user, and RPC waits to eight globally and four per user by default.
The configured stream/RPC total cannot exceed 24 for the supported 32-thread
deployment. Agent admission occurs before the WebSocket upgrade and hello
wait, with at most two connections per device to permit bounded replacement.
SSE subscriptions also retain their device limit. Leases release on normal
completion, failed upgrades, exceptions, response closure and generator
cleanup; repeated cleanup is safe.

The request budget also covers JSON body reads and login/logout form reads,
with admission before reading. Slow uploads therefore cannot bypass the relay
wait limit. API CSRF checks require the header and do not read form bodies.
Regression fixtures pause actual WSGI input reads for relay, registration and
export-report requests, verify saturation/rejection, and keep ordinary reads
available.

Event queues now have a byte budget as well as a count limit. A slow consumer
receives a resynchronization marker instead of retaining an excessive backlog.
These controls bound the specified long-lived/application work; they are not a
guarantee against arbitrary network floods or every deployment-level DoS.

A shared four-slot budget covers login verification, password changes and
administrator-created password hashes. Saturated work is rejected without
waiting for another hashing slot. Normal reads do not consume that budget.
Login attempts use atomic, persistent sliding windows: ten per IP and twenty
per case-insensitive account in 600 seconds. Rejected attempts do not extend
the window. Expired records are removed; the bounded storage fails closed
instead of evicting active restrictions. The process-local limiter likewise
retains active buckets under key churn.

Freely chosen nonempty valid-Unicode passwords remain supported. This change
does not impose a new minimum length, reuse restriction or MFA requirement.

Implementation: [admission pool](../server/minicodebridge/capacity.py),
[application integration](../server/minicodebridge/__init__.py),
[persistent login limits](../server/minicodebridge/db.py).
Coverage includes real concurrent blocked hash calls, normal reads during
saturation, all three hash-error paths, restart persistence, concurrent login
admission, bucket churn, failed upgrades and RPC/SSE cleanup in
[auth tests](../tests/test_security_auth.py) and
[relay tests](../tests/test_security_bridge.py).

### S05 — cached administrator authority survived revocation

**Condition and effect.** Administrator creation trusted the user snapshot
captured before expensive password hashing. Administrative account updates
also did not recheck the actor inside their writer transaction. A request that
had authenticated earlier could therefore mutate accounts after losing its
session, active state or administrator role. User creation and its audit event
were separate writes.

**Correction.** Password hashing precedes the writer transaction. Inside
`BEGIN IMMEDIATE`, immediately before mutation, the code checks the actor's
current session, active state, identity and role. User creation and its audit
event commit or roll back together. The existing account-update transaction
performs the same authorization recheck before changing a target account.

The same transactional session recheck now protects owner-triggered device
revocation. A logout between request authentication and the write prevents the
revocation. Repeating an already completed revocation is idempotent and does
not amplify audit storage. These cases are covered by the relay/security tests.

**Negative controls.** Five new tests failed on the baseline and pass with the
correction:

1. Account creation completed after the actor's session had been deleted.
2. Account creation completed after the actor had been deactivated.
3. Account creation completed after the actor had lost its admin role.
4. An injected audit-write failure left the new administrator in the database.
5. Two administrators could deactivate each other from stale requests, leaving
   no active administrator.

The first three previously returned `201`; the corrected results are `401`,
`401` and `403`. The audit-failure case now rolls back the user. The competing
deactivation case now leaves the authorized administrator active.

Implementation: [database functions](../server/minicodebridge/db.py) and
[routes](../server/minicodebridge/__init__.py).
Evidence: [deterministic auth regressions](../tests/test_security_auth.py).

### S06 — recheck authorization at final dispatch admission

**Condition and effect.** Selecting an authorized connection did not account
for authorization changes while a request waited to enter the writer. A
revocation could therefore precede an otherwise unsent mutation.

**Correction.** Immediately before final dispatch admission, the bridge checks
that the selected connection is still current/open and that the browser
session, device and account remain authorized. A request revoked before this
admission point is rejected without being sent. A deterministic test pauses
the writer after connection selection, revokes authorization and verifies that
the socket receives no mutation.

**Precise boundary.** Dispatch admission is the ordering point. An already
admitted, transmitted or upstream-accepted operation is in flight: a subsequent
revocation cannot retract its bytes or undo its effects. A connection change,
send failure, timeout or disconnect can leave delivery unknown. The bridge
does not replay the mutation. Results are still withheld if authorization has
been removed while the request was in progress.

Implementation and evidence: [bridge](../server/minicodebridge/bridge.py),
[final-dispatch regression](../tests/test_security_bridge.py).

### S08 — record mutation intent and outcome without conversation content

The new mutation audit records actor, device, original session identity,
operation, timestamps and upstream status. It records an `unknown` intent
**before dispatch**. Failure to write that intent prevents the mutation.
Successful acknowledgement becomes `accepted`; a non-2xx response becomes
`upstream_error`, which does not falsely promise that upstream performed no
work. Known pre-dispatch failures are `rejected`; uncertain failures remain
`unknown`.

A completion-write failure preserves the original unknown intent and does not
turn a successful remote mutation into an apparent reason to resend it.
Ordinary polling does not create mutation audit rows. Prompts, titles,
directories, model settings, response bodies and credentials are not stored in
this audit.

Retention is **90 days**, with a maximum of **100,000 rows**. Under capacity
pressure the oldest completed entries, including completed unknown outcomes,
can expire earlier. Unfinished intents are retained preferentially; if no
eligible slot can be freed, further mutations fail closed. These retention
limits describe the new mutation audit, not a blanket retention policy for all
existing statistics or account-event tables.

Implementation: [relay audit](../server/minicodebridge/relay_audit.py).
Tests cover intent-before-send, status meanings, absence of content, audit
failure before dispatch, completion failure, retention and capacity in
[relay security tests](../tests/test_security_bridge.py).

### C01 / C02 and additional native workload boundaries

**C01, JSON keys.** Duplicate-key checking previously scanned an accumulating
key list repeatedly. It now sorts a copy of the decoded key bytes and compares
adjacent keys, retaining the original key/value order and duplicate rejection.
Depth, collection and total-message limits remain enforced.

**C02, fragmented WebSockets.** Message assembly now uses a geometrically grown
bounded buffer rather than copying the complete prefix for each fragment. The
connector rejects more than 4,096 data fragments, checks declared sizes before
reading payloads and applies a 15-second deadline once a frame begins. A
fragmented message shares that deadline across continuation/control frames.
Idle receive behavior is restored after message processing. Close codes and
UTF-8 close reasons are validated before any close payload is echoed.

**Additional catalog/header findings.** Legacy connected-provider membership
checks now use sorted byte identifiers and binary lookup. Projected catalogs
and variants have explicit output-size budgets, so a bounded raw catalog
cannot expand into an unbounded generated response. Projection still discards
provider credentials and runtime configuration and fails closed on errors.
HTTP parsing tracks the consumed singleton framing headers directly rather
than repeatedly scanning all previous headers. Duplicate framing headers
remain rejected.

These are availability protections against adversarial peer data. They do not
expand the local API surface or claim general-purpose sandboxing.

Implementation: [JSON](../client/src/bridge/json.ml),
[WebSocket](../client/src/bridge/websocket.ml),
[catalog projection](../client/src/bridge/catalog.ml),
[HTTP transport](../client/src/bridge/transport.ml).
Evidence: [native protocol checks](../client/tests/protocol.ml) and
[actual-binary peer tests](../client/tests/test_security.py), including fragmented
Unicode, interleaved Ping/Pong, empty-continuation flooding, oversized declared
frames, invalid close text and slow fragment delivery.

### C05 and additional database file protections

**C05, connector credentials.** On Linux the connector now synchronizes the
containing directory after the protected temporary file is flushed and renamed.
The existing private-file and atomic-replacement mechanisms remain in place.
The syscall fixture checks the order: temporary-file `fsync`, rename, directory
`fsync`, with no remaining temporary file. The trace requires host support for
`strace`; its execution/skip status is recorded separately in validation.

**Additional SQLite finding.** With a permissive `umask`, the baseline could
create live WAL/SHM files as `0644` before changing only the main database to
`0600`. This is a local confidentiality concern when a pre-existing directory
is traversable by other users. The revised initialization establishes private
main-file permissions **before** SQLite opens it, and protects existing journal
companions as well. Files must be regular, owned by the effective server user
and have one link. Journal symlinks, hardlinks and foreign ownership are
rejected before changing their targets' modes.

These POSIX checks require a trusted directory path and do not claim to secure
attacker-writable ancestors. They are not a Windows ACL or native Windows
execution result.

Implementation: [credential storage](../client/src/bridge/storage.ml),
[SQLite initialization](../server/minicodebridge/db.py).
Evidence: [native storage fixture](../client/tests/test_security.py),
[permissions/link regressions](../tests/test_security_auth.py).

### Additional browser finding — untrusted Markdown expansion

A modest text response containing thousands of list items could create a large
live DOM even though transport-size limits were satisfied. The renderer now
checks input length, line count, line length and markup density before parsing,
and checks generated HTML size/tag count before sanitization and insertion.
Over-budget text remains complete literal text, preserving selection/copying
without the corresponding markup expansion. Normal rich Markdown remains
sanitized; script/HTML inputs stay inert and Markdown images remain explicit
links rather than automatic remote fetches.

Implementation: [Markdown renderer](../server/minicodebridge/static/markdown.mjs).
Evidence: [browser security regressions](../tests/test_security_browser.mjs).
The large-list negative example previously generated 16,385 elements from about
64 KiB of text; its protected result is a single literal text node.

### D01 / D02 / D04 — deployment secrets, recovery and proxy trust

**D01.** The existing-Caddy installer no longer prints the initial administrator
password in its normal completion output. It names the protected credentials
file instead. The regression checks stdout/stderr and the file's private mode.

**D02.** Caddy updates now prepare and validate the candidate before modifying
the bound file, with adaptation-context checks for relative imports/paths.
The update appends the validated site block while retaining the original inode,
as required for existing file bind mounts. A private, synchronized recovery
journal records the original bytes and intended append before the change.
Recovery handles a partial append and can run without Docker; it refuses a
replaced file, symlink or unrelated operator edits.

This is recoverable in-place updating, not an atomic-rename claim for a bound
Caddyfile. Recovery and interrupted-write fixtures are distinct from an actual
container reload or public deployment. Real Caddy CLI adaptation/validation
was also exercised, including relative imports/TLS paths; the exact scope is
recorded in [VALIDATION.md](VALIDATION.md).

**D04.** Forwarded address/scheme/host headers are applied only when the direct
peer belongs to the configured trusted proxy addresses/networks. Untrusted
forwarded headers are removed. Proxy mode with an empty trust boundary fails
at startup; the public host allowlist provides a separate host check. The
existing-Caddy installer records the selected proxy's exact IP addresses, and
the deployment templates require explicit trust configuration. Operators must
maintain that configuration if proxy addresses change and continue to protect
direct backend access.

Implementation: [existing-Caddy installer](../installers/server/deploy_existing_caddy.py),
[proxy middleware](../server/minicodebridge/proxy.py),
[deployment instructions](../installers/server/README.md).
Evidence: [deployment regression tests](../tests/test_security_deployment.py)
and [proxy-boundary tests](../tests/test_security_bridge.py).

### D03 — enforce the verified Werkzeug security floor

The dependency contract now explicitly requires `Werkzeug>=3.1.9,<4`. The
maintainer's [GHSA-g6x2-hccm-hh4m advisory](https://github.com/pallets/werkzeug/security/advisories/GHSA-g6x2-hccm-hh4m)
identifies releases below 3.1.9 as affected by special Windows device names
with an empty NTFS ADS marker passing `safe_join`. On Windows/NTFS, serving
such a path can hang a read. The new lower bound prevents installation of
those affected Werkzeug versions; applicability is conditional on the host
and file-serving path.

This concrete dependency correction is separate from the earlier broader
reproducibility recommendation. This review does **not** claim a complete
hash-locked Python dependency set, immutable Docker image digests, or a
comprehensive vulnerability clearance of every transitive/base-image package.
The project still needs its normal dependency and image update process.
See [pyproject.toml](../pyproject.toml).

## Earlier findings whose scope changed or remains intentional

| Earlier item | Disposition in this security correction |
| --- | --- |
| S07, cost/prompt quotas | No hard monetary cap is claimed. Provider credentials and actual execution are controlled by the local owner/OpenCode installation. Admission limits bound bridge work; provider-side budgets and optional usage policy are separate work. |
| S03, password choice/MFA | Free password choice is preserved. Stronger policy or MFA can be optional product decisions; their absence alone is not treated as an authorization bypass. |
| C03, 4 MiB local HTTP response bound | Retained as a safety boundary. Pagination or clearer handling of oversized individual responses is a compatibility/usability task, not a reason to remove the bound. |
| C04, one in-flight native RPC | Retained because native local HTTP processing is synchronous. The update adds bounded portal admission, not transparent mutation queuing/replay or arbitrary native parallelism. |
| B01 and other UI observations | Markdown resource amplification is corrected here. Broader polling/rendering optimization, model-variant controls and interactive permission/form workflows are not all part of this security change. |
| B05, previously missing features | Appearance/language controls, full selected-session JSON export, reported usage and administrator statistics already exist in the reviewed baseline. They are not listed again as missing security fixes. |
| D03, complete reproducibility | The verified Werkzeug floor is corrected. Full lockfiles and image digest pinning are not represented as completed by this review. |

## Validation and operational boundaries

Evidence combines source review, deterministic concurrency/error injection,
baseline negative controls, server request tests, DOM tests and actual native
Linux peer fixtures. Security fixtures use local controlled services and
synthetic credentials/content. They do not require access to a user's live
OpenCode workspace and do not prove compatibility with every upstream release.

The current complete regression totals, compiler/build identities and any
explicitly skipped checks belong in [VALIDATION.md](VALIDATION.md), rather than
being inferred from test-file presence. The principal repeatable checks are:

```sh
python -m pytest -q tests/test_security_auth.py tests/test_security_bridge.py tests/test_security_deployment.py
npm test
MCB_NATIVE_CLIENT="$PWD/client/build/minicodebridge-agent" \
  python -m unittest discover -s client/tests -p 'test_security.py' -v
```

Use the documented toolchain and freshly built connector for native checks;
setting no native executable causes those tests to skip. The ordinary full
Python/native, JavaScript and browser suites remain part of the validation
procedure in the linked document.

The Linux connector is executed against controlled peers. A Windows
cross-compile does not establish native Windows execution, Schannel/DPAPI
behavior or Windows installation acceptance. No native Windows execution is
claimed for this review. Docker engine execution and live Caddy reload/public
certificate provisioning are likewise not established by the available local
checks. Real Caddy CLI validation is a narrower result.

Existing accounts, signing secrets, original OpenCode identities and pairing
credentials are preserved. Login-attempt and mutation-audit tables are
additive. Both server and connector should be upgraded to obtain the complete
set of independent checks; replacing the connector executable and restarting
with its saved configuration does not require re-pairing.
