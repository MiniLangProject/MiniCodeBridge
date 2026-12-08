"""Bounded, owner-scoped host telemetry; no transcripts or executable commands.

Collection runs in each existing connector receive loop. It has no additional
thread or RPC slot and never retries a chat mutation. Database failures degrade
monitoring alone, with an explicit persistent gap marker on the next write.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
import uuid

from . import db


INTERVAL_SECONDS = 15
REQUEST_TIMEOUT = 30
STALE_SECONDS = 45
RETENTION_DAYS = 7
RETENTION_SECONDS = RETENTION_DAYS * 86400
MAX_SAMPLE_BYTES = 96 * 1024
MAX_HISTORY_SAMPLE_BYTES = 16 * 1024
MAX_LATEST_ROWS = 512
MAX_HISTORY_ROWS = 100000
MAX_HISTORY_BYTES = 128 * 1024 * 1024
PRUNE_BATCH_SIZE = 256
MAX_SAFE_INTEGER = 9007199254740991
ERROR_CODES = frozenset({
    "cpu_warming_up", "cpu_unavailable", "cpu_scope_unsupported",
    "memory_unavailable", "opencode_unavailable", "opencode_unsupported",
    "agents_invalid", "agents_partial", "agents_limit", "metadata_unavailable",
    "v1_scope_incomplete", "volumes_unavailable", "volumes_limit",
    "volume_scope_unsupported", "monitor_rate_limited",
})
SAMPLE_FIELDS = frozenset({
    "cpu_percent", "memory_total_bytes", "memory_available_bytes",
    "agents_available", "agents_complete", "agents", "agent_total", "volumes", "errors",
})
AGENT_FIELDS = frozenset({"id", "project_id", "directory", "name", "state", "parent_id"})
VOLUME_FIELDS = frozenset({"id", "path", "total_bytes", "available_bytes"})


def supported(version):
    """Never infer support from unknown, padded or prerelease version strings."""
    if not isinstance(version, str) or len(version) > 64 or not re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", version):
        return False
    return tuple(int(part) for part in version.split(".")) >= (0, 1, 4)


def _integer(value, maximum=MAX_SAFE_INTEGER, *, nullable=False):
    return (nullable and value is None) or (type(value) is int and 0 <= value <= maximum)


def _text(value, maximum, *, nullable=False):
    if nullable and value is None:
        return True
    if not isinstance(value, str) or not value.strip(" ") or any(ord(char) < 32 or ord(char) == 127 for char in value):
        return False
    try:
        return len(value.encode("utf-8")) <= maximum
    except UnicodeEncodeError:
        return False


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def validate_sample(sample):
    """Validate the entire snapshot before any metric can be considered fresh."""
    if not isinstance(sample, dict) or set(sample) != SAMPLE_FIELDS:
        raise ValueError("Invalid monitoring sample fields.")
    if not _integer(sample["cpu_percent"], 100, nullable=True):
        raise ValueError("Invalid CPU percentage.")
    for field in ("memory_total_bytes", "memory_available_bytes", "agent_total"):
        if not _integer(sample[field], nullable=True):
            raise ValueError("Invalid monitoring count.")
    total, available = sample["memory_total_bytes"], sample["memory_available_bytes"]
    if total is not None and available is not None and available > total:
        raise ValueError("Available memory exceeds total memory.")
    if type(sample["agents_available"]) is not bool or type(sample["agents_complete"]) is not bool:
        raise ValueError("Invalid agent collection status.")
    agents = sample["agents"]
    if not isinstance(agents, list) or len(agents) > 128:
        raise ValueError("Too many agents in monitoring sample.")
    identifiers = set()
    for agent in agents:
        if not isinstance(agent, dict) or set(agent) != AGENT_FIELDS:
            raise ValueError("Invalid monitored agent fields.")
        if not _text(agent["id"], 128) or agent["id"] in identifiers:
            raise ValueError("Invalid or repeated monitored agent identifier.")
        identifiers.add(agent["id"])
        for field, maximum in (("project_id", 128), ("directory", 4096), ("name", 256), ("parent_id", 128)):
            if not _text(agent[field], maximum, nullable=True):
                raise ValueError("Invalid monitored agent metadata.")
        if not isinstance(agent["state"], str) or agent["state"] not in {"busy", "retry", "running"}:
            raise ValueError("Invalid monitored agent state.")
    count = sample["agent_total"]
    if count is not None and count < len(agents):
        raise ValueError("Agent total is smaller than the reported collection.")
    if sample["agents_complete"] and (not sample["agents_available"] or count != len(agents)):
        raise ValueError("A complete agent collection requires an exact known total.")
    if sample["agents_complete"] and any(agent["directory"] is None or agent["project_id"] is None for agent in agents):
        raise ValueError("A complete agent collection requires project and directory metadata.")
    if not sample["agents_available"] and (agents or count is not None or sample["agents_complete"]):
        raise ValueError("An unavailable agent collection cannot claim observations.")
    volumes = sample["volumes"]
    if not isinstance(volumes, list) or len(volumes) > 8:
        raise ValueError("Too many monitored volumes.")
    if volumes and (not sample["agents_available"] or not any(agent["directory"] is not None for agent in agents)):
        raise ValueError("Monitored volumes require an observed active project directory.")
    identifiers = set()
    for volume in volumes:
        if not isinstance(volume, dict) or set(volume) != VOLUME_FIELDS:
            raise ValueError("Invalid monitored volume fields.")
        if not _text(volume["id"], 256) or not _text(volume["path"], 4096) or volume["id"] in identifiers:
            raise ValueError("Invalid or repeated monitored volume identity.")
        identifiers.add(volume["id"])
        if not _integer(volume["total_bytes"]) or not _integer(volume["available_bytes"]) or volume["available_bytes"] > volume["total_bytes"]:
            raise ValueError("Invalid monitored volume capacity.")
    errors = sample["errors"]
    if not isinstance(errors, list) or len(errors) > 16 or any(not isinstance(code, str) or code not in ERROR_CODES for code in errors) or len(set(errors)) != len(errors):
        raise ValueError("Invalid monitoring diagnostic codes.")
    try:
        payload = _json(sample)
        if len(payload.encode("utf-8")) > MAX_SAMPLE_BYTES:
            raise ValueError("Monitoring sample exceeds its byte limit.")
    except (TypeError, UnicodeEncodeError, RecursionError) as exc:
        raise ValueError("Invalid monitoring sample encoding.") from exc
    return payload


def _bounded_label(value, maximum=160):
    return value.encode("utf-8")[:maximum].decode("utf-8", errors="ignore")


def _identity(value):
    return hashlib.sha256(_json(value).encode("utf-8")).hexdigest()


def history_sample(sample):
    """Store counts and bounded volume/project labels, never per-session data."""
    groups = {}
    for agent in sample["agents"]:
        project = agent["project_id"] or agent["directory"]
        key = _identity(project)
        if key not in groups:
            label = (agent["directory"] or "").rstrip("/\\").replace("\\", "/").split("/")[-1]
            groups[key] = {"id": key, "label": _bounded_label(label) if label else None,
                           "total": 0, "busy": 0, "retry": 0, "running": 0,
                           "partial": not sample["agents_complete"] or project is None}
        groups[key][agent["state"]] += 1
        groups[key]["total"] += 1
    ordered = [groups[key] for key in sorted(groups)]
    if len(ordered) > 32:
        other = {"id": "other", "label": None, "total": 0, "busy": 0, "retry": 0, "running": 0, "partial": True}
        for group in ordered[31:]:
            for field in ("total", "busy", "retry", "running"):
                other[field] += group[field]
        ordered = ordered[:31] + [other]
    return {
        **{field: sample[field] for field in (
            "cpu_percent", "memory_total_bytes", "memory_available_bytes", "agent_total",
            "agents_available", "agents_complete",
        )},
        # A partial directory survey still has real observations. Keep its
        # lower bound separate from an unknown whole-computer total.
        "agent_observed": len(sample["agents"]) if sample["agents_available"] else None,
        "project_counts": ordered,
        "volumes": [{"id": _identity(volume["id"]), "label": _bounded_label(volume["path"]),
                     "total_bytes": volume["total_bytes"], "available_bytes": volume["available_bytes"]}
                    for volume in sample["volumes"]],
    }


class MonitoringStore:
    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        self.degraded = False

    def _connect(self):
        return db.connect(self.path, timeout=0.1)

    def _fail(self):
        with self.lock:
            self.degraded = True

    @staticmethod
    def _prune_history(connection, totals):
        count, payload_bytes = map(int, totals)
        # A normal capture exceeds a budget by at most one sample. Walk the
        # expiry index only as far as the oldest records that must be removed;
        # a window over all 100,000 rows can exceed the capture socket timeout.
        while count > MAX_HISTORY_ROWS or payload_bytes > MAX_HISTORY_BYTES:
            rows = connection.execute(
                "SELECT id,payload_bytes FROM monitoring_history ORDER BY timestamp,id LIMIT ?",
                (PRUNE_BATCH_SIZE,),
            ).fetchall()
            if not rows:
                break
            identifiers = []
            for row in rows:
                if count <= MAX_HISTORY_ROWS and payload_bytes <= MAX_HISTORY_BYTES:
                    break
                identifiers.append(row["id"])
                count -= 1
                payload_bytes -= row["payload_bytes"]
            parameters = ",".join("?" for _ in identifiers)
            connection.execute(f"DELETE FROM monitoring_history WHERE id IN ({parameters})", identifiers)

    def record(self, device_id, sample, *, timestamp=None):
        payload = validate_sample(sample)
        history = _json(history_sample(sample))
        size = len(history.encode("utf-8"))
        if size > MAX_HISTORY_SAMPLE_BYTES:
            raise ValueError("Monitoring history summary exceeds its byte limit.")
        timestamp = int(time.time()) if timestamp is None else timestamp
        connection = None
        try:
            connection = self._connect()
            with connection:
                connection.execute("BEGIN IMMEDIATE")
                if connection.execute(
                    """SELECT 1 FROM devices d JOIN users u ON u.id=d.user_id
                       WHERE d.id=? AND d.revoked_at IS NULL AND u.active=1""", (device_id,),
                ).fetchone() is None:
                    return False
                if connection.dialect == "mysql":
                    latest_statement = """INSERT INTO monitoring_latest(device_id,received_at,payload)
                                          VALUES(?,?,?) AS incoming ON DUPLICATE KEY UPDATE
                                          received_at=incoming.received_at,payload=incoming.payload"""
                    history_statement = """INSERT INTO monitoring_history(device_id,timestamp,minute,payload,payload_bytes)
                                           VALUES(?,?,?,?,?) AS incoming ON DUPLICATE KEY UPDATE timestamp=incoming.timestamp,
                                           payload=incoming.payload,payload_bytes=incoming.payload_bytes"""
                else:
                    latest_statement = """INSERT INTO monitoring_latest(device_id,received_at,payload) VALUES(?,?,?)
                                          ON CONFLICT(device_id) DO UPDATE SET
                                          received_at=excluded.received_at,payload=excluded.payload"""
                    history_statement = """INSERT INTO monitoring_history(device_id,timestamp,minute,payload,payload_bytes)
                                           VALUES(?,?,?,?,?) ON CONFLICT(device_id,minute) DO UPDATE SET timestamp=excluded.timestamp,
                                           payload=excluded.payload,payload_bytes=excluded.payload_bytes"""
                connection.execute(latest_statement, (device_id, timestamp, payload))
                connection.execute(history_statement, (device_id, timestamp, timestamp // 60, history, size))
                connection.execute("DELETE FROM monitoring_latest WHERE received_at<?", (timestamp - RETENTION_SECONDS,))
                connection.execute(
                    """DELETE FROM monitoring_latest WHERE device_id IN (
                       SELECT device_id FROM (
                         SELECT device_id,ROW_NUMBER() OVER (ORDER BY received_at DESC,device_id DESC) AS sample_rank
                         FROM monitoring_latest
                       ) AS ranked_latest WHERE sample_rank>?)""", (MAX_LATEST_ROWS,),
                )
                connection.execute("DELETE FROM monitoring_history WHERE timestamp<?", (timestamp - RETENTION_SECONDS,))
                totals = connection.execute("SELECT COUNT(*),COALESCE(SUM(payload_bytes),0) FROM monitoring_history").fetchone()
                self._prune_history(connection, totals)
                with self.lock:
                    if self.degraded:
                        connection.execute("UPDATE monitoring_metadata SET capture_degraded=1 WHERE id=1")
            return True
        except (*db.ERRORS, OSError):
            self._fail()
            return False
        finally:
            if connection is not None:
                connection.close()

    def read(self, device_id, *, version, online, hours=24, timestamp=None):
        timestamp = int(time.time()) if timestamp is None else timestamp
        result = {"device_id": device_id, "hours": hours, "supported": supported(version), "online": bool(online),
                  "stale": True, "received_at": None, "sample": None, "history": [],
                  "retention_days": RETENTION_DAYS, "capture_degraded": self.degraded}
        connection = None
        try:
            connection = self._connect()
            with connection:
                # Read latest/history and the degradation marker from one snapshot.
                connection.execute("BEGIN")
                latest = connection.execute(
                    "SELECT received_at,payload FROM monitoring_latest WHERE device_id=? AND received_at>=?",
                    (device_id, timestamp - RETENTION_SECONDS),
                ).fetchone()
                marker = connection.execute("SELECT capture_degraded FROM monitoring_metadata WHERE id=1").fetchone()
                result["capture_degraded"] = self.degraded or bool(marker and marker[0])
                if latest is not None:
                    sample = json.loads(latest["payload"])
                    validate_sample(sample)
                    result["sample"] = sample
                    result["received_at"] = latest["received_at"]
                    result["stale"] = (not result["supported"] or not online
                                       or not 0 <= timestamp - latest["received_at"] < STALE_SECONDS)
                bucket = {1: 60, 24: 300, 168: 900}[hours]
                partition = "timestamp DIV ?" if connection.dialect == "mysql" else "CAST(timestamp / ? AS INTEGER)"
                rows = connection.execute(
                    f"""SELECT timestamp,payload FROM (
                         SELECT timestamp,payload,ROW_NUMBER() OVER (
                           PARTITION BY {partition} ORDER BY timestamp DESC,id DESC
                         ) AS sample_rank FROM monitoring_history WHERE device_id=? AND timestamp>=? AND timestamp<=?
                       ) AS bucketed_history WHERE sample_rank=1 ORDER BY timestamp""",
                    (bucket, device_id, timestamp - hours * 3600, timestamp),
                ).fetchall()
                result["history"] = [{"timestamp": row["timestamp"], **json.loads(row["payload"])} for row in rows]
        except (*db.ERRORS, OSError, ValueError, TypeError):
            self._fail()
            result.update(stale=True, received_at=None, sample=None, history=[], capture_degraded=True)
        finally:
            if connection is not None:
                connection.close()
        return result

    def summary(self, device_id, *, version, online, timestamp=None):
        # A separate short query keeps /api/devices small and avoids retrieving
        # hundreds of history points for every computer in the picker.
        timestamp = int(time.time()) if timestamp is None else timestamp
        result = {"supported": supported(version), "online": bool(online), "stale": True,
                  "received_at": None, "cpu_percent": None, "memory_total_bytes": None,
                  "memory_available_bytes": None, "agent_total": None,
                  "agent_observed": None, "agent_projects": [], "errors": [],
                  "agents_available": False, "agents_complete": False, "capture_degraded": self.degraded}
        connection = None
        try:
            connection = self._connect()
            row = connection.execute(
                "SELECT received_at,payload FROM monitoring_latest WHERE device_id=? AND received_at>=?",
                (device_id, timestamp - RETENTION_SECONDS),
            ).fetchone()
            marker = connection.execute("SELECT capture_degraded FROM monitoring_metadata WHERE id=1").fetchone()
            result["capture_degraded"] = self.degraded or bool(marker and marker[0])
            if row is not None:
                sample = json.loads(row["payload"])
                validate_sample(sample)
                for field in ("cpu_percent", "memory_total_bytes", "memory_available_bytes", "agent_total", "agents_available", "agents_complete"):
                    result[field] = sample[field]
                aggregate = history_sample(sample)
                result["agent_observed"] = aggregate["agent_observed"]
                result["agent_projects"] = aggregate["project_counts"]
                result["errors"] = sample["errors"]
                result["received_at"] = row["received_at"]
                result["stale"] = not result["supported"] or not online or not 0 <= timestamp - row["received_at"] < STALE_SECONDS
        except (*db.ERRORS, OSError, ValueError, TypeError):
            self._fail()
            result["capture_degraded"] = True
        finally:
            if connection is not None:
                connection.close()
        return result


class MonitorChannel:
    """One monitor nonce per live socket, independent of chat RPC bookkeeping."""

    def __init__(self, bridge, connection, version, store):
        self.bridge = bridge
        self.connection = connection
        self.enabled = supported(version)
        self.store = store
        self.pending = None
        self.next_request = 0

    def _current(self):
        return self.bridge.connections.get(self.connection.device_id) is self.connection and not self.connection.closed

    def request(self, authorize, *, timestamp=None):
        now = time.monotonic() if timestamp is None else timestamp
        if not self.enabled or now < self.next_request:
            return False
        if not self.connection.send_lock.acquire(blocking=False):
            return False
        try:
            with self.bridge.lock, self.connection.lock:
                if not self._current() or self.connection.pending or self.connection.waiting or not authorize():
                    return False
                if self.pending is not None and now - self.pending[1] < REQUEST_TIMEOUT:
                    return False
                identifier = uuid.uuid4().hex
                self.pending = (identifier, now)
                self.next_request = now + INTERVAL_SECONDS
                try:
                    self.connection.socket.send(_json({"type": "monitor", "id": identifier, "schema": 1}))
                except Exception:
                    self.pending = None
                    self.store._fail()
                    return False
                return True
        finally:
            self.connection.send_lock.release()

    def receive(self, message, authorize, *, raw_bytes=None, timestamp=None):
        now = time.monotonic() if timestamp is None else timestamp
        if (not self.enabled or not isinstance(message, dict) or set(message) != {"type", "id", "sample"}
                or message["type"] != "telemetry" or not isinstance(message["id"], str)
                or (raw_bytes is not None and raw_bytes > MAX_SAMPLE_BYTES)):
            raise ValueError("Invalid telemetry envelope.")
        with self.bridge.lock, self.connection.lock:
            if (not self._current() or not authorize() or self.pending is None
                    or message["id"] != self.pending[0] or not 0 <= now - self.pending[1] < REQUEST_TIMEOUT):
                return False
            # Consume once, even if the body fails validation or persistence.
            self.pending = None
            validate_sample(message["sample"])
            return self.store.record(self.connection.device_id, message["sample"])
