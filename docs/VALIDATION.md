# Validation record

First implementation checked on **2026-12-06**. A compiled Windows artifact is
not evidence that it has been executed on Windows. Local fixtures are not a real
user's OpenCode history.

## Free password choice — 2026-12-07

Server/package version `0.1.0.dev3` removes the password length and reuse rules
introduced in the original password-change implementation. Every entry point
accepts a freely chosen, nonempty valid Unicode password: account creation,
password changes, sign-in and the `create-admin` command. General HTTP request
limits remain in place. No database or connector migration is required.

| Area | Result |
| --- | --- |
| Full Python regression suite | **82 passed**, zero skipped; includes the existing real native Linux connector integration |
| JavaScript OpenCode adapters and request queue | **7 passed** |
| Password form and live Flask HTTP flow | **27 assertions passed** using jsdom and the actual application module, templates, cookies and API |
| Source/module checks | JavaScript module syntax and `git diff --check` passed |

New regressions cover one-character and whitespace passwords, Unicode, reuse
of the current password, creating accounts and administrators, and subsequent
sign-in and password changes. A password of 2048 emoji is accepted in full;
its truncated prefix cannot authenticate. Empty, malformed and mismatched
inputs remain rejected. Existing session-revocation, CSRF, isolation and
transactional race/rollback checks continue to pass.

The form/HTTP checks also exercised short, reused and long passwords through
the real API, sign-in afterward, rate-limit errors, duplicate-submit blocking,
field clearing and a concurrent stale-session response. This remains a DOM
check with a dialog shim, not a visual browser test. The native regression
reused the existing Linux connector. The same upstream AnyIO deprecation
warning remained; no Docker engine was available for running the new image.

## Password-change update — 2026-12-07

Server/package version `0.1.0.dev2` adds self-service password changes without a
database migration or connector protocol change.

Its original password-choice restrictions were superseded by `0.1.0.dev3`
above; the following is the historical verification record for `0.1.0.dev2`.

| Area | Result |
| --- | --- |
| Full Python regression suite | **64 passed**, zero skipped; includes the existing real native Linux connector integration |
| JavaScript OpenCode adapters and request queue | **7 passed** |
| Password form and live Flask HTTP flow | **24 assertions passed** using jsdom and the actual application module, templates, cookies and API |
| Source/module checks | JavaScript module syntax and `git diff --check` passed |

Password regression coverage includes current-password verification, exact
confirmation, Unicode bounds and whitespace preservation, ordinary/admin
accounts, CSRF, a shared per-user rate limit, revocation of all own sessions and
unused pairing codes, preservation of other users and existing devices, stale
login/pairing requests, concurrent password changes/logout, and transactional
rollback on a write failure.

The form/HTTP check exercised normal-user navigation, validation, cancellation,
wrong-password errors, duplicate-submit blocking, server rate limiting, exact
Unicode limits, clearing of password fields, and successful sign-in with the
new password. It also reproduced an old-session background response arriving
after password rotation: the form retained navigation control and the sign-in
page still displayed the success notice. No password data was written to browser
local/session storage.

The DOM check used jsdom with a dialog-method shim, **not a rendering browser**;
it does not establish visual layout, native dialog accessibility, or password
manager behavior. The native regression reused the previously built Linux
connector rather than rebuilding it. No Docker engine was available for running
the updated container here. The Python run retained the same upstream AnyIO
deprecation warning noted below.

## Initial implementation checks — 2026-12-06

| Area | Result |
| --- | --- |
| Python server and native integration suite | **37 passed**, including the actual native connector integration; no skipped tests in this run |
| JavaScript OpenCode adapters and per-device request queue | **7 passed** |
| Native WebSocket wire fixture | Passed: masked client frames, fragmented welcome, interleaved Ping/Pong and close |
| MiniLang protocol checks | Passed natively on Linux: JSON/Unicode, URLs, query/route policy, HTTP line boundary and WebSocket accept proof |
| Native Linux connector | Built and executed successfully |
| Native Windows connector | Cross-compiled successfully; PE x64 and required native imports checked |
| Gunicorn deployment command | Gunicorn **25.3.0** started; health, login and authenticated WebSocket upgrade passed |
| Python distribution | Wheel built with Flask templates, styles and ES modules included |
| Flask interface rendering | Login, CSRF sign-in, workspace and static modules returned the expected responses and MIME types |

The Python run emitted one deprecation warning from the environment's preinstalled
AnyIO pytest plugin. It did not cause test failures.

## What the real native integration verifies

`tests/test_native_integration.py` starts a controlled local OpenCode HTTP peer
and a real HTTPS Flask endpoint with a temporary CA certificate. It then executes
the MiniLang Linux binary and verifies:

1. Rejection of an untrusted TLS certificate before a pairing code is consumed.
2. Rejection of a trusted certificate for the wrong hostname.
3. HTTPS pairing and storage of the resulting configuration with mode 0600.
4. An authenticated WSS connection and idle WebSocket Ping/Pong.
5. Local OpenCode Basic authentication without moving its password to the portal.
6. Original project, session and message IDs from a pre-existing local chat.
7. Sending one Unicode/emoji prompt into that same session and reading its reply.
8. Rejection of an unexposed credential route before it reaches OpenCode.
9. Device revocation and rejection of subsequent relay requests.

The server suite also covers owner isolation, admin boundaries, CSRF, logout
session replay, atomic pairing redemption, expiry, revocation of active links,
bounded single-request delivery, no timeout retry, replacement-connection races,
SSE overflow resynchronization, origin checks and explicit proxy handling.

## Toolchain and artifacts

- MiniLang compiler: **1.3.20**.
- Compiler repository: `MiniLangProject/MiniLangCompilerPy`.
- Compiler commit: `bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`.
- Validation host: Linux x86-64, Python 3.12.
- Flask **3.1.3**, Flask-Sock **0.7.0**.
- Exact native sizes and SHA-256 values: [build-info-0.1.0.json](build-info-0.1.0.json).

The build outputs are not committed and are not installer releases. They can be
recreated with the pinned compiler and `client/build.py`.

## Reproduce

```sh
python -m pip install -e '.[test,production]'
python client/build.py --compiler /path/to/MiniLangCompilerPy/mlc_win64.py --target all --test
MCB_NATIVE_CLIENT="$PWD/client/build/minicodebridge-agent" pytest -q
MCB_NATIVE_CLIENT="$PWD/client/build/minicodebridge-agent" python -m unittest discover -s client/tests -v
node --test tests/test_opencode.mjs
```

Without `MCB_NATIVE_CLIENT`, the native integration test is explicitly skipped;
server-only success must not be reported as a native end-to-end pass.

## Not yet verified

- The Windows executable has **not** been run on Windows. Schannel/DPAPI and
  installation need a native Windows acceptance run.
- The full application has **not** been exercised against the user's installed
  OpenCode service. V1/V2 adapters are based on the documented contracts and
  controlled responses; real-version acceptance remains a milestone.
- No visual browser/device screenshot test was completed. The official
  Playwright Chromium download returned HTTP 403; Flask rendering and JavaScript
  checks succeeded, but they do not prove responsive layout in a real browser.
- Docker/Caddy configuration is supplied; this environment had no Docker engine,
  so a full container deployment and public certificate provisioning were not run.
- Native OpenCode event forwarding, complete permission/form interactions and
  installers remain planned work; see the compatibility document and roadmap.
