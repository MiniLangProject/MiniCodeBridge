"""Questions and forms retain the independent, bounded relay boundary."""

import json

import pytest

from minicodebridge import db
from minicodebridge.bridge import validate_request
from test_server import app, attach, pair, sign_in


SESSION = "ses_original"
FORM = f"/api/session/{SESSION}/form/frm_original"
QUESTION = "/question/que_original"


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


MUTATIONS = [
    ("POST", QUESTION + "/reply?directory=C%3A%5CPrivate%20Project",
     encoded({"answers": [["Original option (Recommended)"], ["private answer\nsecond line"]]}),
     "question_reply", None, 200, "true"),
    ("POST", QUESTION + "/reject?directory=%2Fprivate-project", None,
     "question_reject", None, 200, "true"),
    ("POST", FORM + "/reply",
     encoded({"answer": {"original-key": "private answer", "enabled": False, "amount": 0.125,
                          "choices": ["original-value"]}}),
     "form_reply", SESSION, 204, None),
    ("DELETE", FORM, None, "form_cancel", SESSION, 204, None),
]


@pytest.mark.parametrize("method,path,body", [
    ("GET", "/question", None),
    ("GET", "/question?directory=C%3A%5CWork%20Files", None),
    ("GET", "/api/form", None),
    ("GET", "/api/form?location%5Bdirectory%5D=C%3A%5CWork%20Files", None),
    ("GET", f"/api/session/{SESSION}/form", None),
    ("GET", FORM, None),
    ("POST", "/question/queNonUnderscored/reply", encoded({"answers": []})),
    ("POST", QUESTION + "/reply", encoded({"answers": [[], ["", "line one\nline two\t✓"]]})),
    ("POST", FORM + "/reply", encoded({"answer": {}})),
    ("POST", FORM + "/reply", '{"answer":{"tiny":1e-9999,"fraction":1.25e-2}}'),
    ("POST", FORM + "/reply", '{"answer":{"boundary":900719925474099100e-2}}'),
    ("POST", FORM + "/reply", encoded({"answer": {
        "literal-key": "", "count": 9007199254740991, "negative": -9007199254740991,
        "fraction": -1.25, "ack": True, "choices": [], "__proto__": "literal text", " ": "opaque key",
    }})),
    ("GET", "/api/session/ses_" + "s" * 124 + "/form/frm_" + "f" * 124, None),
    ("POST", "/question/que" + "q" * 125 + "/reply", encoded({"answers": []})),
    *[(method, path, body) for method, path, body, *_ in MUTATIONS],
])
def test_question_allowlist_keeps_original_ids_paths_and_answer_bytes(method, path, body):
    request = {"method": method, "path": path, "body": body}
    assert validate_request(request) == request


@pytest.mark.parametrize("body,path", [
    (encoded({"answers": [[] for _ in range(64)]}), QUESTION + "/reply"),
    (encoded({"answers": [["selection"] * 128]}), QUESTION + "/reply"),
    (encoded({"answers": [["é" * 32768]]}), QUESTION + "/reply"),
    (encoded({"answer": {"key" + str(i): "" for i in range(64)}}), FORM + "/reply"),
    (encoded({"answer": {"é" * 64: "value"}}), FORM + "/reply"),
    (encoded({"answer": {"text": "é" * 32768}}), FORM + "/reply"),
    (encoded({"answer": {"choices": ["selection"] * 128}}), FORM + "/reply"),
])
def test_question_replies_accept_bounded_real_answer_payloads(body, path):
    assert validate_request({"method": "POST", "path": path, "body": body})["body"] == body


@pytest.mark.parametrize("method,path", [
    ("POST", "/question"),
    ("DELETE", QUESTION),
    ("GET", QUESTION),
    ("GET", QUESTION + "/reply"),
    ("POST", "/question/ses_other/reply"),
    ("POST", "/question/que" + "q" * 126 + "/reply"),
    ("POST", "/api/form"),
    ("DELETE", "/api/form/frm_original"),
    ("POST", f"/api/session/{SESSION}/form"),
    ("POST", FORM),
    ("PATCH", FORM),
    ("POST", FORM + "/cancel"),
    ("POST", FORM + "/reject"),
    ("GET", FORM + "/reply"),
    ("GET", f"/api/session/{SESSION}/form/frm_"),
    ("GET", f"/api/session/{SESSION}/form/que_original"),
    ("GET", "/api/session/global/form"),
    ("GET", "/api/session/global/form/frm_original"),
    ("POST", "/api/session/global/form/frm_original/reply"),
    ("GET", "/api/session/not-a-session/form"),
    ("GET", "/api/session/ses_" + "s" * 125 + "/form"),
    ("GET", f"/api/session/{SESSION}/form/frm_" + "f" * 125),
    ("GET", f"/api/session/{SESSION}/form/frm_%61"),
    ("GET", f"/api/session/{SESSION}/form/frm_ä"),
    ("POST", "/question/que_x%2Fother/reply"),
    ("POST", "/question/que_original//reply"),
    ("POST", QUESTION + "/reply/"),
    ("GET", FORM + "/../frm_other"),
    ("GET", "/api/form?directory=%2Fwrong-scope"),
    ("GET", "/api/form?sessionID=ses_other"),
    ("GET", "/api/form?location%5Bworkspace%5D=ws_other"),
    ("GET", "/question?location%5Bdirectory%5D=%2Fwrong-scope"),
    ("GET", "/question?workspace=ws_remote"),
    ("GET", "/question?sessionID=ses_other"),
    ("GET", "/question?directory=%2Fone&%64irectory=%2Ftwo"),
    ("GET", "/api/form?location%5Bdirectory%5D=%2Fone&location[directory]=%2Ftwo"),
    ("GET", "/question?directory=%0A"),
    ("GET", "/api/form?location%5Bdirectory%5D=%FF"),
    ("GET", f"/api/session/{SESSION}/form?directory=%2Fother"),
    ("GET", FORM + "?location%5Bdirectory%5D=%2Fother"),
    ("POST", FORM + "/reply?directory=%2Fother"),
    ("DELETE", FORM + "?message=not-exposed"),
])
def test_question_routes_cannot_switch_scope_or_expand_capabilities(method, path):
    with pytest.raises(ValueError):
        validate_request({"method": method, "path": path, "body": None})


@pytest.mark.parametrize("body", [
    None, "{}", '{"answers":null}', '{"answers":{}}', '{"answers":["text"]}',
    '{"answers":[[null]]}', '{"answers":[[true]]}', '{"answers":[[1]]}',
    '{"answers":[[[]]]}', '{"answers":[[{}]]}',
    '{"answers":[],"sessionID":"ses_other"}',
    '{"answers":[],"requestID":"que_other"}',
    '{"answers":[],"text":"ordinary prompt"}',
    '{"answers":[],"\\u0061nswers":[["changed"]]}',
    '{"answers":[]} trailing',
    encoded({"answers": [[] for _ in range(65)]}),
    encoded({"answers": [["choice"] * 129]}),
    encoded({"answers": [["é" * 32769]]}),
    encoded({"answers": [["x" * 65536] for _ in range(16)]}),
])
def test_legacy_question_reply_rejects_non_answers_and_unbounded_content(body):
    with pytest.raises(ValueError):
        validate_request({"method": "POST", "path": QUESTION + "/reply", "body": body})


@pytest.mark.parametrize("body", [
    None, "{}", '{"answer":null}', '{"answer":[]}',
    '{"answer":{"field":null}}', '{"answer":{"field":{}}}',
    '{"answer":{"field":[null]}}', '{"answer":{"field":[false]}}',
    '{"answer":{"field":[1]}}', '{"answer":{"field":[[]]}}',
    '{"answer":{"field":NaN}}', '{"answer":{"field":Infinity}}',
    '{"answer":{"field":-Infinity}}', '{"answer":{"field":1e309}}',
    '{"answer":{"field":9007199254740992}}', '{"answer":{"field":-9007199254740992}}',
    '{"answer":{"field":9007199254740991.1}}', '{"answer":{"field":-9007199254740991.1}}',
    '{"answer":{},"sessionID":"ses_other"}', '{"answer":{},"formID":"frm_other"}',
    '{"answer":{},"answers":[]}',
    '{"answer":{"field":"first","\\u0066ield":"second"}}',
    '{"answer":{},"\\u0061nswer":{"different":"value"}}',
    '{"answer":{"":"value"}}', '{"answer":{"line\\nkey":"value"}}',
    '{"answer":{"control\\u007f":"value"}}', '{"answer":{"field":"\\ud800"}}',
    encoded({"answer": {"key" + str(i): "" for i in range(65)}}),
    encoded({"answer": {"é" * 65: "value"}}),
    encoded({"answer": {"text": "é" * 32769}}),
    encoded({"answer": {"choices": ["choice"] * 129}}),
    encoded({"answer": {"field" + str(i): "x" * 65536 for i in range(16)}}),
])
def test_form_reply_rejects_untyped_values_ambiguous_keys_and_limits(body):
    with pytest.raises(ValueError):
        validate_request({"method": "POST", "path": FORM + "/reply", "body": body})


@pytest.mark.parametrize("method,path,body", [
    ("GET", "/question", "{}"),
    ("GET", "/api/form", "{}"),
    ("GET", FORM, "{}"),
    ("DELETE", FORM, "{}"),
    ("DELETE", FORM, '{"answer":{"choice":"yes"}}'),
    ("POST", QUESTION + "/reject", '{}'),
    ("POST", QUESTION + "/reject", '{"answers":[]}'),
    ("POST", QUESTION + "/reject", '{"reason":"not exposed"}'),
    ("POST", QUESTION + "/reject", "null"),
])
def test_question_reads_and_cancellation_have_no_hidden_payload(method, path, body):
    with pytest.raises(ValueError):
        validate_request({"method": method, "path": path, "body": body})


@pytest.mark.parametrize("method,path,body,operation,session_id,status,upstream_body", MUTATIONS)
def test_question_relay_requires_owner_csrf_and_keeps_audit_content_free(
    app, method, path, body, operation, session_id, status, upstream_body,
):
    owner, headers, user = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    url = f"/api/devices/{device_id}/request"
    request = {"method": method, "path": path, "body": body}
    other, other_headers, _ = sign_in(app, "bob")
    assert app.test_client().post(url, json=request).status_code == 401
    assert other.post(url, headers=other_headers, json=request).status_code == 404
    assert owner.post(url, json=request).status_code == 403
    assert owner.post(url, headers={"X-CSRF-Token": "wrong"}, json=request).status_code == 403
    assert socket.sent.empty()

    def reply(message):
        assert {key: message[key] for key in request} == request
        connection.resolve({"id": message["id"], "status": status, "body": upstream_body})

    socket.on_send = reply
    response = owner.post(url, headers=headers, json=request)
    assert response.status_code == 200
    assert response.json == {"status": status, "body": upstream_body}
    assert socket.sent.qsize() == 1
    with app.app_context():
        records = [dict(row) for row in db.get_db().execute("SELECT * FROM relay_audit")]
    assert len(records) == 1
    row = records[0]
    assert row["actor_id"] == user["id"] and row["device_id"] == device_id
    assert row["session_id"] == session_id and row["operation"] == operation
    assert row["outcome"] == "accepted" and row["upstream_status"] == status
    assert all(value not in str(row) for value in (
        "private answer", "Private Project", "private-project", "Original option", "original-key", "que_original",
    ))


@pytest.mark.parametrize("path,upstream", [
    ("/question?directory=%2Fprivate-project", [{
        "id": "que_original", "sessionID": SESSION, "questions": [{
            "question": "private question", "header": "Choice", "options": [], "custom": True,
        }],
    }]),
    (f"/api/session/{SESSION}/form", {"data": [{
        "id": "frm_original", "sessionID": SESSION, "title": "private question",
        "fields": [{"key": "answer", "type": "string", "required": True}],
    }]}),
])
def test_pending_question_read_is_private_and_creates_no_mutation_audit(app, path, upstream):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    body = encoded(upstream)
    socket.on_send = lambda message: connection.resolve({"id": message["id"], "status": 200, "body": body})
    response = owner.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": "GET", "path": path, "body": None,
    })
    assert response.status_code == 200 and response.json["body"] == body
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM relay_audit").fetchone()[0] == 0


@pytest.mark.parametrize("method,path,body,operation,session_id,status,upstream_body", MUTATIONS)
def test_revoked_device_cannot_answer_or_cancel_a_question(
    app, method, path, body, operation, session_id, status, upstream_body,
):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    assert owner.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 200
    assert connection.closed and socket.closed
    response = owner.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": method, "path": path, "body": body,
    })
    assert response.status_code == 410 and socket.sent.empty()
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM relay_audit").fetchone()[0] == 0


@pytest.mark.parametrize("method,path,body,operation,session_id,status,upstream_body", MUTATIONS)
def test_uncertain_question_mutation_is_never_replayed(
    app, method, path, body, operation, session_id, status, upstream_body,
):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    response = owner.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": method, "path": path, "body": body,
    })
    assert response.status_code == 504 and "unknown" in response.json["error"]
    assert socket.sent.qsize() == 1
    sent = socket.sent.get()
    connection.resolve({"id": sent["id"], "status": status, "body": upstream_body})
    assert not connection.pending and socket.sent.empty()
    with app.app_context():
        row = dict(db.get_db().execute("SELECT * FROM relay_audit").fetchone())
    assert row["operation"] == operation and row["session_id"] == session_id
    assert row["outcome"] == "unknown" and row["upstream_status"] is None


@pytest.mark.parametrize("path,upstream_status", [
    (QUESTION + "/reply", 404), (FORM + "/reply", 409), (FORM + "/reply", 400),
])
def test_answered_or_invalid_questions_preserve_upstream_rejection(app, path, upstream_status):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]
    connection, socket = attach(app, device_id)
    upstream = encoded({"error": "already resolved or invalid"})
    socket.on_send = lambda message: connection.resolve({
        "id": message["id"], "status": upstream_status, "body": upstream,
    })
    payload = {"answers": [["yes"]]} if path.startswith("/question/") else {"answer": {"choice": "yes"}}
    response = owner.post(f"/api/devices/{device_id}/request", headers=headers, json={
        "method": "POST", "path": path, "body": encoded(payload),
    })
    assert response.status_code == 200 and response.json == {"status": upstream_status, "body": upstream}
    assert socket.sent.qsize() == 1
    with app.app_context():
        row = dict(db.get_db().execute("SELECT * FROM relay_audit").fetchone())
    assert row["outcome"] == "upstream_error" and row["upstream_status"] == upstream_status
