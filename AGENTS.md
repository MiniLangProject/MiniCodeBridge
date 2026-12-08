# MiniCodeBridge development

This repository contains a Flask server and a native MiniLang connector for
remote access to existing local OpenCode sessions. Keep server code in `server/`,
connector code in `client/`, and distribution tooling in `installers/`.

- Preserve original OpenCode project/session/message identities. Local OpenCode
  remains authoritative; do not generate a separate cloud conversation store.
- Keep the connector in MiniLang. Python build and verification helpers are
  development tools and must not become an end-user connector runtime.
- Route browser requests only to user-owned devices. Keep independent server
  and client operation allowlists and checked TLS hostname verification.
- Never replay a possibly accepted mutation after reconnect or timeout.
- Production deployments use MySQL 8.4 / InnoDB and one threaded
  Flask/Gunicorn worker. Preserve SQLite compatibility for offline migration
  and existing installations until they explicitly complete their cutover.
  Multiple workers still require shared routing before they can be enabled.
- Keep documentation in English and distinguish implemented behavior, fixture
  coverage, cross-compilation and actual target-system execution.
- Read `docs/PROTOCOL.md`, `docs/OPENCODE_COMPATIBILITY.md` and the nearest component
  README before changing an interface.

Run the relevant checks in `docs/VALIDATION.md` after protocol or authorization
changes. Do not commit generated credentials, databases, private keys or compiler
build outputs. Current native installers and release work are tracked in
`docs/ROADMAP.md`.
