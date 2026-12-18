"""Real loopback HTTP requests through Flask with the MySQL 8.4 backend.

These tests run a threaded Werkzeug HTTP listener and use real HTTPX clients.
Only the health-failure case injects a database connection failure; normal
authentication, authorization, persistence and transactions use actual MySQL.
"""

import re
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from types import SimpleNamespace

import httpx
import pymysql
import pytest
from flask import has_request_context, request
from werkzeug.security import generate_password_hash
from werkzeug.serving import make_server

from minicodebridge import __version__, create_app, db
from test_mysql_storage import mysql_target
from test_server import PASSWORD, enroll


@pytest.fixture
def mysql_http(mysql_target, tmp_path):
    application = create_app({
        "TESTING": True, "SECRET_KEY": "mysql-http-fixture-secret-more-than-thirty-two-characters",
        "ALLOW_HTTP": True, "TRUST_PROXY": False, "TRUSTED_HOSTS": ["127.0.0.1"],
        "DATABASE_BACKEND": "mysql", "DATABASE": str(tmp_path / "absent-legacy.sqlite3"),
        "MYSQL_HOST": mysql_target.host, "MYSQL_PORT": mysql_target.port,
        "MYSQL_DATABASE": mysql_target.database, "MYSQL_USER": mysql_target.user,
        "MYSQL_PASSWORD": mysql_target.password,
    })
    with application.app_context():
        db.get_db().execute("UPDATE users SET password_hash=? WHERE username='Alice'",
                            (generate_password_hash(PASSWORD),))
        db.create_user("admin", PASSWORD, True)
        db.create_user("bob", PASSWORD)

    enroll(application, "Alice", "admin", "bob")

    server = make_server("127.0.0.1", 0, application, threaded=True)
    # Join request threads at teardown so their final statistics writes finish
    # before the MySQL fixture removes its isolated schema.
    server.daemon_threads = False
    server.block_on_close = True
    listener = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.05), daemon=True)
    listener.start()
    endpoint = SimpleNamespace(app=application, base_url=f"http://127.0.0.1:{server.server_port}")
    try:
        with ExitStack() as clients:
            endpoint.client = lambda: clients.enter_context(httpx.Client(
                base_url=endpoint.base_url, timeout=10, follow_redirects=False, trust_env=False,
            ))
            yield endpoint
    finally:
        server.shutdown()
        server.server_close()
        listener.join(timeout=5)
        assert not listener.is_alive()


def login(endpoint, username="alice"):
    client = endpoint.client()
    page = client.get("/login")
    assert page.status_code == 200
    token = re.search(r'name="csrf_token" value="([^"]+)"', page.text)
    assert token is not None
    response = client.post("/login", data={
        "username": username, "password": PASSWORD, "csrf_token": token.group(1),
    })
    return client, response


def signed_in(endpoint, username="alice"):
    client, response = login(endpoint, username)
    assert response.status_code == 302
    response = client.get("/api/me")
    assert response.status_code == 200
    current = response.json()
    return client, {"X-CSRF-Token": current["csrf_token"]}, current


def paired(endpoint, owner, headers):
    response = owner.post("/api/pairing-codes", headers=headers, json={})
    assert response.status_code == 201
    registrar = endpoint.client()
    response = registrar.post("/api/agent/register", json={
        "code": response.json()["code"], "name": "Original workstation 💻",
        "platform": "linux", "version": "0.1.8",
    })
    assert response.status_code == 201
    return response.json()


def test_mysql_http_login_matches_ascii_case_without_whitespace_or_unicode_aliases(mysql_http):
    identities = []
    for spelling in ("alice", "ALICE", "AlIcE"):
        client, response = login(mysql_http, spelling)
        assert response.status_code == 302
        current = client.get("/api/me").json()
        assert current["username"] == "Alice"
        identities.append(current["id"])
    assert len(set(identities)) == 1
    # Stay below the ten-attempt source-address throttle while checking that
    # MySQL's account-name collation never broadens the public login grammar.
    for spelling in ("Alice ", " Alice", "Alice\u00a0", "álïce", "Aliceß", "😀"):
        client, response = login(mysql_http, spelling)
        assert response.status_code == 401, spelling
        assert client.get("/api/me").status_code == 401


def test_mysql_http_logout_rejects_a_copied_pre_logout_cookie(mysql_http):
    anonymous = mysql_http.client()
    assert anonymous.get("/api/me").status_code == 401
    assert anonymous.post("/api/pairing-codes", json={}).status_code == 401
    owner, headers, _ = signed_in(mysql_http, "ALICE")
    copied_cookie = owner.cookies.get("mcb_session")
    assert copied_cookie
    assert owner.post("/logout", headers={"X-CSRF-Token": "wrong"}).status_code == 403
    assert owner.get("/api/me").status_code == 200
    assert owner.post("/logout", headers=headers).status_code == 302
    assert owner.get("/api/me").status_code == 401
    replay = mysql_http.client()
    replay.cookies.set("mcb_session", copied_cookie, domain="127.0.0.1", path="/")
    assert replay.get("/api/me").status_code == 401
    assert replay.post("/api/pairing-codes", headers=headers, json={}).status_code == 401


def test_mysql_http_pairing_code_has_one_winner_under_concurrent_redemption(mysql_http):
    owner, headers, _ = signed_in(mysql_http)
    response = owner.post("/api/pairing-codes", headers=headers, json={})
    assert response.status_code == 201
    code = response.json()["code"]
    barrier = threading.Barrier(2)

    def redeem(_index):
        with httpx.Client(base_url=mysql_http.base_url, timeout=10, trust_env=False) as registrar:
            barrier.wait(timeout=5)
            return registrar.post("/api/agent/register", json={
                "code": code, "name": "Same one-time code", "platform": "linux", "version": "0.1.8",
            }).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = sorted(pool.map(redeem, range(2)))
    assert results == [201, 401]
    assert len(owner.get("/api/devices").json()["devices"]) == 1
    with mysql_http.app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM pairing_codes").fetchone()[0] == 0
        assert db.get_db().execute("SELECT COUNT(*) FROM audit_events WHERE action='device.paired'").fetchone()[0] == 1


def test_mysql_http_pairing_owner_boundary_and_idempotent_revocation(mysql_http):
    owner, headers, me = signed_in(mysql_http)
    device = paired(mysql_http, owner, headers)
    device_id = device["device_id"]
    directory = owner.get("/api/devices").json()["devices"]
    assert [row["id"] for row in directory] == [device_id]
    assert directory[0]["name"] == "Original workstation 💻"
    for username in ("bob", "admin"):
        other, other_headers, _ = signed_in(mysql_http, username)
        assert other.get("/api/devices").json()["devices"] == []
        assert other.get(f"/api/devices/{device_id}/events").status_code == 404
        assert other.post(f"/api/devices/{device_id}/revoke", headers=other_headers).status_code == 404
        assert other.post(f"/api/devices/{device_id}/request", headers=other_headers, json={
            "method": "GET", "path": "/api/project", "body": None,
        }).status_code == 404
    with mysql_http.app.app_context():
        row = db.get_db().execute("SELECT user_id,token_hash FROM devices WHERE id=?", (device_id,)).fetchone()
        assert row["user_id"] == me["id"]
        assert row["token_hash"] == db.token_hash(device["device_token"])

    assert owner.post(f"/api/devices/{device_id}/revoke", headers={"X-CSRF-Token": "wrong"}).status_code == 403
    assert owner.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 200
    assert owner.post(f"/api/devices/{device_id}/revoke", headers=headers).status_code == 200
    assert owner.get("/api/devices").json()["devices"] == []
    assert owner.get(f"/api/devices/{device_id}/events").status_code == 410
    assert mysql_http.client().get("/api/agent/connect", headers={
        "Authorization": "Bearer " + device["device_token"],
    }).status_code == 401
    with mysql_http.app.app_context():
        assert db.agent_device(device["device_token"]) is None
        assert db.get_db().execute(
            "SELECT COUNT(*) FROM audit_events WHERE action='device.revoked' AND subject_id=?", (device_id,),
        ).fetchone()[0] == 1


def test_mysql_http_admin_self_deactivation_cannot_use_an_id_space_alias(mysql_http):
    admin, headers, me = signed_in(mysql_http, "admin")
    assert admin.patch(f"/api/admin/users/{me['id']}", headers=headers, json={"active": False}).status_code == 409
    response = admin.patch(f"/api/admin/users/{me['id']}%20", headers=headers, json={"active": False})
    assert response.status_code == 404
    assert admin.get("/api/me").status_code == 200
    with mysql_http.app.app_context():
        assert db.get_db().execute("SELECT active FROM users WHERE id=?", (me["id"],)).fetchone()[0] == 1
        assert db.get_db().execute("SELECT COUNT(*) FROM audit_events WHERE action='user.deactivated'").fetchone()[0] == 0


def test_mysql_http_admin_deactivation_invalidates_the_target_session_and_device(mysql_http):
    owner, owner_headers, user = signed_in(mysql_http)
    device = paired(mysql_http, owner, owner_headers)
    copied_cookie = owner.cookies.get("mcb_session")
    admin, headers, _ = signed_in(mysql_http, "admin")
    assert admin.patch(f"/api/admin/users/{user['id']}", headers=headers, json={"active": False}).status_code == 200
    assert owner.get("/api/me").status_code == 401
    replay = mysql_http.client()
    replay.cookies.set("mcb_session", copied_cookie, domain="127.0.0.1", path="/")
    assert replay.get("/api/me").status_code == 401
    assert mysql_http.client().get("/api/agent/connect", headers={
        "Authorization": "Bearer " + device["device_token"],
    }).status_code == 401
    assert admin.get("/api/me").status_code == 200


def test_mysql_http_health_reports_database_outage_without_leaking_details(mysql_http, monkeypatch, caplog):
    probe = mysql_http.client()
    assert probe.get("/healthz").json() == {"status": "ok", "version": __version__}
    original = db.connect
    failed = []

    def unavailable_health_connection(target, **options):
        if has_request_context() and request.path == "/healthz" and options.get("timeout") == 10:
            failed.append(True)
            raise pymysql.OperationalError(2003, "Private database host and credential details")
        return original(target, **options)

    with monkeypatch.context() as patch:
        patch.setattr(db, "connect", unavailable_health_connection)
        response = probe.get("/healthz")
        assert response.status_code == 503
        assert response.json() == {"status": "unavailable", "version": __version__}
        assert "Private database" not in response.text
        assert failed == [True]
    assert "Private database" not in caplog.text
    restored = probe.get("/healthz")
    assert restored.status_code == 200
    assert restored.json()["status"] == "ok"
