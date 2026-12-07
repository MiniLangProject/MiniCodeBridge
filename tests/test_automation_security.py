"""Independent relay boundary for the limited OpenCode 2 automation controls."""

import json

import pytest

from minicodebridge import db
from minicodebridge.bridge import validate_request
from test_server import app, attach, pair, sign_in


BASE = "/api/experimental/automation"


@pytest.mark.parametrize("method,path,body", [
    ("GET", BASE, None),
    ("GET", BASE + "?directory=C%3A%5CWork%20Files&sessionID=ses_original", None),
    ("GET", BASE + "?directory=" + "d" * 4096, None),
    ("GET", BASE + "?sessionID=ses_" + "x" * 124, None),
    ("GET", BASE + "/aut_original", None),
    ("GET", BASE + "/aut_" + "x" * 124, None),
    ("POST", BASE + "/aut_original/pause", None),
    ("POST", BASE + "/aut_original/resume", "{}"),
])
def test_automation_allowlist_preserves_canonical_original_requests(method, path, body):
    value = {"method": method, "path": path, "body": body}
    assert validate_request(value) == value


@pytest.mark.parametrize("method,path", [
    ("GET", "/automation"),
    ("GET", "/api/automation"),
    ("GET", "/experimental/automation/aut_original"),
    ("POST", BASE),
    ("POST", BASE + "/aut_original"),
    ("POST", BASE + "/aut_original/run"),
    ("PATCH", BASE + "/aut_original"),
    ("DELETE", BASE + "/aut_original"),
    ("GET", BASE + "/aut_original/pause"),
    ("GET", BASE + "/aut_original/history"),
    ("GET", BASE + "/aut_"),
    ("GET", BASE + "/ses_original"),
    ("GET", BASE + "/aut_" + "x" * 125),
    ("GET", BASE + "/aut_%61"),
    ("POST", BASE + "/aut_x%2Fother/pause"),
    ("POST", BASE + "/../pause"),
    ("POST", BASE + "/aut_original//pause"),
    ("POST", BASE + "/aut_original/pause/"),
    ("GET", BASE + "?project=prj_other"),
    ("GET", BASE + "?limit=50"),
    ("GET", BASE + "?cursor=next"),
    ("GET", BASE + "?archived=true"),
    ("GET", BASE + "?location%5Bdirectory%5D=%2Fwork"),
    ("GET", BASE + "?directory="),
    ("GET", BASE + "?directory=%20%20"),
    ("GET", BASE + "?directory=" + "d" * 4097),
    ("GET", BASE + "?directory=" + "é" * 2049),
    ("GET", BASE + "?directory=%0A"),
    ("GET", BASE + "?directory=%FF"),
    ("GET", BASE + "?sessionID="),
    ("GET", BASE + "?sessionID=aut_other"),
    ("GET", BASE + "?sessionID=ses_" + "x" * 125),
    ("GET", BASE + "?sessionID=ses_%2Fother"),
    ("GET", BASE + "?sessionID=ses_one&%73essionID=ses_two"),
    ("GET", BASE + "?directory=%2Fone&directory=%2Ftwo"),
    ("GET", BASE + "/aut_original?directory=%2Fwork"),
    ("POST", BASE + "/aut_original/pause?directory=%2Fwork"),
    ("POST", BASE + "/aut_original/resume?resume=true"),
    ("GET", "/api/session?sessionID=ses_original"),
    ("GET", "/api/project?sessionID=ses_original"),
])
def test_automation_routes_do_not_expand_other_capabilities(method, path):
    with pytest.raises(ValueError):
        validate_request({"method": method, "path": path, "body": None})


@pytest.mark.parametrize("action", ["pause", "resume"])
@pytest.mark.parametrize("body", [
    '{"prompt":"replace"}', '{"schedule":{"every":1}}', '{"sessionID":"ses_other"}',
    '{"status":"active"}', '{"resume":true}', '{"x":0,"\\u0078":1}',
    '[]', 'null', 'true', '""', '{} trailing', {"not": "a JSON string"},
])
def test_automation_control_body_accepts_no_options(action, body):
    with pytest.raises(ValueError):
        validate_request({"method": "POST", "path": BASE + "/aut_original/" + action, "body": body})


@pytest.mark.parametrize("path", [BASE, BASE + "/aut_original"])
def test_automation_reads_have_no_body(path):
    with pytest.raises(ValueError):
        validate_request({"method": "GET", "path": path, "body": "{}"})


@pytest.mark.parametrize("method,suffix", [
    ("GET", "?directory=%2Fprivate-project"),
    ("GET", "/aut_original"),
    ("POST", "/aut_original/pause"),
    ("POST", "/aut_original/resume"),
])
def test_automation_relay_requires_owner_and_csrf_and_audits_only_control_kind(app, method, suffix):
    owner, headers, user = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    url = f"/api/devices/{device_id}/request"
    value = {"method": method, "path": BASE + suffix, "body": None}
    other, other_headers, _ = sign_in(app, "bob")
    assert other.post(url, headers=other_headers, json=value).status_code == 404
    assert owner.post(url, json=value).status_code == 403
    assert socket.sent.empty()
    upstream = json.dumps({"data": {"id": "aut_original", "action": {"prompt": "private automation definition"}}})

    def reply(message):
        assert {key: message[key] for key in value} == value
        connection.resolve({"id": message["id"], "status": 200, "body": upstream})

    socket.on_send = reply
    response = owner.post(url, headers=headers, json=value)
    assert response.status_code == 200 and response.json == {"status": 200, "body": upstream}
    assert socket.sent.qsize() == 1
    with app.app_context():
        records = [dict(row) for row in db.get_db().execute("SELECT * FROM relay_audit")]
    if method == "GET":
        assert records == []
    else:
        assert len(records) == 1
        row = records[0]
        assert row["actor_id"] == user["id"] and row["device_id"] == device_id
        assert row["session_id"] is None
        assert row["operation"] == "automation_" + suffix.rsplit("/", 1)[1]
        assert row["outcome"] == "accepted" and row["upstream_status"] == 200
        assert "private automation definition" not in str(row)


@pytest.mark.parametrize("action", ["pause", "resume"])
def test_unconfirmed_automation_control_is_sent_once_and_remains_unknown(app, action):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    response = owner.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": "POST", "path": BASE + "/aut_original/" + action, "body": None,
    })
    assert response.status_code == 504 and "unknown" in response.json["error"]
    assert socket.sent.qsize() == 1
    sent = socket.sent.get()
    connection.resolve({"id": sent["id"], "status": 200, "body": "{}"})
    assert not connection.pending and socket.sent.empty()
    with app.app_context():
        row = db.get_db().execute("SELECT operation,outcome FROM relay_audit").fetchone()
    assert row["operation"] == "automation_" + action and row["outcome"] == "unknown"
