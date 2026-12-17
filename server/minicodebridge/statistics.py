"""Persistent, content-free operational statistics.

HTTP bytes mean request payload bytes actually read by the application and
response payload bytes handed to WSGI. WebSocket bytes mean complete message
payloads received/sent, additionally split by wire message function (chat
relay, monitoring, connection); types without an attribution remain in the
WebSocket totals and in the chart's unclassified remainder. Neither
measurement includes headers, framing, TLS or compression, nor proves receipt
by a remote client. Original transcript IDs are hashed only for
deduplication; text and credentials are never stored here.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from . import db


COUNTERS = (
    "http_requests", "http_errors", "http_received_bytes", "http_sent_bytes",
    "ws_received_messages", "ws_sent_messages", "ws_received_bytes", "ws_sent_bytes",
    "relay_sent_bytes", "relay_received_bytes",
    "monitor_sent_bytes", "monitor_received_bytes",
    "link_sent_bytes", "link_received_bytes",
    "relay_requests", "relay_succeeded", "relay_failed", "prompts_accepted",
    "observed_sessions", "observed_messages", "observed_user_messages",
    "observed_assistant_messages", "observed_other_messages", "exports",
    "export_bytes", "export_messages", "export_pages",
)
MAX_EXPORT_BYTES = 128 * 1024 * 1024
MAX_EXPORT_PAGES = 10000
_SESSION_ROUTE = re.compile(r"/(?:api/)?session/([A-Za-z0-9_-]{1,128})(?:/(message|children))?")
_PROMPT_ROUTE = re.compile(r"(?:/api/session/[A-Za-z0-9_-]{1,128}/prompt|/session/[A-Za-z0-9_-]{1,128}/(?:prompt_async|message))")


def _day(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()


def _identity(*parts):
    # Length-delimited JSON avoids ambiguous concatenated IDs; ensure_ascii
    # also tolerates untrusted JSON strings without storing their original text.
    raw = json.dumps(parts, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("ascii")).hexdigest()


def _original_id(value):
    return isinstance(value, str) and 0 < len(value) <= 512 and not any(ord(c) < 32 for c in value)


def _collection(document):
    if isinstance(document, list):
        return document
    if isinstance(document, dict):
        for key in ("data", "items", "sessions", "messages"):
            if isinstance(document.get(key), list):
                return document[key]
    return None


def _observations(device_id, operation, result):
    """Return only hashed identities for supported original history shapes."""
    if operation.get("type") == "codex":
        return _codex_observations(device_id, operation, result)
    if operation["method"] != "GET":
        return [], []
    path = urlsplit(operation["path"]).path
    route = _SESSION_ROUTE.fullmatch(path)
    collection_route = path in {"/api/session", "/session", "/api/session/active"}
    if not collection_route and not route:
        return [], []
    # /session/status is a status map, not a session named "status".
    if path == "/session/status":
        return [], []
    try:
        document = json.loads(result.get("body", ""))
    except (ValueError, TypeError, RecursionError):
        return [], []
    sessions, messages = set(), {}
    if collection_route or route.group(2) == "children":
        for item in _collection(document) or []:
            if isinstance(item, dict) and _original_id(item.get("id")):
                sessions.add(_identity(device_id, item["id"]))
    elif route.group(2) == "message":
        session_id = route.group(1)
        items = _collection(document)
        if items is not None:
            sessions.add(_identity(device_id, session_id))
        for item in items or []:
            if not isinstance(item, dict):
                continue
            info = item.get("info") if isinstance(item.get("info"), dict) else item
            message_id = info.get("id")
            if not _original_id(message_id):
                continue
            if info.get("sessionID") is not None and info["sessionID"] != session_id:
                continue
            role = info.get("role") or info.get("type")
            role = role if isinstance(role, str) and role in {"user", "assistant"} else "other"
            messages.setdefault(_identity(device_id, session_id, message_id), role)
    else:
        info = document.get("data", document) if isinstance(document, dict) else None
        if isinstance(info, dict) and info.get("id") == route.group(1):
            sessions.add(_identity(device_id, info["id"]))
    return sessions, messages.items()


def _codex_observations(device_id, operation, result):
    """Keep Codex identities separate from OpenCode without storing content."""
    method = operation.get("method")
    if method not in {"thread/list", "thread/read", "thread/resume", "thread/start",
                       "thread/items/list", "thread/items/read", "thread/turns/list"}:
        return [], []
    try:
        params = json.loads(operation["params"])
        document = json.loads(result.get("body", ""))
    except (ValueError, KeyError, TypeError, RecursionError):
        return [], []
    if not isinstance(document, dict):
        return [], []
    sessions, messages = set(), {}
    if method == "thread/list":
        for item in _collection(document) or []:
            if isinstance(item, dict) and _original_id(item.get("id")):
                sessions.add(_identity(device_id, "codex", item["id"]))
        return sessions, []
    thread_id = params.get("threadId")
    if method in {"thread/read", "thread/resume", "thread/start"}:
        thread = document.get("thread")
        if (isinstance(thread, dict) and _original_id(thread.get("id"))
                and (method == "thread/start" or thread["id"] == thread_id)):
            sessions.add(_identity(device_id, "codex", thread["id"]))
        return sessions, []
    if not _original_id(thread_id) or not isinstance(document.get("data"), list):
        return [], []
    sessions.add(_identity(device_id, "codex", thread_id))
    entries = document["data"]
    if method == "thread/turns/list":
        entries = [item for turn in entries if isinstance(turn, dict)
                   for item in (turn.get("items") if isinstance(turn.get("items"), list) else [])]
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        item = entry.get("item", entry)
        if not isinstance(item, dict) or not _original_id(item.get("id")):
            continue
        role = {"userMessage": "user", "agentMessage": "assistant"}.get(item.get("type"), "other")
        messages.setdefault(_identity(device_id, "codex", thread_id, item["id"]), role)
    return sessions, messages.items()


def validate_export_report(value):
    if not isinstance(value, dict) or set(value) != {"export_id", "bytes", "messages", "pages"}:
        raise ValueError("An export ID, byte count, message count and page count are required.")
    identifier = value["export_id"]
    try:
        valid_id = isinstance(identifier, str) and str(uuid.UUID(identifier)) == identifier.lower()
    except (ValueError, AttributeError):
        valid_id = False
    if not valid_id:
        raise ValueError("A canonical UUID export ID is required.")
    limits = {"bytes": (1, MAX_EXPORT_BYTES), "messages": (0, 2147483647), "pages": (1, MAX_EXPORT_PAGES)}
    for field, (minimum, maximum) in limits.items():
        number = value[field]
        if type(number) is not int or not minimum <= number <= maximum:
            raise ValueError("Export metadata contains an invalid count.")
    return {**value, "export_id": identifier.lower()}


class StatisticsStore:
    """Short independent transactions also work after a request context exits.

    Captures fail open: metrics failures must never repeat or fail an accepted
    OpenCode operation. A gap is kept in memory and persisted at the next
    successful transaction; the admin API exposes that historical degradation.
    """

    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        self.pending_failures = 0
        self.last_failure_at = None

    def _connect(self):
        return db.connect(self.path, timeout=0.25)

    def _flush_failures(self, connection):
        if self.pending_failures:
            connection.execute(
                "UPDATE statistics_metadata SET capture_failures=capture_failures+?, last_failure_at=? WHERE id=1",
                (self.pending_failures, self.last_failure_at),
            )

    def _write(self, action):
        with self.lock:
            connection = None
            try:
                connection = self._connect()
                with connection:
                    connection.execute("BEGIN IMMEDIATE")
                    self._flush_failures(connection)
                    result = action(connection, int(time.time()))
                self.pending_failures = 0
                return result
            except (*db.ERRORS, OSError):
                self.pending_failures += 1
                self.last_failure_at = int(time.time())
                if self.pending_failures == 1:
                    logging.getLogger(__name__).warning("Statistics capture failed; operational requests continue.")
                return False
            finally:
                if connection is not None:
                    connection.close()

    @staticmethod
    def _increment(connection, timestamp, values):
        if connection.dialect == "mysql":
            statement = """INSERT INTO statistics_daily(date,metric,value) VALUES(?,?,?) AS incoming
                           ON DUPLICATE KEY UPDATE value=statistics_daily.value+incoming.value"""
        else:
            statement = """INSERT INTO statistics_daily(date,metric,value) VALUES(?,?,?)
                           ON CONFLICT(date,metric) DO UPDATE SET value=value+excluded.value"""
        connection.executemany(
            statement,
            [(_day(timestamp), name, value) for name, value in values.items() if value],
        )

    def record(self, **values):
        if not values:
            return True
        if any(name not in COUNTERS or type(value) is not int or value < 0 for name, value in values.items()):
            raise ValueError("Invalid internal statistics counter.")

        def capture(connection, timestamp):
            self._increment(connection, timestamp, values)
            return True

        return self._write(capture)

    def relay_finished(self, device_id, operation, result, succeeded):
        sessions, messages = _observations(device_id, operation, result) if succeeded else ([], [])
        if operation is not None and operation.get("type") == "codex":
            prompt = bool(succeeded and operation["method"] in {"turn/start", "turn/steer"})
        else:
            prompt = bool(succeeded and operation["method"] == "POST" and _PROMPT_ROUTE.fullmatch(urlsplit(operation["path"]).path))

        def capture(connection, timestamp):
            values = {"relay_succeeded" if succeeded else "relay_failed": 1}
            if prompt:
                values["prompts_accepted"] = 1
            for identity in sessions:
                inserted = connection.insert_ignore(
                    "INSERT INTO statistics_seen(kind,id_hash,first_seen) VALUES('session',?,?)", (identity, timestamp),
                )
                if inserted.rowcount:
                    values["observed_sessions"] = values.get("observed_sessions", 0) + 1
            for identity, role in messages:
                inserted = connection.insert_ignore(
                    "INSERT INTO statistics_seen(kind,id_hash,first_seen) VALUES('message',?,?)", (identity, timestamp),
                )
                if inserted.rowcount:
                    values["observed_messages"] = values.get("observed_messages", 0) + 1
                    name = "observed_" + role + "_messages"
                    values[name] = values.get(name, 0) + 1
            self._increment(connection, timestamp, values)
            return True

        return self._write(capture)

    def export_report(self, device_id, value):
        identity = _identity(device_id, value["export_id"])

        def capture(connection, timestamp):
            inserted = connection.insert_ignore(
                "INSERT INTO statistics_export_reports(id_hash,reported_at) VALUES(?,?)", (identity, timestamp),
            )
            if not inserted.rowcount:
                return False
            self._increment(connection, timestamp, {
                "exports": 1, "export_bytes": value["bytes"],
                "export_messages": value["messages"], "export_pages": value["pages"],
            })
            return True

        return self._write(capture)

    def snapshot(self, days, online):
        timestamp = int(time.time())
        today = datetime.fromtimestamp(timestamp, timezone.utc).date()
        dates = [(today - timedelta(days=offset)).isoformat() for offset in range(days - 1, -1, -1)]
        with self.lock:
            connection = self._connect()
            try:
                # All persisted counters/inventory share one read snapshot.
                connection.execute("BEGIN")
                metadata = connection.execute("SELECT * FROM statistics_metadata WHERE id=1").fetchone()
                totals = dict.fromkeys(COUNTERS, 0)
                for row in connection.execute("SELECT metric,SUM(value) AS value FROM statistics_daily GROUP BY metric"):
                    if row["metric"] in totals:
                        # MySQL returns SUM(BIGINT) as Decimal; preserve JSON integers.
                        totals[row["metric"]] = int(row["value"])
                buckets = {date: {"date": date, **dict.fromkeys(COUNTERS, 0)} for date in dates}
                for row in connection.execute("SELECT * FROM statistics_daily WHERE date>=? AND date<=?", (dates[0], dates[-1])):
                    if row["metric"] in totals:
                        buckets[row["date"]][row["metric"]] = int(row["value"])
                users = connection.execute(
                    "SELECT COUNT(*) AS total,COALESCE(SUM(active),0) AS active,COALESCE(SUM(is_admin),0) AS admin FROM users",
                ).fetchone()
                devices = connection.execute(
                    "SELECT d.id,d.revoked_at,u.active FROM devices d JOIN users u ON u.id=d.user_id",
                ).fetchall()
            finally:
                connection.close()
            failures = metadata["capture_failures"] + self.pending_failures
            last_failure = self.last_failure_at or metadata["last_failure_at"]
        daily = list(buckets.values())
        active = [row for row in devices if row["revoked_at"] is None and row["active"]]
        return {
            "tracking_started_at": metadata["tracking_started_at"],
            "generated_at": timestamp, "days": days, "timezone": "UTC", "totals": totals,
            "period": {name: sum(row[name] for row in daily) for name in COUNTERS},
            "daily": daily,
            "inventory": {
                "users_total": int(users["total"]), "users_active": int(users["active"]), "users_admin": int(users["admin"]),
                "devices_total": len(devices), "devices_active": len(active),
                "devices_revoked": sum(row["revoked_at"] is not None for row in devices),
                "devices_online": sum(bool(online(row["id"])) for row in active),
            },
            "capture": {"degraded": failures > 0, "failures": failures, "last_failure_at": last_failure},
            "measurement": {
                "traffic": "application-payload",
                "http": "all-request-bodies-read-and-response-bodies-emitted-including-static-health-and-SSE",
                "websocket": "complete-application-message-payloads-excluding-upgrade-and-control-frames",
                "websocket_functions": "connector-payloads-split-by-wire-message-type;-unparseable-or-unknown-types-remain-unclassified",
                "excluded": "HTTP-headers-TLS-framing-compression-unread-request-bodies-and-confirmed-client-receipt",
                "exports": "client-reported-download-initiated",
                "histories": "unique-original-IDs-per-device-first-observed-since-tracking",
            },
        }


def payload_size(value):
    return len(value.encode("utf-8")) if isinstance(value, str) else len(value)


# Wire message types and the statistics function they belong to
# (docs/PROTOCOL.md). Unknown or unparseable types still count in the
# WebSocket totals but stay unattributed, including traffic recorded before
# this split existed.
WS_FUNCTIONS = {
    "request": "relay", "response": "relay", "event": "relay", "codex": "relay",
    "monitor": "monitor", "telemetry": "monitor",
    "hello": "link", "welcome": "link", "heartbeat": "link", "ping": "link",
}


def _ws_function(value):
    try:
        message = json.loads(value)
    except (ValueError, TypeError, RecursionError):
        return None
    kind = message.get("type") if isinstance(message, dict) else None
    return WS_FUNCTIONS.get(kind) if isinstance(kind, str) else None


class CountingInput:
    """Transparent input metering: no eager reads or Content-Length estimates."""

    def __init__(self, source):
        self.source = source
        self.bytes_read = 0
        self._iterator = None

    def _count(self, value):
        if value is not None:
            self.bytes_read += len(value)
        return value

    def read(self, *args, **kwargs):
        return self._count(self.source.read(*args, **kwargs))

    def readline(self, *args, **kwargs):
        return self._count(self.source.readline(*args, **kwargs))

    def readlines(self, *args, **kwargs):
        values = self.source.readlines(*args, **kwargs)
        self.bytes_read += sum(len(value) for value in values)
        return values

    def read1(self, *args, **kwargs):
        return self._count(getattr(self.source, "read1", self.source.read)(*args, **kwargs))

    def readinto(self, buffer):
        if hasattr(self.source, "readinto"):
            size = self.source.readinto(buffer)
        else:
            value = self.source.read(len(buffer))
            size = len(value)
            buffer[:size] = value
        self.bytes_read += size or 0
        return size

    def readinto1(self, buffer):
        if hasattr(self.source, "readinto1"):
            size = self.source.readinto1(buffer)
            self.bytes_read += size or 0
            return size
        return self.readinto(buffer)

    def __iter__(self):
        return self

    def __next__(self):
        if self._iterator is None:
            self._iterator = iter(self.source)
        return self._count(next(self._iterator))

    def __getattr__(self, name):
        return getattr(self.source, name)


class CountingIterable:
    """Meter each emitted chunk without buffering files or infinite SSE streams."""

    def __init__(self, source, statistics):
        self.source = source
        self.iterator = iter(source)
        self.statistics = statistics
        self.closed = False

    def __iter__(self):
        return self

    def __next__(self):
        value = next(self.iterator)
        size = payload_size(value)
        if size:
            self.statistics.record(http_sent_bytes=size)
        return value

    def close(self):
        if not self.closed:
            self.closed = True
            closer = getattr(self.source, "close", None)
            if closer:
                closer()


class MeteredSocket:
    def __init__(self, source, statistics):
        self.source = source
        self.statistics = statistics

    def send(self, value, *args, **kwargs):
        result = self.source.send(value, *args, **kwargs)
        size = payload_size(value)
        values = {"ws_sent_messages": 1, "ws_sent_bytes": size}
        function = _ws_function(value)
        if function is not None:
            values[function + "_sent_bytes"] = size
        self.statistics.record(**values)
        return result

    def receive(self, *args, **kwargs):
        value = self.source.receive(*args, **kwargs)
        if value is not None:
            size = payload_size(value)
            values = {"ws_received_messages": 1, "ws_received_bytes": size}
            function = _ws_function(value)
            if function is not None:
                values[function + "_received_bytes"] = size
            self.statistics.record(**values)
        return value

    def __getattr__(self, name):
        return getattr(self.source, name)
