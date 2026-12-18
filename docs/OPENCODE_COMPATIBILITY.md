# OpenCode compatibility

MiniCodeBridge is an independent client of an existing local OpenCode service.
Use the same service and operating-system account as your local OpenCode UI.
The bridge retains the original project, session and message IDs.

## Browser adapter

This document describes server `0.1.0.dev14` with native connector `0.1.6`.
Upgrade both components for the complete mutation-schema and resource-limit
security changes. Existing pairing and database records are retained; the wire
protocol remains version 1. Login-throttle and mutation-audit tables are added
automatically. Rich activity, appearance, language, JSON export, measurement and
administrator statistics keep their existing routes and original data.
Reverse-proxy deployments need explicit trusted proxy addresses/hosts before
upgrading; see [deployment instructions](../installers/server/README.md).

Connector `0.1.3` adds a Windows tray/configuration application and a Linux user
service. They keep the same explicit OpenCode endpoint, pairing and original
session identity. They do not start a second OpenCode backend or expand the
allowed operations listed below. A saved local password in the desktop's
protected configuration is an optional fallback for its selected environment
variable; neither local password source is forwarded to the portal.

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
| Live activity | `GET /session/status?directory=…` | `GET /api/session/active` |
| History | `GET /session/{id}/message?directory=…` | `GET /api/session/{id}/message` |
| One original message | `GET /session/{id}/message/{messageID}?directory=…` | `GET /api/session/{id}/message/{messageID}` |
| Models | `GET /provider?directory=…` | `GET /api/model?location[directory]=…` |
| Create session | `POST /session?directory=…` | `POST /api/session`, body includes `location.directory` |
| Send prompt | `POST /session/{id}/prompt_async?directory=…`, text in `parts` | `POST /api/session/{id}/prompt`, body includes `text` |
| Select model | `model: {providerID, modelID}` on the next prompt | `POST /api/session/{id}/model`, body `{model: {id, providerID, variant?}}` |
| Rename | `PATCH /session/{id}?directory=…`, body `{title}` | `PATCH /api/session/{id}`, body `{title}` |
| Delete session and descendants | `DELETE /session/{id}?directory=…` | `DELETE /api/session/{id}` |
| Stop execution | `POST /session/{id}/abort?directory=…` | `POST /api/session/{id}/interrupt?resume=false` |
| Automations | Unavailable | `GET /api/experimental/automation` and `GET /api/experimental/automation/{id}` |
| Pause / resume automation | Unavailable | `POST /api/experimental/automation/{id}/pause` or `/resume` |
| Pending questions | `GET /question?directory=…` | `GET /api/session/{id}/form`; location discovery through `GET /api/form?location[directory]=…` |
| Answer a question | `POST /question/{id}/reply`, body `{answers: string[][]}` | `POST /api/session/{id}/form/{formID}/reply`, body `{answer: {...}}` |
| Dismiss a question | Bodyless `POST /question/{id}/reject` | Bodyless `DELETE /api/session/{id}/form/{formID}` |

The V2 prompt body uses an optional `msg_…` message ID. The documented API
returns the original item when the same ID is repeated. The bridge never
automatically retries a mutation. On a timeout the browser keeps the draft
and explains that delivery is unconfirmed.

V2 create and prompt responses are acknowledgements. A successful response
does not mean that OpenCode has finished working.

The bridge intentionally exposes only a subset of upstream create/prompt
options: titles/directories, text, original message IDs and the documented
model selections. Permission changes, file/agent attachments, tool/system
overrides and arbitrary delivery controls are rejected on both server and
connector. Interrupt supports only optional `resume=false`. See the exact
[mutation schemas](PROTOCOL.md#creation-prompts-and-stopping).

## Conversation activity

The sidebar keeps child sessions out of the normal chat list and marks live
activity on the remaining original main-session IDs. Badges are updated
independently of the selected conversation, about every four seconds while the
workspace is visible. Busy/running and retry have separate labelled indicators;
idle leaves a quiet reserved slot and unknown has a distinct neutral indicator.
Reduced-motion preferences disable animation without removing state labels.

OpenCode 1 returns a raw ID-to-status map for the exact queried directory. A
successful snapshot permits an absent ID to be treated as idle only in that
directory. The browser rotates through at most four loaded worktree directories
per polling pass. OpenCode 2 returns a global `data` map with `running` entries.
Missing IDs are idle only after a complete, validated successful response.
Status metadata in historical session records does not replace these snapshots.

Snapshots expire after 20 seconds. Failure, malformed data, disconnection,
changed computer/API/project scope or unsupported status endpoints produce
unknown state, not a stale busy spinner or a false idle. A child's activity
does not imply that its parent is active. Prompt/stop acknowledgements trigger
a fresh read and never imply execution completion.

## Questions and forms

Server `0.1.0.dev14` and connector `0.1.6` expose pending questions directly
above the chat composer. The original conversation remains selected and its
ordinary draft is retained. A waiting indicator makes a blocked question
visible; reading history alone is not evidence that OpenCode has stalled.
The browser polls while the workspace is active, about every four seconds,
using the existing serialized relay rather than requiring native event streaming.

OpenCode 1 lists requests for a directory/instance. Answers are ordered arrays
of option labels and/or custom text. Multiple selection defaults false and
custom text defaults true. OpenCode 2 uses generic forms with original field
keys and option **values**, which may differ from their display labels. The
browser supports strings, choices, multiselect, numbers, integers, booleans,
and explicit acknowledgements of external steps. External links are not fetched
or opened automatically, and their acknowledgement starts unchecked.

V2 custom choices require `custom: true`. Optional fields may be omitted;
required active fields must be answered. Conditions reference earlier fields,
are ANDed, and treat an unanswered reference as false for either `eq` or `neq`.
Inactive fields are omitted. Source defaults can initialize a form but never
submit it. Upstream regular-expression patterns are not executed in the browser;
OpenCode remains authoritative for final validation. Unknown field formats
produce an explicit unsupported-format notice rather than fabricated answers.
Limits and the bounded numeric range are specified in
[the question/form protocol](PROTOCOL.md#existing-questions-and-forms).

Requests retain their original computer, session, question/form ID and legacy
directory. Known child-session questions appear with their owning task while
the normal sidebar continues to show main conversations only. Location discovery
checks at most four known directories and performs at most twelve ancestry
reads per pass; unrelated sessions and the temporary upstream `global` sentinel
are never treated as questions for the selected chat. Unchecked worktrees or
ancestry limits are surfaced as incomplete coverage. This is not exhaustive
discovery of unknown worktrees outside the loaded project/session scope.

Each explicit answer or cancellation first refreshes authoritative state and
is sent once. A question resolved in another client is removed after refresh.
OpenCode 2 detail states distinguish pending, answered and cancelled; OpenCode 1
has only its pending list. Disappearance therefore does not prove which client
answered or rejected the question. A lost acknowledgement triggers read-only
reconciliation and an explicit unconfirmed state, never automatic resubmission.
Navigation, disconnection and stale responses cannot retarget an answer or
replace another conversation's draft. Ordinary chat history is not used to
reconstruct or resubmit old questions.

Primary contracts checked on 2026-12-08:
[V2 form schema](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/form.ts),
[V2 session routes](https://github.com/anomalyco/opencode/blob/dev/packages/protocol/src/groups/session.ts),
[V2 runtime validation](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/form.ts),
[V1 question schema](https://github.com/anomalyco/opencode/blob/v1/packages/schema/src/v1/question.ts)
and [V1 routes](https://github.com/anomalyco/opencode/blob/v1/packages/opencode/src/server/routes/instance/httpapi/groups/question.ts).
Separate permission-policy controls, form creation, attachments and unowned
global elicitations remain outside this feature.

## Automations

The management page reads the authoritative full automation list from
`/api/experimental/automation`. It has an independent computer selector, local
name/directory/status filtering and bounded visible pagination. The source
record supplies the schedule, resolved `tz`, action, recipient, status,
run count and optional next/last-run, expiry, result/output and running fields.
Prompt/code/shell content is displayed as inert text. `active` means scheduling
is enabled; it does not mean an agent is executing now. The optional `running`
field concerns an in-process action and is not a complete prompt-execution map.

Only **Pause** and **Resume** are writable. Each action rereads the selected
original ID, confirms its consequence and sends one POST. A late response
cannot switch computers or overwrite a newer scope. Uncertain delivery causes
at most one read-only reconciliation, never another POST. Pausing future
scheduling does not retract work already accepted. Resuming an overdue
one-shot schedule or event watch can dispatch work immediately.

The upstream API currently exposes no update operation for existing
definitions and no paused state at creation. This release therefore does not
offer definition editing, create/delete replacement, run-now, or new schedules.
An older connector needs `0.1.4`; an OpenCode service without the experimental
automation routes is explicitly reported as unsupported, not as an empty list.

Reference contracts: [OpenCode OpenAPI](https://opencode.ai/docs/openapi.json),
[automation protocol](https://github.com/anomalyco/opencode/blob/dev/packages/protocol/src/groups/automation.ts),
[automation schema](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/automation.ts),
and [implementation](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/automation.ts).
These describe the retrieved upstream development API, not an acceptance claim
for every installed OpenCode release.

## Computer monitoring

**Computers** reports the connector host's CPU usage, available RAM and active
OpenCode execution count as compact figures on each computer card. Project/state
and volume series remain in the owned-computer **Statistics** history, below
server statistics when the latter are available. Both main and child agents
count here; configured agent profiles and idle chats do not. Volumes are queried only for working directories belonging to active
sessions. Multiple agents on the same volume do not duplicate its free-space
measurement. These host figures are not per-agent process accounting.

OpenCode 2's global active map permits a known overall count even while bounded
session-metadata reads are still resolving some project/directory labels.
OpenCode 1 exposes per-directory status. Discovery cannot prove that no
external worktree is active; incomplete scope is marked and its total remains
unknown when enumeration is not complete. Every sample identifies coverage
and partial results. Source credentials and transcript text remain local.

Connector 0.1.5 recognizes the actual OpenCode 2 `ServerInfo` fields
`version`, `pid`, `urls` and `paths.tmp`, while retaining earlier id-bearing
responses. OpenCode 1 can return its HTML UI with status 200 for an unknown
`/api/info` path. An unrecognized successful response therefore triggers a
bounded `/global/health` check; only a positive health response selects V1.
401/403, transport errors and server errors do not trigger this fallback.
References checked on 2026-12-08: [OpenCode API](https://opencode.ai/docs/build/api),
[V2 ServerInfo](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/protocol/src/groups/server.ts)
and [V1 UI fallback](https://github.com/anomalyco/opencode/blob/v1/packages/opencode/src/server/shared/ui.ts).

The portal shows incomplete observations as `≥ N`, including in historical
series, without replacing an unknown exact total. Expand the compact project
disclosure in a computer card for state counts. Collection failures retain
their fixed diagnostic explanation. Old V1 samples with project counts remain
usable without rewriting the retained history.

The server requests samples about every 15 seconds even without an open
browser. Latest values older than 45 seconds, offline values and collection
failures are labelled. **Statistics** contains owned-computer CPU, RAM, active
agent/project counts and active-volume history for one hour, 24 hours or seven
days. Actual sample timestamps and gaps remain visible. Seven-day retention
and global storage ceilings can shorten a busy installation's available
history. Older connector versions retain normal chat support and receive an
upgrade notice for these metrics.

Server 0.1.0.dev19 displays RAM and volume history as used bytes: each sample's
total capacity minus its available capacity. Chart tooltips and recent exact
measurements use the same calculation, including for previously stored history.
An unknown total or available value remains unknown. Axes run from zero to the
largest reported total for the selected resource and period. Computer cards
continue to show available RAM.

CPU is measured between native OS snapshots, so the first value is unavailable.
Available RAM and filesystem capacity describe the view available to the
connector's operating-system account. Unsupported resource scopes, missing
directories, permissions and bounded metadata work are reported explicitly.
Known network filesystems and unrecognized filesystem types are not included
in the free-space measurements. Native filesystem calls can still be delayed
by an operating-system driver or a path redirected through a mount or link;
the local HTTP budget is not a hard deadline for those kernel operations.
For numeric bounds and privacy of historical summaries see
[Computer monitoring](PROTOCOL.md#computer-monitoring).

## Model display and selection

The composer loads the selected session directory's model catalog from local OpenCode,
including a worktree that differs from its project's default directory.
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

The conversation sidebar displays only main sessions. A session's `parentID`
(including the adapter's `parentId` aliases) identifies a child session and
excludes it from the list, search and displayed count. This is a browser
presentation rule; it does not delete or alter child sessions in OpenCode or
change the relay allowlist. An independent fork without a parent relationship
remains visible, and records are never deduplicated by title.

V2 conversations and history are loaded in pages of 50. The interface exposes
**Load more conversations** and **Load earlier messages** whenever a further
cursor is available. The list count includes a `+` while more source pages
remain. The search field filters main conversations already loaded in the
browser. Pages containing only child sessions are skipped automatically with a
bounded scan; the remaining cursor stays available through **Load more**.
Background refresh does not continually increase that automatic scan budget.
If later list or detail metadata identifies the selected conversation as a
child, the view clears its selection and preserves any unsent draft under that
original session ID. It does not redirect that draft to a different conversation.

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
are sent once and are never automatically replayed. The native connector handles
one request at a time. Server `0.1.0.dev17` admits up to three additional callers
to a FIFO on the current live connection, so competing browsers normally wait
their turn. Queue capacity and the overall RPC deadline remain bounded; expired
unsent work is rejected, and nothing is replayed after a connection replacement.

Session metadata reads also capture a mutation revision. A successful rename,
model change, creation or deletion in the current computer/project advances that
revision; list pages and detail reads started before it cannot replace the
confirmed state. A completed write on another workspace does not invalidate the
current workspace's first list. This matters when a write runs between pages of
a previously started list. An uncertain model write also invalidates older reads
before reconciliation.
These checks do not retry mutations or merge records by title. A detail response
whose original session ID differs from the requested ID is rejected before it
can replace the selected session or retarget the next prompt.

Each refresh replaces the previously loaded pages with an authoritative
snapshot, including removals and changed message parts. On reconnect/resync
the view reloads the history. The initial native connector may use polling
without subscribing to OpenCode's event feed; the UI therefore does not promise
token-by-token streaming.

### Embedded attachment payloads

OpenCode stores some tool results with inline data URIs
(`"uri":"data:image/png;base64,<payload>"`). The connector removes only the
base64 payload from relayed JSON strings and keeps the field structure, so the
value arrives as `data:image/png;base64,` while the separate name and MIME
fields stay intact. Oversized pages are the reason: one conversation whose
newest 50 messages contained several read images weighed **7.9 MB**, which
exceeds the server's 4 MiB response-body and the connector's 8 MiB message
limits and previously closed the device connection instead of loading the chat. After
stripping, the same page is about **279 KB**. Short data URIs (fewer than 1024
base64 characters) and ordinary text remain unchanged, and the OpenCode record
on the computer is not modified. The browser therefore neither displays nor
exports the removed image bytes while reading history; attachments remain
identified by name and MIME type only.

### Showing an original image

A record that carries such a stripped marker shows the **Image attachment** hint
and a **Show images** button in its expanded details. Only that explicit click
reads the single original message
(`GET /session/{id}/message/{messageID}` or
`GET /api/session/{id}/message/{messageID}`), which the connector forwards
without removing its payload. The browser renders only `data:` images from that
message, keeps the recorded file name for saving, and forgets them when another
conversation is opened. Nothing is fetched while the history renders, and no
other attachment type is rendered or offered for download. Connectors older
than `0.1.9` reject the route, and the view then asks to update the connector on
that computer.

## Appearance and language

The sign-in page and application header offer English/German and
System/Light/Dark selections. Browser preferences persist across reloads. System
appearance follows the operating-system preference; an explicit selection is
independent of later system changes. A blocked browser storage mechanism does
not prevent selecting an appearance for the current page.

Language selection changes interface labels, dialogs, portal notices and
date/number formatting. It does not translate or rewrite original conversation
text, model/provider identifiers, tool names, tool output or messages supplied
by OpenCode. Switching language or appearance in the application retains the
selected conversation and its draft.

## Responsive workspace

The compact desktop layout reduces fixed header/composer space and exposes more
transcript width. A desktop sidebar preference is stored locally. The UI selects
the drawer layout automatically at `(max-width: 1024px)` or
`(max-width: 1366px) and (pointer: coarse)`. This is based on available CSS space
and input capability, including tablet landscape; no device-name sniffing is
used. Coarse-pointer controls have touch-sized targets.

The existing navigation and conversation sidebar move into native modal dialogs
in compact mode, with no duplicate IDs, forms or handlers. Closing and breakpoint
changes restore usable focus, and the original nodes return to the desktop
layout. Selecting a conversation closes its drawer. Model choice, drafts,
messages and disclosure state remain in their existing application state.

The composer starts small and grows to a bounded height. Resizing it does not
rewrite its value or selection. The model picker stays in the toolbar; its
ordinary repeated status is available through the information button, while
errors and uncertain model outcomes remain visible. Export, rename and deletion
move to the three-dot conversation menu, retaining their previous confirmation
and no-replay behavior. Mobile available-height changes and safe-area insets are
handled without restricting browser zoom. Browser emulation and actual mobile
hardware validation are distinguished in the validation record.

## JSON conversation export

**Export JSON** reads the selected session and every available message page
through the existing authenticated device relay. Its collection is independent
of the message pages currently rendered by the browser. V2 pages are requested
newest first and reversed into oldest-first order; V1's original chronological
array is retained. Overlapping records are deduplicated by original message ID,
with the first observation retained and the overlap count recorded. Records
without an ID are retained as returned.

The download is UTF-8 JSON with these top-level fields:

| Field | Meaning |
| --- | --- |
| `format` | `minicodebridge.conversation` |
| `schema_version` | `1` |
| `source` | Bridge application name, detected OpenCode API version, selected device display metadata and original project metadata |
| `snapshot` | Start/end timestamps, message/page counts, ordering, overlap count and scope/consistency flags |
| `session` | Original session metadata read at the end of collection |
| `session_at_start` | Original session metadata read before the first message page |
| `messages` | Original OpenCode message records and their nested metadata/parts |

`messages` retains text, reasoning, tool input/output, file references and any
token, timing, model, error or other metadata supplied in those records. The
presentation adapter does not replace these with rendered Markdown or grouped
UI messages. The export adds no browser session or connector credential fields.

The snapshot declares `consistency: "best-effort"` and records whether the
session metadata changed between the first and final reads. This is a paginated
read, not an atomic OpenCode backup: an active response may change while pages
are collected, and the metadata-change flag does not establish that every
message stayed unchanged. `all_message_pages_collected: true` means that the
cursor chain was exhausted successfully during that read interval.

The scope is `selected-session`. Separate descendant sessions are not included.
Existing file data supplied inside an OpenCode record is retained, but externally
referenced attachments and repository files are not fetched. No provider
configuration or credential endpoint is requested.

A failed page, repeated/invalid cursor, cancellation, unavailable device or
exceeded bound stops the export without downloading a partial file. Collected
source data and the final serialized file are each bounded to **128 MiB** in the
browser, and collection is bounded to **10,000 pages**. The connector's existing
**4 MiB local HTTP response** ceiling remains in effect for every page,
including a V1 service returning its whole history in
one response. Exporting does not mutate or pause the local conversation.

After initiating the browser download, the interface sends one optional report
to the owner-authorized, CSRF-protected `POST /api/devices/{id}/exports` endpoint.
It contains only an export UUID, byte count, message count and page count. The
report is never automatically retried and neither sends transcript contents
nor confirms a saved file. This is a bridge statistics endpoint; no additional
connector route is used.

## Administrator statistics

The administrator-only **Statistics** page and `GET /api/admin/statistics`
provide aggregate application usage. They do not change another user's device
ownership or grant transcript access. The API accepts `days=7`, `30` or `90`
(default `7` when omitted), and returns daily UTC buckets including today, selected-period
totals, lifetime totals, tracking/generation timestamps and current inventory.

HTTP accounting measures request payload bytes actually read and response
chunks emitted, including static assets, health checks and SSE. Complete
connector WebSocket payloads have separate counters. The totals exclude
headers, TLS, framing, compression, WebSocket control frames, unread request
bodies and other containers, and do not establish remote receipt.

History counters record unique original IDs when first observed in supported
successful session/history reads, using hashes scoped to the paired device and
session for deduplication. Repeated polling, pagination and exports do not
recount the same ID. The observation date can differ from the message's creation
date; unopened history is absent, and a local deletion does not remove earlier
observations. These totals describe bridge observations, not the current size
of every local OpenCode database. Accepted web prompts and client-reported
initiated JSON downloads are separate activity counters.

Only counters, timestamps and hashed record identifiers are retained for these
statistics; chat contents and credentials are not stored. They persist with the
selected portal database, without a reset or automatic retention purge. The UI warns
when capture failures may have left totals incomplete. See
[server accounting definitions](../server/README.md#administrator-statistics)
for the exact transfer scope, export-report bounds and inventory semantics.

## Token counts and response rates

Measurements use original assistant records: V1 `info.tokens`/`info.time`, or
V2 `tokens`/`time`. Counts must be nonnegative safe integers; missing or invalid
values are unavailable rather than inferred from the text.

- **Output tokens** are `tokens.output` and exclude reasoning.
- **Reasoning tokens** are reported separately from `tokens.reasoning`.
- The generated-token numerator for a rate is **output + reasoning**; both
  counts must be reported. Input and cache tokens are excluded.

The timestamp fields are interpreted as Unix **milliseconds**. A response rate
requires positive elapsed time with valid, consistently ordered timestamps:

| Available timing fields | Calculation | Meaning shown in the UI |
| --- | --- | --- |
| `firstToken`, `streamed` | `(output + reasoning) / ((streamed - firstToken) / 1000)` | **tokens/s**, provider streaming interval; excludes first-token waiting and tool execution |
| `created`, `streamed`, no `firstToken` | `(output + reasoning) / ((streamed - created) / 1000)` | **Avg tokens/s**, provider response interval including first-token waiting, excluding tool execution |
| `created`, `completed`, no `streamed` | `(output + reasoning) / ((completed - created) / 1000)` | **Avg tokens/s**, full response interval including waiting and tool execution |

The rate tooltip describes which interval was used. Missing, inconsistent or
zero-duration timestamps produce **Tokens/s unavailable**. A response still
running can show pending or reported-so-far counts, but the browser never derives
generation speed from its polling cadence. These displays refresh through the
same conversation reads and do not imply token-by-token event forwarding.

Visual groups sum each original assistant message once. If some responses lack
usage, totals are marked as reported/partial with coverage. A grouped rate is
the sum of generated tokens divided by the sum of measured durations, and is
shown only when all responses have counts, valid durations and the same timing
basis. Expandable individual response rows retain their own values when a
group-wide rate cannot be calculated. Original input/cache fields remain
available in JSON exports for further analysis.

## Rendering and current boundaries

The UI renders both legacy `info`/`parts` messages and V2 `type`/`content`
messages. Markdown supports headings, paragraphs, emphasis, links, lists,
read-only task checkboxes, tables, blockquotes, inline code and fenced code.
Messages can copy their visible source Markdown; code fences have a separate
copy button, language label and line-wrapping control.

Consecutive assistant records share a header, and adjacent reasoning, tool
calls and status events form a compact expandable activity section. Running and
failed activity remains visible in its summary. Visual grouping keeps original
record IDs and order; it does not combine or change messages in OpenCode.
Disclosure choices, source-block wrapping, focus and internal scrolling are
retained during polling. The JSON export continues to contain original source
records, independently of these display projections.

### Native background results and context

A background card requires an original synthetic record with shell provenance
in its native metadata. Quoting `<background-result>` in an ordinary user or
assistant message does not create that classification. System, compaction,
idle and other synthetic context records have compact, initially closed
disclosures. A user record with explicit native automation metadata has an
automated-task label and expandable instructions; no wording heuristic is used.

To separate a background command from its output, the view matches the native
job/shell identity to a unique **preceding** shell tool in the loaded history.
It reconstructs the complete wrapper prefix using that tool's original
`state.input.command`, then requires an exact prefix and closing-suffix match.
Commands may contain unescaped quotes, line breaks and `>` characters; the
wrapper is not interpreted as XML/HTML. Missing or duplicate origins,
inconsistent IDs, partial wrappers and bounded-work failures retain a complete
raw-text fallback. Loading earlier history can make the original tool available
for a later render; the view does not silently fetch files or invent a command.

Three independent facts remain distinct:

| Source | Display meaning |
| --- | --- |
| Tool invocation status | Whether that invocation returned, is pending or reported an error |
| Background state and numeric `metadata.exit` | The process state and its reported exit code; completion or exit zero does not establish test success |
| Explicit output `SUMMARY` rows | Results reported by the log, independently of the process exit |

A completed shell invocation whose metadata says the background job is running
is labeled as a historical launch acknowledgement. A later matching result can
be linked without rewriting either record or claiming that the old launch is
still running. Numeric nonzero exits and `metadata.truncated === true` are
visible; expanding a truncated log cannot recover bytes omitted by OpenCode.

Summary extraction accepts one bounded, unquoted `==== SUMMARY ====`-style
section containing simple named rows with `PASS`, `FAIL`, `COMPILE_FAIL`,
`RUN_FAIL`, `TIMEOUT`, `SKIP` or `SKIPPED` results. ANSI SGR color sequences are
ignored for this parsing projection. Prose, code examples, unknown row formats,
multiple sections and exceeded bounds do not produce inferred totals. These
are observed reported rows, not independent test verification or counts of
failed tool calls. The complete original log remains available.

### Structured tools, logs and changes

Tool views support V1 `state.output` and V2 typed `state.content` arrays, with
text parts shown in order and unknown parts retained as inspectable data.
Recognized inputs expose commands, working directories, file content and edit
before/after strings. A supplied `metadata.files[].patch` is shown as a diff;
when no matching patch is supplied, the original before/after strings remain
separate. No repository diff is invented or fetched. Nested `metadata.toolCalls`
receive a compact table with complete call details.

Logs preserve indentation and line order. Complete terminal control sequences
can be hidden for display, while copying retains the exact original string.
For bounded JSON-encoded log strings, formatting indents the original lexemes
after validation, retaining duplicate keys, numeric text, escapes and key order.
Parsed structured objects retain all supplied fields in the original-record
view. Large, unsupported or unfamiliar content has a complete plain/raw fallback.

### Highlighting and rendering safety

The shared source-block control highlights explicitly named languages or known
file extensions: JSON, Python, JavaScript/TypeScript, JSX/TSX, PowerShell/shell,
SQL, C/C++/C#, HTML/XML/CSS, diffs and classic MiniLang. The MiniLang grammar is
a lexical subset based on the pinned classic compiler; it is not a compiler,
semantic check or a claim of MiniLang 2 syntax support. Unknown languages remain
literal text. Highlighting is bounded by source length, line size/count and
token/depth limits, and waits while an enclosing disclosure is closed. Source
text is retained even when highlighting is skipped.

Marked, DOMPurify and Prism are vendored and served by Flask without a runtime CDN.
Raw HTML in Markdown is escaped and generated markup is sanitized. Only safe
link schemes are clickable; images are shown as explicit links and are not
fetched automatically. Syntax tokens become text nodes and spans; log content,
paths, commands, patches and native wrapper attributes never become executable
HTML. See [the vendored dependencies](../server/minicodebridge/static/vendor/README.md).

Markdown formatting now also has a work budget for input length, lines, line
length, syntax markers and generated HTML expansion. Inputs exceeding it remain
complete literal text rather than creating an excessive DOM. This changes only
presentation; original records, copying and JSON export remain intact.

### Remaining UI boundaries

This is not yet a complete replacement for every OpenCode UI feature:

- Separate permission-policy controls and undocumented global elicitations are
  not exposed; existing session questions/forms are supported as described above.
- File attachments are identified but are not downloaded or uploaded; embedded
  base64 payloads are removed from relayed JSON as described above.
- Provider configuration, a separate model-variant selector, and resetting an
  explicit V2 session model to its default are not exposed in the browser.
- Plugin UI panels, interactive terminals, additional tool formats and archiving need dedicated controls;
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
- [Current message timing schema](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/session-message.ts)
- [Current token usage schema](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/token-usage.ts)
- [OpenCode turn measurements](https://github.com/anomalyco/opencode/blob/dev/packages/util/src/session-turn.ts)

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
