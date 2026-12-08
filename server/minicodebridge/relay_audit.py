"""Bounded, content-free mutation audit with explicit uncertain outcomes."""

import logging
import uuid
from urllib.parse import urlsplit

from . import db
from .bridge import BridgeError, strict_json
from .codex import MUTATIONS as CODEX_MUTATIONS


RETENTION_SECONDS = 90 * 24 * 60 * 60
MAX_ENTRIES = 100000


def initialize():
    connection = db.get_db()
    if connection.dialect == "mysql":
        # MySQL's complete schema is created together by db.initialize().
        return
    connection.executescript("""
        CREATE TABLE IF NOT EXISTS relay_audit (
            id TEXT PRIMARY KEY,
            actor_id TEXT NOT NULL,
            device_id TEXT NOT NULL,
            session_id TEXT,
            operation TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            finished_at INTEGER,
            outcome TEXT NOT NULL,
            upstream_status INTEGER
        );
        CREATE INDEX IF NOT EXISTS relay_audit_created ON relay_audit(created_at);
    """)


def begin(actor_id, device_id, request):
    """Record intent before dispatch; failure prevents an unaudited mutation.

    Unknown is intentional: a crash can happen between the remote acceptance
    and our local completion write. No text, titles, directories or model
    settings are persisted, and ordinary polling does not create audit rows.
    """
    if request.get("type") == "codex":
        operation = CODEX_MUTATIONS.get(request["method"])
        if operation is None:
            return None
        params = strict_json(request["params"], precise_numbers=True)
        session_id = params.get("threadId")
    else:
        if request["method"] == "GET":
            return None
        path = urlsplit(request["path"]).path
        parts = path.split("/")
        base = 3 if path.startswith("/api/") else 2
        session_id = parts[base] if len(parts) > base else None
        if path.startswith("/api/experimental/automation/") and parts[-1] in {"pause", "resume"}:
            session_id = None
            operation = "automation_" + parts[-1]
        elif path.startswith("/question/"):
            # The legacy route identifies a request, not its owning session.
            # Never store answers or mislabel the question ID as a session ID.
            session_id = None
            operation = "question_" + parts[-1]
        elif path.startswith("/api/session/") and "/form/" in path:
            operation = "form_cancel" if request["method"] == "DELETE" else "form_reply"
        elif request["method"] == "PATCH":
            operation = "rename"
        elif request["method"] == "DELETE":
            operation = "delete"
        elif session_id is None:
            operation = "create"
        elif parts[-1] in {"abort", "interrupt"}:
            operation = "stop"
        elif parts[-1] == "model":
            operation = "model"
        else:
            operation = "prompt"
    identifier = uuid.uuid4().hex
    timestamp = db.now()
    try:
        connection = db.get_db()
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM relay_audit WHERE created_at<?", (timestamp - RETENTION_SECONDS,))
            count = connection.execute("SELECT COUNT(*) FROM relay_audit").fetchone()[0]
            if count >= MAX_ENTRIES:
                # Retain unfinished intents in preference to old,
                # completed entries. If all slots are occupied, fail closed.
                connection.execute(
                    """DELETE FROM relay_audit WHERE id IN (
                       SELECT id FROM (
                         SELECT id FROM relay_audit WHERE finished_at IS NOT NULL
                         ORDER BY created_at,id LIMIT ?
                       ) AS completed_audits
                    )""", (count - MAX_ENTRIES + 1,),
                )
                if connection.execute("SELECT COUNT(*) FROM relay_audit").fetchone()[0] >= MAX_ENTRIES:
                    raise BridgeError("Mutation audit capacity reached. Please contact the administrator.", 503)
            connection.execute(
                """INSERT INTO relay_audit(id,actor_id,device_id,session_id,operation,created_at,outcome)
                   VALUES(?,?,?,?,?,?,'unknown')""",
                (identifier, actor_id, device_id, session_id, operation, timestamp),
            )
    except db.ERRORS as exc:
        raise BridgeError("Mutation audit is unavailable. The request was not sent.", 503) from exc
    return identifier


def finish(identifier, outcome, status=None):
    if identifier is None:
        return
    if outcome not in {"accepted", "upstream_error", "rejected", "unknown"}:
        raise ValueError("Invalid internal audit outcome.")
    try:
        db.get_db().execute(
            "UPDATE relay_audit SET finished_at=?,outcome=?,upstream_status=? WHERE id=?",
            (db.now(), outcome, status, identifier),
        )
    except db.ERRORS:
        # Preserve the already-written unknown intent. Logging failure after
        # remote execution must not turn a success into an invitation to retry.
        logging.getLogger(__name__).warning("Relay audit completion failed; intent remains unconfirmed.")
