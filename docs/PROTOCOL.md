# Bridge protocol v1

This document defines the connector wire contract used by server
`0.1.0.dev20` and native connector `0.1.9`. All internet-facing
requests use HTTPS and WSS with certificate and hostname verification. Explicit
loopback HTTP is allowed only for development.

Model catalogs, V2 model selection, rename and delete were introduced in
connector `0.1.1`. Connector `0.1.2` independently restricts all mutation bodies
and adds parsing/transport resource protections. Upgrade its executable and
restart `connect` with the same saved configuration. The wire format remains
protocol 1; re-pairing and token rotation are not required. The server creates
additional login-throttle and content-free audit tables automatically.

Connector `0.1.3` adds workstation integration without changing this network
protocol. The Windows tray owns a native worker and receives bounded local
status/configuration messages through anonymous pipes; those messages are not
portal RPC operations. Linux uses the same connector as a systemd user service.
The green tray state is emitted only after the protocol welcome below.

Connector `0.1.4` adds an optional read-only monitoring command and independent
allowlisting for automation inspection and pause/resume. Hello/welcome and
protocol number remain unchanged. Servers send monitoring only to a validated
stable connector version at least `0.1.4`; older connectors continue relaying
their existing operations. Older servers never request the new sample.

Connector `0.1.6` independently allowlists existing OpenCode 1 question replies
and OpenCode 2 form replies/cancellation. The portal polls their authoritative
pending state; the wire protocol and saved pairing remain unchanged.

Connector `0.1.7` adds the optional `services` hello field and a separately
validated `codex` request type. Upgrade the server first: older strict hello
validators reject the additional field. The new server accepts old hellos as
OpenCode-only. The computer's identity and protocol number remain unchanged.

## Pairing

An authenticated browser creates a pairing code with
`POST /api/pairing-codes` and its `X-CSRF-Token` header. The code belongs to that
browser's user, expires after ten minutes, and may be redeemed only once.

The connector sends:

```http
POST /api/agent/register
Content-Type: application/json
```

```json
{"code":"<one-time-code>","name":"Workstation","platform":"linux-x64","version":"0.1.4"}
```

The response contains `device_id` and `device_token`. Persist the token in
user-private local storage. Do not log it or copy it to a project directory.

`GET /api/devices` lists only the authenticated owner's non-revoked computers,
including those currently offline. Revoking a computer removes it from this
directory immediately, including entries revoked before the server update.
Its stored identity, audit records and retained monitoring history remain;
the old token stays invalid and owner access to its relay/events/monitoring
endpoints returns HTTP 410. Other accounts continue receiving HTTP 404.
Pairing again can reuse the display name but creates a new ID and token.

## Connection

Connect to `/api/agent/connect` using WebSocket with
`Authorization: Bearer <device_token>` in the upgrade request. Tokens are never
placed in URLs. A connector identifies the protocol after connecting:

```json
{"type":"hello","protocol":1,"version":"0.1.7","platform":"linux-x64","services":["opencode","codex"]}
```

The authenticated hello refreshes the paired device's version and platform
without changing its ID or credentials. Both fields must be nonempty valid
Unicode without control characters; version is bounded to 64 characters and
platform to 32. Authorization is rechecked atomically at attachment, so a stale
or invalid hello cannot update a revoked device or replace a valid connection.
`services`, when present, contains one or both of `opencode` and `codex`, with
no duplicates or unknown values. It is authenticated connector capability
metadata. The server persists it for offline display and also checks the active
connection's capabilities at dispatch. An unavailable service fails explicitly;
its requests are never redirected to the other service.

The server acknowledges:

```json
{"type":"welcome","protocol":1}
```

Transport Ping/Pong maintains a live WebSocket. A connector may also send
`{"type":"heartbeat"}`. Reconnecting creates a fresh connection context. Old
request IDs must not be re-executed automatically.

## Request and response

The server sends an allowlisted relative local OpenCode request:

```json
{"type":"request","id":"<request-id>","method":"GET","path":"/api/project","body":null}
```

`body` is either null or a JSON-encoded **string** containing the upstream
request object. Both endpoints validate the envelope, operation and any
operation-specific body constraints. Duplicate JSON object keys in request
bodies are rejected.
GET and DELETE requests must use a null body.

The connector returns:

```json
{"type":"response","id":"<request-id>","status":200,"body":"{\"data\":[]}"}
```

The response `body` is the upstream body as a string, except that model catalogs
are projected on the computer as described below. `status` is the upstream
HTTP status, or a bridge failure status when an operation cannot be relayed
safely. Empty bodies, including successful HTTP 204 acknowledgements, are valid.
The server correlates it with a pending request on the same connection. It does
not accept responses from a different device or obsolete connection.

The browser invokes this with `POST /api/devices/<id>/request`, using its browser
session and CSRF header. Its response is `{ "status": 200, "body": "..." }`.
The outer HTTP response describes bridge transport; the `status` property
describes the local OpenCode response.

The connector also removes embedded attachment bytes from the relayed body.
OpenCode stores some tool results as JSON strings such as
`"uri":"data:image/png;base64,<payload>"`. When such a string ends with at least
1024 base64 characters after `data:<type>;base64,`, the connector deletes only
those payload characters and keeps the JSON string, so the field becomes
`"uri":"data:image/png;base64,"`. Separate name/MIME fields, all other body
content and short data URIs remain unchanged. This keeps image-heavy message
pages below the **4 MiB** response body and **8 MiB** complete-message bounds
(documented in [Failure semantics](#failure-semantics)) that would otherwise
close the device connection. The OpenCode record on the computer is not
modified, and the browser receives no encoded attachment bytes while reading
history.

The **single original message** route is the only exception: after an explicit
click on a record that carries such a stripped marker, the browser requests that
one message and receives its original payload. See
[One original message and its attachments](#one-original-message-and-its-attachments).

## Codex service

The authenticated owner invokes `POST /api/devices/<id>/codex` with the same
CSRF header as other relay mutations and an object containing `method` and
`params`. Unknown fields, methods and parameter shapes fail before dispatch.
The server sends:

```json
{"type":"codex","id":"<bridge-request-id>","method":"thread/read","params":"{\"threadId\":\"<original-thread-id>\",\"includeTurns\":true}"}
```

`params` is a strictly parsed JSON object encoded as a string, at most 1 MiB.
The native response uses the existing `response` envelope; successful `body`
contains the projected JSON-RPC result, not a browser-selectable RPC ID. The
browser receives `{status, body}`. Both services share the same one-in-flight
device window and bounded owner/global budgets.

| Operations | Exposed behavior |
| --- | --- |
| `project/list`, `project/read` | Original project inventory and selected public fields |
| `thread/list`, `thread/read`, `thread/turns/list`, `thread/items/list`, `thread/items/read`, `thread/loaded/list` | Bounded original history, pagination and loaded state |
| `thread/resume`, `thread/unsubscribe` | Attach/detach the original thread; no caller-supplied runtime overrides |
| `thread/start` | New local thread with required explicit absolute cwd and optional project/model |
| `thread/name/set`, `thread/delete` | Original thread mutation |
| `turn/start`, `turn/steer`, `turn/interrupt` | Plain-text input, optional model/reasoning choice, exact original turn interruption |
| `model/list` | Projected model catalogue |
| `environment/info`, `environment/status` | Display/status of an original environment |
| `bridge/status` | Native adapter connection status, without authentication data |
| `bridge/requests/list`, `bridge/requests/respond` | Generation/thread-bound pending callback inventory and explicit reply |

The exact allowed optional parameters are in `server/minicodebridge/codex.py`
and independently in `client/src/bridge/codex_policy.ml`. IDs are bounded
ASCII letters/digits/underscores/hyphens (128 characters); original UUID IDs
are supported. Page limits are 1–500; opaque cursors and directories are at
most 4096 UTF-8 bytes. Caller-supplied executable/socket/authentication,
environment selection, sandbox, permission policy, shell/filesystem commands,
raw configuration, attachments and unsupported RPCs are rejected.

New local threads use the connector-verified reserved `local` environment and
the explicit native directory; URL/UNC/relative directory targets are not
accepted. Loaded thread environments are checked before continuation. Unknown
cold contexts require opening the thread in the intended Codex environment;
read-only history remains available. The upstream API does not expose an
atomic expected-environment/generation condition against concurrent local
context changes. See [execution scope](CODEX_COMPATIBILITY.md#local-and-remote-execution).

The native child command is locally configured `codex app-server proxy`,
optionally with `--sock`. Its pipes carry a WebSocket byte stream after HTTP
Upgrade. The connector initializes with `experimentalApi: true` and
`requiredHumanApproval: true`. It never starts a replacement daemon, sends
arbitrary browser-provided arguments or exposes the control socket remotely.

`bridge/requests/list` returns `{data:[{requestId,method,params,threadId,turnId}]}`.
The opaque request ID is scoped to the current native connection generation.
At most 64 outstanding callbacks, 256 KiB per callback and 1 MiB combined
callback data are retained. The connector binds an answer to the original
JSON-RPC ID value **and type**, method, thread/turn and pending parameters.
Replies use `bridge/requests/respond` with `{threadId,requestId,response}`.
Only original question answers, bounded supported primitive forms, explicit
one-time command/file decisions and empty turn-scoped permission denial are
accepted. Session-wide grants and policy amendments are never accepted.

After one local write, `{resolved:true,delivery:"sent"}` means forwarded, not
execution completion. On lost acknowledgement the outcome remains unknown;
answers and approvals are not replayed. A new connection invalidates old
request tokens. Attaching a loaded original thread lets Codex replay its
outstanding server requests; resolved events and authoritative refresh remove
requests completed in another client.

Mutations use content-free `codex_*` audit operations; original thread ID and
outcome are retained, never prompts, form answers or approval payloads.
Observation statistics namespace Codex IDs separately from OpenCode IDs.
Stored host agent counts/history remain OpenCode-specific in this version.

## Allowed operations

Both server and connector independently restrict routes to the implemented health,
project, session, message, model, prompt, stop, question/form and automation inspection/control
operations. The browser's V1
and V2 route mapping is recorded in [OpenCode compatibility](OPENCODE_COMPATIBILITY.md).
Separate permission-policy endpoints remain outside this allowlist.
Absolute URLs, alternate authorities, path traversal and
configuration/credential routes
are rejected. Local OpenCode authentication is added by the connector; browser
requests cannot supply arbitrary authentication headers.

The protocol does not permit arbitrary TCP proxying or arbitrary shell commands.
Normal OpenCode prompts may still cause tools to run with OpenCode's local
permissions; the bridge does not add an OS sandbox.

### Existing questions and forms

Only existing requests can be read, answered or cancelled. No form-creation
route or undocumented global-session mutation is exposed.

| Method | Route | Query | Body |
| --- | --- | --- | --- |
| GET | `/question` | Optional `directory` | null |
| POST | `/question/{questionID}/reply` | Optional `directory` | Exactly `{answers: string[][]}` |
| POST | `/question/{questionID}/reject` | Optional `directory` | null |
| GET | `/api/form` | Optional `location[directory]` | null |
| GET | `/api/session/{sessionID}/form` | None | null |
| GET | `/api/session/{sessionID}/form/{formID}` | None | null |
| POST | `/api/session/{sessionID}/form/{formID}/reply` | None | Exactly `{answer: {...}}` |
| DELETE | `/api/session/{sessionID}/form/{formID}` | None | null |

All path IDs contain only ASCII letters, digits, underscores and hyphens, with
a 128-character limit. Legacy request IDs begin with `que`; V2 session IDs
begin with `ses`, and form IDs begin with `frm_` followed by a nonempty suffix.
The upstream temporary `global` session sentinel is not a conversation target.
Directories are nonblank, control-free and at most 4096 UTF-8 bytes. Duplicate
queries, extra fields, alternate routes and encoded path segments are rejected
independently by server and connector.

V1 answers preserve question order, with up to 64 question arrays and up to 128
strings in each. V2 answers have up to 64 original field keys; keys are nonempty,
control-free and at most 128 UTF-8 bytes. Values may be strings, booleans,
numbers or arrays of up to 128 strings. Nested objects, null and other array
types are rejected. Each answer string is at most 65536 UTF-8 bytes; empty
strings, Unicode, tabs and newlines are retained. The whole encoded JSON body
remains limited to 1 MiB. Duplicate keys and invalid Unicode remain forbidden.

Form numbers must be finite and within ±9007199254740991. Decimal/exponent
spelling is checked without binary floating-point rounding at the boundary,
and the original body is forwarded unchanged. Decimal-token parsing is enabled
only for V2 form replies (and the existing model-catalog projection); ordinary
wire parsing keeps its integer restrictions. OpenCode validates the actual
field definitions, options, required values and conditions on submission.

V1 reply/reject success returns JSON `true`; V2 reply/cancel may return an empty
HTTP 204. A request already settled elsewhere is reconciled from its pending
list or V2 detail state. A 400/404/409 response remains an upstream response,
not an instruction to resend. Lost acknowledgements never trigger another
mutation automatically. Every explicit reply/cancel uses the existing owner,
CSRF, revocation and dispatch checks. The audit records `question_reply`,
`question_reject`, `form_reply` or `form_cancel`, without the question text,
answer contents or field keys. V2 records the original owning session ID;
the legacy question ID is not mislabelled as a session ID.

### Existing automations

The approved automation surface is deliberately limited to inspection and
pause/resume of an existing definition:

| Method | Route | Query | Body |
| --- | --- | --- | --- |
| GET | `/api/experimental/automation` | Optional `directory`, `sessionID` | null |
| GET | `/api/experimental/automation/{id}` | None | null |
| POST | `/api/experimental/automation/{id}/pause` | None | null or exactly `{}` |
| POST | `/api/experimental/automation/{id}/resume` | None | null or exactly `{}` |

Identifiers match `aut_[A-Za-z0-9_-]{1,124}` and have at most 128 characters.
The optional list directory is nonblank, control-free and at most 4096 UTF-8
bytes. Duplicate queries, additional fields, malformed JSON and other
automation routes are rejected independently by the server and connector.
Create, delete, run-now and definition updates are not permitted. Both control
responses contain the authoritative `data` record; an accepted HTTP response
does not claim that scheduled model/tool work has finished.

Pause/resume use the existing content-free mutation audit as
`automation_pause`/`automation_resume`. The audit does not record the automation
definition, prompt, code, shell command or output. Unknown delivery is never
automatically retried.

### Creation, prompts and stopping

Every mutation has a minimal body schema, checked independently on both ends.
Unknown fields are rejected, including permission/ruleset changes, agent or
system overrides, file attachments, tool options, synthetic-message metadata
and alternate delivery controls. Existing conversations retain their local
OpenCode permissions; the bridge does not rewrite them.

| Operation | Exact supported body fields |
| --- | --- |
| V1 create | Object with optional `title` |
| V2 create | Object with optional `title` and `location: {directory}` |
| V1 prompt/message | `parts`: 1–256 objects containing exactly `{type: "text", text}`; optional `model: {providerID, modelID}`, `variant` and `messageID` |
| V2 prompt | Required `text`; optional `id` |
| V1 abort / V2 interrupt | Null body or exactly `{}` |

Text is nonempty valid Unicode, with newlines/tabs preserved, within the 1 MiB
encoded request-body limit. Message IDs start with `msg_`, contain at least one
following ASCII letter/digit/underscore/hyphen, and total at most 128 characters.
Titles and directory values are nonblank, control-free and at most 4096 UTF-8
bytes. Model/variant values use the existing 1024-byte limit. Duplicate keys,
non-JSON numeric values and malformed Unicode are rejected.

V1 POST queries permit only `directory`. V2 POST queries are empty except that
interrupt optionally permits `resume=false`. `resume=true` is not a stop
operation and is not exposed. The existing model-change and rename schemas
below remain unchanged.

### One original message and its attachments

Message pages relayed for reading remove embedded base64 payloads (see above).
To show an image a conversation already contains, the browser reads exactly one
original message after an explicit click; this is the only route whose response
keeps those payloads.

| API | Route | Allowed query | Body |
| --- | --- | --- | --- |
| OpenCode 1 | `GET /session/{sessionID}/message/{messageID}` | Optional `directory` | null |
| OpenCode 2 | `GET /api/session/{sessionID}/message/{messageID}` | None | null |

`messageID` matches `msg_[A-Za-z0-9_-]{1,124}`. Collections, subpaths, encoded
segments, mutations and additional query parameters are rejected independently
by the server and the connector. The response is the original message
(`{info, parts}` for OpenCode 1, `{data: ...}` for OpenCode 2) and remains within
the existing 4 MiB response-body bound. The browser shows only `data:` images
from that record; remote image URLs, arbitrary HTML and every other attachment
type stay unrendered. Rendering history never issues this request.

### Model catalogs

| API | Route | Allowed query |
| --- | --- | --- |
| OpenCode 1 | `GET /provider` | Optional `directory` only |
| OpenCode 2 | `GET /api/model` | Optional `location[directory]` only |

Both requests have a null body. The V2 endpoint uses the upstream default chat
model type; the bridge does not expose a `types` query. Duplicate query keys,
unknown keys and control characters are rejected. Directory values are URL
encoded and retained, including Windows paths.

Raw catalogs may contain provider credentials, headers, settings, options or
custom request bodies. The native connector projects each catalog **before
transmitting it to the server**. It sends a common response shape:

```json
{"data":[{"id":"model-alias","providerID":"provider-id","name":"Model name","enabled":true,"variants":["variant-id"]}]}
```

Only those display fields are included. Disabled/non-chat models are omitted;
V1 models are restricted to providers listed as connected by OpenCode. An absent
or invalid display name falls back to the selectable model ID. Variant values
are IDs, without their configuration. Credentials, headers, options, costs,
upstream model IDs and all other raw catalog fields are discarded.

The local HTTP body remains bounded to 4 MiB. Catalog parsing has a maximum
nesting depth of 16 and at most 16384 items per collection, separately from the
smaller wire-envelope collection limit. A malformed catalog produces status
502 and the error `model_catalog_invalid`; it never falls back to forwarding
the raw body. Upstream catalog failures retain their HTTP status with a generic
`model_catalog_unavailable` body instead of raw provider error text.

### Session model selection

OpenCode 2 accepts:

```http
POST /api/session/<session-id>/model
```

The body string must encode exactly this shape:

```json
{"model":{"id":"model-alias","providerID":"provider-id","variant":"optional-variant-id"}}
```

`id` and `providerID` are required; `variant` may be omitted. Each value must be
nonempty, not all spaces, at most 1024 UTF-8 bytes, and free of control characters.
No additional fields or query parameters are allowed. `id` is the catalog's
selectable ID, not an upstream backend `modelID`. The change is saved in local
`session.model` for the next model call. HTTP 204 with an empty body is a valid
success, after which the browser rereads the session.

OpenCode 1 has no corresponding session-default operation in this adapter. Its
next prompt carries `model: {providerID, modelID}` in the existing
`POST /session/<session-id>/prompt_async?directory=…` body; an optional `variant`
is at the top level. The browser's choice persists only in that page's memory
and applies to later prompts until changed or reloaded. It does not update
global OpenCode configuration.

### Session renaming and deletion

| Operation | OpenCode 1 | OpenCode 2 |
| --- | --- | --- |
| Rename | `PATCH /session/<session-id>?directory=…` | `PATCH /api/session/<session-id>` |
| Delete | `DELETE /session/<session-id>?directory=…` | `DELETE /api/session/<session-id>` |

Legacy routes allow only the optional `directory` query. V2 routes allow no
query parameters. Session IDs contain 1–128 ASCII letters, digits, underscores
or hyphens; encoded path segments and traversal are not accepted.

A rename body string must encode exactly `{"title":"New title"}`. The title
must be nonempty, not all spaces, contain no control characters, and occupy at
most 4096 UTF-8 bytes. Extra fields are rejected, including upstream permission,
archive and other session settings. A DELETE must have a null body. These body
rules are enforced independently on the server and connector.

The browser asks for confirmation before deleting, naming the selected local
session and explaining that its chat history and descendant sessions are also
removed. This is an actual OpenCode deletion; the bridge has no undo. V1 rename
returns the updated session and deletion returns a boolean. V2 rename and
deletion can succeed with HTTP 204 and no body. In every case, the browser checks
the response status and refreshes authoritative state.

All three mutations use the existing owner-authorized, CSRF-protected browser
relay. A disconnect or timeout does not cause automatic replay. The caller must
read OpenCode's current state before retrying an unconfirmed operation.

## Computer monitoring

The server uses the authenticated connector channel; browsers cannot supply
paths or commands for host collection:

```json
{"type":"monitor","id":"<request-id>","schema":1}
```

The command permits only these three fields. Its nonce belongs to one live
connection. At most one sample request is pending, approximately once every
15 seconds; a pending chat request takes precedence. No new worker thread or
unbounded background queue is introduced. The native collector bounds local
OpenCode metadata reads and returns independently available host values even
when OpenCode is unavailable.

```json
{
  "type": "telemetry",
  "id": "<request-id>",
  "sample": {
    "cpu_percent": 37,
    "memory_total_bytes": 34359738368,
    "memory_available_bytes": 12884901888,
    "agents_available": true,
    "agents_complete": true,
    "agents": [
      {"id":"ses_example","project_id":"project_example","directory":"/work/example","name":"Example task","state":"running","parent_id":null}
    ],
    "agent_total": 1,
    "volumes": [{"id":"local-volume-id","path":"/work","total_bytes":1099511627776,"available_bytes":549755813888}],
    "errors": []
  }
}
```

CPU is an integer percentage or null; the first interval is unknown. Memory
counts may be null independently. Byte counts and totals must be nonnegative
safe JSON integers; available capacity cannot exceed reported total capacity.
Missing information is never represented by a fabricated zero.

There are at most 128 active-agent records and eight volume records. Agent IDs,
project IDs and parent IDs have a 128-byte UTF-8 limit, names 256, directories
4096, volume IDs 256 and volume paths 4096. Metadata fields may be null when
their bounded enrichment is incomplete. Agent state is `busy`, `retry` or
`running`; idle history is not part of this inventory. A known total may exceed
the displayed records, in which case `agents_complete` is false. A complete
snapshot must account for every reported active agent.

The whole telemetry message is limited to 96 KiB. Unknown fields, duplicate
identities, invalid types, unsupported schema or mismatched/repeated response
nonces are rejected. Errors are at most 16 fixed codes, never raw local HTTP
bodies or OS exception text. Replacement connections and revocation cannot
authorize a late sample from an obsolete connection.

`GET /api/devices/{id}/monitoring?hours=1|24|168` is available only to the owning
browser account. Responses contain the latest sample, server receipt time,
online/support/stale status and bounded numeric history. No browser mutation
endpoint starts collection. Samples become stale after 45 seconds or whenever
the connection is unavailable. History uses one sample per minute, seven-day
retention and bounded global storage; display buckets are 60, 300 or 900
seconds. Sample timestamps retain their actual receipt time. Gaps are not
interpolated as activity or zero consumption. Latest detail snapshots are
separately bounded to 512 computers globally; the oldest are pruned when the
ceiling is reached. Expired records are cleaned up when a new sample arrives.

Historical summaries retain CPU/RAM, total agents, aggregate project/state
counts and volume capacity. Individual session IDs, session names, prompts and
message contents are excluded. Aggregate series identifiers are hashed and
labels are bounded. Database capture failure affects monitoring freshness and
coverage, without replaying or failing an already accepted chat mutation.

Server 0.1.0.dev13 additionally exposes `agent_observed` in history and computer
summaries: the number of validated agent rows, or null when collection is
unavailable. This is a lower bound when `agent_total` is null, not an inferred
global total. Older history without this additive field uses the sum of its
validated project counts as the observed lower bound. Computer summaries also
include `agent_projects` (the same bounded project/state aggregates as history)
and the sample's fixed diagnostic `errors`. They contain no session IDs,
session titles or full project paths. The original telemetry schema stays 1;
no database migration or extra connector command is required.

## Event envelope

The reserved event envelope is:

```json
{"type":"event","payload":"{\"type\":\"session.updated\",\"properties\":{}}"}
```

An authenticated owner can receive relayed events over
`GET /api/devices/<id>/events` as server-sent events. Buffer loss and reconnection
require a state refresh. The event names above are illustrative; native event
payloads retain the actual upstream OpenCode format.

## Failure semantics

- An offline device is not a request queue.
- Requests and responses have finite size and time limits.
- The connector permits one in-flight request per device. The browser serializes
  its requests. The server admits up to three additional callers to a bounded
  FIFO for that live connection, within the global/per-user request budgets.
  Queueing, writer admission and the response share one monotonic deadline
  (30 seconds by default); expired unsent work is removed before dispatch.
  Queue overflow or admission expiry returns HTTP 429 without sending the work.
- Unknown, expired and mismatched response IDs are not accepted as a result.
- Revocation closes the connection and wakes pending and queued requests.
- A timeout after dispatch means the outcome may be unknown; it is not
  permission to resend a mutating request. The connection is closed before
  queued work can proceed. Unsent work is never moved to a replacement socket.
- The first protocol does not promise exactly-once execution across crashes.

The supported 32-thread server admits at most 16 combined SSE/WebSocket streams
and eight outstanding relay HTTP requests, with per-user limits of eight and
four respectively. Two simultaneous agent handshakes per device allow a
replacement connection while preventing unlimited hello waits. Admission occurs
before WebSocket upgrade. Slow SSE consumers have both a 32-event and 4 MiB
serialized-payload queue budget; overflow requests an authoritative resync.

Body reads share the eight-slot request budget and are admitted before reading,
including registration and export metadata. API CSRF checks do not parse forms;
the login/logout forms have bounded reads of their own under the same budget.

Authorization is checked again at final RPC dispatch admission, after waiting
for a writer. A later revocation cannot undo a mutation already admitted or
accepted upstream; transport uncertainty still requires reading local state.
Mutation intent and outcome are audited without request bodies or query values.

Connectors `0.1.2` and later accept at most 4096 data fragments per WebSocket message,
subject to the existing 8 MiB complete-message bound. Once a frame begins, an
absolute 15-second deadline bounds that frame and any continuation sequence;
interleaved control frames do not extend it. Idle waiting remains separate.
