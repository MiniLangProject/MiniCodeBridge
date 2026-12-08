# Roadmap

## 0.1 — Working bridge foundation

- Flask application, user login, admin-managed accounts and session revocation.
- Self-service password changes with current-password verification and revocation
  of all of the account's browser sessions and unused pairing codes.
- User-owned devices, single-use pairing and token revocation.
- Native MiniLang HTTP/TLS/WebSocket connector.
- Existing OpenCode project/session browsing and continuing a conversation.
- Main-conversation sidebar with subagent child sessions excluded consistently
  from lists, search, counts and automatic refreshes.
- Live activity badges independent of selected chat, with scoped V1 status,
  global V2 status and explicit unknown/stale state.
- Inspection of OpenCode 2 automations and confirmed pause/resume of existing
  schedules without mutation replay or definition replacement.
- Existing OpenCode 1 questions and OpenCode 2 session forms: original choices,
  custom/multiple answers, typed fields, explicit waiting state and read-only
  reconciliation after uncertain delivery. Known child questions retain their
  owning session; discovery of other worktrees remains bounded.
- Owner-only computer monitoring for active agent sessions/projects/states,
  host CPU, available RAM and active working volumes, with bounded seven-day
  history and explicit incomplete/stale measurements.
- Markdown chat formatting, message/code copying and compact expandable activity.
- Source-backed background-result cards with exact command/output matching,
  raw fallback, reported exit/truncation and explicit test-summary displays.
- Structured tool inputs and typed outputs, readable terminal/JSON logs,
  supplied file diffs, before/after fallback and inspectable original records.
- Self-hosted, bounded/deferred source highlighting, including a classic
  MiniLang lexical subset, with wrapping and exact-source copying.
- Compact native context and explicit automation-task presentation.
- Compact laptop workspace, a remembered desktop sidebar preference and
  automatic phone/tablet navigation and conversation drawers.
- Touch-sized controls, a bounded growing composer, safe-area/available-height
  handling and preserved drafts/selections through responsive layout changes.
- System/light/dark appearance and English/German browser preferences.
- Complete selected-session JSON export with original records and explicit
  snapshot scope/consistency metadata.
- Reported output/reasoning token counts and timing-based response rates, with
  unavailable/partial measurements identified and per-response details.
- Administrator-only persistent usage and payload-transfer statistics, with
  UTC period/lifetime totals, unique first-observed history counts, current
  inventory and client-reported JSON download initiation.
- Display of local model choices and the model used by historical responses;
  V2 session model selection and V1 prompt-level overrides.
- Renaming local conversations and confirmed deletion, including child sessions.
- Bounded relay, projected model catalogs, explicit offline/timeout states and
  no automatic mutation retry.
- Responsive web interface and Linux server deployment scaffold.
- Explicit migration of an existing Caddy deployment's missing proxy trust
  settings, with verified route/address discovery and private backups.
- Linux connector execution, Windows cross-compilation and documented limits.
- Native Windows tray, Start/Stop/configuration, portal-state lamp and per-user
  logon startup; portable ZIP and per-user setup scripts.
- Linux systemd user service with explicit start/stop, protected environment
  configuration, optional login startup and data-preserving uninstall.

## 0.2 — Complete live session interaction

- Continuous native OpenCode event-stream forwarding and snapshot reconciliation.
- Separate permission-policy controls, global elicitations, attachments and
  additional native tool formats.
- Model variant controls and provider configuration UI.
- Complete pagination and archive navigation across supported APIs; child tasks
  remain excluded from the ordinary conversation list.
- Concurrent local/browser interaction and reconnect acceptance against pinned
  real OpenCode versions.
- Atomic or incremental export support if provided by an upstream snapshot API.
- Long-running connection and resource-usage verification.

## 0.3 — Installers and workstation integration

- Execute the implemented Windows tray/setup/autostart/DPAPI flows on Windows.
- Signed Windows installer and Linux distribution packages/desktop integration.
- Additional credential migration and managed deployment integration.
- Signed/reproducible releases, checksums and documented update/uninstall behavior.

## Later

- Shared routing for multiple server workers; MySQL storage alone does not
  provide a shared live connector registry. PostgreSQL would be an additional
  database backend beyond the implemented MySQL and legacy SQLite support.
- Optional offline read cache with retention controls.
- Additional access roles and explicit sharing of devices.
- Optional second-factor authentication and expanded audit views.
- Statistics retention/reset controls and additional operational measurements.

Milestones describe planned work, not a release schedule. Completed behavior and
actual test environments are recorded separately in VALIDATION.md.
