# Bridge protocol v1

This document defines the first connector wire contract. All internet-facing
requests use HTTPS and WSS with certificate and hostname verification. Explicit
loopback HTTP is allowed only for development.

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
{"code":"<one-time-code>","name":"Workstation","platform":"linux-x64","version":"0.1.0"}
```

The response contains `device_id` and `device_token`. Persist the token in
user-private local storage. Do not log it or copy it to a project directory.

## Connection

Connect to `/api/agent/connect` using WebSocket with
`Authorization: Bearer <device_token>` in the upgrade request. Tokens are never
placed in URLs. A connector identifies the protocol after connecting:

```json
{"type":"hello","protocol":1,"version":"0.1.0","platform":"linux-x64"}
```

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
request body. This keeps the connector independent of OpenCode's schema.

The connector returns:

```json
{"type":"response","id":"<request-id>","status":200,"body":"{\"data\":[]}"}
```

The response `body` is the complete upstream body as a string. `status` is the
upstream HTTP status (or a bridge failure status when OpenCode is unreachable).
The server correlates it with a pending request on the same connection. It does
not accept responses from a different device or obsolete connection.

The browser invokes this with `POST /api/devices/<id>/request`, using its browser
session and CSRF header. Its response is `{ "status": 200, "body": "..." }`.
The outer HTTP response describes bridge transport; the `status` property
describes the local OpenCode response.

## Allowed operations

Both server and connector independently restrict routes to the implemented health,
project, session, message, prompt and stop operations. Permission/form replies
will need explicit protocol and UI additions in a later milestone. Absolute
URLs, alternate authorities, path traversal and configuration/credential routes
are rejected. Local OpenCode authentication is added by the connector; browser
requests cannot supply arbitrary authentication headers.

The protocol does not permit arbitrary TCP proxying or arbitrary shell commands.
Normal OpenCode prompts may still cause tools to run with OpenCode's local
permissions; the bridge does not add an OS sandbox.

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
