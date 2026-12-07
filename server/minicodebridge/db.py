"""Small SQLite persistence layer for accounts and device credentials.

Chat content belongs to OpenCode and is deliberately not stored here.
"""

from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import time
import uuid
from pathlib import Path

from flask import current_app, g
from werkzeug.security import generate_password_hash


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
    revoked_at INTEGER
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
"""


def now() -> int:
    return int(time.time())


def token_hash(token: str) -> str:
    """Tokens have 144+ random bits; SHA-256 is sufficient for their storage."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def get_db() -> sqlite3.Connection:
    if "db" not in g:
        connection = sqlite3.connect(
            current_app.config["DATABASE"], timeout=10, isolation_level=None
        )
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA busy_timeout = 10000")
        g.db = connection
    return g.db


def close_db(_error=None) -> None:
    connection = g.pop("db", None)
    if connection is not None:
        connection.close()


def initialize() -> None:
    path = Path(current_app.config["DATABASE"]).expanduser()
    if str(path) == ":memory:":
        raise ValueError("Use a file database; request connections are independent.")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    current_app.config["DATABASE"] = str(path.resolve())
    connection = get_db()
    connection.execute("PRAGMA journal_mode = WAL")
    connection.executescript(SCHEMA)
    connection.execute(
        "INSERT OR IGNORE INTO statistics_metadata(id,tracking_started_at) VALUES(1,?)",
        (now(),),
    )
    if os.name == "posix":
        path.chmod(0o600)


def audit(action: str, actor_id: str | None = None, subject_id: str | None = None):
    get_db().execute(
        "INSERT INTO audit_events(actor_id,action,subject_id,created_at) VALUES(?,?,?,?)",
        (actor_id, action, subject_id, now()),
    )


def create_user(username: str, password: str, is_admin: bool = False) -> dict:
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
    user_id = uuid.uuid4().hex
    timestamp = now()
    get_db().execute(
        "INSERT INTO users(id,username,password_hash,is_admin,created_at) VALUES(?,?,?,?,?)",
        (user_id, username, generate_password_hash(password), int(is_admin), timestamp),
    )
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


def refresh_agent_metadata(device_id: str, owner_id: str, credential_hash: str, version: str, platform: str) -> bool:
    """Refresh an authenticated hello without accepting a stale authorization.

    Called inside Bridge.attach's lock, so a replaced socket cannot overwrite
    its successor's metadata after attachment. The single UPDATE rechecks the
    original owner, credential, revocation and active-account state atomically.
    """
    updated = get_db().execute(
        """UPDATE devices SET version=?, platform=?, last_seen=?
           WHERE id=? AND user_id=? AND token_hash=? AND revoked_at IS NULL
             AND EXISTS (SELECT 1 FROM users WHERE users.id=devices.user_id AND users.active=1)""",
        (version, platform, now(), device_id, owner_id, credential_hash),
    )
    return updated.rowcount == 1
