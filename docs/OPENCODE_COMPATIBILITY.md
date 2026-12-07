# OpenCode compatibility

MiniCodeBridge is an independent client of an existing local OpenCode service.
Use the same service and operating-system account as your local OpenCode UI.
The bridge retains the original project, session and message IDs.

## Browser adapter

This document describes server `0.1.0.dev4` with native connector `0.1.1`.
The newer connector is required for model catalogs, model selection, renaming
and deletion. Upgrading keeps the existing pairing and database; the wire
protocol remains version 1.

The browser probes `GET /api/info` for OpenCode 2. If the route is absent, it
checks the legacy `GET /global/health` endpoint and uses the OpenCode 1 adapter.
An HTML response from an older web server does not count as a successful V2
probe. Authentication and transport failures are reported; they do not
silently select a different API version.

| Action | OpenCode 1 | OpenCode 2 |
|---|---|---|
| Projects | `GET /project` | `GET /api/project?archived=true` |
| Sessions | `GET /session?directory=…` | `GET /api/session?project=…` |
| Session state | `GET /session/{id}?directory=…` | `GET /api/session/{id}` |
| History | `GET /session/{id}/message?directory=…` | `GET /api/session/{id}/message` |
| Models | `GET /provider?directory=…` | `GET /api/model?location[directory]=…` |
| Create session | `POST /session?directory=…` | `POST /api/session`, body includes `location.directory` |
| Send prompt | `POST /session/{id}/prompt_async?directory=…`, text in `parts` | `POST /api/session/{id}/prompt`, body includes `text` |
| Select model | `model: {providerID, modelID}` on the next prompt | `POST /api/session/{id}/model`, body `{model: {id, providerID, variant?}}` |
| Rename | `PATCH /session/{id}?directory=…`, body `{title}` | `PATCH /api/session/{id}`, body `{title}` |
| Delete session and descendants | `DELETE /session/{id}?directory=…` | `DELETE /api/session/{id}` |
| Stop execution | `POST /session/{id}/abort?directory=…` | `POST /api/session/{id}/interrupt?resume=false` |

The V2 prompt body uses an optional `msg_…` message ID. The documented API
returns the original item when the same ID is repeated. The bridge never
automatically retries a mutation. On a timeout the browser keeps the draft
and explains that delivery is unconfirmed.

V2 create and prompt responses are acknowledgements. A successful response
does not mean that OpenCode has finished working.

## Model display and selection

The composer loads the selected project's model catalog from local OpenCode.
Choices are grouped by provider. If no model is explicitly selected, the
interface says **OpenCode default** and reports the last-used model from history
when available. Historical response headers show the model/provider supplied
by that message; a current selection does not relabel old responses.

For **OpenCode 2**, choosing a model updates the authoritative `session.model`
through the dedicated endpoint. It applies to the next model call, including
subsequent activity in the same local session. The browser rereads session state
to pick up changes made elsewhere. The reference uses the catalog's selectable
`id`, not a model's upstream `modelID`. A successful model change, rename or
deletion can return HTTP 204 with no body.

For **OpenCode 1**, the picker is a prompt override in this browser. The next
message carries `model: {providerID, modelID}`; the choice remains in this page's
memory for later messages until changed or the page is reloaded. Choosing
**OpenCode default** omits the override. This does not mutate a global setting
or persist a default model on the local session. The last-used model from
history is distinct from this pending choice. If a variant is supplied through
the adapter, V1 puts `variant` at the prompt's top level; V2 includes it inside
the model reference.

The native connector reduces both catalog responses to display fields before
they leave the computer: `id`, `providerID`, `name`, `enabled`, and variant IDs.
It omits disabled/non-chat models and V1 providers that are not connected.
Provider secrets, headers, options, custom request bodies, costs and upstream
model IDs are not included. Catalog errors use generic bodies. Configure
providers in local OpenCode, then use the model refresh control in the browser.

## Renaming and deleting conversations

**Rename** in the header changes the actual local session title. The bridge
only accepts `{title}` for this operation, even though upstream PATCH endpoints
can support other settings. Titles must be nonempty, contain no control
characters, and fit in 4096 UTF-8 bytes.

**Delete** opens a confirmation dialog naming the selected conversation and
warning that its chat history and child conversations will be removed. Both
API versions delete descendant sessions as well. This is a local OpenCode
deletion with no bridge undo. The browser removes the affected loaded entries
after a confirmed success and refreshes the session list.

Model changes, renames and deletions follow the same no-replay rule as prompts.
After a timeout or disconnect, first reread the local state: the operation may
already have taken effect. Existing device ownership and CSRF checks apply.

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

The UI renders both legacy `info`/`parts` messages and V2 `type`/`content`
messages. Markdown supports headings, paragraphs, emphasis, links, lists,
read-only task checkboxes, tables, blockquotes, inline code and fenced code.
Messages can copy their visible source Markdown; code fences have a separate
copy button and language label. Code syntax highlighting is not included.

Consecutive assistant records share a header, and adjacent reasoning, tool
calls and status events form a compact expandable activity section. Running and
failed activity remains visible in its summary. Tool details include structured
inputs and both V1 `state.output` and V2 `state.content`. Unknown parts and
events remain inspectable as text. Visual grouping keeps original record IDs
and order; it does not combine or change messages in OpenCode. Open/closed
activity state is retained during polling.

Marked and DOMPurify are vendored and served by Flask without a runtime CDN.
Raw HTML in Markdown is escaped and generated markup is sanitized. Only safe
link schemes are clickable; images are shown as explicit links and are not
fetched automatically. See [the vendored dependencies](../server/minicodebridge/static/vendor/README.md).

This is not yet a complete replacement for every OpenCode UI feature:

- The UI does not provide permission/form approval controls.
- File attachments are identified but are not downloaded or uploaded.
- Provider configuration, a separate model-variant selector, and resetting an
  explicit V2 session model to its default are not exposed in the browser.
- Plugin UI panels, terminals, rich diffs and archiving need dedicated controls;
  child-session navigation is not a complete hierarchy view.
- Native event forwarding and token-by-token streaming remain incomplete; the
  native connector currently refreshes through RPC polling.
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
- [Legacy API type definitions](https://github.com/anomalyco/opencode/blob/v1/packages/sdk/js/src/v2/gen/types.gen.ts)
- [Legacy session deletion implementation](https://github.com/anomalyco/opencode/blob/v1/packages/opencode/src/session/session.ts)

The JavaScript adapter is in `server/minicodebridge/static/opencode.mjs`.
From the repository root, install the pinned development dependencies and run
the adapter, Markdown and rendering checks:

```sh
npm ci
npm test
```

Use the Node.js engine range in `package.json`:
`^22.22.2 || ^24.15.0 || >=26.0.0`. These checks are development tools; production
Flask and native connector processes do not need Node.js.
