"""Persistence for accounts and device credentials.

Chat content belongs to OpenCode and is deliberately not stored here.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import time
import uuid
from pathlib import Path

from flask import current_app, g
from werkzeug.security import generate_password_hash

from .storage import Connection, ERRORS, INTEGRITY_ERRORS, connect, database_config, environment_config
from . import totp


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    mfa_enrolled_at INTEGER,
    recent_limit INTEGER NOT NULL DEFAULT 5
);
CREATE TABLE IF NOT EXISTS user_totp (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret TEXT NOT NULL,
    confirmed_at INTEGER,
    last_step INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS totp_backup_codes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at INTEGER,
    PRIMARY KEY(user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    sign_count INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    transports TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS webauthn_credentials_user ON webauthn_credentials(user_id);
CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
CREATE TABLE IF NOT EXISTS login_attempts (
    bucket_hash TEXT NOT NULL,
    attempted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_attempts_bucket ON login_attempts(bucket_hash,attempted_at);
CREATE INDEX IF NOT EXISTS login_attempts_expiry ON login_attempts(attempted_at);
CREATE TABLE IF NOT EXISTS pairing_codes (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    version TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen INTEGER,
    revoked_at INTEGER,
    services TEXT NOT NULL DEFAULT '["opencode"]'
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
CREATE TABLE IF NOT EXISTS recent_conversations (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    service TEXT NOT NULL,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    visited_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, device_id, session_id)
);
CREATE INDEX IF NOT EXISTS recent_conversations_user ON recent_conversations(user_id, visited_at);
CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id TEXT,
    action TEXT NOT NULL,
    subject_id TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS statistics_metadata (
    id INTEGER PRIMARY KEY CHECK(id=1),
    tracking_started_at INTEGER NOT NULL,
    capture_failures INTEGER NOT NULL DEFAULT 0,
    last_failure_at INTEGER
);
CREATE TABLE IF NOT EXISTS statistics_daily (
    date TEXT NOT NULL,
    metric TEXT NOT NULL,
    value INTEGER NOT NULL,
    PRIMARY KEY(date,metric)
);
CREATE TABLE IF NOT EXISTS statistics_seen (
    kind TEXT NOT NULL,
    id_hash TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    PRIMARY KEY(kind,id_hash)
);
CREATE TABLE IF NOT EXISTS statistics_export_reports (
    id_hash TEXT PRIMARY KEY,
    reported_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS monitoring_metadata (
    id INTEGER PRIMARY KEY CHECK(id=1),
    capture_degraded INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO monitoring_metadata(id) VALUES(1);
CREATE TABLE IF NOT EXISTS monitoring_latest (
    device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    received_at INTEGER NOT NULL,
    payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS monitoring_latest_expiry ON monitoring_latest(received_at);
CREATE TABLE IF NOT EXISTS monitoring_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    timestamp INTEGER NOT NULL,
    minute INTEGER NOT NULL,
    payload TEXT NOT NULL,
    payload_bytes INTEGER NOT NULL,
    UNIQUE(device_id,minute)
);
CREATE INDEX IF NOT EXISTS monitoring_history_device ON monitoring_history(device_id,timestamp);
CREATE INDEX IF NOT EXISTS monitoring_history_expiry ON monitoring_history(timestamp,id);
"""


LOGIN_PERIOD = 600
LOGIN_IP_LIMIT = 10
LOGIN_ACCOUNT_LIMIT = 20
LOGIN_MAX_ENTRIES = 81920


class AuthorizationError(Exception):
    """The request's previously checked authorization no longer applies."""

    def __init__(self, message: str, status: int = 403):
        super().__init__(message)
        self.status = status


def now() -> int:
    return int(time.time())


def token_hash(token: str) -> str:
    """Tokens have 144+ random bits; SHA-256 is sufficient for their storage."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def get_db() -> Connection:
    if "db" not in g:
        # Resolve each context independently. Besides keeping credentials out
        # of path strings, this preserves callers that select a SQLite fixture.
        g.db = connect(database_config(current_app.config), timeout=10)
    return g.db


def close_db(_error=None) -> None:
    connection = g.pop("db", None)
    if connection is not None:
        connection.close()


def initialize() -> None:
    if database_config(current_app.config).backend == "mysql":
        from . import mysql_schema
        mysql_schema.initialize(get_db(), now())
        return
    path = Path(current_app.config["DATABASE"]).expanduser()
    if str(path) == ":memory:":
        raise ValueError("Use a file database; request connections are independent.")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = path.resolve()
    current_app.config["DATABASE"] = str(path)
    if os.name == "posix":
        # SQLite derives WAL/SHM permissions from the database file when opening
        # them. Establish private permissions *before* opening SQLite, including
        # in a pre-existing, traversable directory or after an unclean shutdown.
        _private_sqlite_file(path, create=True)
        for suffix in ("-wal", "-shm", "-journal"):
            _private_sqlite_file(Path(str(path) + suffix), create=False)
    connection = get_db()
    connection.execute("PRAGMA journal_mode = WAL")
    connection.executescript(SCHEMA)
    if "services" not in {row["name"] for row in connection.execute("PRAGMA table_info(devices)")}:
        connection.execute("ALTER TABLE devices ADD COLUMN services TEXT NOT NULL DEFAULT '[\"opencode\"]'")
    if "mfa_enrolled_at" not in {row["name"] for row in connection.execute("PRAGMA table_info(users)")}:
        connection.execute("ALTER TABLE users ADD COLUMN mfa_enrolled_at INTEGER")
    if "recent_limit" not in {row["name"] for row in connection.execute("PRAGMA table_info(users)")}:
        connection.execute("ALTER TABLE users ADD COLUMN recent_limit INTEGER NOT NULL DEFAULT 5")
    connection.insert_ignore(
        "INSERT INTO statistics_metadata(id,tracking_started_at) VALUES(1,?)",
        (now(),),
    )


def _private_sqlite_file(path: Path, *, create: bool) -> None:
    flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if create:
        flags |= os.O_CREAT
    try:
        descriptor = os.open(path, flags, 0o600)
    except FileNotFoundError:
        if create:
            raise
        return
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError("SQLite database and journal paths must be regular files.")
        if metadata.st_uid != os.geteuid() or metadata.st_nlink != 1:
            raise ValueError("SQLite files must belong to the server user and have no hard links.")
        os.fchmod(descriptor, 0o600)
    finally:
        os.close(descriptor)


def audit(action: str, actor_id: str | None = None, subject_id: str | None = None):
    get_db().execute(
        "INSERT INTO audit_events(actor_id,action,subject_id,created_at) VALUES(?,?,?,?)",
        (actor_id, action, subject_id, now()),
    )


def create_user(
    username: str, password: str, is_admin: bool = False, *,
    actor_id: str | None = None, actor_sid: str | None = None,
) -> dict:
    """Create an account; HTTP callers supply the administrator's session.

    Password hashing precedes the writer transaction. The administrator's live
    session, active state and role are checked again inside that transaction,
    immediately before the account and its audit event are written. Calls with
    no actor are reserved for the trusted local bootstrap command and fixtures.
    """
    if not isinstance(username, str) or not re.fullmatch(r"[A-Za-z0-9._-]{3,64}", username):
        raise ValueError("Username must contain 3–64 letters, digits, dots, underscores or hyphens.")
    if not isinstance(password, str) or not password:
        raise ValueError("A nonempty password is required.")
    try:
        password.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError("Passwords must contain valid Unicode characters.") from exc
    if not isinstance(is_admin, bool):
        raise ValueError("is_admin must be a boolean.")
    password_hash = generate_password_hash(password)
    user_id = uuid.uuid4().hex
    timestamp = now()
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        if actor_id is not None or actor_sid is not None:
            require_admin_session(actor_id, actor_sid)
        connection.execute(
            "INSERT INTO users(id,username,password_hash,is_admin,created_at) VALUES(?,?,?,?,?)",
            (user_id, username, password_hash, int(is_admin), timestamp),
        )
        if actor_id is not None:
            audit("user.created", actor_id, user_id)
    return {
        "id": user_id,
        "username": username,
        "is_admin": is_admin,
        "active": True,
        "created_at": timestamp,
    }


RECENT_DEFAULT_LIMIT = 5
RECENT_MAX_LIMIT = 20
RECENT_RETENTION = 50
RECENT_IDENTIFIER = re.compile(r"[A-Za-z0-9_.:-]{1,128}")


def recent_identifier(value) -> bool:
    """Recent-list identifiers are opaque OpenCode/device IDs, never paths."""
    return isinstance(value, str) and RECENT_IDENTIFIER.fullmatch(value) is not None


def recent_limit(user_id: str) -> int:
    row = get_db().execute("SELECT recent_limit FROM users WHERE id=?", (user_id,)).fetchone()
    value = int(row["recent_limit"]) if row is not None and row["recent_limit"] is not None else RECENT_DEFAULT_LIMIT
    return value if 1 <= value <= RECENT_MAX_LIMIT else RECENT_DEFAULT_LIMIT


def set_recent_limit(user_id: str, value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= RECENT_MAX_LIMIT:
        raise ValueError(f"The recent-conversation count must be between 1 and {RECENT_MAX_LIMIT}.")
    connection = get_db()
    with connection:
        changed = connection.execute("UPDATE users SET recent_limit=? WHERE id=?", (value, user_id))
        if getattr(changed, "rowcount", 1) == 0:
            raise ValueError("Account not found.")
    return value


def recent_conversations(user_id: str, limit: int | None = None) -> list[dict]:
    """Return the newest visited conversations first, bounded by the setting.

    Only original identifiers and a display title are kept.  Prompts, messages
    and file contents never enter this table.
    """
    count = recent_limit(user_id) if limit is None else max(1, min(int(limit), RECENT_MAX_LIMIT))
    rows = get_db().execute(
        """SELECT device_id,service,project_id,session_id,title,visited_at
           FROM recent_conversations WHERE user_id=?
           ORDER BY visited_at DESC, session_id DESC LIMIT ?""",
        (user_id, count),
    ).fetchall()
    return [{
        "device_id": row["device_id"], "service": row["service"],
        "project_id": row["project_id"], "session_id": row["session_id"],
        "title": row["title"], "visited_at": row["visited_at"],
    } for row in rows]


def record_recent(user_id: str, *, device_id: str, service: str, project_id: str,
                  session_id: str, title: str) -> None:
    if not all(recent_identifier(value) for value in (device_id, project_id, session_id)):
        raise ValueError("Invalid conversation identity.")
    if service not in {"opencode", "codex"}:
        raise ValueError("Invalid service.")
    if not isinstance(title, str) or not title.strip() or len(title) > 300:
        raise ValueError("A conversation title of at most 300 characters is required.")
    if any(ord(character) < 32 or ord(character) == 127 for character in title):
        raise ValueError("Conversation titles must not contain control characters.")
    timestamp = int(time.time() * 1000)
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        owned = connection.execute(
            "SELECT 1 FROM devices WHERE id=? AND user_id=? AND revoked_at IS NULL",
            (device_id, user_id),
        ).fetchone()
        if owned is None:
            raise ValueError("Device not found.")
        if connection.dialect == "mysql":
            statement = """INSERT INTO recent_conversations(user_id,device_id,service,project_id,session_id,title,visited_at)
                           VALUES(?,?,?,?,?,?,?) AS incoming ON DUPLICATE KEY UPDATE
                           service=incoming.service,project_id=incoming.project_id,
                           title=incoming.title,visited_at=incoming.visited_at"""
        else:
            statement = """INSERT INTO recent_conversations(user_id,device_id,service,project_id,session_id,title,visited_at)
                           VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,device_id,session_id) DO UPDATE SET
                           service=excluded.service,project_id=excluded.project_id,
                           title=excluded.title,visited_at=excluded.visited_at"""
        connection.execute(statement, (user_id, device_id, service, project_id, session_id, title, timestamp))
        # Retention never evicts the conversation that was just visited, and the
        # same-second order stays deterministic without a database sequence.
        others = connection.execute(
            """SELECT device_id, session_id FROM recent_conversations
               WHERE user_id=? AND NOT (device_id=? AND session_id=?)
               ORDER BY visited_at DESC, session_id DESC""",
            (user_id, device_id, session_id),
        ).fetchall()
        for row in others[RECENT_RETENTION - 1:]:
            connection.execute(
                "DELETE FROM recent_conversations WHERE user_id=? AND device_id=? AND session_id=?",
                (user_id, row["device_id"], row["session_id"]),
            )


def forget_recent_device(user_id: str, device_id: str) -> None:
    """Remove an unpaired computer's labels; its source sessions stay untouched."""
    connection = get_db()
    with connection:
        connection.execute(
            "DELETE FROM recent_conversations WHERE user_id=? AND device_id=?",
            (user_id, device_id),
        )


def public_user(row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"],        "is_admin": bool(row["is_admin"]),
        "active": bool(row["active"]),
        "created_at": row["created_at"],
    }


def mfa_status(user_id: str) -> dict:
    """Describe the second factors currently protecting one account."""
    connection = get_db()
    totp_row = connection.execute(
        "SELECT confirmed_at FROM user_totp WHERE user_id=?", (user_id,),
    ).fetchone()
    passkeys = connection.execute(
        "SELECT COUNT(*) AS total FROM webauthn_credentials WHERE user_id=?", (user_id,),
    ).fetchone()["total"]
    backup = connection.execute(
        "SELECT COUNT(*) AS total FROM totp_backup_codes WHERE user_id=? AND used_at IS NULL",
        (user_id,),
    ).fetchone()["total"]
    user = connection.execute("SELECT mfa_enrolled_at FROM users WHERE id=?", (user_id,)).fetchone()
    return {
        "totp": bool(totp_row is not None and totp_row["confirmed_at"] is not None),
        "totp_setup": bool(totp_row is not None and totp_row["confirmed_at"] is None),
        "passkeys": int(passkeys),
        "backup_codes": int(backup),
        "enrolled": bool(user is not None and user["mfa_enrolled_at"] is not None),
    }


def totp_begin(user_id: str) -> None:
    """Replace any pending enrollment with a fresh, unconfirmed secret.

    An already confirmed authenticator is never overwritten here; replacing it
    requires a valid current code, which the HTTP layer checks first.
    """
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = connection.execute(
            "SELECT confirmed_at FROM user_totp WHERE user_id=?", (user_id,),
        ).fetchone()
        if existing is not None and existing["confirmed_at"] is not None:
            raise ValueError("An authenticator is already active.")
        connection.execute("DELETE FROM user_totp WHERE user_id=?", (user_id,))
        connection.execute(
            "INSERT INTO user_totp(user_id,secret,confirmed_at,last_step,created_at) VALUES(?,?,NULL,0,?)",
            (user_id, totp.seal(totp.new_secret(), current_app.config["SECRET_KEY"]), now()),
        )


def totp_pending_secret(user_id: str) -> str | None:
    """Return the plaintext secret of a pending enrollment, if one exists."""
    row = get_db().execute(
        "SELECT secret,confirmed_at FROM user_totp WHERE user_id=?", (user_id,),
    ).fetchone()
    if row is None or row["confirmed_at"] is not None:
        return None
    return totp.open_sealed(row["secret"], current_app.config["SECRET_KEY"])


def totp_confirm(user_id: str, step: int) -> None:
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT confirmed_at FROM user_totp WHERE user_id=?", (user_id,),
        ).fetchone()
        if row is None or row["confirmed_at"] is not None:
            raise ValueError("There is no pending authenticator enrollment.")
        timestamp = now()
        connection.execute(
            "UPDATE user_totp SET confirmed_at=?,last_step=? WHERE user_id=?",
            (timestamp, step, user_id),
        )
        connection.execute(
            "UPDATE users SET mfa_enrolled_at=? WHERE id=? AND mfa_enrolled_at IS NULL",
            (timestamp, user_id),
        )


def totp_disable(user_id: str) -> None:
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM user_totp WHERE user_id=?", (user_id,))
        connection.execute("DELETE FROM totp_backup_codes WHERE user_id=?", (user_id,))
        passkey = connection.execute(
            "SELECT 1 FROM webauthn_credentials WHERE user_id=? LIMIT 1", (user_id,),
        ).fetchone()
        if passkey is None:
            connection.execute("UPDATE users SET mfa_enrolled_at=NULL WHERE id=?", (user_id,))


def backup_codes_replace(user_id: str, hashes: list[str]) -> None:
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM totp_backup_codes WHERE user_id=?", (user_id,))
        connection.executemany(
            "INSERT INTO totp_backup_codes(user_id,code_hash,used_at) VALUES(?,?,NULL)",
            [(user_id, digest) for digest in hashes],
        )


def verify_second_factor(user_id: str, code: str, at: int | None = None) -> str | None:
    """Consume one authenticator code or backup code.

    Returns ``"totp"``, ``"backup"`` or ``None``.  Consumption is atomic so a
    code cannot be replayed by parallel requests.
    """
    timestamp = now() if at is None else at
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT secret,last_step FROM user_totp WHERE user_id=? AND confirmed_at IS NOT NULL",
            (user_id,),
        ).fetchone()
        if row is not None:
            try:
                secret = totp.open_sealed(row["secret"], current_app.config["SECRET_KEY"])
            except ValueError:
                secret = ""
            step = totp.matching_step(secret, code, at=timestamp, last_step=row["last_step"])
            if step is not None:
                connection.execute(
                    "UPDATE user_totp SET last_step=? WHERE user_id=?", (step, user_id),
                )
                return "totp"
        digest = totp.backup_code_hash(code) if totp.normalize_backup_code(code) else None
        if digest:
            used = connection.execute(
                "SELECT used_at FROM totp_backup_codes WHERE user_id=? AND code_hash=?",
                (user_id, digest),
            ).fetchone()
            if used is not None and used["used_at"] is None:
                connection.execute(
                    "UPDATE totp_backup_codes SET used_at=? WHERE user_id=? AND code_hash=?",
                    (timestamp, user_id, digest),
                )
                return "backup"
    return None


def passkey_identifier(credential_id: str) -> str:
    """Return the primary key for a credential without storing it twice."""
    return hashlib.sha256(("minicodebridge-passkey:" + credential_id).encode("utf-8")).hexdigest()


def passkey_credentials(user_id: str):
    """List an account's passkeys in enrollment order."""
    return get_db().execute(
        "SELECT * FROM webauthn_credentials WHERE user_id=? ORDER BY created_at,id_hash",
        (user_id,),
    ).fetchall()


def passkey_credential(credential_id: str):
    """Resolve the account and key material behind one credential id."""
    if not isinstance(credential_id, str) or not credential_id or len(credential_id) > 1400:
        return None
    return get_db().execute(
        "SELECT * FROM webauthn_credentials WHERE id_hash=?",
        (passkey_identifier(credential_id),),
    ).fetchone()


def passkey_add(user_id: str, credential_id: str, public_key: str, sign_count: int,
                name: str, transports="") -> None:
    """Store a verified credential and mark the account as enrolled."""
    if not isinstance(credential_id, str) or not 16 <= len(credential_id) <= 1400:
        raise ValueError("The passkey identifier is invalid.")
    if not isinstance(public_key, str) or not 16 <= len(public_key) <= 4096:
        raise ValueError("The passkey key is invalid.")
    label = " ".join(str(name or "").split())[:80] or "Passkey"
    known = {"usb", "nfc", "ble", "smart-card", "internal", "cable", "hybrid"}
    if isinstance(transports, str):
        transports = transports.split(",")
    transport_text = ",".join(
        item for item in dict.fromkeys(transports or []) if isinstance(item, str) and item in known
    )[:120]
    connection = get_db()
    try:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                """INSERT INTO webauthn_credentials
                   (id_hash,user_id,credential_id,public_key,sign_count,name,transports,created_at,last_used_at)
                   VALUES(?,?,?,?,?,?,?,?,NULL)""",
                (passkey_identifier(credential_id), user_id, credential_id,
                 public_key, max(0, int(sign_count or 0)), label, transport_text, now()),
            )
    except INTEGRITY_ERRORS as exc:
        raise ValueError("This passkey is already registered.") from exc
    refresh_mfa_enrollment(user_id)


def passkey_used(credential_id: str, sign_count: int, at: int | None = None) -> None:
    """Record one successful assertion without accepting a replayed counter."""
    value = max(0, int(sign_count or 0))
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT sign_count FROM webauthn_credentials WHERE id_hash=?",
            (passkey_identifier(credential_id),),
        ).fetchone()
        if row is None:
            raise ValueError("This passkey is not registered.")
        if value < int(row["sign_count"]):
            raise ValueError("The passkey counter went backwards.")
        connection.execute(
            "UPDATE webauthn_credentials SET sign_count=?,last_used_at=? WHERE id_hash=?",
            (value, now() if at is None else at, passkey_identifier(credential_id)),
        )


def passkey_remove(user_id: str, credential_id: str) -> None:
    """Delete one of the account's passkeys, never the last factor."""
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute(
            "SELECT 1 FROM webauthn_credentials WHERE user_id=? AND id_hash=?",
            (user_id, passkey_identifier(credential_id)),
        ).fetchone()
        if row is None:
            raise ValueError("This passkey is not registered.")
        authenticated = connection.execute(
            "SELECT 1 FROM user_totp WHERE user_id=? AND confirmed_at IS NOT NULL", (user_id,),
        ).fetchone()
        remaining = connection.execute(
            "SELECT COUNT(*) AS total FROM webauthn_credentials WHERE user_id=?", (user_id,),
        ).fetchone()["total"]
        if authenticated is None and int(remaining) <= 1:
            raise ValueError("Add another factor before removing the last passkey.")
        connection.execute(
            "DELETE FROM webauthn_credentials WHERE user_id=? AND id_hash=?",
            (user_id, passkey_identifier(credential_id)),
        )
    refresh_mfa_enrollment(user_id)


def refresh_mfa_enrollment(user_id: str) -> None:
    """Keep the users flag in sync with at least one confirmed second factor."""
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        confirmed = connection.execute(
            "SELECT 1 FROM user_totp WHERE user_id=? AND confirmed_at IS NOT NULL", (user_id,),
        ).fetchone()
        passkey = connection.execute(
            "SELECT 1 FROM webauthn_credentials WHERE user_id=? LIMIT 1", (user_id,),
        ).fetchone()
        if confirmed is not None or passkey is not None:
            connection.execute(
                "UPDATE users SET mfa_enrolled_at=? WHERE id=? AND mfa_enrolled_at IS NULL",
                (now(), user_id),
            )
        else:
            connection.execute("UPDATE users SET mfa_enrolled_at=NULL WHERE id=?", (user_id,))


def session_user(sid: str | None):
    if not isinstance(sid, str) or len(sid) > 256:
        return None
    return get_db().execute(
        """SELECT u.*, s.csrf_token, s.expires_at FROM auth_sessions s
           JOIN users u ON u.id=s.user_id
           WHERE s.token_hash=? AND s.expires_at>? AND u.active=1""",
        (token_hash(sid), now()),
    ).fetchone()


def require_admin_session(actor_id: str | None, sid: str | None):
    """Recheck an administrator while holding the caller's writer transaction."""
    if not get_db().in_transaction:
        raise RuntimeError("Administrative writes require an active transaction.")
    current = session_user(sid)
    if current is None or current["id"] != actor_id:
        raise AuthorizationError("Your session changed. Please sign in again.", 401)
    if not current["is_admin"]:
        raise AuthorizationError("Administrator access is required.", 403)
    return current


def allow_login_attempt(username: str, remote_addr: str | None) -> bool:
    """Reserve one attempt in durable IP and case-insensitive account windows.

    Admission is atomic across request threads and process restarts. Rejected
    attempts do not extend a window, and active limits are never evicted by
    new attacker-controlled keys. Only hashes and bounded timestamps persist;
    an exhausted global storage budget rejects new attempts until expiry.
    """
    address = remote_addr if isinstance(remote_addr, str) and len(remote_addr) <= 256 else "invalid"
    buckets = [(token_hash("login-ip:" + address), LOGIN_IP_LIMIT)]
    if isinstance(username, str) and re.fullmatch(r"[A-Za-z0-9._-]{3,64}", username):
        buckets.append((token_hash("login-account:" + username.lower()), LOGIN_ACCOUNT_LIMIT))
    timestamp = now()
    connection = get_db()
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("DELETE FROM login_attempts WHERE attempted_at<=?", (timestamp - LOGIN_PERIOD,))
        for key, limit in buckets:
            count = connection.execute(
                "SELECT COUNT(*) FROM login_attempts WHERE bucket_hash=?", (key,),
            ).fetchone()[0]
            if count >= limit:
                return False
        total = connection.execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0]
        if total + len(buckets) > LOGIN_MAX_ENTRIES:
            return False
        connection.executemany(
            "INSERT INTO login_attempts(bucket_hash,attempted_at) VALUES(?,?)",
            [(key, timestamp) for key, _ in buckets],
        )
    return True


def agent_device(token: str | None):
    if not isinstance(token, str) or not 20 <= len(token) <= 256:
        return None
    return get_db().execute(
        """SELECT d.* FROM devices d JOIN users u ON u.id=d.user_id
           WHERE d.token_hash=? AND d.revoked_at IS NULL AND u.active=1""",
        (token_hash(token),),
    ).fetchone()


def device_authorized(device_id: str, owner_id: str | None = None) -> bool:
    query = """SELECT 1 FROM devices d JOIN users u ON u.id=d.user_id
               WHERE d.id=? AND d.revoked_at IS NULL AND u.active=1"""
    values = [device_id]
    if owner_id is not None:
        query += " AND d.user_id=?"
        values.append(owner_id)
    return get_db().execute(query, values).fetchone() is not None


def refresh_agent_metadata(device_id: str, owner_id: str, credential_hash: str, version: str, platform: str,
                           services=("opencode",)) -> bool:
    """Refresh an authenticated hello without accepting a stale authorization.

    Called inside Bridge.attach's lock, so a replaced socket cannot overwrite
    its successor's metadata after attachment. The single UPDATE rechecks the
    original owner, credential, revocation and active-account state atomically.
    """
    updated = get_db().execute(
        """UPDATE devices SET version=?, platform=?, last_seen=?, services=?
           WHERE id=? AND user_id=? AND token_hash=? AND revoked_at IS NULL
             AND EXISTS (SELECT 1 FROM users WHERE users.id=devices.user_id AND users.active=1)""",
        (version, platform, now(), json.dumps(list(services), separators=(",", ":")), device_id, owner_id, credential_hash),
    )
    return updated.rowcount == 1
