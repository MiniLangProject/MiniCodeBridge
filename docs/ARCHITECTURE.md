# Architecture

## Ownership and identity

OpenCode is the authoritative store of projects, sessions, messages, tools and
execution state. MiniCodeBridge provides authenticated access to that service.
It does not fork a conversation into a separately generated cloud chat.

The bridge owns users, browser sessions, short-lived pairing codes and device
registrations. Every device belongs to one user. Browser reads, mutations and
event subscriptions must resolve that ownership server-side. Being a portal
administrator does not implicitly grant access to another user's computers.

The initial server uses SQLite for account/device metadata and a single process
for active WebSocket routing. PostgreSQL and a shared routing backend are future
deployment options, not prerequisites for a personal installation.

```mermaid
flowchart TB
  B[Browser] <-->|HTTPS and events| S[Flask server]
  S --- D[Accounts and device registrations]
  subgraph Local[User computer]
    C[MiniLang connector]
    O[Existing OpenCode service]
    T[Local OpenCode client]
    F[Local projects and history]
    C <-->|Local API| O
    T <--> O
    O <--> F
  end
  C -->|Opens outbound WSS connection| S
```

## Connections and authentication

The browser uses an authenticated session and CSRF tokens for mutations. The
connector redeems a one-time pairing code for a random device credential. The
server stores its digest and accepts it only on connector endpoints. Device
revocation invalidates it and disconnects the active connector.

An outbound TLS connection is sufficient; no incoming port is opened on the
user's computer. The connector only connects to its configured local OpenCode
endpoint. It validates relayed operations independently of the server.

Both endpoints enforce minimal mutation-body schemas as well as route/query
allowlists. A remote create or prompt cannot carry local permission changes,
file attachments, system/tool overrides or additional runtime configuration.
The model, title and text operations exposed by the UI remain supported.

Login throttling persists across restarts and covers both account and source IP.
Administrator writes recheck the acting session and role inside the write
transaction. Forwarded headers are processed only from configured proxy
addresses, with explicit hostname restrictions in supplied deployments.

TLS authenticates the server and encrypts the two transport legs. The Flask
server can see the data it relays. This design does not claim end-to-end
encryption that conceals content from the server operator.

The connector runs as the same operating-system user as OpenCode. This preserves
the correct configuration and permission context. A project filter in the UI is
not an operating-system sandbox: OpenCode retains the local user's permissions.

## One authoritative execution

Requests carry IDs scoped to the current connection. A bridge timeout or socket
loss does not prove that a previously submitted prompt did not execute.
MiniCodeBridge does not automatically retry those operations. The user can read
the session again to establish the outcome.

The first protocol does not offer a durable offline command queue or exactly-once
execution. Requests to offline devices fail explicitly. Local OpenCode controls
concurrent prompts and execution; a portal-only lock cannot coordinate unrelated
terminal input.

One bridge RPC may be in flight per device in this version. The native connector
uses bounded synchronous local HTTP requests; the single-request window ensures
it can handle WebSocket Ping/Pong between them. Browser requests are serialized,
and simultaneous requests from another browser may receive a retryable busy
response. Mutations are never retried automatically.

Separate global/per-user budgets bound live streams and outstanding HTTP relay
waits in the supported 32-thread worker. The default 16 stream plus eight RPC
slots leave eight threads for ordinary HTTP. Password work has a separate
four-operation concurrency ceiling. SSE queues also have a byte budget.
JSON and login/logout form reads share the request budget, so a slow request
body cannot bypass admission by blocking before a relay slot is acquired.

Dispatch admission rechecks current device/session authorization after any
writer wait. The recorded boundary is admission to an in-flight operation:
subsequent revocation cannot retroactively cancel bytes or work already
accepted. Content-free mutation intents are persisted before dispatch with an
initial unknown outcome, then updated on completion. Audit failure after an
upstream result never induces replay.

## Events and resynchronization

OpenCode's current event API is live-only and can lose events on interruption.
Any event connection must therefore be combined with snapshots of session and
message state. The browser refreshes relevant state on reconnection and handles
explicit resynchronization notifications.

The initial connector milestone focuses on request/response transport. If native
OpenCode event forwarding is not active, the browser uses bounded periodic reads
of the selected conversation. That is state refresh, not a claim of lossless
token-by-token event forwarding.

## API compatibility

OpenCode V1 and V2 use different routes and response shapes. The web adapter
discovers capabilities from `/api/info` or `/global/health` and maps operations.
The connector remains a constrained HTTP relay and preserves the exact upstream
response for the adapter. OpenCode changes must be checked against its actual
OpenAPI schema, not inferred from old route names.

## Distribution

The server is Python/Flask. The connector is MiniLang source compiled separately
for Windows x64 and Linux x64. System integration (configuration paths, credential
storage, autostart and installers) is kept separate from bridge protocol logic.

Connector 0.1.3 shares its CLI/network/configuration implementation in
`bridge.agent`. The Windows GUI executable spawns itself as a native worker;
its window procedure only handles user interaction, bounded status reads and
process supervision. Configuration loading and pairing also run in workers,
so an unavailable custom filesystem path or a network request cannot occupy
the window thread. Workers belong to a kill-on-close Job before they are
resumed. Closing the GUI or pressing Stop closes only that owned worker.

Windows parent/worker communication uses inherited anonymous pipes. Status,
safe configuration snapshots and configuration results use explicit bounded
prefixes; prose output cannot turn the lamp green. The worker emits connected
only after a valid authenticated protocol welcome. Passwords and pairing codes
use bounded stdin JSON, never command-line arguments. Before preloading stdin,
the parent verifies the actual fresh-pipe receiving capacity and rejects an
insufficient buffer; the child is resumed only after the write completes. The
optional local password remains in the same per-user DPAPI-protected store,
with a nonempty selected environment variable taking priority. The snapshot
contains no password or device credential. Native Windows configuration reads
check the encrypted file size on the opened handle before allocating a buffer.

Linux systemd integration directly executes the native CLI as the existing
OpenCode user. The user unit and protected environment file are separate from
pairing and conversation storage. Startup at user-manager login is optional;
lingering and the original OpenCode service lifecycle remain host decisions.
Neither workstation integration adds a listening port or changes the portal's
authorization, operation allowlist or no-replay semantics.

References:

- https://opencode.ai/docs/troubleshooting
- https://opencode.ai/docs/build/api
- https://opencode.ai/docs/openapi.json
- https://flask-sock.readthedocs.io/en/latest/web_servers.html
