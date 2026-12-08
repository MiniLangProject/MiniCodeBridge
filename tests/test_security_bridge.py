"""Regressions for the renewed relay, admission and deployment trust review."""

import io
import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from flask import request, session

from minicodebridge import create_app, db, relay_audit
from minicodebridge.bridge import AgentConnection, Bridge, BridgeError, strict_json, validate_request
from minicodebridge.capacity import CapacityPool
from test_server import FakeSocket, app, attach, pair, sign_in


@pytest.mark.parametrize("path,document", [
    ("/api/session", {"permissions": [{"permission": "*", "pattern": "*", "action": "allow"}]}),
    ("/api/session", {"agent": "custom"}),
    ("/api/session", {"model": {"id": "m", "providerID": "p"}}),
    ("/api/session", {"location": {"directory": "/work", "url": "http://remote"}}),
    ("/session", {"permission": [{"permission": "*", "action": "allow", "pattern": "*"}]}),
    ("/session", {"parentID": "ses_other"}),
    ("/api/session/s/prompt", {"text": "hi", "agents": ["custom"]}),
    ("/api/session/s/prompt", {"text": "hi", "system": "override"}),
    ("/api/session/s/prompt", {"text": "hi", "files": [{"url": "file:///private/secret"}]}),
    ("/api/session/s/prompt", {"text": "hi", "resume": False}),
    ("/api/session/s/prompt", {"text": "hi", "id": "ses_wrong_type"}),
    ("/api/session/s/prompt", {"text": "hi", "id": "msg_"}),
    ("/api/session/s/prompt", {"text": "hi", "id": "msg_" + "x" * 125}),
    ("/api/session/s/prompt", {"text": ""}),
    ("/api/session/s/prompt", {}),
    ("/session/s/prompt_async", {"parts": [{"type": "file", "url": "file:///private/secret"}]}),
    ("/session/s/message", {"parts": [{"type": "text", "text": "hi", "synthetic": True}]}),
    ("/session/s/prompt_async", {"parts": [{"type": "text", "text": "hi"}], "tools": {"bash": True}}),
    ("/session/s/prompt_async", {"parts": [{"type": "text", "text": "hi"}], "model": {"providerID": "p", "modelID": "m", "options": {}}}),
    ("/session/s/prompt_async", {"parts": []}),
    ("/session/s/prompt_async", {"parts": [{"type": "text", "text": "hi"}] * 257}),
    ("/api/session/s/interrupt", {"resume": True}),
    ("/session/s/abort", {"option": "value"}),
])
def test_unexposed_mutation_options_are_rejected(path, document):
    with pytest.raises(ValueError):
        validate_request({"method": "POST", "path": path, "body": json.dumps(document)})


@pytest.mark.parametrize("path,document", [
    ("/api/session", {}),
    ("/api/session", {"title": "Grüße 🌍", "location": {"directory": "C:\\work"}}),
    ("/session?directory=%2Fwork", {"title": "Legacy"}),
    ("/api/session/s/prompt", {"text": "line one\nline two\t🌍", "id": "msg_" + "a" * 124}),
    ("/api/session/s/prompt", {"text": " \n"}),
    ("/session/s/prompt_async?directory=%2Fwork", {"parts": [{"type": "text", "text": "hi"}], "model": {"providerID": "p", "modelID": "m"}, "variant": "high", "messageID": "msg_original"}),
    ("/session/s/message", {"parts": [{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]}),
    ("/api/session/s/interrupt?resume=false", {}),
    ("/api/session/s/interrupt", None),
    ("/session/s/abort?directory=%2Fwork", None),
])
def test_supported_mutations_preserve_original_data(path, document):
    request = {"method": "POST", "path": path, "body": json.dumps(document) if document is not None else None}
    assert validate_request(request) == request


@pytest.mark.parametrize("path", [
    "/api/session?directory=%2Fwork", "/session?resume=true",
    "/api/session/s/prompt?resume=false", "/session/s/prompt_async?archived=true",
    "/api/session/s/interrupt?resume=true", "/api/session/s/interrupt?resume=false&resume=true",
    "/session?directory=%ff", "/session?directory=%xx",
])
def test_mutation_queries_are_operation_specific(path):
    with pytest.raises(ValueError):
        validate_request({"method": "POST", "path": path, "body": "{}"})


@pytest.mark.parametrize("method", [[], {}, True, 5, None])
def test_non_string_methods_are_client_errors(method):
    with pytest.raises(ValueError):
        validate_request({"method": method, "path": "/api/project"})


@pytest.mark.parametrize("raw", [
    '{"text":"first","text":"second"}', '{"text":"hi","n":NaN}',
    '{"text":"hi","n":Infinity}', '{"text":"\\ud800"}',
    '{"n":1e309}', '{"n":-1e309}',
    '{"\\udfff":"bad key"}', '[' * 18 + '0' + ']' * 18,
])
def test_json_boundary_rejects_ambiguous_or_malformed_data(raw):
    with pytest.raises(ValueError):
        strict_json(raw)


def test_invalid_prompt_never_reaches_owned_connector(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    _connection, socket = attach(app, paired["device_id"])
    response = client.post(f"/api/devices/{paired['device_id']}/request", headers=headers, json={
        "method": "POST", "path": "/api/session", "body": '{"permissions":[]}',
    })
    assert response.status_code == 400
    assert socket.sent.empty()
    assert not app.extensions["rpc_capacity"].active


@pytest.mark.parametrize("operation,expected", [("relay", 200), ("register", 401), ("export", 202)])
def test_slow_json_uploads_share_relay_budget_before_body_read(app, operation, expected):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    connection, socket = attach(app, device_id)
    socket.on_send = lambda value: connection.resolve({"id": value["id"], "status": 200, "body": "{}"})
    payloads = {
        "relay": (f"/api/devices/{device_id}/request", {"method": "GET", "path": "/api/project", "body": None}),
        "register": ("/api/agent/register", {"code": "x" * 32, "name": "fixture", "platform": "linux", "version": "0.1.2"}),
        "export": (f"/api/devices/{device_id}/exports", {"export_id": str(uuid.uuid4()), "bytes": 20, "messages": 0, "pages": 1}),
    }
    endpoint, document = payloads[operation]
    content = json.dumps(document).encode()
    entered, resume = threading.Event(), threading.Event()
    capacity = app.extensions["rpc_capacity"]
    capacity.total = 1

    class SlowInput(io.BytesIO):
        def readinto(self, buffer):
            entered.set()
            assert resume.wait(3)
            return super().readinto(buffer)

    sender = app.test_client() if operation == "register" else client
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(sender.post, endpoint, headers=headers,
                              content_type="application/json", environ_overrides={
                                  "wsgi.input": SlowInput(content), "CONTENT_LENGTH": str(len(content)),
                              })
        try:
            assert entered.wait(1)
            assert len(capacity.active) == 1
            assert app.test_client().post("/api/agent/register", json={}).status_code == 429
            assert client.get("/api/me").status_code == 200
        finally:
            resume.set()
        assert pending.result(timeout=3).status_code == expected
    assert not capacity.active


def test_api_csrf_rejection_does_not_read_an_untrusted_form_upload(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]

    class UnreadableInput(io.BytesIO):
        def readinto(self, _buffer):
            raise AssertionError("API authentication must not parse form bodies")

    response = client.post(f"/api/devices/{device_id}/request", content_type="application/x-www-form-urlencoded",
                           environ_overrides={"wsgi.input": UnreadableInput(b"x" * 50), "CONTENT_LENGTH": "50"})
    assert response.status_code == 403


def test_device_revocation_rechecks_session_before_writing(app):
    @app.before_request
    def logout_after_request_authentication():
        if request.path.endswith("/revoke"):
            db.get_db().execute("DELETE FROM auth_sessions WHERE token_hash=?", (db.token_hash(session["sid"]),))

    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    response = client.post(f"/api/devices/{device_id}/revoke", headers=headers)
    assert response.status_code == 401
    with app.app_context():
        assert db.get_db().execute("SELECT revoked_at FROM devices WHERE id=?", (device_id,)).fetchone()[0] is None


def test_repeated_device_revocation_does_not_amplify_audit_storage(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    for _ in range(10):
        assert client.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 200
    with app.app_context():
        count = db.get_db().execute("SELECT COUNT(*) FROM audit_events WHERE action='device.revoked'").fetchone()[0]
    assert count == 1


def test_revocation_before_final_dispatch_prevents_unsent_mutation():
    bridge = Bridge()
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    bridge.attach(connection, lambda: True)
    reached, resume = threading.Event(), threading.Event()
    authorization = {"active": True}

    class PausedWriter:
        def acquire(self, timeout):
            reached.set()
            return resume.wait(timeout)

        def release(self):
            pass

    connection.send_lock = PausedWriter()
    socket.on_send = lambda value: connection.resolve({"id": value["id"], "status": 204, "body": ""})
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(bridge.request, "device", {"method": "DELETE", "path": "/api/session/s", "body": None}, 1, lambda: authorization["active"])
        try:
            assert reached.wait(1)
            # Reproduce the gap after the DB revocation but before the
            # revocation handler gets CPU time to close the live connection.
            authorization["active"] = False
        finally:
            resume.set()
        with pytest.raises(BridgeError) as failure:
            pending.result(timeout=2)
    assert failure.value.status == 403 and not failure.value.delivery_unknown
    assert socket.sent.empty() and not connection.pending


def test_capacity_is_global_per_user_per_device_and_released_idempotently():
    pool = CapacityPool(3, 2)
    one = pool.acquire("alice", "device", 1)
    with pytest.raises(BridgeError):
        pool.acquire("alice", "device", 1)
    two = pool.acquire("alice", "other", 1)
    with pytest.raises(BridgeError):
        pool.acquire("alice", "third", 1)
    three = pool.acquire("bob")
    with pytest.raises(BridgeError):
        pool.acquire("carol")
    one()
    one()
    replacement = pool.acquire("carol")
    two()
    three()
    replacement()
    assert not pool.active and not pool.keys and not pool.users


def test_sse_budget_keeps_http_available_and_close_releases_capacity(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    capacity = app.extensions["stream_capacity"]
    capacity.total = 1
    first = client.get(f"/api/devices/{device_id}/events", buffered=False)
    try:
        assert first.status_code == 200 and len(capacity.active) == 1
        assert client.get(f"/api/devices/{device_id}/events").status_code == 429
        assert client.get("/api/me").status_code == 200
    finally:
        first.close()
    assert not capacity.active and not app.extensions["bridge"].subscribers
    again = client.get(f"/api/devices/{device_id}/events", buffered=False)
    assert again.status_code == 200
    again.close()
    assert not capacity.active


def test_slow_event_consumers_have_a_byte_budget_and_resynchronize():
    bridge = Bridge()
    channel = bridge.subscribe("device")
    for _ in range(10):
        bridge.publish("device", "opencode", {"text": "x" * (1024 * 1024 - 100)})
    assert channel.qsize() < 10
    assert channel.payload_bytes <= 4 * 1024 * 1024
    assert channel.get_nowait()[0] == "resync"
    while not channel.empty():
        channel.get_nowait()
    assert channel.payload_bytes == 0


def test_websocket_budget_is_checked_before_upgrade_and_bad_upgrade_releases_it(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    capacity = app.extensions["stream_capacity"]
    capacity.total = 1
    release = capacity.acquire("another-user")
    try:
        response = app.test_client().get("/api/agent/connect", headers={"Authorization": "Bearer " + paired["device_token"]})
        assert response.status_code == 429
    finally:
        release()
    # A normal HTTP request is not a WebSocket handshake. Even the failed
    # upgrade must release the pre-upgrade reservation during teardown.
    try:
        app.test_client().get("/api/agent/connect", headers={"Authorization": "Bearer " + paired["device_token"]})
    except RuntimeError:
        pass
    assert not capacity.active


def test_rpc_capacity_rejects_before_dispatch_and_releases_after_timeout(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    _connection, socket = attach(app, paired["device_id"])
    capacity = app.extensions["rpc_capacity"]
    capacity.total = 1
    release = capacity.acquire("another-user")
    value = {"method": "POST", "path": "/api/session/s/prompt", "body": '{"text":"private content"}'}
    try:
        assert client.post(f"/api/devices/{paired['device_id']}/request", headers=headers, json=value).status_code == 429
        assert socket.sent.empty()
    finally:
        release()
    assert client.post(f"/api/devices/{paired['device_id']}/request", headers=headers, json=value).status_code == 504
    assert socket.sent.qsize() == 1 and not capacity.active
    with app.app_context():
        records = db.get_db().execute("SELECT * FROM relay_audit").fetchall()
    assert len(records) == 1 and records[0]["outcome"] == "unknown"
    assert "private content" not in str([dict(row) for row in records])


@pytest.mark.parametrize("status,outcome", [(204, "accepted"), (400, "upstream_error"), (500, "upstream_error")])
def test_audit_records_intent_and_response_without_content_or_replay(app, status, outcome):
    client, headers, user = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    connection, socket = attach(app, device_id)

    def reply(message):
        row = db.get_db().execute("SELECT * FROM relay_audit").fetchone()
        assert row["outcome"] == "unknown" and row["finished_at"] is None
        connection.resolve({"id": message["id"], "status": status, "body": ""})

    socket.on_send = reply
    response = client.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": "PATCH", "path": "/api/session/s_original", "body": '{"title":"secret title"}',
    })
    assert response.status_code == 200 and socket.sent.qsize() == 1
    with app.app_context():
        row = dict(db.get_db().execute("SELECT * FROM relay_audit").fetchone())
    assert row["actor_id"] == user["id"] and row["device_id"] == device_id
    assert row["session_id"] == "s_original" and row["operation"] == "rename"
    assert row["upstream_status"] == status and row["outcome"] == outcome
    assert "secret title" not in str(row)


def test_audit_write_failure_prevents_dispatch(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    _connection, socket = attach(app, device_id)
    with app.app_context():
        db.get_db().execute("CREATE TRIGGER reject_audit BEFORE INSERT ON relay_audit BEGIN SELECT RAISE(FAIL,'fixture'); END")
    response = client.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": "DELETE", "path": "/api/session/s", "body": None,
    })
    assert response.status_code == 503 and socket.sent.empty()
    assert not app.extensions["rpc_capacity"].active


def test_audit_completion_failure_preserves_success_and_unknown_intent(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    connection, socket = attach(app, device_id)
    socket.on_send = lambda message: connection.resolve({"id": message["id"], "status": 204, "body": ""})
    with app.app_context():
        db.get_db().execute("CREATE TRIGGER reject_finish BEFORE UPDATE ON relay_audit BEGIN SELECT RAISE(FAIL,'fixture'); END")
    response = client.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": "DELETE", "path": "/api/session/s", "body": None,
    })
    assert response.status_code == 200 and response.json["status"] == 204 and socket.sent.qsize() == 1
    with app.app_context():
        assert db.get_db().execute("SELECT outcome FROM relay_audit").fetchone()[0] == "unknown"


def test_audit_retention_and_capacity_preserve_bounded_metadata(app, monkeypatch):
    monkeypatch.setattr(relay_audit, "MAX_ENTRIES", 2)
    request = {"method": "POST", "path": "/api/session", "body": "{}"}
    with app.app_context():
        old = relay_audit.begin("actor", "device", request)
        relay_audit.finish(old, "accepted", 200)
        keep = relay_audit.begin("actor", "device", request)
        replacement = relay_audit.begin("actor", "device", request)
        records = db.get_db().execute("SELECT id FROM relay_audit").fetchall()
        assert {row[0] for row in records} == {keep, replacement}
        with pytest.raises(BridgeError):
            relay_audit.begin("actor", "device", request)
        db.get_db().execute("UPDATE relay_audit SET created_at=? WHERE id=?", (db.now() - relay_audit.RETENTION_SECONDS - 1, keep))
        relay_audit.begin("actor", "device", request)
        assert db.get_db().execute("SELECT COUNT(*) FROM relay_audit").fetchone()[0] == 2


def test_forwarded_headers_are_trusted_only_from_configured_proxy_addresses(tmp_path):
    app = create_app({
        "TESTING": True, "SECRET_KEY": "security-test-persistent-secret-more-than-32",
        "DATABASE": str(tmp_path / "proxy.sqlite3"), "TRUST_PROXY": True,
        "TRUSTED_PROXIES": "192.0.2.10/32,2001:db8::10/128", "TRUSTED_HOSTS": ["bridge.example"],
    })
    headers = {"X-Forwarded-Proto": "https", "X-Forwarded-Host": "bridge.example", "X-Forwarded-For": "198.51.100.8"}
    client = app.test_client()
    for peer in ["192.0.2.11", "2001:db8::11"]:
        assert client.get("/login", base_url="http://bridge.example", headers=headers, environ_overrides={"REMOTE_ADDR": peer}).status_code == 400
    for peer in ["192.0.2.10", "2001:db8::10"]:
        assert client.get("/login", headers=headers, environ_overrides={"REMOTE_ADDR": peer}).status_code == 200
    hostile = {**headers, "X-Forwarded-Host": "attacker.example"}
    assert client.get("/login", headers=hostile, environ_overrides={"REMOTE_ADDR": "192.0.2.10"}).status_code == 400


def test_proxy_mode_rejects_empty_trust_boundary(tmp_path):
    with pytest.raises(ValueError):
        create_app({"SECRET_KEY": "security-test-secret-more-than-32-characters", "DATABASE": str(tmp_path / "db.sqlite3"), "TRUST_PROXY": True, "TRUSTED_PROXIES": ""})
