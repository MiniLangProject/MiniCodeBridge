# Browser acceptance checks

This optional check starts the actual Flask application on an ephemeral loopback
port with a temporary database and controlled connector responses. Playwright
drives the production templates and browser modules through sign-in, appearance
and language settings, chat rendering, exports, model selection, rename and
deletion, plus statistics and rich tool/background activity. Ordinary users can
open statistics for their own computers; server-wide statistics remain an
administrator-only section. The fixture never uses an existing database, device
token, user account, or local OpenCode service.

The activity, automation and monitoring fixture changes for server
`0.1.0.dev11`, and the compact computer-card/removal changes for server
`0.1.0.dev12`, use connector `0.1.4` fixture responses. The complete Chromium
scenario has **not been executed in the current environment**. The dev12 script
was syntax-checked with `node --check`; that does not validate rendered layout
or establish a completed Playwright run. Local preview access was unavailable,
and browser access restrictions prevented further visual verification.
The capabilities and assertions described below are implemented test inputs
and scripted checks, not a claim of a completed browser run. See
[`docs/VALIDATION.md`](../../docs/VALIDATION.md) for executed validation results.

Install the Python development dependencies and the pinned Node development
dependencies from the repository root, then install Playwright's browser:

```sh
python -m pip install -e '.[test]'
npm ci
npx playwright-core install chromium
npm run test:browser
```

On Linux, Playwright may also require system libraries; its
`install --with-deps chromium` command installs these when the environment
permits it. Node and Chromium are development dependencies only, and are not
needed by the deployed Flask application or native MiniLang connector.

For an existing Chromium executable, set `MCB_BROWSER_EXECUTABLE` to its absolute
path. `MCB_BROWSER_ARGS` can contain a JSON array of extra launch arguments for
special test environments. Screenshots are temporary by default. To retain them,
set `MCB_BROWSER_SCREENSHOT_DIR` to a directory outside the repository.

## Focused questions and forms scenario

Run only the question/form acceptance flow against the same production Flask
fixture and browser modules:

```sh
MCB_BROWSER_SCENARIO=questions \
MCB_BROWSER_EXECUTABLE=/usr/bin/chromium \
MCB_BROWSER_SCREENSHOT_DIR=/tmp/minicodebridge-questions \
npm run test:browser
```

This separate scenario uses connector **0.1.6** fixtures for OpenCode 1 and 2.
It checks pending question discovery, explicit waiting status, original
request/session routing, option values versus labels, free text, multiple
questions/selections, decimal values, drafts across refresh, a hidden child
session's question, another client's answer and a genuine bridge timeout after
fixture acceptance. Replies are never automatically repeated. External steps
require explicit acknowledgement and their displayed URLs are never fetched.
Cancellation requires confirmation. German desktop and 390/320-pixel Chromium
viewports check horizontal overflow and reachable answer actions, with screenshots
and a JSON report written outside the repository.

These are controlled OpenCode responses: the production server, authorization,
relay, templates and JavaScript execute, while a local fixture supplies the
OpenCode side. The scenario does not run the native Windows connector or contact
a real OpenCode instance. A completed questions run does not establish that the
larger `workspace` scenario below has been executed. Both scenarios report their
own completed assertion count; `MCB_BROWSER_SCENARIO` defaults to `workspace`.

**Current execution limit:** the focused scenario was prepared and syntax-checked,
but it completed **zero real browser assertions and no screenshots** in this
environment. Chromium could not start: `/usr/bin/chromium` points through a
wrapper to the missing `/opt/codex/browsers/chromium` runtime. The normal
Playwright browser download then returned HTTP 403. No rendered-layout or
end-to-end browser result is claimed from those attempts.

## Focused workspace selection and start-page scenario

```sh
MCB_BROWSER_SCENARIO=selection \
MCB_BROWSER_SCREENSHOT_DIR=/tmp/minicodebridge-selection \
npm run test:browser
```

This scenario checks that opening and closing the menu and switching views keep
the selected computer, service, project and conversation, that a reload restores
the same original identifiers, that a start-page entry reopens its conversation,
and that the per-account count is stored on the server. It asserts that the
add-a-computer hint stays hidden while computers exist. It reports its own
completed assertion count.

## Focused original-image scenario

```sh
MCB_BROWSER_SCENARIO=media \
MCB_BROWSER_SCREENSHOT_DIR=/tmp/minicodebridge-media \
npm run test:browser
```

The fixture serves the connector's stripped marker in the paged history and the
original payload only for the single-message route. The scenario asserts that
reading the history requests no attachment, that the **Image attachment** hint
appears, that one explicit click reads exactly one original message for both API
versions, and that the decoded image and its recorded name are shown.
External image URLs and other attachment types are not offered.

## Focused header and chat-appearance scenario

```sh
MCB_BROWSER_SCENARIO=layout \
MCB_BROWSER_SCREENSHOT_DIR=/tmp/minicodebridge-layout \
npm run test:browser
```

This scenario measures the header at 1280 and 1100 pixels so language,
appearance and chat palette stay inside the window, and checks that the compact
menu at 1024 and 390 pixels still carries all three preferences. It then opens a
conversation and asserts that the chosen palette colours your own turn and gives
the answer column its own quieter rule in both appearances, writing
`chat-standard-1280.png`, `chat-1280.png` and `chat-light-1280.png` beside the
screenshots. It reports its own completed assertion count.

## Complete workspace scenario

The scripted flow includes assertions for:

- Markdown, grouped activity, original model badges and code copying.
- System, light and dark appearance, including live system-theme changes and
  preference persistence across login and workspace reloads.
- English/German controls, accessible labels, decimal separators and dates,
  without translating source chat, code or model names.
- Disclosure state and message drafts across refreshes and session changes.
- Drafts, model selection, active conversations and nested activity/measurement
  disclosures remain intact when changing the display language.
- Reported output/reasoning tokens and provider streaming speed per response and
  across a grouped turn, plus the labelled V1 full-response average fallback.
- Actual JSON downloads of a sixty-record, two-page conversation that was not
  loaded in the visible transcript: original IDs, order, project/session
  metadata, Markdown, reasoning, tool data and raw token/timing fields survive.
- Failed older-history pages and cancellation during a pending page never
  produce partial downloads; export metadata contains no bridge credentials.
- V2 model mutation and V1 model selection on the next prompt.
- Session-specific worktree catalogs, including failures without stale choices.
- Main-conversation lists omit child sessions while retaining their unchanged
  source records for explicit parent-deletion checks.
- Unknown model-mutation outcomes: a read reconciles an accepted change, and a
  failed reconciliation blocks the next prompt until a successful refresh.
- Prefilled rename, cancellation, Unicode and literal HTML-like titles.
- Deletion confirmation, cancellation, child removal and unrelated sessions.
- Upgrade guidance for an older connector, with ordinary chat still readable.
- Statistics navigation is available to ordinary users for their own computer
  history. The server-wide statistics section stays hidden, and direct requests
  to `/api/admin/statistics` remain forbidden. A separate administrator signs in
  and reads the real temporary server's account/device inventory, HTTP payload
  counters, observed record counts and the accepted prompt count. Administrator
  access does not grant access to another user's computer monitoring.
- Only the successful export contributes one download, sixty records, two pages
  and the exact downloaded UTF-8 byte count. Failed and cancelled exports do not
  contribute. Statistics contain aggregates without original chat records.
- Administrator charts, exact channel/daily tables, 7/30/90-day filters, manual
  refresh, German/English labels, theme styling and the 320-pixel layout.
- Compact CPU/RAM/agent summaries inside computer cards, with no second
  monitoring panel or details button. Cards and action buttons are checked at
  1440, 390 and 320 pixels, including German labels. The Computers view must
  not request detailed history; that polling belongs to Statistics.
- Computer history follows server statistics at the same bounded content
  width. Ordinary users still see their own history outside the hidden
  administrator section, and compact history charts fit the phone viewport.
- **Remove** uses the existing authenticated revocation endpoint. Its
  confirmation names the account connection being removed. The revoked
  registration disappears from cards, counters, all normal computer selectors
  and `/api/devices`, while fixture OpenCode sessions and history remain intact.
  This destructive fixture step runs after the exact inventory and source
  identity assertions above; it never touches a real computer registration.
- Native synthetic background results use their original metadata and a matching
  shell invocation. A quoted multiline command and its later result stay linked;
  process completion with exit code zero remains distinct from five explicitly
  reported compilation failures. Missing origins retain the literal source.
- Typed tool output blocks stay separate and ordered. Terminal display removes
  ANSI control sequences and normalizes line endings while preserving every log
  line, indentation and carets; copying retains the exact original text.
- JSON formatting preserves large numeric tokens and duplicate keys. Written
  source receives local syntax highlighting, supplied file patches remain exact,
  nested tool calls are listed and unfamiliar parts stay inspectable.
- Automation metadata marks automated tasks, with their instructions collapsed;
  compaction, system and idle details are also initially collapsed.
- Code wrapping, scroll position, keyboard focus and nested disclosure state
  survive polling and language changes. Literal HTML-like output stays inert,
  and upstream truncation remains visible.
- Desktop and 390/320-pixel light/German layouts, reachable composer and
  preference controls, browser errors and external requests. Screenshots include
  dark/English and light/German views, plus response measurement details. Rich
  activity screenshots also cover the expanded background summary, full raw
  record, code output and supplied diffs at 320 pixels without page overflow.
- Compact laptop layouts at 1366×768, 1280×720 and 1366×600, including a
  collapsible sidebar whose preference survives reload. The same original
  controls, selected model, unsent draft and full source output survive changes
  between wide and compact layouts.
- Touch/coarse-pointer layouts at 320×568, 390×844, 844×390, 768×1024, 1024×768
  and 1280×800. The flow measures the top bar, conversation header, chat viewport,
  composer, textarea and send target, checks useful chat space and writes
  `workspace-layout-measurements.json` beside the screenshots.
- Native navigation and conversation dialogs: keyboard focus containment,
  Escape and backdrop dismissal, visible focus restoration, closing after a
  session/navigation choice, and restoring the same controls when resizing to a
  wide layout. Preferences, account settings, administrator views and conversation
  actions remain reachable from their compact menus.
- Multiline textarea growth is bounded and shrinks for a short draft. A focused
  editor retains its draft and reachable send target when the available viewport
  is reduced to 390×420. Touch input uses readable type and browser zoom remains
  permitted. An isolated CSS check displays invented long model/workspace
  diagnostics, verifies that their complete text remains scrollable and keyboard
  accessible without consuming all chat space, then restores the display state.
- Renaming a V1/V2 source session and then sending retains its original ID and
  history, including the newly accepted message. Explicit/periodic refresh and
  browser reload preserve the renamed entry; the request trace contains no
  create-session call or mutation replay.
- A controlled three-page session list spans an actual SSE-triggered refresh,
  rename and confirming detail read. Its older first page cannot restore the
  old title after the write. Distinct original IDs sharing a title stay visible.
- A deliberately malformed detail reply containing another session ID cannot
  replace the selection, duplicate that other list entry or retarget the next
  prompt. This is explicit fault input, not a claim about normal OpenCode replies.
- A delayed metadata write for one computer does not discard another computer's
  fresh first session list after switching workspaces.

## Activity, automation and monitoring fixture inputs

The controlled connector fixture also provides these inputs for the new
management views and live sidebar indicators:

- An independently controllable activity map. OpenCode 2 returns it through
  `/api/session/active`; the OpenCode 1 `/session/status` response includes only
  sessions belonging to the requested directory. Main and child source sessions
  remain distinct.
- An existing OpenCode 2 automation with a cron schedule, resolved time zone,
  original recipient and run metadata. Its prompt contains literal HTML-like
  text for inert rendering checks. List/detail requests read the same original
  fixture ID; pause/resume changes its status. The legacy OpenCode fixture reports the
  automation API as unavailable; it does not emulate definition editing or
  execution of scheduled jobs.
- Invented host monitoring samples written through the production monitoring
  store. The fixture helper can seed CPU and available RAM, main and child
  agents in `running`, `busy` and `retry` states, multiple source projects, and
  available volume capacity. It deliberately omits several sampling minutes,
  and can make the latest sample stale. These inputs support checking current
  values, owner-scoped history, project/state series and visible reporting gaps.

These are fixture capabilities. Their presence does not establish that every
new UI interaction has a Chromium assertion or has been exercised on a real
OpenCode installation. The focused JavaScript/DOM tests cover the new
controllers and data adapters separately; native monitoring validation uses
the connector tests described in the validation record.

The rich activity fixture contains invented messages, commands, filenames and
logs. It is enabled after the export/statistics assertions so that its records do
not alter their expected counts. Responsive checks run afterwards and verify that
navigation introduces no additional prompts or source mutations. The flow also
contains isolated identity/rename cases. Its final JSON output reports the
number of checks completed by an actual run; fixture additions alone do not
increase an executed-check count.
The completed administrator/touch contexts close before these cases so their
background queues do not compete for the same device's single pending slot.
Native dialog tests allow focus to move temporarily
to browser chrome, while checking that background app controls remain inert.

This is a browser test with fixture OpenCode responses. The separate native TLS
integration in `tests/test_native_integration.py` verifies the compiled connector.
The fixture attaches controlled connectors directly to the bridge, so its HTTP
and relay measurements are real but it does not exercise WebSocket wire traffic.
Touch pointer behavior and reduced available heights are emulated in Chromium;
this does not replace checking a native iOS/Android soft keyboard on a real device.
