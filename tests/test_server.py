"""Security and delivery invariants for the first relay implementation."""

import json
import queue
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from minicodebridge import create_app, db
from minicodebridge.bridge import AgentConnection, Bridge, BridgeError, validate_request


PASSWORD = "a-long-test-password-2026"


def enroll(app, *usernames):
    """Mark fixture accounts as having a confirmed second factor.

    Password-only access is no longer allowed.  The dedicated MFA tests
    exercise the real enrollment flow; every other test only needs the
    resulting state so it keeps testing its actual subject.
    """
    with app.app_context():
        connection = db.get_db()
        with connection:
            for username in usernames:
                connection.execute(
                    "UPDATE users SET mfa_enrolled_at=? WHERE username=?", (db.now(), username),
                )


@pytest.fixture
def app(tmp_path):
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "test-secret-with-more-than-thirty-two-characters",
        "DATABASE": str(tmp_path / "bridge.sqlite3"),
        "ALLOW_HTTP": True,
        "RPC_TIMEOUT": 0.1,
        "SSE_HEARTBEAT": 0.01,
    })
    with app.app_context():
        db.create_user("admin", PASSWORD, True)
        db.create_user("alice", PASSWORD)
        db.create_user("bob", PASSWORD)
    enroll(app, "admin", "alice", "bob")
    return app


def sign_in(app, username="alice"):
    client = app.test_client()
    assert client.get("/login").status_code == 200
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    response = client.post("/login", data={
        "username": username, "password": PASSWORD, "csrf_token": csrf,
    })
    assert response.status_code == 302
    current = client.get("/api/me").json
    return client, {"X-CSRF-Token": current["csrf_token"]}, current


def pair(app, client, headers, name="Workstation"):
    code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
    response = app.test_client().post("/api/agent/register", json={
        "code": code, "name": name, "platform": "linux", "version": "0.1.0",
    })
    assert response.status_code == 201
    return response.json


class FakeSocket:
    def __init__(self):
        self.sent = queue.Queue()
        self.closed = False
        self.on_send = None

    def send(self, value):
        if self.closed:
            raise RuntimeError("closed")
        message = json.loads(value)
        self.sent.put(message)
        if self.on_send:
            self.on_send(message)

    def close(self, **_kwargs):
        self.closed = True


def attach(app, device_id):
    socket = FakeSocket()
    connection = AgentConnection(device_id, socket)
    with app.app_context():
        app.extensions["bridge"].attach(connection, lambda: db.device_authorized(device_id))
    return connection, socket


def agent_hello(app, token, hello, before_hello=None, after_attach=None):
    """Run the authenticated handler with a bounded, deterministic socket."""
    class HelloSocket(FakeSocket):
        reads = 0

        def receive(self, timeout=None):
            self.reads += 1
            if self.reads == 1:
                if before_hello:
                    before_hello()
                return json.dumps(hello)
            if after_attach:
                after_attach()
            raise ValueError("End of test connection")

    socket = HelloSocket()
    with app.test_request_context("/api/agent/connect", base_url="https://localhost", headers={"Authorization": "Bearer " + token}):
        assert app.preprocess_request() is None
        app.view_functions["agent_connect"].__wrapped__(socket)
    return socket


def test_login_logout_csrf_and_session_replay(app):
    anonymous = app.test_client()
    assert anonymous.get("/api/me").status_code == 401
    assert anonymous.post("/api/pairing-codes", json={}).status_code == 401
    anonymous.get("/login")
    assert anonymous.post("/login", data={"username": "alice", "password": PASSWORD}).status_code == 403
    client, headers, _ = sign_in(app)
    old_cookie = client.get_cookie("mcb_session").value
    assert client.post("/api/pairing-codes", json={}).status_code == 403
    assert client.post("/api/pairing-codes", headers={"X-CSRF-Token": "wrong"}, json={}).status_code == 403
    assert client.post("/logout", headers=headers).status_code == 302
    replay = app.test_client()
    replay.set_cookie("mcb_session", old_cookie)
    assert replay.get("/api/me").status_code == 401


def test_passwords_and_device_secrets_are_hashed(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    with app.app_context():
        row = db.get_db().execute("SELECT * FROM devices WHERE id=?", (paired["device_id"],)).fetchone()
        assert row["token_hash"] == db.token_hash(paired["device_token"])
        assert paired["device_token"] not in dict(row).values()
        user = db.get_db().execute("SELECT * FROM users WHERE username='alice'").fetchone()
        assert user["password_hash"] != PASSWORD
        assert db.get_db().execute("SELECT COUNT(*) FROM pairing_codes").fetchone()[0] == 0
    public = client.get("/api/devices").json
    assert "token" not in json.dumps(public)
    assert "password" not in json.dumps(public)


def test_pairing_code_is_single_use_under_concurrent_redemption(app):
    client, headers, _ = sign_in(app)
    code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
    gate = threading.Barrier(2)

    def register():
        gate.wait()
        return app.test_client().post("/api/agent/register", json={
            "code": code, "name": "Workstation", "platform": "linux", "version": "0.1.0",
        }).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = sorted(pool.map(lambda _: register(), range(2)))
    assert statuses == [201, 401]
    assert len(client.get("/api/devices").json["devices"]) == 1


def test_pairing_expiry_and_input_validation_do_not_create_devices(app):
    client, headers, _ = sign_in(app)
    code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
    body = {"code": code, "name": "x" * 81, "platform": "linux", "version": "0.1.0"}
    assert app.test_client().post("/api/agent/register", json=body).status_code == 400
    with app.app_context():
        row = db.get_db().execute("SELECT * FROM pairing_codes").fetchone()
        assert row is not None
        db.get_db().execute("UPDATE pairing_codes SET expires_at=?", (db.now() - 1,))
    body["name"] = "Workstation"
    assert app.test_client().post("/api/agent/register", json=body).status_code == 401
    assert client.get("/api/devices").json == {"devices": []}


def test_device_owner_isolation_including_administrators(app):
    alice, alice_headers, _ = sign_in(app)
    paired = pair(app, alice, alice_headers)
    device_id = paired["device_id"]
    for username in ["bob", "admin"]:
        other, headers, _ = sign_in(app, username)
        assert other.get("/api/devices").json == {"devices": []}
        assert other.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 404
        assert other.get(f"/api/devices/{device_id}/events").status_code == 404
        assert other.post(f"/api/devices/{device_id}/request", headers=headers, json={
            "method": "GET", "path": "/api/project", "body": None,
        }).status_code == 404
    assert alice.get("/api/devices").json["devices"][0]["revoked"] is False


def test_admin_user_management_and_active_session_invalidation(app):
    alice, alice_headers, me = sign_in(app)
    paired = pair(app, alice, alice_headers)
    connection, socket = attach(app, paired["device_id"])
    assert alice.get("/api/admin/users").status_code == 403
    admin, admin_headers, _ = sign_in(app, "admin")
    response = admin.post("/api/admin/users", headers=admin_headers, json={
        "username": "carol", "password": PASSWORD, "is_admin": False,
    })
    assert response.status_code == 201
    assert response.json["user"]["username"] == "carol"
    assert admin.post("/api/admin/users", headers=admin_headers, json={
        "username": "Carol", "password": PASSWORD,
    }).status_code == 409
    assert admin.patch(f"/api/admin/users/{me['id']}", headers=admin_headers, json={"active": False}).status_code == 200
    assert alice.get("/api/me").status_code == 401
    assert socket.closed and connection.closed
    with app.app_context():
        assert db.agent_device(paired["device_token"]) is None
    admin_me = admin.get("/api/me").json
    assert admin.patch(f"/api/admin/users/{admin_me['id']}", headers=admin_headers, json={"active": False}).status_code == 409


def test_revocation_disconnects_an_existing_agent_and_wakes_pending_rpc(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    device_id = paired["device_id"]
    connection, socket = attach(app, device_id)
    assert client.get("/api/devices").json["devices"][0]["online"] is True

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(connection.submit, {"method": "GET", "path": "/api/project", "body": None}, 5)
        socket.sent.get(timeout=1)
        assert client.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 200
        with pytest.raises(BridgeError, match="revoked"):
            future.result(timeout=1)
    assert socket.closed
    assert client.get("/api/devices").json == {"devices": []}
    assert client.get(f"/api/devices/{device_id}/events").status_code == 410
    with app.app_context():
        assert db.agent_device(paired["device_token"]) is None
        with pytest.raises(BridgeError):
            app.extensions["bridge"].attach(AgentConnection(device_id, FakeSocket()), lambda: db.device_authorized(device_id))


def test_device_directory_excludes_prior_revocations_without_reviving_same_name_pairing(app):
    owner, headers, _ = sign_in(app)
    old = pair(app, owner, headers, "NILSPC1")
    offline = pair(app, owner, headers, "Offline computer")
    assert owner.post(f"/api/devices/{old['device_id']}/revoke", headers=headers).status_code == 200
    with app.app_context():
        tombstone = dict(db.get_db().execute("SELECT * FROM devices WHERE id=?", (old["device_id"],)).fetchone())
        audits = [dict(row) for row in db.get_db().execute("SELECT * FROM audit_events WHERE subject_id=?", (old["device_id"],))]

    # Existing databases already contain revoked entries. A server restart
    # must hide them without a migration or a second deletion by the owner.
    restarted = create_app(dict(app.config))
    owner, headers, _ = sign_in(restarted)
    visible = owner.get("/api/devices").json["devices"]
    assert [item["id"] for item in visible] == [offline["device_id"]]
    assert not visible[0]["online"] and not visible[0]["revoked"]
    replacement = pair(restarted, owner, headers, "NILSPC1")
    assert replacement["device_id"] != old["device_id"]
    assert replacement["device_token"] != old["device_token"]
    visible = owner.get("/api/devices").json["devices"]
    assert {item["id"] for item in visible} == {offline["device_id"], replacement["device_id"]}
    assert [item["name"] for item in visible].count("NILSPC1") == 1
    for suffix in ("events", "monitoring"):
        assert owner.get(f"/api/devices/{old['device_id']}/{suffix}").status_code == 410
    assert owner.post(f"/api/devices/{old['device_id']}/request", headers=headers, json={
        "method": "GET", "path": "/api/project", "body": None,
    }).status_code == 410
    other, other_headers, _ = sign_in(restarted, "bob")
    other_device = pair(restarted, other, other_headers, "NILSPC1")
    assert {item["id"] for item in other.get("/api/devices").json["devices"]} == {other_device["device_id"]}
    assert other.get(f"/api/devices/{old['device_id']}/monitoring").status_code == 404
    assert other.post(f"/api/devices/{old['device_id']}/revoke", headers=other_headers).status_code == 404
    assert {item["id"] for item in owner.get("/api/devices").json["devices"]} == {offline["device_id"], replacement["device_id"]}
    with restarted.app_context():
        assert db.agent_device(old["device_token"]) is None
        assert db.agent_device(replacement["device_token"])["id"] == replacement["device_id"]
        assert dict(db.get_db().execute("SELECT * FROM devices WHERE id=?", (old["device_id"],)).fetchone()) == tombstone
        assert [dict(row) for row in db.get_db().execute("SELECT * FROM audit_events WHERE subject_id=?", (old["device_id"],))] == audits


def test_relay_returns_real_upstream_status_and_body(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    connection, socket = attach(app, paired["device_id"])

    def reply(message):
        assert message["path"] == "/api/project?archived=true"
        connection.resolve({"type": "response", "id": message["id"], "status": 200, "body": '[{"id":"project1"}]'})

    socket.on_send = reply
    result = client.post(f"/api/devices/{paired['device_id']}/request", headers=headers, json={
        "method": "GET", "path": "/api/project?archived=true", "body": None,
    })
    assert result.status_code == 200
    assert result.json == {"status": 200, "body": '[{"id":"project1"}]'}


@pytest.mark.parametrize("request_value", [
    {"method": "POST", "path": "/api/session/session123/prompt", "body": '{"text":"continue"}'},
    {"method": "POST", "path": "/api/session/session123/model", "body": '{"model":{"id":"m","providerID":"p"}}'},
    {"method": "PATCH", "path": "/api/session/session123", "body": '{"title":"Name"}'},
    {"method": "DELETE", "path": "/api/session/session123", "body": None},
])
def test_relay_timeout_does_not_repeat_a_possibly_accepted_mutation(app, request_value):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    connection, socket = attach(app, paired["device_id"])
    result = client.post(f"/api/devices/{paired['device_id']}/request", headers=headers, json=request_value)
    assert result.status_code == 504
    assert "unknown" in result.json["error"]
    assert socket.sent.qsize() == 1
    sent = socket.sent.get()
    # A late response is harmless; it must not become the next request's reply.
    connection.resolve({"type": "response", "id": sent["id"], "status": 200, "body": "{}"})
    assert not connection.pending


def test_second_inflight_request_waits_without_sending():
    socket = FakeSocket()
    connection = AgentConnection("device1", socket)
    request = {"method": "GET", "path": "/api/project", "body": None}
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(connection.submit, request, 2)
        sent = socket.sent.get(timeout=1)
        second = pool.submit(connection.submit, request, 2)
        with pytest.raises(queue.Empty):
            socket.sent.get(timeout=0.05)
        connection.resolve({"type": "response", "id": sent["id"], "status": 200, "body": "[]"})
        assert first.result(timeout=1) == {"status": 200, "body": "[]"}
        next_sent = socket.sent.get(timeout=1)
        assert next_sent["id"] != sent["id"]
        connection.resolve({"type": "response", "id": next_sent["id"], "status": 200, "body": "[]"})
        assert second.result(timeout=1) == {"status": 200, "body": "[]"}
    assert not connection.pending and not connection.waiting


@pytest.mark.parametrize("request_value", [
    {"method": "GET", "path": "https://example.com/api/project"},
    {"method": "GET", "path": "//example.com/api/project"},
    {"method": "GET", "path": "/api/config"},
    {"method": "GET", "path": "/api/credential"},
    {"method": "GET", "path": "/api/session/../credential"},
    {"method": "GET", "path": "/api/session/%2e%2e/credential"},
    {"method": "GET", "path": "/api/project?url=https%3A%2F%2Fexample.com"},
    {"method": "GET", "path": "/api/session?directory=x%0d%0aAuthorization%3Asecret"},
    {"method": "GET", "path": "/api/session?limit=1&limit=2"},
    {"method": "GET", "path": "/api/session?limit=999999"},
    {"method": "POST", "path": "/api/session/x/shell", "body": '{"command":"anything"}'},
    {"method": "DELETE", "path": "/api/project/x"},
    {"method": "GET", "path": "/api/project", "body": "{}"},
    {"method": "POST", "path": "/api/session", "body": "not JSON"},
    {"method": "GET", "path": "/api/provider"},
    {"method": "GET", "path": "/provider/auth"},
    {"method": "GET", "path": "/config/providers"},
    {"method": "GET", "path": "/api/model?types=image"},
    {"method": "GET", "path": "/api/model?directory=%2Fwork"},
    {"method": "GET", "path": "/provider?location%5Bdirectory%5D=%2Fwork"},
    {"method": "POST", "path": "/session/x/model", "body": '{"model":{"id":"m","providerID":"p"}}'},
    {"method": "PATCH", "path": "/api/config", "body": '{"title":"Name"}'},
    {"method": "PATCH", "path": "/api/session/x", "body": '{"title":"Name","permissions":[]}'},
    {"method": "PATCH", "path": "/api/session/x", "body": '{"title":"Name","archived":true}'},
    {"method": "PATCH", "path": "/api/session/x", "body": '{"title":""}'},
    {"method": "PATCH", "path": "/api/session/x", "body": '{"title":"Name\\n"}'},
    {"method": "PATCH", "path": "/api/session/x", "body": '{"title":"A","title":"B"}'},
    {"method": "PATCH", "path": "/api/session/x"},
    {"method": "DELETE", "path": "/api/session/x", "body": '{}'},
    {"method": "DELETE", "path": "/api/session/x?archived=true"},
    {"method": "POST", "path": "/api/session/x/model", "body": '{"model":{"modelID":"m","providerID":"p"}}'},
    {"method": "POST", "path": "/api/session/x/model", "body": '{"model":{"id":"m","providerID":"p","headers":{}}}'},
    {"method": "POST", "path": "/api/session/x/model", "body": '{"model":{"id":"m","providerID":"p"},"permissions":[]}'},
    {"method": "POST", "path": "/api/session/x/model", "body": '{"model":{"id":"","providerID":"p"}}'},
    {"method": "POST", "path": "/api/session/x/model", "body": '{"model":{"id":"m","providerID":"p","variant":""}}'},
    {"method": "GET", "path": "/api/session/x/message/msg_"},
    {"method": "GET", "path": "/api/session/x/message/notamessage"},
    {"method": "GET", "path": "/api/session/x/message/msg_abc/extra"},
    {"method": "GET", "path": "/api/session/x/message/msg_abc?limit=50"},
    {"method": "GET", "path": "/api/session/x/message/msg_abc%20"},
    {"method": "POST", "path": "/api/session/x/message/msg_abc", "body": "{}"},
    {"method": "GET", "path": "/api/session/x/message/msg_abc/../../message/msg_abc"},
])
def test_relay_rejects_unexposed_or_ambiguous_routes(request_value):
    with pytest.raises(ValueError):
        validate_request(request_value)


@pytest.mark.parametrize("request_value", [
    {"method": "GET", "path": "/api/session?project=p1&order=desc&limit=50"},
    {"method": "GET", "path": "/api/session?cursor=eyJpZCI6MX0%3D&limit=50"},
    {"method": "GET", "path": "/session?directory=C%3A%5CProjects%5CWusel"},
    {"method": "GET", "path": "/api/session/x/message?order=desc&limit=50"},
    {"method": "GET", "path": "/api/session/x/message/msg_abc123"},
    {"method": "GET", "path": "/session/x/message/msg_abc123?directory=C%3A%5CProjects%5CWusel"},
    {"method": "POST", "path": "/api/session/x/interrupt?resume=false", "body": None},
    {"method": "POST", "path": "/api/session", "body": '{"location":{"directory":"/work"}}'},
    {"method": "POST", "path": "/session/x/prompt_async?directory=%2Fwork", "body": '{"parts":[{"type":"text","text":"hi"}]}'},
    {"method": "GET", "path": "/api/model?location%5Bdirectory%5D=C%3A%5CProjects%5CWork"},
    {"method": "GET", "path": "/provider?directory=%2Fwork"},
    {"method": "PATCH", "path": "/api/session/x", "body": '{"title":"A clearer name 🌍"}'},
    {"method": "PATCH", "path": "/session/x?directory=%2Fwork", "body": '{"title":"Legacy chat"}'},
    {"method": "DELETE", "path": "/api/session/x", "body": None},
    {"method": "DELETE", "path": "/session/x?directory=%2Fwork", "body": None},
    {"method": "POST", "path": "/api/session/x/model", "body": '{"model":{"id":"vendor/model-alias","providerID":"p","variant":"high"}}'},
])
def test_both_supported_opencode_route_families(request_value):
    assert validate_request(request_value)["path"] == request_value["path"]


@pytest.mark.parametrize("request_value", [
    {"method": "PATCH", "path": "/api/session/local_session", "body": '{"title":"Renamed"}'},
    {"method": "DELETE", "path": "/api/session/local_session", "body": None},
    {"method": "POST", "path": "/api/session/local_session/model", "body": '{"model":{"id":"alias","providerID":"local"}}'},
])
def test_session_mutations_require_owner_and_csrf_and_preserve_no_content(app, request_value):
    owner, headers, _ = sign_in(app)
    paired = pair(app, owner, headers)
    connection, socket = attach(app, paired["device_id"])
    url = f"/api/devices/{paired['device_id']}/request"
    other, other_headers, _ = sign_in(app, "bob")
    assert other.post(url, headers=other_headers, json=request_value).status_code == 404
    assert owner.post(url, json=request_value).status_code == 403
    assert socket.sent.empty()

    def reply(message):
        assert {key: message[key] for key in request_value} == request_value
        connection.resolve({"type": "response", "id": message["id"], "status": 204, "body": ""})

    socket.on_send = reply
    result = owner.post(url, headers=headers, json=request_value)
    assert result.status_code == 200
    assert result.json == {"status": 204, "body": ""}
    assert socket.sent.qsize() == 1


def test_session_mutation_text_limits_count_utf8_bytes():
    assert validate_request({"method": "PATCH", "path": "/api/session/x", "body": json.dumps({"title": "🌍" * 1024})})
    with pytest.raises(ValueError):
        validate_request({"method": "PATCH", "path": "/api/session/x", "body": json.dumps({"title": "🌍" * 1025})})
    with pytest.raises(ValueError):
        validate_request({"method": "POST", "path": "/api/session/x/model", "body": json.dumps({"model": {"id": "m" * 1025, "providerID": "local"}})})


def test_sse_queue_overflow_requests_an_authoritative_resync():
    bridge = Bridge()
    channel = bridge.subscribe("device")
    for index in range(100):
        bridge.publish("device", "opencode", {"index": index})
    output = []
    while not channel.empty():
        output.append(channel.get_nowait())
    assert len(output) <= 32
    assert any(kind == "resync" for kind, _ in output)
    bridge.unsubscribe("device", channel)
    assert not bridge.subscribers


def test_old_socket_cleanup_cannot_remove_a_replacement_connection():
    bridge = Bridge()
    old = AgentConnection("same-device", FakeSocket())
    new = AgentConnection("same-device", FakeSocket())
    bridge.attach(old, lambda: True)
    bridge.attach(new, lambda: True)
    bridge.detach(old)
    assert old.closed
    assert bridge.online("same-device")
    assert bridge.connections["same-device"] is new


def test_websocket_authentication_and_origin_are_checked_before_upgrade(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    assert app.test_client().get("/api/agent/connect").status_code == 401
    assert app.test_client().get("/api/agent/connect", headers={
        "Authorization": "Bearer " + paired["device_token"], "Origin": "https://attacker.example",
    }).status_code == 403


def test_authenticated_hello_updates_existing_pairing_version_without_rotating_credentials(app):
    owner, headers, _ = sign_in(app)
    paired = pair(app, owner, headers)
    original = owner.get("/api/devices").json["devices"][0]
    assert original["version"] == "0.1.0"
    with app.app_context():
        before = dict(db.get_db().execute("SELECT * FROM devices WHERE id=?", (paired["device_id"],)).fetchone())
    observed = []

    def attached():
        observed.append(app.extensions["bridge"].online(paired["device_id"]))

    socket = agent_hello(app, paired["device_token"], {
        "type": "hello", "protocol": 1, "version": "0.1.1", "platform": "linux-x64",
    }, after_attach=attached)
    assert socket.closed and observed == [True]
    updated = owner.get("/api/devices").json["devices"][0]
    assert updated["id"] == original["id"]
    assert updated["version"] == "0.1.1"
    assert updated["platform"] == "linux-x64"
    assert updated["last_seen"] is not None
    with app.app_context():
        after = dict(db.get_db().execute("SELECT * FROM devices WHERE id=?", (paired["device_id"],)).fetchone())
    for key in ["id", "user_id", "name", "token_hash", "created_at", "revoked_at"]:
        assert after[key] == before[key]


@pytest.mark.parametrize("field,value", [
    ("version", None), ("version", "x" * 65), ("version", "0.1.1\n"),
    ("version", "\ud800"), ("platform", []), ("platform", "x" * 33),
    ("platform", "  "), ("platform", "linux\x7f"),
])
def test_invalid_hello_metadata_preserves_current_connection_and_device(app, field, value):
    owner, headers, _ = sign_in(app)
    paired = pair(app, owner, headers)
    old, old_socket = attach(app, paired["device_id"])
    hello = {"type": "hello", "protocol": 1, "version": "0.1.1", "platform": "linux-x64", field: value}
    socket = agent_hello(app, paired["device_token"], hello)
    assert socket.closed and not old_socket.closed
    assert app.extensions["bridge"].connections[paired["device_id"]] is old
    public = owner.get("/api/devices").json["devices"][0]
    assert public["version"] == "0.1.0" and public["platform"] == "linux"


@pytest.mark.parametrize("change", ["revoked", "disabled", "rotated"])
def test_hello_rechecks_authorization_before_updating_metadata(app, change):
    owner, headers, _ = sign_in(app)
    paired = pair(app, owner, headers)

    def change_authorization():
        if change == "revoked":
            db.get_db().execute("UPDATE devices SET revoked_at=? WHERE id=?", (db.now(), paired["device_id"]))
        elif change == "disabled":
            db.get_db().execute("UPDATE users SET active=0 WHERE id=(SELECT user_id FROM devices WHERE id=?)", (paired["device_id"],))
        else:
            db.get_db().execute("UPDATE devices SET token_hash=? WHERE id=?", (db.token_hash("a-replacement-test-device-token"), paired["device_id"]))

    socket = agent_hello(app, paired["device_token"], {
        "type": "hello", "protocol": 1, "version": "0.1.1", "platform": "linux-x64",
    }, before_hello=change_authorization)
    assert socket.closed and not app.extensions["bridge"].online(paired["device_id"])
    with app.app_context():
        row = db.get_db().execute("SELECT * FROM devices WHERE id=?", (paired["device_id"],)).fetchone()
        assert row["version"] == "0.1.0" and row["platform"] == "linux"


def test_obsolete_hello_connection_cannot_undo_replacement_metadata(app):
    owner, headers, me = sign_in(app)
    paired = pair(app, owner, headers)
    bridge = app.extensions["bridge"]
    replacement = AgentConnection(paired["device_id"], FakeSocket())

    def replace():
        bridge.attach(replacement, lambda: db.refresh_agent_metadata(
            paired["device_id"], me["id"], db.token_hash(paired["device_token"]), "0.1.2", "windows-x64",
        ))

    agent_hello(app, paired["device_token"], {
        "type": "hello", "protocol": 1, "version": "0.1.1", "platform": "linux-x64",
    }, after_attach=replace)
    assert bridge.connections[paired["device_id"]] is replacement and not replacement.closed
    public = owner.get("/api/devices").json["devices"][0]
    assert public["online"] is True
    assert public["version"] == "0.1.2" and public["platform"] == "windows-x64"


def test_secure_transport_default_and_loopback_development_limit(tmp_path):
    secure = create_app({
        "TESTING": True, "SECRET_KEY": "another-long-test-secret-more-than-thirty-two",
        "DATABASE": str(tmp_path / "secure.sqlite3"),
    })
    client = secure.test_client()
    assert client.get("/healthz").status_code == 200
    assert client.get("/login").status_code == 400
    response = client.get("/login", base_url="https://bridge.example")
    assert response.status_code == 200
    cookie = response.headers.get("Set-Cookie")
    assert "Secure" in cookie and "HttpOnly" in cookie and "SameSite=Lax" in cookie
    assert response.headers["Content-Security-Policy"]
    assert client.get("/login", headers={"X-Forwarded-Proto": "https"}).status_code == 400
    secure.config["ALLOW_HTTP"] = True
    assert client.get("/login", environ_overrides={"REMOTE_ADDR": "203.0.113.1"}).status_code == 400


def test_explicit_proxy_mode_accepts_the_deployment_tls_header(tmp_path):
    app = create_app({
        "TESTING": True, "SECRET_KEY": "another-long-test-secret-more-than-thirty-two",
        "DATABASE": str(tmp_path / "proxy.sqlite3"), "TRUST_PROXY": True,
    })
    response = app.test_client().get("/login", headers={
        "X-Forwarded-Proto": "https", "X-Forwarded-Host": "bridge.example",
    })
    assert response.status_code == 200
    assert "Secure" in response.headers["Set-Cookie"]
