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


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);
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


def public_user(row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"],
        "is_admin": bool(row["is_admin"]),
        "active": bool(row["active"]),
        "created_at": row["created_at"],
    }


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
