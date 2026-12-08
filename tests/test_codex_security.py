"""A second local service must retain device ownership and original identity."""

import json
import sqlite3
from decimal import Decimal

import pytest

from minicodebridge import create_app, db
from minicodebridge.bridge import AgentConnection, BridgeError
from minicodebridge.codex import validate_codex_request, validate_services
from minicodebridge.statistics import _observations
from test_server import FakeSocket, agent_hello, app, pair, sign_in


THREAD = "019afb26-9d0b-7cca-a837-4b89c3e2670c"
TURN = "019afb26-ad01-7c88-8056-33ecbb7759dd"


def codex_attach(app, device_id, services=("opencode", "codex")):
    socket = FakeSocket()
    connection = AgentConnection(device_id, socket, services=services)
    with app.app_context():
        app.extensions["bridge"].attach(connection, lambda: db.device_authorized(device_id))
    return connection, socket


@pytest.mark.parametrize("method,params", [
    ("bridge/status", {}),
    ("project/list", {"limit": 100, "sortKey": "recencyAt", "sortDirection": "desc"}),
    ("project/read", {"projectId": "project_original"}),
    ("thread/list", {"projectId": None, "modelProviders": [], "sourceKinds": ["cli", "vscode", "appServer", "exec", "unknown"], "currentAccountOnly": True}),
    ("thread/list", {"archived": True, "cursor": "opaque = cursor+/", "cwd": ["C:\\Work Files", "/home/user/Remote project"]}),
    ("thread/list", {"ancestorThreadId": THREAD, "sourceKinds": ["subAgentThreadSpawn"]}),
    ("thread/read", {"threadId": THREAD, "includeTurns": False}),
    ("thread/resume", {"threadId": THREAD, "excludeTurns": True}),
    ("thread/start", {"cwd": "C:\\Users\\Nils\\Work", "projectId": "project_original"}),
    ("thread/start", {"cwd": "/home/user/Local project"}),
    ("thread/turns/list", {"threadId": THREAD, "itemsView": "full", "limit": 100}),
    ("thread/items/list", {"threadId": THREAD, "turnId": TURN, "sortDirection": "asc", "cursor": None}),
    ("thread/items/read", {"threadId": THREAD, "turnId": TURN, "itemIds": ["call_original"]}),
    ("thread/loaded/list", {"limit": 500}),
    ("thread/unsubscribe", {"threadId": THREAD}),
    ("thread/name/set", {"threadId": THREAD, "name": "Original title – ändern"}),
    ("thread/delete", {"threadId": THREAD}),
    ("turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "Original text\nsecond line\t✓", "text_elements": []}], "effort": "xhigh"}),
    ("turn/steer", {"threadId": THREAD, "expectedTurnId": TURN, "input": [{"type": "text", "text": "Keep the original remote environment"}]}),
    ("turn/interrupt", {"threadId": THREAD, "turnId": TURN}),
    ("model/list", {"modelProvider": "configured-provider", "includeHidden": False}),
    ("environment/status", {"environmentId": "ssh_existing"}),
    ("environment/info", {"environmentId": "ssh_existing"}),
    ("bridge/requests/list", {"threadId": THREAD}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "generation_opaque", "response": {"answers": {"original question id": {"answers": ["Original option", "custom\nanswer"]}}}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "generation_opaque", "response": {"decision": "accept"}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "generation_opaque", "response": {"permissions": {}, "scope": "turn"}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "generation_opaque", "response": {"action": "accept", "content": {"number": Decimal("0.125"), "toggle": False, "selected": ["original-value"]}}}),
])
def test_codex_contract_preserves_explicit_ids_and_opaque_values(method, params):
    wire = validate_codex_request({"method": method, "params": params})
    assert wire["type"] == "codex" and wire["method"] == method
    assert json.loads(wire["params"], parse_float=Decimal) == params


@pytest.mark.parametrize("method", [
    "account/read", "account/login/start", "config/read", "config/value/write",
    "modelProvider/capabilities/read", "command/exec", "process/spawn",
    "thread/shellCommand", "fs/readFile", "thread/fork", "project/create",
    "initialize", "initialized", "shutdown", "mcpServer/elicitation/request",
    "item/tool/requestUserInput", "../turn/start", "https://elsewhere/turn/start",
])
def test_codex_is_not_an_arbitrary_rpc_or_credential_tunnel(method):
    with pytest.raises(ValueError):
        validate_codex_request({"method": method, "params": {}})


@pytest.mark.parametrize("method,params", [
    ("thread/resume", {"threadId": THREAD, "cwd": "/different"}),
    ("thread/resume", {"threadId": THREAD, "environments": []}),
    ("thread/resume", {"threadId": THREAD, "modelProvider": "other"}),
    ("thread/read", {"threadId": "../other"}),
    ("thread/start", {}),
    ("thread/start", {"projectId": "remote_project"}),
    ("thread/start", {"cwd": "relative/project"}),
    ("thread/start", {"cwd": "ssh://host/project"}),
    ("thread/start", {"cwd": "\\\\server\\share"}),
    ("thread/start", {"cwd": "/project", "environments": [{"environmentId": "other"}]}),
    ("thread/start", {"cwd": "/project", "approvalPolicy": "never"}),
    ("thread/start", {"cwd": "/project", "sandbox": "danger-full-access"}),
    ("thread/start", {"cwd": "/project", "config": {"model": "changed"}}),
    ("thread/list", {"limit": True}),
    ("thread/list", {"limit": 501}),
    ("thread/list", {"cursor": "x" * 4097}),
    ("thread/list", {"sourceKinds": ["unknown", "unknown"]}),
    ("thread/list", {"parentThreadId": THREAD, "ancestorThreadId": THREAD}),
    ("project/list", {"sortDirection": "desc"}),
    ("project/read", {"projectId": None}),
    ("thread/items/read", {"threadId": THREAD, "turnId": TURN, "itemIds": []}),
    ("turn/start", {"threadId": THREAD, "input": [{"type": "localImage", "path": "/private/file"}]}),
    ("turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "x", "text_elements": [{"secret": "override"}]}]}),
    ("turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "x"}], "cwd": "/local"}),
    ("turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "x"}], "permissions": "full"}),
    ("turn/steer", {"threadId": THREAD, "input": [{"type": "text", "text": "x"}]}),
    ("turn/interrupt", {"threadId": THREAD}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"decision": "acceptForSession"}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"decision": {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": ["sh"]}}}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"permissions": {"network": {"enabled": True}}}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"permissions": {}, "scope": "session"}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"answers": {"question": ["answer"]}}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"action": "decline", "content": {"answer": "must not send"}}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"action": "accept", "content": {"answer": {"nested": "no"}}}}),
    ("bridge/requests/respond", {"threadId": THREAD, "requestId": "opaque", "response": {"action": "accept", "content": {"answer": Decimal("9007199254740991.1")}}}),
])
def test_codex_cannot_retarget_existing_work_or_expand_permissions(method, params):
    with pytest.raises(ValueError):
        validate_codex_request({"method": method, "params": params})


@pytest.mark.parametrize("services", [[], ["codex", "codex"], ["codex", "shell"], "codex", [None], ["opencode", "codex", "other"]])
def test_only_authenticated_finite_service_capabilities_are_accepted(services):
    with pytest.raises(ValueError):
        validate_services(services)


def test_codex_body_limits_are_utf8_and_replies_cannot_carry_extra_envelopes():
    request = {"method": "turn/start", "params": {"threadId": THREAD, "input": [{"type": "text", "text": "é" * 524288}]}}
    with pytest.raises(ValueError):
        validate_codex_request(request)
    with pytest.raises(ValueError):
        validate_codex_request({"method": "thread/read", "params": {"threadId": THREAD}, "socket": "/another.sock"})
    with pytest.raises(ValueError):
        validate_codex_request({"method": "thread/read", "params": {"threadId": THREAD}, "type": "request"})


def test_one_computer_routes_each_service_without_cross_service_fallback(app):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = codex_attach(app, device_id)
    socket.on_send = lambda message: connection.resolve({"id": message["id"], "status": 200, "body": '{"data":[]}'})
    for suffix, payload, expected_type in [
        ("request", {"method": "GET", "path": "/api/project", "body": None}, "request"),
        ("codex", {"method": "project/list", "params": {}}, "codex"),
    ]:
        result = owner.post(f"/api/devices/{device_id}/{suffix}", headers=headers, json=payload)
        assert result.status_code == 200 and result.json["status"] == 200
        assert socket.sent.get_nowait()["type"] == expected_type
    connection.services = frozenset({"opencode"})
    result = owner.post(f"/api/devices/{device_id}/codex", headers=headers, json={"method": "project/list", "params": {}})
    assert result.status_code == 409 and socket.sent.empty()
    connection.services = frozenset({"codex"})
    result = owner.post(f"/api/devices/{device_id}/request", headers=headers, json={"method": "GET", "path": "/api/project", "body": None})
    assert result.status_code == 409 and socket.sent.empty()


def test_codex_owner_csrf_audit_and_remote_thread_identity_are_preserved(app):
    owner, headers, user = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    other, other_headers, _ = sign_in(app, "bob")
    connection, socket = codex_attach(app, device_id)
    url = f"/api/devices/{device_id}/codex"
    params = {"threadId": THREAD, "input": [{"type": "text", "text": "private remote project instruction"}]}
    payload = {"method": "turn/start", "params": params}
    assert app.test_client().post(url, json=payload).status_code == 401
    assert other.post(url, headers=other_headers, json=payload).status_code == 404
    assert owner.post(url, json=payload).status_code == 403
    assert socket.sent.empty()

    def reply(message):
        assert message["type"] == "codex" and message["method"] == "turn/start"
        assert json.loads(message["params"]) == params
        assert "cwd" not in message["params"] and "environments" not in message["params"]
        connection.resolve({"id": message["id"], "status": 200, "body": '{"turn":{"id":"original_turn"}}'})

    socket.on_send = reply
    result = owner.post(url, headers=headers, json=payload)
    assert result.status_code == 200 and result.json["status"] == 200
    assert socket.sent.qsize() == 1
    with app.app_context():
        row = dict(db.get_db().execute("SELECT * FROM relay_audit").fetchone())
    assert row["actor_id"] == user["id"] and row["device_id"] == device_id
    assert row["session_id"] == THREAD and row["operation"] == "codex_prompt"
    assert row["outcome"] == "accepted" and "private remote project instruction" not in str(row)


def test_codex_dropped_ack_is_recorded_unknown_and_never_resent(app):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    _, socket = codex_attach(app, device_id)
    result = owner.post(f"/api/devices/{device_id}/codex", headers=headers, json={
        "method": "bridge/requests/respond", "params": {"threadId": THREAD, "requestId": "opaque", "response": {"decision": "accept"}},
    })
    assert result.status_code == 504 and socket.sent.qsize() == 1
    with app.app_context():
        row = dict(db.get_db().execute("SELECT * FROM relay_audit").fetchone())
    assert row["operation"] == "codex_request_reply" and row["outcome"] == "unknown"
    assert "opaque" not in str(row) and "decision" not in str(row)


def test_codex_read_does_not_audit_and_invalid_duplicate_json_never_dispatches(app):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = codex_attach(app, device_id)
    socket.on_send = lambda message: connection.resolve({"id": message["id"], "status": 200, "body": '{"data":[]}'})
    url = f"/api/devices/{device_id}/codex"
    result = owner.post(url, headers=headers, json={"method": "thread/list", "params": {"currentAccountOnly": True}})
    assert result.status_code == 200
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM relay_audit").fetchone()[0] == 0
    for payload in [
        '{"method":"thread/read","params":{"threadId":"a","threadId":"b"}}',
        '{"method":"thread/read","method":"turn/start","params":{}}',
        '{"method":"bridge/requests/respond","params":{"threadId":"x","requestId":"y","response":{"action":"accept","content":{"n":9007199254740991.1}}}}',
    ]:
        assert owner.post(url, headers=headers, data=payload, content_type="application/json").status_code == 400
    assert socket.sent.qsize() == 1


def test_codex_decimal_callback_keeps_exact_value_and_opaque_keys(app):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = codex_attach(app, device_id)
    def reply(message):
        params = json.loads(message["params"], parse_float=Decimal)
        assert params["response"]["content"]["field with spaces"] == Decimal("0.123456789012345678901")
        connection.resolve({"id": message["id"], "status": 200, "body": '{"resolved":true}'})
    socket.on_send = reply
    body = '{"method":"bridge/requests/respond","params":{"threadId":"original","requestId":"opaque","response":{"action":"accept","content":{"field with spaces":0.123456789012345678901}}}}'
    result = owner.post(f"/api/devices/{device_id}/codex", headers=headers, data=body, content_type="application/json")
    assert result.status_code == 200 and result.json["status"] == 200


def test_codex_revocation_during_dispatch_does_not_leak_response(app):
    owner, headers, _ = sign_in(app)
    paired = pair(app, owner, headers)
    device_id = paired["device_id"]
    connection, socket = codex_attach(app, device_id)
    def reply(message):
        db.get_db().execute("UPDATE devices SET revoked_at=? WHERE id=?", (db.now(), device_id))
        connection.resolve({"id": message["id"], "status": 200, "body": '{"secret":"original private history"}'})
    socket.on_send = reply
    result = owner.post(f"/api/devices/{device_id}/codex", headers=headers, json={"method": "thread/read", "params": {"threadId": THREAD}})
    assert result.status_code == 403 and "original private history" not in result.text
    assert owner.post(f"/api/devices/{device_id}/codex", headers=headers, json={"method": "thread/read", "params": {"threadId": THREAD}}).status_code == 410
    assert socket.sent.qsize() == 1


def test_authenticated_hello_persists_services_and_old_hello_resets_to_opencode(app):
    owner, headers, _ = sign_in(app)
    paired = pair(app, owner, headers)
    base = {"type": "hello", "protocol": 1, "version": "0.1.7", "platform": "windows-x64"}
    agent_hello(app, paired["device_token"], {**base, "services": ["opencode", "codex"]})
    row = owner.get("/api/devices").json["devices"][0]
    assert row["id"] == paired["device_id"] and row["services"] == ["opencode", "codex"]
    assert not row["online"]  # capabilities survive disconnection, not an online claim
    agent_hello(app, paired["device_token"], {**base, "services": ["codex", "shell"]})
    assert owner.get("/api/devices").json["devices"][0]["services"] == ["opencode", "codex"]
    agent_hello(app, paired["device_token"], base)
    assert owner.get("/api/devices").json["devices"][0]["services"] == ["opencode"]


def test_existing_device_schema_gets_additive_services_without_losing_pairing(tmp_path):
    path = tmp_path / "old.sqlite3"
    connection = sqlite3.connect(path)
    connection.execute("CREATE TABLE devices(id TEXT PRIMARY KEY,user_id TEXT,name TEXT,platform TEXT,version TEXT,token_hash TEXT UNIQUE,created_at INTEGER,last_seen INTEGER,revoked_at INTEGER)")
    connection.execute("INSERT INTO devices VALUES('original','owner','Existing PC','windows','0.1.6','original-digest',1,NULL,NULL)")
    connection.commit()
    connection.close()
    application = create_app({"TESTING": True, "SECRET_KEY": "test-secret-with-more-than-thirty-two-characters", "DATABASE": str(path), "ALLOW_HTTP": True})
    with application.app_context():
        row = db.get_db().execute("SELECT * FROM devices WHERE id='original'").fetchone()
        assert row["token_hash"] == "original-digest" and json.loads(row["services"]) == ["opencode"]
        db.initialize()
        assert db.get_db().execute("SELECT COUNT(*) FROM devices").fetchone()[0] == 1


def test_same_original_id_from_two_services_is_counted_separately():
    upstream = {"body": '{"data":[{"id":"original"}]}'}
    open_sessions, _ = _observations("device", {"method": "GET", "path": "/api/session", "body": None}, upstream)
    codex_sessions, _ = _observations("device", {"type": "codex", "method": "thread/list", "params": "{}"}, upstream)
    assert len(open_sessions) == len(codex_sessions) == 1 and not (set(open_sessions) & set(codex_sessions))
    items = {"body": '{"data":[{"turnId":"original-turn","item":{"id":"message","type":"userMessage","content":[{"text":"private"}]}}]}'}
    _, messages = _observations("device", {"type": "codex", "method": "thread/items/list", "params": '{"threadId":"original"}'}, items)
    messages = list(messages)
    assert len(messages) == 1 and messages[0][1] == "user" and "private" not in str(messages)
