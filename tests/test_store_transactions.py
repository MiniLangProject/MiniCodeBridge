"""Capture failures retain atomic metrics and never authorize unaudited work."""

import uuid

import pymysql
import pytest

from minicodebridge import create_app, db, monitoring, relay_audit
from minicodebridge.bridge import BridgeError
from test_monitoring import sample
from test_server import app, pair, sign_in


class FailedCommit:
    """Lose a commit acknowledgement, before or after its durable outcome."""

    def __init__(self, connection, committed):
        self.connection = connection
        self.committed = committed
        self.closed = False

    def __getattr__(self, name):
        return getattr(self.connection, name)

    def __enter__(self):
        self.connection.__enter__()
        return self

    def __exit__(self, kind, value, traceback):
        if kind is not None:
            return self.connection.__exit__(kind, value, traceback)
        if self.committed:
            self.connection.commit()
        else:
            self.connection.rollback()
        raise pymysql.OperationalError(2013, "Fixture lost commit confirmation")

    def close(self):
        self.closed = True
        self.connection.close()


@pytest.mark.parametrize("committed", [False, True])
def test_export_commit_failure_keeps_deduplication_and_totals_atomic(app, monkeypatch, committed):
    store = app.extensions["statistics"]
    report = {"export_id": str(uuid.uuid4()), "bytes": 321, "messages": 2, "pages": 1}
    failed = FailedCommit(store._connect(), committed)
    with monkeypatch.context() as patch:
        patch.setattr(store, "_connect", lambda: failed)
        assert not store.export_report("device", report)
    assert failed.closed
    before = store.snapshot(7, lambda _device: False)
    assert before["totals"]["exports"] == int(committed)
    assert before["totals"]["export_bytes"] == 321 * int(committed)
    assert before["capture"]["failures"] == 1
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM statistics_export_reports").fetchone()[0] == int(committed)

    # A caller may repeat an export report after losing its response. The ID
    # and all counters commit together, so either commit outcome counts once.
    assert store.export_report("device", report) is (not committed)
    assert not store.export_report("device", report)
    restarted = create_app(dict(app.config)).extensions["statistics"]
    after = restarted.snapshot(7, lambda _device: False)
    assert after["totals"]["exports"] == 1
    assert after["totals"]["export_bytes"] == 321
    assert after["totals"]["export_messages"] == 2
    assert after["totals"]["export_pages"] == 1
    assert after["capture"]["failures"] == 1


@pytest.mark.parametrize("committed", [False, True])
def test_monitoring_commit_failure_keeps_latest_and_history_atomic(app, monkeypatch, committed):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    store = app.extensions["monitoring"]
    timestamp = db.now() // 60 * 60
    failed = FailedCommit(store._connect(), committed)
    with monkeypatch.context() as patch:
        patch.setattr(store, "_connect", lambda: failed)
        assert not store.record(device_id, sample(), timestamp=timestamp)
    assert failed.closed
    before = store.read(device_id, version="0.1.4", online=True, hours=1, timestamp=timestamp)
    assert (before["sample"] is not None) is committed
    assert len(before["history"]) == int(committed)
    assert before["capture_degraded"]

    assert store.record(device_id, sample(), timestamp=timestamp + 60)
    restarted = create_app(dict(app.config)).extensions["monitoring"]
    after = restarted.read(device_id, version="0.1.4", online=True, hours=1, timestamp=timestamp + 60)
    assert after["sample"] == sample()
    assert after["received_at"] == timestamp + 60
    assert len(after["history"]) == 1 + int(committed)
    assert after["capture_degraded"]


def test_mysql_connection_failures_are_safe_at_capture_and_audit_boundaries(app, monkeypatch, caplog):
    def unavailable():
        raise pymysql.OperationalError(2003, "Fixture private connection details")

    statistics = app.extensions["statistics"]
    monitoring = app.extensions["monitoring"]
    with monkeypatch.context() as patch:
        patch.setattr(statistics, "_connect", unavailable)
        patch.setattr(monitoring, "_connect", unavailable)
        assert not statistics.record(http_requests=1)
        assert not monitoring.record("device", sample())
        result = monitoring.read("device", version="0.1.4", online=True)
        assert result["sample"] is None and result["history"] == [] and result["capture_degraded"]
        assert monitoring.summary("device", version="0.1.4", online=True)["capture_degraded"]
        patch.setattr(db, "get_db", unavailable)
        with pytest.raises(BridgeError, match="request was not sent") as failure:
            relay_audit.begin("actor", "device", {"method": "DELETE", "path": "/api/session/original"})
        assert failure.value.status == 503
        # Completion is best-effort after dispatch. Losing its connection must
        # never turn a remote acceptance into an invitation to replay it.
        relay_audit.finish("intent", "accepted", 204)
    assert "Fixture private connection details" not in caplog.text


def test_history_pruning_crosses_batches_without_removing_a_newer_sample(app, monkeypatch):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    store = app.extensions["monitoring"]
    start = 1800000000
    for index in range(5):
        assert store.record(device_id, sample(), timestamp=start + index * 60)
    with app.app_context():
        size = db.get_db().execute("SELECT payload_bytes FROM monitoring_history LIMIT 1").fetchone()[0]
    monkeypatch.setattr(monitoring, "PRUNE_BATCH_SIZE", 2)
    monkeypatch.setattr(monitoring, "MAX_HISTORY_ROWS", 2)
    monkeypatch.setattr(monitoring, "MAX_HISTORY_BYTES", size)
    assert store.record(device_id, sample(), timestamp=start + 300)
    result = store.read(device_id, version="0.1.4", online=True, hours=1, timestamp=start + 300)
    assert [point["timestamp"] for point in result["history"]] == [start + 300]
    assert result["sample"] == sample() and not result["capture_degraded"]


@pytest.mark.parametrize("committed", [False, True])
def test_missing_audit_commit_acknowledgement_never_admits_a_mutation(app, monkeypatch, committed):
    with app.app_context():
        connection = db.get_db()
        failed = FailedCommit(connection, committed)
        with monkeypatch.context() as patch:
            patch.setattr(db, "get_db", lambda: failed)
            with pytest.raises(BridgeError, match="request was not sent") as failure:
                relay_audit.begin("actor", "device", {"method": "DELETE", "path": "/api/session/original"})
        assert failure.value.status == 503
        rows = connection.execute("SELECT outcome,finished_at FROM relay_audit").fetchall()
        assert len(rows) == int(committed)
        if rows:
            assert rows[0]["outcome"] == "unknown" and rows[0]["finished_at"] is None
