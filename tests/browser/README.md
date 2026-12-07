# Browser acceptance checks

This optional check starts the actual Flask application on an ephemeral loopback
port with a temporary database and controlled connector responses. Playwright
drives the production templates and browser modules through sign-in, chat
rendering, model selection, rename and deletion. It never uses an existing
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
- Disclosure state and message drafts across refreshes and session changes.
- V2 model mutation and V1 model selection on the next prompt.
- Session-specific worktree catalogs, including failures without stale choices.
- Unknown model-mutation outcomes: a read reconciles an accepted change, and a
  failed reconciliation blocks the next prompt until a successful refresh.
- Prefilled rename, cancellation, Unicode and literal HTML-like titles.
- Deletion confirmation, cancellation, child removal and unrelated sessions.
- Upgrade guidance for an older connector, with ordinary chat still readable.
- Desktop and narrow viewport layout, browser errors and external requests.

This is a browser test with fixture OpenCode responses. The separate native TLS
integration in `tests/test_native_integration.py` verifies the compiled connector.
