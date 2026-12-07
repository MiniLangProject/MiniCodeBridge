# Bridge protocol v1

This document defines the connector wire contract used by server
`0.1.0.dev4` and native connector `0.1.1`. All internet-facing
requests use HTTPS and WSS with certificate and hostname verification. Explicit
loopback HTTP is allowed only for development.

The newly exposed model catalog, V2 model selection, rename and delete
operations require connector `0.1.1`. The wire format remains protocol 1.
An existing `0.1.0` connector rejects the new routes under its original
allowlist; upgrade its executable and restart `connect` with the same saved
configuration. No re-pairing, token rotation or database migration is required.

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
{"code":"<one-time-code>","name":"Workstation","platform":"linux-x64","version":"0.1.1"}
```

The response contains `device_id` and `device_token`. Persist the token in
user-private local storage. Do not log it or copy it to a project directory.

## Connection

Connect to `/api/agent/connect` using WebSocket with
`Authorization: Bearer <device_token>` in the upgrade request. Tokens are never
placed in URLs. A connector identifies the protocol after connecting:

```json
{"type":"hello","protocol":1,"version":"0.1.1","platform":"linux-x64"}
```

The authenticated hello refreshes the paired device's version and platform
without changing its ID or credentials. Both fields must be nonempty valid
Unicode without control characters; version is bounded to 64 characters and
platform to 32. Authorization is rechecked atomically at attachment, so a stale
or invalid hello cannot update a revoked device or replace a valid connection.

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

## Allowed operations

Both server and connector independently restrict routes to the implemented health,
project, session, message, model, prompt and stop operations. The browser's V1
and V2 route mapping is recorded in [OpenCode compatibility](OPENCODE_COMPATIBILITY.md).
Permission/form replies will need explicit protocol and UI additions in a later
milestone. Absolute URLs, alternate authorities, path traversal and
configuration/credential routes
are rejected. Local OpenCode authentication is added by the connector; browser
requests cannot supply arbitrary authentication headers.

The protocol does not permit arbitrary TCP proxying or arbitrary shell commands.
Normal OpenCode prompts may still cause tools to run with OpenCode's local
permissions; the bridge does not add an OS sandbox.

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
- The initial connector permits one in-flight request per device. The browser
  serializes its requests; another simultaneous caller receives HTTP 429 rather
  than adding work that could starve the connector's Ping/Pong processing.
- Unknown, expired and mismatched response IDs are not accepted as a result.
- Revocation closes the connection and wakes pending requests.
- A timeout means the outcome may be unknown; it is not permission to resend a
  mutating request.
- The first protocol does not promise exactly-once execution across crashes.
