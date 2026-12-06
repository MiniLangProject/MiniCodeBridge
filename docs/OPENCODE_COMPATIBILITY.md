# OpenCode compatibility

MiniCodeBridge is an independent client of an existing local OpenCode service.
Use the same service and operating-system account as your local OpenCode UI.
The bridge retains the original project, session and message IDs.

## Initial browser adapter

The browser probes `GET /api/info` for OpenCode 2. If the route is absent, it
checks the legacy `GET /global/health` endpoint and uses the OpenCode 1 adapter.
An HTML response from an older web server does not count as a successful V2
probe. Authentication and transport failures are reported; they do not
silently select a different API version.

| Action | OpenCode 1 | OpenCode 2 |
|---|---|---|
| Projects | `GET /project` | `GET /api/project?archived=true` |
| Sessions | `GET /session?directory=…` | `GET /api/session?project=…` |
| History | `GET /session/{id}/message?directory=…` | `GET /api/session/{id}/message` |
| Create session | `POST /session?directory=…` | `POST /api/session`, body includes `location.directory` |
| Send prompt | `POST /session/{id}/prompt_async?directory=…`, text in `parts` | `POST /api/session/{id}/prompt`, body includes `text` |
| Stop execution | `POST /session/{id}/abort?directory=…` | `POST /api/session/{id}/interrupt?resume=false` |

The V2 prompt body uses an optional `msg_…` message ID. The documented API
returns the original item when the same ID is repeated. The bridge never
automatically retries a mutation. On a timeout the browser keeps the draft
and explains that delivery is unconfirmed.

V2 create and prompt responses are acknowledgements. A successful response
does not mean that OpenCode has finished working.

## Pagination and refresh

V2 conversations and history are loaded in pages of 50. The interface exposes
**Load more conversations** and **Load earlier messages** whenever a further
cursor is available. The list count includes a `+` while more conversations
remain. The search field filters conversations already loaded in the browser.

The selected conversation is refreshed every three seconds while the workspace
is visible. The loaded conversation pages refresh every 15 seconds, and the
project list every 30 seconds. Updates forwarded over the bridge's SSE endpoint
can trigger earlier reads. Refreshes are coalesced per collection and scoped
to the currently selected computer/project/chat; late replies from a previous
selection cannot replace the current view.

All browser requests to one computer share a serial queue. A read that becomes
stale while waiting is discarded before dispatch. A request already sent keeps
its queue slot until the transport finishes, because changing the selected
conversation cannot cancel a request already running on the computer. Mutations
are sent once and are never automatically replayed. The initial native connector
handles one request at a time; a competing browser can receive a busy response
and must try the action again explicitly.

Each refresh replaces the previously loaded pages with an authoritative
snapshot, including removals and changed message parts. On reconnect/resync
the view reloads the history. The initial native connector may use polling
without subscribing to OpenCode's event feed; the UI therefore does not promise
token-by-token streaming.

## Rendering and current boundaries

The initial UI renders both legacy `info`/`parts` messages and V2 `type`/`content`
messages. Text and fenced code are rendered as text nodes. Tool calls show
their structured inputs, outputs and status in expandable sections. Unknown
parts and conversation events remain inspectable as structured text.

This is not yet a complete replacement for every OpenCode UI feature:

- The first UI does not provide permission/form approval controls.
- File attachments are identified but are not downloaded or uploaded.
- Model selection, plugin UI panels, terminals, diffs, renaming, archiving and
  deleting sessions need dedicated UI controls.
- Markdown is displayed safely as text with code fences; full Markdown
  formatting and syntax highlighting are not included yet.
- No offline transcript copy is kept on the server.

OpenCode 2 currently describes several endpoints as experimental. Adapter tests
exercise the expected request/response shapes; they are not a guarantee of
compatibility with every installed OpenCode release. Record actual service
versions during integration testing.

## Primary references

- [Current OpenCode HTTP API](https://opencode.ai/docs/build/api)
- [Current OpenAPI document](https://opencode.ai/docs/openapi.json), checked
  2026-12-06. In particular, V2 `interrupt` takes `resume` in the query.
- [Official client examples](https://opencode.ai/docs/build/client/)
- [OpenCode 1 documentation](https://opencode.ai/v1/docs)

The JavaScript adapter is in
`server/minicodebridge/static/opencode.mjs`. Run its regression checks with:

    node --test tests/test_opencode.mjs
