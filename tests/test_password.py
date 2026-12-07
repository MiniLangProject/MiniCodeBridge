"""Self-service password rotation, isolation and concurrent credential issuance."""

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from flask import request
from werkzeug.security import check_password_hash

import minicodebridge
from minicodebridge import db
from test_server import PASSWORD, app, attach, pair, sign_in


NEW_PASSWORD = "  Grüße-new-password-🌍  "
PASSWORD_CHOICES = [
    pytest.param("x", id="one-character"),
    pytest.param(" ", id="one-space"),
    pytest.param("🌍", id="one-unicode-character"),
    pytest.param("🌍" * 2048, id="long-unicode"),
    pytest.param(PASSWORD, id="existing-password"),
]


def password_body(**changes):
    value = {
        "current_password": PASSWORD,
        "new_password": NEW_PASSWORD,
        "confirm_password": NEW_PASSWORD,
    }
    value.update(changes)
    return value


def password_login(app, username, password):
    client = app.test_client()
    client.get("/login")
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    response = client.post("/login", data={
        "username": username, "password": password, "csrf_token": csrf,
    })
    return client, response


@pytest.mark.parametrize("username", ["alice", "admin"])
def test_password_change_revokes_sessions_and_codes_but_keeps_devices(app, username):
    owner, headers, me = sign_in(app, username)
    another_session, _, _ = sign_in(app, username)
    copied_cookie = owner.get_cookie("mcb_session").value
    other_user, other_headers, _ = sign_in(app, "bob")
    paired = pair(app, owner, headers)
    connection, socket = attach(app, paired["device_id"])
    pending = owner.post("/api/pairing-codes", headers=headers, json={}).json["code"]
    other_code = other_user.post("/api/pairing-codes", headers=other_headers, json={}).json["code"]

    response = owner.post("/api/me/password", headers=headers, json=password_body())
    assert response.status_code == 200
    assert response.json == {"changed": True, "reauthenticate": True}
    with owner.session_transaction() as state:
        assert "sid" not in state
    assert owner.get("/api/me").status_code == 401
    assert another_session.get("/api/me").status_code == 401
    replay = app.test_client()
    replay.set_cookie("mcb_session", copied_cookie)
    assert replay.get("/api/me").status_code == 401
    assert other_user.get("/api/me").status_code == 200
    assert not connection.closed and not socket.closed
    assert app.extensions["bridge"].online(paired["device_id"])

    with app.app_context():
        user = db.get_db().execute("SELECT * FROM users WHERE id=?", (me["id"],)).fetchone()
        assert check_password_hash(user["password_hash"], NEW_PASSWORD)
        assert not check_password_hash(user["password_hash"], PASSWORD)
        assert db.agent_device(paired["device_token"])["id"] == paired["device_id"]
        codes = {row[0] for row in db.get_db().execute("SELECT code_hash FROM pairing_codes")}
        assert db.token_hash(pending) not in codes
        assert db.token_hash(other_code) in codes
        audit = db.get_db().execute(
            "SELECT * FROM audit_events WHERE action='user.password_changed'"
        ).fetchall()
        assert len(audit) == 1 and audit[0]["actor_id"] == me["id"]
    _, old_login = password_login(app, username, PASSWORD)
    assert old_login.status_code == 401
    fresh, new_login = password_login(app, username, NEW_PASSWORD)
    assert new_login.status_code == 302 and fresh.get("/api/me").status_code == 200
    _, trimmed_login = password_login(app, username, NEW_PASSWORD.strip())
    assert trimmed_login.status_code == 401


def test_password_change_requires_login_and_matching_csrf(app):
    assert app.test_client().post("/api/me/password", json=password_body()).status_code == 401
    client, headers, _ = sign_in(app)
    for csrf_headers in ({}, {"X-CSRF-Token": "wrong"}):
        assert client.post("/api/me/password", headers=csrf_headers, json=password_body()).status_code == 403
    assert client.get("/api/me").status_code == 200
    assert client.post("/api/me/password", headers=headers, json=password_body()).status_code == 200


@pytest.mark.parametrize("changes", [
    {"current_password": "incorrect-password"},
    {"current_password": ""},
    {"current_password": None},
    {"current_password": "invalid-unicode-\ud800"},
    {"new_password": "", "confirm_password": ""},
    {"new_password": 123456789012},
    {"new_password": None},
    {"confirm_password": ""},
    {"confirm_password": "different-confirmation"},
    {"confirm_password": [NEW_PASSWORD]},
    {"confirm_password": "invalid-unicode-\ud800"},
    {"new_password": "invalid-unicode-\ud800", "confirm_password": "invalid-unicode-\ud800"},
    {"user_id": "bob"},
])
def test_password_change_rejects_bad_input_without_revoking_access(app, changes):
    client, headers, me = sign_in(app)
    with app.app_context():
        before = db.get_db().execute("SELECT password_hash FROM users WHERE id=?", (me["id"],)).fetchone()[0]
    response = client.post("/api/me/password", headers=headers, json=password_body(**changes))
    assert response.status_code == 400
    assert client.get("/api/me").status_code == 200
    with app.app_context():
        assert db.get_db().execute("SELECT password_hash FROM users WHERE id=?", (me["id"],)).fetchone()[0] == before
        assert db.get_db().execute("SELECT COUNT(*) FROM audit_events WHERE action='user.password_changed'").fetchone()[0] == 0


@pytest.mark.parametrize("body", [[], {}, {"current_password": PASSWORD, "new_password": NEW_PASSWORD}])
def test_password_change_requires_all_three_named_fields(app, body):
    client, headers, _ = sign_in(app)
    assert client.post("/api/me/password", headers=headers, json=body).status_code == 400
    assert client.get("/api/me").status_code == 200


@pytest.mark.parametrize("new_password", PASSWORD_CHOICES)
def test_password_change_accepts_unrestricted_choices_and_reuse(app, new_password):
    client, headers, _ = sign_in(app)
    response = client.post("/api/me/password", headers=headers, json=password_body(
        new_password=new_password, confirm_password=new_password,
    ))
    assert response.status_code == 200
    fresh, response = password_login(app, "alice", new_password)
    assert response.status_code == 302 and fresh.get("/api/me").status_code == 200
    fresh_headers = {"X-CSRF-Token": fresh.get("/api/me").json["csrf_token"]}
    response = fresh.post("/api/me/password", headers=fresh_headers, json=password_body(
        current_password=new_password, new_password=new_password, confirm_password=new_password,
    ))
    assert response.status_code == 200
    assert fresh.get("/api/me").status_code == 401
    assert password_login(app, "alice", new_password)[1].status_code == 302
    if len(new_password) > 1024:
        assert password_login(app, "alice", new_password[:1024])[1].status_code == 401


@pytest.mark.parametrize("password", PASSWORD_CHOICES)
def test_created_password_can_log_in_and_be_changed_without_truncation(app, password):
    admin, admin_headers, _ = sign_in(app, "admin")
    response = admin.post("/api/admin/users", headers=admin_headers, json={
        "username": "chosen-password", "password": password,
    })
    assert response.status_code == 201
    client, response = password_login(app, "chosen-password", password)
    assert response.status_code == 302
    me = client.get("/api/me").json
    response = client.post("/api/me/password", headers={"X-CSRF-Token": me["csrf_token"]}, json=password_body(
        current_password=password,
    ))
    assert response.status_code == 200
    assert password_login(app, "chosen-password", NEW_PASSWORD)[1].status_code == 302
    assert password_login(app, "chosen-password", password)[1].status_code == 401


@pytest.mark.parametrize("password_fields", [
    {}, {"password": ""}, {"password": None}, {"password": 123},
    {"password": []}, {"password": "invalid-unicode-\ud800"},
])
def test_user_creation_requires_a_nonempty_valid_string(app, password_fields):
    admin, headers, _ = sign_in(app, "admin")
    response = admin.post("/api/admin/users", headers=headers, json={
        "username": "invalid-password", **password_fields,
    })
    assert response.status_code == 400
    with app.app_context():
        assert db.get_db().execute("SELECT 1 FROM users WHERE username='invalid-password'").fetchone() is None


@pytest.mark.parametrize("password_fields", [{}, {"password": ""}])
def test_login_requires_an_entered_password(app, password_fields):
    client = app.test_client()
    client.get("/login")
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    response = client.post("/login", data={"username": "alice", "csrf_token": csrf, **password_fields})
    assert response.status_code == 401
    assert client.get("/api/me").status_code == 401


@pytest.mark.parametrize("password", [pytest.param("x", id="one-character"), pytest.param("🌍" * 2048, id="long-unicode")])
def test_create_admin_accepts_free_password_choice(app, monkeypatch, password):
    prompts = []

    def answer_password(prompt):
        prompts.append(prompt)
        return password

    monkeypatch.setattr(minicodebridge.getpass, "getpass", answer_password)
    result = app.test_cli_runner().invoke(args=["create-admin", "--username", "chosen-admin"])
    assert result.exit_code == 0, result.output
    assert prompts == ["Password: ", "Repeat password: "]
    client, response = password_login(app, "chosen-admin", password)
    assert response.status_code == 302 and client.get("/api/me").json["is_admin"] is True


def test_password_attempt_limit_is_shared_across_user_sessions(app):
    first, headers, _ = sign_in(app)
    second, second_headers, _ = sign_in(app)
    for _ in range(5):
        assert first.post("/api/me/password", headers=headers, json=password_body(current_password="wrong")).status_code == 400
    assert second.post("/api/me/password", headers=second_headers, json=password_body()).status_code == 429
    assert first.get("/api/me").status_code == 200
    bob, bob_headers, _ = sign_in(app, "bob")
    assert bob.post("/api/me/password", headers=bob_headers, json=password_body()).status_code == 200


def test_stale_password_login_cannot_create_a_session_after_rotation(app, monkeypatch):
    owner, headers, _ = sign_in(app)
    checked, resume = threading.Event(), threading.Event()
    original = minicodebridge.check_password_hash

    def pause_checked_login(password_hash, password):
        matched = original(password_hash, password)
        if request.path == "/login" and request.form.get("username") == "alice":
            checked.set()
            assert resume.wait(5)
        return matched

    monkeypatch.setattr(minicodebridge, "check_password_hash", pause_checked_login)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(password_login, app, "alice", PASSWORD)
        try:
            assert checked.wait(5)
            assert owner.post("/api/me/password", headers=headers, json=password_body()).status_code == 200
        finally:
            resume.set()
        stale, response = future.result(timeout=5)
    assert response.status_code == 401
    assert stale.get("/api/me").status_code == 401
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0] == 0


def test_competing_password_changes_do_not_overwrite_the_winner(app, monkeypatch):
    first, first_headers, _ = sign_in(app)
    second, second_headers, _ = sign_in(app)
    first_password, winner = "first-new-password", "winning-new-password"
    hashed, resume = threading.Event(), threading.Event()
    original = minicodebridge.generate_password_hash

    def pause_first_hash(password, *args, **kwargs):
        result = original(password, *args, **kwargs)
        if password == first_password:
            hashed.set()
            assert resume.wait(5)
        return result

    monkeypatch.setattr(minicodebridge, "generate_password_hash", pause_first_hash)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(first.post, "/api/me/password", headers=first_headers,
                             json=password_body(new_password=first_password, confirm_password=first_password))
        try:
            assert hashed.wait(5)
            assert second.post("/api/me/password", headers=second_headers,
                               json=password_body(new_password=winner, confirm_password=winner)).status_code == 200
        finally:
            resume.set()
        assert future.result(timeout=5).status_code == 401
    fresh, response = password_login(app, "alice", winner)
    assert response.status_code == 302 and fresh.get("/api/me").status_code == 200
    assert password_login(app, "alice", first_password)[1].status_code == 401


def test_logout_during_password_hashing_prevents_the_change(app, monkeypatch):
    client, headers, me = sign_in(app)
    same_session = app.test_client()
    same_session.set_cookie("mcb_session", client.get_cookie("mcb_session").value)
    hashed, resume = threading.Event(), threading.Event()
    original = minicodebridge.generate_password_hash

    def pause_new_hash(password, *args, **kwargs):
        result = original(password, *args, **kwargs)
        if password == NEW_PASSWORD:
            hashed.set()
            assert resume.wait(5)
        return result

    monkeypatch.setattr(minicodebridge, "generate_password_hash", pause_new_hash)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(client.post, "/api/me/password", headers=headers, json=password_body())
        try:
            assert hashed.wait(5)
            assert same_session.post("/logout", headers=headers).status_code == 302
        finally:
            resume.set()
        assert future.result(timeout=5).status_code == 401
    with app.app_context():
        password_hash = db.get_db().execute("SELECT password_hash FROM users WHERE id=?", (me["id"],)).fetchone()[0]
        assert check_password_hash(password_hash, PASSWORD)


def test_stale_pairing_request_cannot_issue_code_after_password_change(app, monkeypatch):
    first, first_headers, _ = sign_in(app)
    changer, change_headers, _ = sign_in(app)
    generated, resume = threading.Event(), threading.Event()
    original = minicodebridge.secrets.token_urlsafe

    def pause_code_generation(*args, **kwargs):
        value = original(*args, **kwargs)
        if request.path == "/api/pairing-codes":
            generated.set()
            assert resume.wait(5)
        return value

    monkeypatch.setattr(minicodebridge.secrets, "token_urlsafe", pause_code_generation)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(first.post, "/api/pairing-codes", headers=first_headers, json={})
        try:
            assert generated.wait(5)
            assert changer.post("/api/me/password", headers=change_headers, json=password_body()).status_code == 200
        finally:
            resume.set()
        assert future.result(timeout=5).status_code == 401
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM pairing_codes").fetchone()[0] == 0


def test_failed_password_transaction_preserves_password_sessions_and_codes(app, monkeypatch):
    client, headers, me = sign_in(app)
    code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
    original = db.audit

    def fail_password_audit(action, *args, **kwargs):
        if action == "user.password_changed":
            raise RuntimeError("Injected database write failure")
        return original(action, *args, **kwargs)

    monkeypatch.setattr(db, "audit", fail_password_audit)
    with pytest.raises(RuntimeError, match="Injected database write failure"):
        client.post("/api/me/password", headers=headers, json=password_body())
    assert client.get("/api/me").status_code == 200
    with app.app_context():
        password_hash = db.get_db().execute("SELECT password_hash FROM users WHERE id=?", (me["id"],)).fetchone()[0]
        assert check_password_hash(password_hash, PASSWORD)
        assert db.get_db().execute("SELECT 1 FROM pairing_codes WHERE code_hash=?", (db.token_hash(code),)).fetchone()
