"""Recently visited conversations are account preferences, not chat storage."""

import pytest

from minicodebridge import create_app, db


PASSWORD = "a-long-test-password-2026"


@pytest.fixture
def app(tmp_path):
    application = create_app({
        "TESTING": True,
        "SECRET_KEY": "test-secret-with-more-than-thirty-two-characters",
        "DATABASE": str(tmp_path / "bridge.sqlite3"),
        "ALLOW_HTTP": True,
    })
    with application.app_context():
        db.create_user("admin", PASSWORD, True)
        db.create_user("alice", PASSWORD)
        db.create_user("bob", PASSWORD)
        connection = db.get_db()
        with connection:
            connection.execute("UPDATE users SET mfa_enrolled_at=?", (db.now(),))
    return application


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
    return client, {"X-CSRF-Token": current["csrf_token"]}


def pair(app, client, headers, name="Workstation"):
    code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
    response = app.test_client().post("/api/agent/register", json={
        "code": code, "name": name, "platform": "linux", "version": "0.1.0",
    })
    assert response.status_code == 201
    return response.json


def visit(client, headers, device_id, session_id="ses_primary", title="A conversation",
          project_id="project-demo", service="opencode"):
    return client.post("/api/me/recent", headers=headers, json={
        "device_id": device_id, "service": service, "project_id": project_id,
        "session_id": session_id, "title": title,
    })


def test_recent_list_defaults_to_five_and_is_newest_first(app):
    client, headers = sign_in(app)
    device = pair(app, client, headers)
    with app.app_context():
        db.set_recent_limit(db.get_db().execute(
            "SELECT id FROM users WHERE username='alice'").fetchone()["id"], 20)
    for index in range(7):
        assert visit(client, headers, device["device_id"], f"ses_{index}", f"Conversation {index}").status_code == 200
    payload = client.get("/api/me/recent").json
    assert payload["limit"] == 20
    assert [item["session_id"] for item in payload["items"]] == [f"ses_{index}" for index in range(6, -1, -1)]
    assert payload["items"][0]["title"] == "Conversation 6"


def test_recent_limit_is_per_account_and_bounded(app):
    client, headers = sign_in(app)
    assert client.get("/api/me/recent").json == {"limit": 5, "items": []}
    assert client.post("/api/me/preferences", headers=headers, json={"recent_limit": 10}).json == {"recent_limit": 10}
    assert client.get("/api/me/recent").json["limit"] == 10
    for invalid in (0, 21, True, "5", 5.0, None):
        assert client.post("/api/me/preferences", headers=headers, json={"recent_limit": invalid}).status_code == 400
    assert client.get("/api/me/recent").json["limit"] == 10
    other, _ = sign_in(app, "bob")
    assert other.get("/api/me/recent").json["limit"] == 5


def test_recent_list_never_exposes_another_accounts_conversations(app):
    client, headers = sign_in(app)
    device = pair(app, client, headers)
    assert visit(client, headers, device["device_id"]).status_code == 200
    other, other_headers = sign_in(app, "bob")
    assert other.get("/api/me/recent").json == {"limit": 5, "items": []}
    assert visit(other, other_headers, device["device_id"]).status_code == 404
    admin, admin_headers = sign_in(app, "admin")
    assert admin.get("/api/me/recent").json == {"limit": 5, "items": []}
    assert visit(admin, admin_headers, device["device_id"]).status_code == 404


def test_recent_rejects_foreign_identifiers_and_unknown_services(app):
    client, headers = sign_in(app)
    device = pair(app, client, headers)
    for body in (
        {"device_id": device["device_id"], "service": "other", "project_id": "p", "session_id": "s", "title": "t"},
        {"device_id": device["device_id"], "service": "opencode", "project_id": "a/../b", "session_id": "s", "title": "t"},
        {"device_id": device["device_id"], "service": "opencode", "project_id": "p", "session_id": "s", "title": ""},
        {"device_id": device["device_id"], "service": "opencode", "project_id": "p", "session_id": "s", "title": "x" * 301},
        {"device_id": device["device_id"], "service": "opencode", "project_id": "p", "session_id": "s", "title": "line\nbreak"},
        {"device_id": device["device_id"], "service": "opencode", "project_id": "p", "session_id": "s"},
    ):
        assert client.post("/api/me/recent", headers=headers, json=body).status_code == 400
    assert client.get("/api/me/recent").json["items"] == []


def test_recent_requires_the_session_and_csrf(app):
    client, headers = sign_in(app)
    device = pair(app, client, headers)
    anonymous = app.test_client()
    assert anonymous.get("/api/me/recent").status_code == 401
    assert anonymous.post("/api/me/recent", json={
        "device_id": device["device_id"], "service": "opencode",
        "project_id": "p", "session_id": "s", "title": "t",
    }).status_code == 401
    assert client.post("/api/me/recent", json={
        "device_id": device["device_id"], "service": "opencode",
        "project_id": "p", "session_id": "s", "title": "t",
    }).status_code == 403
    assert client.post("/api/me/preferences", json={"recent_limit": 10}).status_code == 403


def test_revoking_a_computer_forgets_its_recent_entries_only(app):
    client, headers = sign_in(app)
    device = pair(app, client, headers, name="First")
    second = pair(app, client, headers, name="Second")
    assert visit(client, headers, device["device_id"], "ses_a", "First chat").status_code == 200
    assert visit(client, headers, second["device_id"], "ses_b", "Second chat").status_code == 200
    assert client.post(f"/api/devices/{device['device_id']}/revoke", headers=headers).status_code == 200
    items = client.get("/api/me/recent").json["items"]
    assert [item["session_id"] for item in items] == ["ses_b"]
    with app.app_context():
        assert db.get_db().execute(
            "SELECT COUNT(*) AS count FROM recent_conversations WHERE device_id=?",
            (device["device_id"],),
        ).fetchone()["count"] == 0


def test_recent_reuses_one_row_per_conversation_and_bounds_retention(app):
    client, headers = sign_in(app)
    device = pair(app, client, headers)
    assert visit(client, headers, device["device_id"], "ses_a", "First title").status_code == 200
    assert visit(client, headers, device["device_id"], "ses_a", "Renamed title").status_code == 200
    items = client.get("/api/me/recent").json["items"]
    assert len(items) == 1 and items[0]["title"] == "Renamed title"
    with app.app_context():
        for index in range(db.RECENT_RETENTION + 5):
            db.record_recent(
                db.get_db().execute("SELECT id FROM users WHERE username='alice'").fetchone()["id"],
                device_id=device["device_id"], service="opencode",
                project_id="project-demo", session_id=f"ses_{index}", title=f"Chat {index}",
            )
        assert db.get_db().execute(
            "SELECT COUNT(*) AS count FROM recent_conversations",
        ).fetchone()["count"] == db.RECENT_RETENTION
