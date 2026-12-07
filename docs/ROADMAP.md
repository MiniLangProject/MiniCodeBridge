# Roadmap

## 0.1 — Working bridge foundation

- Flask application, user login, admin-managed accounts and session revocation.
- Self-service password changes with current-password verification and revocation
  of all of the account's browser sessions and unused pairing codes.
- User-owned devices, single-use pairing and token revocation.
- Native MiniLang HTTP/TLS/WebSocket connector.
- Existing OpenCode project/session browsing and continuing a conversation.
- Markdown chat formatting, message/code copying and compact expandable activity.
- Display of local model choices and the model used by historical responses;
  V2 session model selection and V1 prompt-level overrides.
- Renaming local conversations and confirmed deletion, including child sessions.
- Bounded relay, projected model catalogs, explicit offline/timeout states and
  no automatic mutation retry.
- Responsive web interface and Linux server deployment scaffold.
- Linux connector execution, Windows cross-compilation and documented limits.

## 0.2 — Complete live session interaction

- Continuous native OpenCode event-stream forwarding and snapshot reconciliation.
- Permission and form replies, attachments and richer tool/diff presentation.
- Model variant controls, provider configuration UI and code syntax highlighting.
- Complete pagination and archived/child-session navigation across supported APIs.
- Concurrent local/browser interaction and reconnect acceptance against pinned
  real OpenCode versions.
- Long-running connection and resource-usage verification.

## 0.3 — Installers and workstation integration

- Windows installer, per-user autostart and tray controls.
- Linux packages, systemd user unit and desktop integration.
- Platform-specific credential storage and migration.
- Signed/reproducible releases, checksums and documented update/uninstall behavior.

## Later

- PostgreSQL and shared routing for multiple server workers.
- Optional offline read cache with retention controls.
- Additional access roles and explicit sharing of devices.
- Optional second-factor authentication and expanded audit views.

Milestones describe planned work, not a release schedule. Completed behavior and
actual test environments are recorded separately in VALIDATION.md.
