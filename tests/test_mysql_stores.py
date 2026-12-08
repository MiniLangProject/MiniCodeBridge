"""Statistics, monitoring and mutation audit against an isolated real MySQL 8.4."""

import json
import uuid
from contextlib import closing

import pytest
from flask import Flask

from minicodebridge import db, monitoring, relay_audit, storage
from minicodebridge.bridge import BridgeError
from minicodebridge.monitoring import MonitoringStore
from minicodebridge.statistics import StatisticsStore
from test_monitoring import sample
from test_mysql_storage import mysql_target


def add_devices(target, count=1):
    identifiers = [f"{index + 1:032x}" for index in range(count)]
    with closing(storage.connect(target)) as connection:
        connection.executemany(
            """INSERT INTO devices(id,user_id,name,platform,version,token_hash,created_at)
               VALUES(?,?,?,?,?,?,?)""",
            [(identifier, "a" * 32, "Computer 💻", "linux", "0.1.8", db.token_hash(identifier), 1000)
             for identifier in identifiers],
        )
    return identifiers


def test_mysql_statistics_upserts_and_original_identity_deduplication_survive_restart(mysql_target):
    store = StatisticsStore(mysql_target)
    assert store.record(http_requests=2, http_received_bytes=9)
    assert store.record(http_requests=3, http_received_bytes=0)
    operation = {"method": "GET", "path": "/api/session/original/message"}
    result = {"body": json.dumps([{"id": "message_a", "role": "user"}, {"id": "message_b", "role": "assistant"}])}
    assert store.relay_finished("device", operation, result, True)
    assert store.relay_finished("device", operation, result, True)
    report = {"export_id": str(uuid.uuid4()), "bytes": 321, "messages": 2, "pages": 1}
    assert store.export_report("device", report)
    assert not store.export_report("device", report)
    restored = StatisticsStore(mysql_target)
    assert not restored.export_report("device", report)
    assert restored.relay_finished("device", operation, result, True)
    snapshot = restored.snapshot(7, lambda _device: False)
    totals = snapshot["totals"]
    assert totals["http_requests"] == 5 and totals["http_received_bytes"] == 9
    assert totals["relay_succeeded"] == 3
    assert totals["observed_sessions"] == 1 and totals["observed_messages"] == 2
    assert totals["observed_user_messages"] == totals["observed_assistant_messages"] == 1
    assert totals["exports"] == 1 and totals["export_bytes"] == 321
    assert all(type(value) is int for value in totals.values())
    assert all(type(value) is int for value in snapshot["inventory"].values())
    assert not snapshot["capture"]["degraded"]


def test_mysql_monitoring_upserts_keep_last_real_samples_in_each_display_bucket(mysql_target):
    device_id = add_devices(mysql_target)[0]
    store = MonitoringStore(mysql_target)
    start = 1800000000
    for offset, cpu in ((0, 0), (15, None), (60, 12), (299, 19), (300, 24), (901, 50)):
        value = sample()
        value["cpu_percent"] = cpu
        assert store.record(device_id, value, timestamp=start + offset)
    expected = {
        1: [(15, None), (60, 12), (299, 19), (300, 24), (901, 50)],
        24: [(299, 19), (300, 24), (901, 50)],
        168: [(300, 24), (901, 50)],
    }
    restored = MonitoringStore(mysql_target)
    for hours, points in expected.items():
        result = restored.read(device_id, version="0.1.8", online=True, hours=hours, timestamp=start + 901)
        assert [(point["timestamp"] - start, point["cpu_percent"]) for point in result["history"]] == points
        assert result["sample"]["cpu_percent"] == 50 and not result["stale"]
        assert not result["capture_degraded"]
    with closing(storage.connect(mysql_target)) as connection:
        connection.execute("UPDATE devices SET revoked_at=? WHERE id=?", (start + 902, device_id))
    assert not store.record(device_id, sample(), timestamp=start + 903)
    assert restored.read(device_id, version="0.1.8", online=False, hours=1, timestamp=start + 903)["history"]


def test_mysql_monitoring_prunes_global_device_row_byte_and_age_limits(mysql_target, monkeypatch):
    identifiers = add_devices(mysql_target, 3)
    store = MonitoringStore(mysql_target)
    start = 1800000000
    monkeypatch.setattr(monitoring, "MAX_LATEST_ROWS", 2)
    monkeypatch.setattr(monitoring, "MAX_HISTORY_ROWS", 3)
    for index, device_id in enumerate(identifiers):
        assert store.record(device_id, sample(), timestamp=start + index)
    with closing(storage.connect(mysql_target)) as connection:
        assert [row[0] for row in connection.execute("SELECT device_id FROM monitoring_latest ORDER BY received_at")] == identifiers[1:]
    for index in range(1, 5):
        assert store.record(identifiers[-1], sample(), timestamp=start + index * 60)
    with closing(storage.connect(mysql_target)) as connection:
        rows = connection.execute("SELECT timestamp,payload_bytes FROM monitoring_history ORDER BY timestamp").fetchall()
    assert [row[0] for row in rows] == [start + 120, start + 180, start + 240]
    monkeypatch.setattr(monitoring, "MAX_HISTORY_BYTES", rows[0][1] * 2)
    assert store.record(identifiers[-1], sample(), timestamp=start + 300)
    with closing(storage.connect(mysql_target)) as connection:
        assert [row[0] for row in connection.execute("SELECT timestamp FROM monitoring_history ORDER BY timestamp")] == [start + 240, start + 300]
    assert store.record(identifiers[-1], sample(), timestamp=start + monitoring.RETENTION_SECONDS + 400)
    with closing(storage.connect(mysql_target)) as connection:
        assert connection.execute("SELECT COUNT(*) FROM monitoring_history").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM monitoring_latest").fetchone()[0] == 1


@pytest.mark.parametrize("budget", ["rows", "bytes"])
def test_mysql_monitoring_capture_stays_available_at_the_real_global_limits(mysql_target, budget):
    value = sample()
    if budget == "bytes":
        value["agents"] = [
            {**value["agents"][0], "id": f"session_{index}", "project_id": f"project_{index}",
             "directory": f"/projects/{index}-" + "x" * 160}
            for index in range(32)
        ]
        value["agent_total"] = len(value["agents"])
        value["volumes"] = [
            {**value["volumes"][0], "id": f"volume_{index}", "path": value["agents"][index]["directory"]}
            for index in range(8)
        ]
    monitoring.validate_sample(value)
    payload = json.dumps(monitoring.history_sample(value), ensure_ascii=False, separators=(",", ":"))
    payload_bytes = len(payload.encode("utf-8"))
    count = min(monitoring.MAX_HISTORY_ROWS, monitoring.MAX_HISTORY_BYTES // payload_bytes)
    assert (count == monitoring.MAX_HISTORY_ROWS) is (budget == "rows")
    identifiers = add_devices(mysql_target, (count + 9999) // 10000)
    start = 1800000000
    rows = [
        (identifiers[index // 10000], start - (1 + index % 10000) * 60,
         start // 60 - 1 - index % 10000, payload, payload_bytes)
        for index in range(count)
    ]
    with closing(storage.connect(mysql_target, timeout=20)) as connection:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.executemany(
                "INSERT INTO monitoring_history(device_id,timestamp,minute,payload,payload_bytes) VALUES(?,?,?,?,?)",
                rows,
            )
        oldest = [row[0] for row in connection.execute("SELECT id FROM monitoring_history ORDER BY timestamp,id LIMIT 2")]
    store = MonitoringStore(mysql_target)
    # Keep the actual 100 ms connection/read/write budget. A full-table
    # window over 100k rows used to time out here and reject every new sample.
    assert store.record(identifiers[-1], value, timestamp=start)
    assert store.record(identifiers[-1], value, timestamp=start + 60)
    with closing(storage.connect(mysql_target)) as connection:
        totals = connection.execute("SELECT COUNT(*),SUM(payload_bytes) FROM monitoring_history").fetchone()
        assert totals[0] == count and totals[1] == count * payload_bytes
        assert connection.execute("SELECT COUNT(*) FROM monitoring_history WHERE id IN (?,?)", oldest).fetchone()[0] == 0
    assert not store.degraded


def test_mysql_capture_lock_timeouts_leave_no_partial_data_and_persist_the_gap(mysql_target):
    device_id = add_devices(mysql_target)[0]
    host = MonitoringStore(mysql_target)
    statistics = StatisticsStore(mysql_target)
    timestamp = db.now()
    with closing(storage.connect(mysql_target)) as blocker:
        blocker.execute("BEGIN IMMEDIATE")
        try:
            assert not host.record(device_id, sample(), timestamp=timestamp)
            assert not statistics.record(http_requests=1)
        finally:
            blocker.commit()
        assert blocker.execute("SELECT COUNT(*) FROM monitoring_latest").fetchone()[0] == 0
        assert blocker.execute("SELECT COUNT(*) FROM monitoring_history").fetchone()[0] == 0
        assert blocker.execute("SELECT COUNT(*) FROM statistics_daily").fetchone()[0] == 0
    assert host.record(device_id, sample(), timestamp=timestamp)
    assert statistics.record(http_requests=1)
    restored_host = MonitoringStore(mysql_target).read(device_id, version="0.1.8", online=True, timestamp=timestamp)
    restored_statistics = StatisticsStore(mysql_target).snapshot(7, lambda _device: False)
    assert restored_host["capture_degraded"] and len(restored_host["history"]) == 1
    assert restored_statistics["capture"]["failures"] == 1
    assert restored_statistics["totals"]["http_requests"] == 1


def test_mysql_audit_intent_is_committed_and_retention_preserves_unfinished_entries(mysql_target, monkeypatch):
    application = Flask(__name__)
    application.config.update(
        DATABASE_BACKEND="mysql", MYSQL_HOST=mysql_target.host, MYSQL_PORT=mysql_target.port,
        MYSQL_DATABASE=mysql_target.database, MYSQL_USER=mysql_target.user, MYSQL_PASSWORD=mysql_target.password,
    )
    application.teardown_appcontext(db.close_db)
    monkeypatch.setattr(relay_audit, "MAX_ENTRIES", 2)
    request = {"method": "DELETE", "path": "/api/session/original"}
    with application.app_context():
        completed = relay_audit.begin("actor", "device", request)
        with closing(storage.connect(mysql_target)) as independent:
            row = independent.execute("SELECT outcome,finished_at FROM relay_audit WHERE id=?", (completed,)).fetchone()
            assert row["outcome"] == "unknown" and row["finished_at"] is None
        relay_audit.finish(completed, "accepted", 204)
        first = relay_audit.begin("actor", "device", request)
        second = relay_audit.begin("actor", "device", request)
        assert {row[0] for row in db.get_db().execute("SELECT id FROM relay_audit")} == {first, second}
        with pytest.raises(BridgeError) as failure:
            relay_audit.begin("actor", "device", request)
        assert failure.value.status == 503
        db.get_db().execute("UPDATE relay_audit SET created_at=? WHERE id=?", (db.now() - relay_audit.RETENTION_SECONDS - 1, first))
        third = relay_audit.begin("actor", "device", request)
        assert {row[0] for row in db.get_db().execute("SELECT id FROM relay_audit")} == {second, third}
