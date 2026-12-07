# Browser acceptance checks

This optional check starts the actual Flask application on an ephemeral loopback
port with a temporary database and controlled connector responses. Playwright
drives the production templates and browser modules through sign-in, appearance
and language settings, chat rendering, exports, model selection, rename and
deletion, plus administrator statistics and rich tool/background activity. It never uses an existing
database, device token, user account, or local OpenCode service.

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

The flow checks:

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
- Unknown model-mutation outcomes: a read reconciles an accepted change, and a
  failed reconciliation blocks the next prompt until a successful refresh.
- Prefilled rename, cancellation, Unicode and literal HTML-like titles.
- Deletion confirmation, cancellation, child removal and unrelated sessions.
- Upgrade guidance for an older connector, with ordinary chat still readable.
- Statistics are hidden from ordinary users and the API refuses their direct
  requests. A separate administrator signs in and reads the real temporary
  server's account/device inventory, HTTP payload counters, observed record
  counts and the accepted prompt count.
- Only the successful export contributes one download, sixty records, two pages
  and the exact downloaded UTF-8 byte count. Failed and cancelled exports do not
  contribute. Statistics contain aggregates without original chat records.
- Administrator charts, exact channel/daily tables, 7/30/90-day filters, manual
  refresh, German/English labels, theme styling and the 320-pixel layout.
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

The rich activity fixture contains invented messages, commands, filenames and
logs. It is enabled after the export/statistics assertions so that its records do
not alter their expected counts. The current flow contains 143 assertions; the
27 rich activity assertions extend the previous 116 checks.

This is a browser test with fixture OpenCode responses. The separate native TLS
integration in `tests/test_native_integration.py` verifies the compiled connector.
The fixture attaches controlled connectors directly to the bridge, so its HTTP
and relay measurements are real but it does not exercise WebSocket wire traffic.
