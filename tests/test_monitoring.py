"""Monitoring never widens device ownership or changes chat delivery semantics."""

import json
from copy import deepcopy

import pytest

from minicodebridge import create_app, db, monitoring
from minicodebridge.bridge import Pending
from minicodebridge.monitoring import MonitorChannel, MonitoringStore, history_sample, supported, validate_sample
from test_server import FakeSocket, agent_hello, app, attach, pair, sign_in


def sample():
    return {
        "cpu_percent": 23, "memory_total_bytes": 4096, "memory_available_bytes": 1024,
        "agents_available": True, "agents_complete": True, "agent_total": 1,
        "agents": [{"id": "ses_active", "project_id": "project_work", "directory": "/projects/work",
                    "name": "Private session title", "state": "running", "parent_id": None}],
        "volumes": [{"id": "volume_work", "path": "/projects/work", "total_bytes": 1000, "available_bytes": 400}],
        "errors": [],
    }


def computer(app, version="0.1.4"):
    client, headers, user = sign_in(app)
    paired = pair(app, client, headers)
    with app.app_context():
        db.get_db().execute("UPDATE devices SET version=? WHERE id=?", (version, paired["device_id"]))
    connection, socket = attach(app, paired["device_id"])
    return client, headers, user, paired, connection, socket


def channel(app, connection, version="0.1.4"):
    return MonitorChannel(app.extensions["bridge"], connection, version, app.extensions["monitoring"])


def authorize(connection):
    return lambda: db.device_authorized(connection.device_id)


@pytest.mark.parametrize("version", ["0.1.4", "0.1.5", "0.2.0", "1.0.0", "12.34.56"])
def test_only_known_stable_monitoring_versions_are_supported(version):
    assert supported(version)


@pytest.mark.parametrize("version", [None, 4, "", "0.1.3", "0.0.99", "v0.1.4", "0.1", "0.1.4-dev", "0.1.4+local", " 0.1.4 ", "00.1.4", "0.01.4", "0.1.04", "9" * 5000 + ".1.4"])
def test_unknown_old_padded_or_prerelease_versions_do_not_opt_into_new_messages(version):
    assert not supported(version)


def test_snapshot_validation_preserves_original_data_and_independent_unknown_metrics():
    value = sample()
    before = deepcopy(value)
    assert json.loads(validate_sample(value)) == before
    assert value == before
    value.update(cpu_percent=None, memory_total_bytes=None, errors=["cpu_warming_up"])
    assert json.loads(validate_sample(value))["memory_available_bytes"] == 1024
    value.update(agents_available=False, agents_complete=False, agents=[], agent_total=None, volumes=[], errors=["opencode_unavailable"])
    assert json.loads(validate_sample(value))["cpu_percent"] is None
    value.update(agents_available=True, agents_complete=True, agent_total=0)
    assert json.loads(validate_sample(value))["agent_total"] == 0
    value = sample()
    value["agents"][0]["name"] = "\u00a0"
    assert json.loads(validate_sample(value))["agents"][0]["name"] == "\u00a0", "Unicode source titles follow the native boundedText contract"


@pytest.mark.parametrize("change", [
    lambda value: value.update(unexpected="data"),
    lambda value: value.pop("cpu_percent"),
    lambda value: value.update(cpu_percent=True),
    lambda value: value.update(cpu_percent=1.5),
    lambda value: value.update(cpu_percent=101),
    lambda value: value.update(memory_available_bytes=4097),
    lambda value: value.update(memory_total_bytes=-1),
    lambda value: value.update(memory_total_bytes=9007199254740992),
    lambda value: value.update(agents_available=1),
    lambda value: value.update(agents_complete="true"),
    lambda value: value.update(agent_total=0),
    lambda value: value.update(agent_total=None),
    lambda value: value.update(agents_available=False),
    lambda value: value["agents"].append(deepcopy(value["agents"][0])),
    lambda value: value["agents"][0].update(state="idle"),
    lambda value: value["agents"][0].update(id="x" * 129),
    lambda value: value["agents"][0].update(name="ö" * 129),
    lambda value: value["agents"][0].update(name="bad\nname"),
    lambda value: value["agents"][0].update(directory="\ud800"),
    lambda value: value["agents"][0].update(directory=None),
    lambda value: value["agents"][0].update(project_id=None),
    lambda value: value["agents"][0].update(parent_id=""),
    lambda value: value["volumes"][0].update(available_bytes=1001),
    lambda value: value["volumes"][0].update(total_bytes=False),
    lambda value: value["volumes"].append(deepcopy(value["volumes"][0])),
    lambda value: value.update(errors=["arbitrary sensitive provider text"]),
    lambda value: value.update(errors=["cpu_unavailable", "cpu_unavailable"]),
    lambda value: value.update(errors=[{}]),
])
def test_malformed_or_contradictory_metrics_fail_as_one_snapshot(change):
    value = sample()
    change(value)
    with pytest.raises(ValueError):
        validate_sample(value)


def test_collection_counts_and_utf8_message_budgets_are_bounded():
    value = sample()
    value["agents_complete"] = False
    value["agent_total"] = 1000
    value["agents"] = [{**value["agents"][0], "id": f"ses_{index}"} for index in range(129)]
    with pytest.raises(ValueError):
        validate_sample(value)
    value["agents"] = value["agents"][:128]
    for agent in value["agents"]:
        agent["directory"] = "/" + "ä" * 1200
    with pytest.raises(ValueError, match="byte limit"):
        validate_sample(value)
    value = sample()
    value["volumes"] = [{**value["volumes"][0], "id": str(index)} for index in range(9)]
    with pytest.raises(ValueError):
        validate_sample(value)


def test_volumes_describe_only_reported_active_project_storage():
    value = sample()
    value.update(agents=[], agent_total=0)
    with pytest.raises(ValueError, match="active project"):
        validate_sample(value)
    value = sample()
    value.update(agents_complete=False)
    value["agents"][0]["directory"] = None
    with pytest.raises(ValueError, match="active project"):
        validate_sample(value)
    value["volumes"] = []
    assert json.loads(validate_sample(value))["agent_total"] == 1


def test_history_contains_only_bounded_project_counts_and_volume_identifiers():
    value = sample()
    value["agents"] = [{**value["agents"][0], "id": f"ses_secret_{index}", "project_id": f"project_secret_{index}",
                        "directory": "/private-parent/" + "ä" * 150 + str(index), "state": ["busy", "retry", "running"][index % 3]}
                       for index in range(40)]
    value["agent_total"] = 40
    result = history_sample(value)
    encoded = json.dumps(result, ensure_ascii=False)
    assert "Private session title" not in encoded
    assert "ses_secret_" not in encoded and "project_secret_" not in encoded and "private-parent" not in encoded
    assert "volume_work" not in encoded
    assert len(result["project_counts"]) == 32
    assert result["project_counts"][-1]["id"] == "other"
    assert result["project_counts"][-1]["partial"]
    assert sum(group["total"] for group in result["project_counts"]) == 40
    assert sum(group["busy"] + group["retry"] + group["running"] for group in result["project_counts"]) == 40
    assert all(group["label"] is None or len(group["label"].encode("utf-8")) <= 160 for group in result["project_counts"])
    assert len(encoded.encode("utf-8")) < 16384


def test_owner_api_persists_latest_and_history_without_transferring_access_to_admin_or_other_accounts(app):
    owner, _, _, paired, connection, _ = computer(app)
    device_id = paired["device_id"]
    endpoint = f"/api/devices/{device_id}/monitoring"
    store = app.extensions["monitoring"]
    assert store.record(device_id, sample())
    response = owner.get(endpoint)
    assert response.status_code == 200
    data = response.json
    assert data["supported"] and data["online"] and not data["stale"] and not data["capture_degraded"]
    assert data["sample"] == sample()
    assert len(data["history"]) == 1 and data["history"][0]["agent_total"] == 1
    assert data["retention_days"] == 7 and data["hours"] == 24
    summary = owner.get("/api/devices").json["devices"][0]["monitoring"]
    assert summary["cpu_percent"] == 23 and summary["agent_total"] == 1
    assert summary["agent_observed"] == 1 and summary["errors"] == []
    assert summary["agent_projects"] == data["history"][0]["project_counts"]
    assert "agents" not in summary and "Private session title" not in json.dumps(summary)
    for username in ("bob", "admin"):
        client, _, _ = sign_in(app, username)
        assert client.get(endpoint).status_code == 404
    assert app.test_client().get(endpoint).status_code == 401
    assert owner.get("/api/devices/missing/monitoring").status_code == 404
    app.extensions["bridge"].detach(connection)
    stale = owner.get(endpoint).json
    assert not stale["online"] and stale["stale"] and stale["sample"] == sample()
    restarted = create_app(dict(app.config))
    restored = restarted.extensions["monitoring"].read(device_id, version="0.1.4", online=False)
    assert restored["sample"] == sample() and restored["stale"]
    assert restored["history"] == data["history"]


def test_partial_observations_reach_cards_and_history_without_an_invented_global_total(app):
    owner, _, _, paired, _, _ = computer(app)
    store = app.extensions["monitoring"]
    value = sample()
    value.update(agent_total=None, agents_complete=False, errors=["v1_scope_incomplete"])
    value["agents"].append({**value["agents"][0], "id": "ses_child", "parent_id": "ses_active", "state": "retry"})
    assert store.record(paired["device_id"], value)
    summary = owner.get("/api/devices").json["devices"][0]["monitoring"]
    assert summary["agents_available"] and not summary["agents_complete"]
    assert summary["agent_total"] is None and summary["agent_observed"] == 2
    assert summary["errors"] == ["v1_scope_incomplete"]
    assert len(summary["agent_projects"]) == 1
    group = summary["agent_projects"][0]
    assert group["label"] == "work" and group["partial"]
    assert (group["total"], group["busy"], group["retry"], group["running"]) == (2, 0, 1, 1)
    assert not any(private in json.dumps(summary) for private in ("ses_active", "ses_child", "Private session title", "/projects/"))
    report = owner.get(f"/api/devices/{paired['device_id']}/monitoring").json
    assert report["history"][0]["agent_total"] is None
    assert report["history"][0]["agent_observed"] == 2
    assert report["history"][0]["project_counts"] == summary["agent_projects"]


def test_unavailable_agent_collection_exposes_reason_without_fabricating_zero(app):
    owner, _, _, paired, _, _ = computer(app)
    value = sample()
    value.update(agents_available=False, agents_complete=False, agent_total=None, agents=[], volumes=[], errors=["opencode_unsupported"])
    assert app.extensions["monitoring"].record(paired["device_id"], value)
    summary = owner.get("/api/devices").json["devices"][0]["monitoring"]
    assert summary["cpu_percent"] == 23
    assert summary["agent_total"] is None and summary["agent_observed"] is None
    assert summary["agent_projects"] == [] and summary["errors"] == ["opencode_unsupported"]


def test_revoked_computer_leaves_directory_without_deleting_monitoring_history(app):
    owner, headers, _, paired, connection, socket = computer(app)
    device_id = paired["device_id"]
    store = app.extensions["monitoring"]
    assert store.record(device_id, sample())
    before = store.read(device_id, version="0.1.4", online=True)
    assert owner.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 200
    assert owner.get("/api/devices").json == {"devices": []}
    assert owner.get(f"/api/devices/{device_id}/monitoring").status_code == 410
    assert connection.closed and socket.closed
    after = store.read(device_id, version="0.1.4", online=False)
    assert after["sample"] == before["sample"] and after["history"] == before["history"]
    assert not store.record(device_id, sample())


def test_api_accepts_only_bounded_history_ranges_and_rechecks_authorization_after_read(app, monkeypatch):
    client, _, _, paired, _, _ = computer(app)
    endpoint = f"/api/devices/{paired['device_id']}/monitoring"
    for query in ("hours=0", "hours=169", "hours=24.0", "hours=24&hours=1", "directory=/private", "hours=+24"):
        assert client.get(endpoint + "?" + query).status_code == 400
    for hours in (1, 24, 168):
        assert client.get(endpoint + f"?hours={hours}").json["hours"] == hours
    store = app.extensions["monitoring"]
    read = store.read

    def revoke_during_read(*args, **kwargs):
        snapshot = read(*args, **kwargs)
        db.get_db().execute("UPDATE devices SET revoked_at=? WHERE id=?", (db.now(), paired["device_id"]))
        return snapshot

    monkeypatch.setattr(store, "read", revoke_during_read)
    assert client.get(endpoint).status_code == 403
    assert client.get(endpoint).status_code == 410


def test_inactive_owners_cannot_read_or_receive_new_captures(app):
    client, _, user, paired, _, _ = computer(app)
    store = app.extensions["monitoring"]
    assert store.record(paired["device_id"], sample())
    with app.app_context():
        db.get_db().execute("UPDATE users SET active=0 WHERE id=?", (user["id"],))
    assert client.get(f"/api/devices/{paired['device_id']}/monitoring").status_code == 401
    assert not store.record(paired["device_id"], sample())


def test_freshness_distinguishes_unknown_offline_old_and_downgraded_telemetry(app):
    _, _, _, paired, _, _ = computer(app)
    store = app.extensions["monitoring"]
    device_id = paired["device_id"]
    empty = store.read(device_id, version="0.1.4", online=True, timestamp=1000000)
    assert empty["sample"] is None and empty["stale"] and empty["received_at"] is None
    assert store.record(device_id, sample(), timestamp=1000000)
    for timestamp, online, version, stale in (
        (1000044, True, "0.1.4", False), (1000045, True, "0.1.4", True),
        (1000000, False, "0.1.4", True), (1000000, True, "0.1.3", True),
        (999999, True, "0.1.4", True),
    ):
        actual = store.read(device_id, version=version, online=online, timestamp=timestamp)
        assert actual["stale"] is stale
        assert actual["sample"] == sample()
    expired = store.read(device_id, version="0.1.4", online=True, timestamp=1000000 + 7 * 86400 + 1)
    assert expired["sample"] is None and expired["history"] == []


def test_history_downsamples_the_last_real_sample_of_each_bucket_and_keeps_gaps(app):
    _, _, _, paired, _, _ = computer(app)
    store = app.extensions["monitoring"]
    device_id = paired["device_id"]
    start = 1800000000  # aligned to every supported bucket size
    for offset, cpu in ((0, 0), (15, None), (60, 12), (299, 19), (300, 24), (901, 50)):
        value = sample()
        value["cpu_percent"] = cpu
        assert store.record(device_id, value, timestamp=start + offset)
    minute = store.read(device_id, version="0.1.4", online=True, hours=1, timestamp=start + 901)["history"]
    assert [(item["timestamp"] - start, item["cpu_percent"]) for item in minute] == [(15, None), (60, 12), (299, 19), (300, 24), (901, 50)]
    five = store.read(device_id, version="0.1.4", online=True, hours=24, timestamp=start + 901)["history"]
    assert [(item["timestamp"] - start, item["cpu_percent"]) for item in five] == [(299, 19), (300, 24), (901, 50)]
    quarter = store.read(device_id, version="0.1.4", online=True, hours=168, timestamp=start + 901)["history"]
    assert [(item["timestamp"] - start, item["cpu_percent"]) for item in quarter] == [(300, 24), (901, 50)]
    assert all("agents" not in item for item in minute)


def test_global_history_row_and_payload_budgets_prune_oldest_records_and_retention(app, monkeypatch):
    _, _, _, paired, _, _ = computer(app)
    store = app.extensions["monitoring"]
    device_id = paired["device_id"]
    start = 1800000000
    monkeypatch.setattr(monitoring, "MAX_HISTORY_ROWS", 3)
    for index in range(5):
        assert store.record(device_id, sample(), timestamp=start + index * 60)
    with app.app_context():
        rows = db.get_db().execute("SELECT timestamp,payload_bytes FROM monitoring_history ORDER BY timestamp").fetchall()
        assert [row[0] for row in rows] == [start + 120, start + 180, start + 240]
        payload_bytes = rows[0][1]
    monkeypatch.setattr(monitoring, "MAX_HISTORY_BYTES", payload_bytes * 2)
    assert store.record(device_id, sample(), timestamp=start + 300)
    with app.app_context():
        rows = db.get_db().execute("SELECT timestamp FROM monitoring_history ORDER BY timestamp").fetchall()
        assert [row[0] for row in rows] == [start + 240, start + 300]
    assert store.record(device_id, sample(), timestamp=start + monitoring.RETENTION_SECONDS + 400)
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM monitoring_history").fetchone()[0] == 1


def test_latest_payloads_have_an_independent_global_device_bound(app, monkeypatch):
    client, headers, _, first, _, _ = computer(app)
    second = pair(app, client, headers, "Second")
    third = pair(app, client, headers, "Third")
    store = app.extensions["monitoring"]
    monkeypatch.setattr(monitoring, "MAX_LATEST_ROWS", 2)
    for index, paired in enumerate((first, second, third)):
        assert store.record(paired["device_id"], sample(), timestamp=1800000000 + index)
    with app.app_context():
        rows = db.get_db().execute("SELECT device_id FROM monitoring_latest ORDER BY received_at").fetchall()
        assert [row[0] for row in rows] == [second["device_id"], third["device_id"]]
        assert db.get_db().execute("SELECT COUNT(*) FROM monitoring_history").fetchone()[0] == 3


def test_monitor_dispatch_is_rate_gated_and_never_competes_with_existing_chat_or_a_busy_writer(app):
    _, _, _, _, connection, socket = computer(app)
    monitor = channel(app, connection)
    with app.app_context():
        connection.pending["chat"] = Pending()
        assert not monitor.request(authorize(connection), timestamp=100)
        connection.pending.clear()
        connection.waiting.append("waiting-chat")
        assert not monitor.request(authorize(connection), timestamp=100)
        assert socket.sent.empty(), "monitoring must not overtake queued chat work"
        connection.waiting.clear()
        with connection.send_lock:
            assert not monitor.request(authorize(connection), timestamp=100)
        assert monitor.request(authorize(connection), timestamp=100)
        sent = socket.sent.get_nowait()
        assert set(sent) == {"type", "id", "schema"} and sent["type"] == "monitor" and sent["schema"] == 1
        assert len(sent["id"]) == 32
        assert connection.pending == {}, "monitoring must not acquire an RPC slot"
        assert not monitor.request(authorize(connection), timestamp=114)
        assert not monitor.request(authorize(connection), timestamp=115), "one nonce remains pending until response or timeout"
        assert monitor.receive({"type": "telemetry", "id": sent["id"], "sample": sample()}, authorize(connection), timestamp=116)
        assert monitor.request(authorize(connection), timestamp=116)
        assert not monitor.request(authorize(connection), timestamp=131)
        assert monitor.request(authorize(connection), timestamp=146), "an unanswered request expires without replaying an RPC"


def test_telemetry_nonce_is_exact_once_and_invalid_snapshots_cannot_replace_the_latest(app):
    _, _, _, paired, connection, socket = computer(app)
    monitor = channel(app, connection)
    store = app.extensions["monitoring"]
    with app.app_context():
        assert monitor.request(authorize(connection), timestamp=100)
        sent = socket.sent.get_nowait()
        envelope = {"type": "telemetry", "id": sent["id"], "sample": sample()}
        assert not monitor.receive({**envelope, "id": "wrong"}, authorize(connection), timestamp=101)
        assert monitor.receive(envelope, authorize(connection), timestamp=101)
        assert not monitor.receive(envelope, authorize(connection), timestamp=102)
        assert monitor.request(authorize(connection), timestamp=115)
        next_request = socket.sent.get_nowait()
        bad = sample()
        bad["cpu_percent"] = 101
        with pytest.raises(ValueError):
            monitor.receive({"type": "telemetry", "id": next_request["id"], "sample": bad}, authorize(connection), timestamp=116)
        assert not monitor.receive({"type": "telemetry", "id": next_request["id"], "sample": sample()}, authorize(connection), timestamp=117)
    assert store.read(paired["device_id"], version="0.1.4", online=True)["sample"] == sample()


def test_replacement_revocation_timeout_and_oversized_envelopes_reject_old_telemetry(app):
    _, _, _, paired, connection, socket = computer(app)
    monitor = channel(app, connection)
    with app.app_context():
        assert monitor.request(authorize(connection), timestamp=100)
        request = socket.sent.get_nowait()
        response = {"type": "telemetry", "id": request["id"], "sample": sample()}
        assert not monitor.receive(response, authorize(connection), timestamp=130)
        with pytest.raises(ValueError):
            monitor.receive(response, authorize(connection), raw_bytes=96 * 1024 + 1, timestamp=102)
        db.get_db().execute("UPDATE devices SET revoked_at=? WHERE id=?", (db.now(), paired["device_id"]))
        assert not monitor.receive(response, authorize(connection), timestamp=102)
        db.get_db().execute("UPDATE devices SET revoked_at=NULL WHERE id=?", (paired["device_id"],))
    replacement, _ = attach(app, paired["device_id"])
    with app.app_context():
        assert not monitor.receive(response, authorize(connection), timestamp=102)
        assert not monitor.request(authorize(connection), timestamp=200)
        assert app.extensions["bridge"].connections[paired["device_id"]] is replacement
        assert db.get_db().execute("SELECT COUNT(*) FROM monitoring_latest").fetchone()[0] == 0


def test_storage_failure_does_not_fail_or_replay_chat_and_gap_marker_survives_restart(app):
    client, headers, _, paired, connection, socket = computer(app)
    store = app.extensions["monitoring"]
    monitor = channel(app, connection)
    with app.app_context():
        db.get_db().execute("CREATE TRIGGER fail_monitor BEFORE INSERT ON monitoring_latest BEGIN SELECT RAISE(FAIL,'fixture'); END")
        assert monitor.request(authorize(connection), timestamp=100)
        request = socket.sent.get_nowait()
        assert not monitor.receive({"type": "telemetry", "id": request["id"], "sample": sample()}, authorize(connection), timestamp=101)
    socket.on_send = lambda message: connection.resolve({"id": message["id"], "status": 204, "body": ""})
    response = client.post(f"/api/devices/{paired['device_id']}/request", headers=headers, json={
        "method": "POST", "path": "/api/session/ses_active/prompt", "body": json.dumps({"text": "Continue exactly once"}),
    })
    assert response.status_code == 200 and response.json["status"] == 204
    assert socket.sent.qsize() == 1
    assert socket.sent.get_nowait()["type"] == "request"
    assert store.read(paired["device_id"], version="0.1.4", online=True)["capture_degraded"]
    with app.app_context():
        db.get_db().execute("DROP TRIGGER fail_monitor")
    assert store.record(paired["device_id"], sample())
    restarted = MonitoringStore(app.config["DATABASE"])
    assert restarted.read(paired["device_id"], version="0.1.4", online=True)["capture_degraded"]


def test_live_websocket_loop_negotiates_monitoring_only_after_a_supported_hello(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    for version, expected in (("0.1.3", False), ("0.1.4-dev", False), (" 0.1.4 ", True), ("0.1.4", True)):
        socket = agent_hello(app, paired["device_token"], {"type": "hello", "protocol": 1, "version": version, "platform": "linux"})
        messages = list(socket.sent.queue)
        assert messages[0] == {"type": "welcome", "protocol": 1}
        assert any(message["type"] == "monitor" for message in messages) is expected


def test_live_websocket_telemetry_is_persisted_with_server_receipt_time_and_visible_to_its_owner(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)

    class TelemetrySocket(FakeSocket):
        reads = 0

        def receive(self, timeout=None):
            self.reads += 1
            if self.reads == 1:
                return json.dumps({"type": "hello", "protocol": 1, "version": "0.1.4", "platform": "linux"})
            if self.reads == 2:
                command = next(message for message in self.sent.queue if message["type"] == "monitor")
                return json.dumps({"type": "telemetry", "id": command["id"], "sample": sample()})
            raise ValueError("End of controlled telemetry connection")

    socket = TelemetrySocket()
    earliest = db.now()
    with app.test_request_context("/api/agent/connect", base_url="https://localhost", headers={"Authorization": "Bearer " + paired["device_token"]}):
        assert app.preprocess_request() is None
        app.view_functions["agent_connect"].__wrapped__(socket)
    latest = db.now()
    data = client.get(f"/api/devices/{paired['device_id']}/monitoring").json
    assert data["sample"] == sample()
    assert earliest <= data["received_at"] <= latest
    assert data["history"][0]["timestamp"] == data["received_at"]
    assert data["supported"] and data["stale"] and not data["online"], "the closed fixture stream leaves a clearly stale persisted sample"
