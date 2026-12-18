"""Authorization at write admission and durable authentication throttling."""

import os
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from flask import Flask, request

import minicodebridge
from minicodebridge import db
from test_server import PASSWORD, agent_hello, app, enroll, pair, sign_in


def assert_all_password_slots_available(app):
    slots = app.extensions["password_capacity"]
    acquired = 0
    try:
        for _ in range(app.config["HASH_CONCURRENCY"]):
            assert slots.acquire(blocking=False)
            acquired += 1
        assert not slots.acquire(blocking=False)
    finally:
        for _ in range(acquired):
            slots.release()


@pytest.mark.parametrize("revocation, expected", [
    ("logout", 401), ("deactivate", 401), ("demote", 403),
])
def test_admin_creation_rechecks_actor_after_hashing(app, monkeypatch, revocation, expected):
    admin, headers, actor = sign_in(app, "admin")
    hashed, resume = threading.Event(), threading.Event()
    original = db.generate_password_hash

    def paused_hash(password, *args, **kwargs):
        value = original(password, *args, **kwargs)
        hashed.set()
        assert resume.wait(5)
        return value

    monkeypatch.setattr(db, "generate_password_hash", paused_hash)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(admin.post, "/api/admin/users", headers=headers, json={
            "username": "post-revocation-admin", "password": PASSWORD, "is_admin": True,
        })
        try:
            assert hashed.wait(5)
            with app.app_context():
                connection = db.get_db()
                if revocation == "logout":
                    connection.execute("DELETE FROM auth_sessions WHERE user_id=?", (actor["id"],))
                elif revocation == "deactivate":
                    connection.execute("UPDATE users SET active=0 WHERE id=?", (actor["id"],))
                else:
                    connection.execute("UPDATE users SET is_admin=0 WHERE id=?", (actor["id"],))
        finally:
            resume.set()
        response = pending.result(timeout=5)
    assert response.status_code == expected
    with app.app_context():
        assert db.get_db().execute("SELECT id FROM users WHERE username='post-revocation-admin'").fetchone() is None
        assert db.get_db().execute("SELECT id FROM audit_events WHERE action='user.created'").fetchone() is None


def test_user_creation_rolls_back_if_its_audit_fails(app, monkeypatch):
    admin, headers, _ = sign_in(app, "admin")
    original = db.audit

    def failed_audit(action, *args, **kwargs):
        if action == "user.created":
            raise RuntimeError("Injected audit write failure")
        return original(action, *args, **kwargs)

    monkeypatch.setattr(db, "audit", failed_audit)
    with pytest.raises(RuntimeError, match="Injected audit write failure"):
        admin.post("/api/admin/users", headers=headers, json={
            "username": "unaudited-admin", "password": PASSWORD, "is_admin": True,
        })
    with app.app_context():
        assert db.get_db().execute("SELECT id FROM users WHERE username='unaudited-admin'").fetchone() is None


def test_two_administrators_cannot_deactivate_each_other_from_stale_requests(app):
    checked, resume = threading.Event(), threading.Event()

    @app.before_request
    def pause_after_authentication():
        if request.headers.get("X-Test-Pause-After-Auth") == "1":
            checked.set()
            assert resume.wait(5)

    with app.app_context():
        db.create_user("second-admin", PASSWORD, True)
    enroll(app, "second-admin")
    first, first_headers, first_user = sign_in(app, "admin")
    second, second_headers, second_user = sign_in(app, "second-admin")
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(second.patch, f"/api/admin/users/{first_user['id']}",
                              headers={**second_headers, "X-Test-Pause-After-Auth": "1"},
                              json={"active": False})
        try:
            assert checked.wait(5)
            response = first.patch(f"/api/admin/users/{second_user['id']}",
                                   headers=first_headers, json={"active": False})
            assert response.status_code == 200
        finally:
            resume.set()
        assert pending.result(timeout=5).status_code == 401
    assert first.get("/api/me").status_code == 200
    assert second.get("/api/me").status_code == 401
    with app.app_context():
        assert db.get_db().execute("SELECT COUNT(*) FROM users WHERE active=1 AND is_admin=1").fetchone()[0] == 1


def test_login_account_window_is_shared_across_case_and_source_addresses(app, monkeypatch):
    monkeypatch.setattr(minicodebridge, "check_password_hash", lambda *_: False)
    client = app.test_client()
    client.get("/login", base_url="https://localhost")
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    for index in range(db.LOGIN_ACCOUNT_LIMIT):
        response = client.post("/login", base_url="https://localhost", data={
            "username": "Alice" if index % 2 else "ALICE",
            "password": "incorrect", "csrf_token": csrf,
        }, environ_overrides={"REMOTE_ADDR": f"198.51.100.{index + 1}"})
        assert response.status_code == 401
    response = client.post("/login", base_url="https://localhost", data={
        "username": "alice", "password": PASSWORD, "csrf_token": csrf,
    }, environ_overrides={"REMOTE_ADDR": "203.0.113.1"})
    assert response.status_code == 429


def test_login_ip_window_survives_a_new_application_instance(app, monkeypatch):
    monkeypatch.setattr(minicodebridge, "check_password_hash", lambda *_: False)
    client = app.test_client()
    client.get("/login")
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    for index in range(db.LOGIN_IP_LIMIT):
        assert client.post("/login", data={
            "username": f"unknown-{index}", "password": "incorrect", "csrf_token": csrf,
        }).status_code == 401
    restarted = minicodebridge.create_app({
        "TESTING": True, "SECRET_KEY": app.config["SECRET_KEY"],
        "DATABASE": app.config["DATABASE"], "ALLOW_HTTP": True,
    })
    fresh = restarted.test_client()
    fresh.get("/login")
    with fresh.session_transaction() as state:
        csrf = state["login_csrf"]
    assert fresh.post("/login", data={
        "username": "alice", "password": PASSWORD, "csrf_token": csrf,
    }).status_code == 429


def test_rejected_logins_do_not_extend_the_account_window(app, monkeypatch):
    timestamp = [1000]
    monkeypatch.setattr(db, "now", lambda: timestamp[0])
    with app.app_context():
        for index in range(db.LOGIN_ACCOUNT_LIMIT):
            assert db.allow_login_attempt("Alice", f"198.51.100.{index + 1}")
        timestamp[0] += db.LOGIN_PERIOD - 1
        assert not db.allow_login_attempt("ALICE", "203.0.113.1")
        timestamp[0] += 1
        assert db.allow_login_attempt("alice", "203.0.113.1")
        rows = db.get_db().execute("SELECT * FROM login_attempts").fetchall()
        assert len(rows) == 2
        assert all(row["attempted_at"] == timestamp[0] for row in rows)
        assert all(len(row["bucket_hash"]) == 64 for row in rows)


def test_login_attempt_admission_is_atomic_between_request_threads(app):
    def attempt(index):
        with app.app_context():
            return db.allow_login_attempt("alice", f"198.51.100.{index + 1}")

    with ThreadPoolExecutor(max_workers=8) as pool:
        admitted = list(pool.map(attempt, range(32)))
    assert sum(admitted) == db.LOGIN_ACCOUNT_LIMIT


def test_login_storage_budget_does_not_evict_active_limits(app, monkeypatch):
    monkeypatch.setattr(db, "LOGIN_MAX_ENTRIES", 4)
    timestamp = [1000]
    monkeypatch.setattr(db, "now", lambda: timestamp[0])
    with app.app_context():
        assert db.allow_login_attempt("alice", "198.51.100.1")
        assert db.allow_login_attempt("bob", "198.51.100.2")
        before = list(db.get_db().execute("SELECT * FROM login_attempts"))
        assert not db.allow_login_attempt("carol", "198.51.100.3")
        assert list(db.get_db().execute("SELECT * FROM login_attempts")) == before
        timestamp[0] += db.LOGIN_PERIOD
        assert db.allow_login_attempt("carol", "198.51.100.3")
        assert db.get_db().execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0] == 2


def test_only_valid_bounded_usernames_create_account_rate_buckets(app):
    with app.app_context():
        for index, name in enumerate(("", "a" * 65, "alice\u00df", "invalid\ud800")):
            assert db.allow_login_attempt(name, f"198.51.100.{index}")
        assert db.get_db().execute("SELECT COUNT(*) FROM login_attempts").fetchone()[0] == 4


@pytest.mark.skipif(os.name != "posix", reason="POSIX filesystem permission regression")
def test_database_and_live_journals_start_private_with_permissive_umask(tmp_path):
    application = Flask(__name__)
    application.config["DATABASE"] = str(tmp_path / "state.sqlite3")
    previous = os.umask(0o022)
    try:
        with application.app_context():
            try:
                db.initialize()
                paths = [tmp_path / ("state.sqlite3" + suffix) for suffix in ("", "-wal", "-shm")]
                assert all(path.exists() for path in paths)
                assert all(path.stat().st_mode & 0o777 == 0o600 for path in paths)
            finally:
                db.close_db()
    finally:
        os.umask(previous)


@pytest.mark.skipif(os.name != "posix", reason="POSIX filesystem permission regression")
def test_existing_database_and_live_journals_are_made_private(app):
    with app.app_context():
        db.get_db().execute("INSERT INTO audit_events(action,created_at) VALUES('fixture',0)")
        path = Path(app.config["DATABASE"])
        paths = [Path(str(path) + suffix) for suffix in ("", "-wal", "-shm")]
        for candidate in paths:
            candidate.chmod(0o644)
        db.initialize()
        assert all(candidate.stat().st_mode & 0o777 == 0o600 for candidate in paths)


@pytest.mark.skipif(os.name != "posix", reason="POSIX no-follow permission regression")
def test_initialization_does_not_follow_a_sqlite_journal_symlink(tmp_path):
    application = Flask(__name__)
    application.config["DATABASE"] = str(tmp_path / "state.sqlite3")
    unrelated = tmp_path / "unrelated"
    unrelated.write_text("Keep this content and mode.", encoding="utf-8")
    unrelated.chmod(0o640)
    Path(str(application.config["DATABASE"]) + "-wal").symlink_to(unrelated)
    with application.app_context(), pytest.raises(OSError):
        db.initialize()
    assert unrelated.read_text(encoding="utf-8") == "Keep this content and mode."
    assert unrelated.stat().st_mode & 0o777 == 0o640


@pytest.mark.skipif(os.name != "posix", reason="POSIX hard-link permission regression")
@pytest.mark.parametrize("suffix", ["", "-wal"])
def test_initialization_rejects_sqlite_hard_links_without_touching_target(tmp_path, suffix):
    application = Flask(__name__)
    application.config["DATABASE"] = str(tmp_path / "state.sqlite3")
    unrelated = tmp_path / "unrelated"
    unrelated.write_text("Keep this content and mode.", encoding="utf-8")
    unrelated.chmod(0o640)
    os.link(unrelated, str(application.config["DATABASE"]) + suffix)
    with application.app_context(), pytest.raises(ValueError, match="no hard links"):
        db.initialize()
    assert unrelated.read_text(encoding="utf-8") == "Keep this content and mode."
    assert unrelated.stat().st_mode & 0o777 == 0o640


@pytest.mark.skipif(os.name != "posix", reason="POSIX ownership permission regression")
def test_private_sqlite_file_rejects_foreign_owner_before_chmod(tmp_path, monkeypatch):
    path = tmp_path / "state.sqlite3"
    path.write_text("Keep this content and mode.", encoding="utf-8")
    path.chmod(0o640)
    actual_owner = path.stat().st_uid
    monkeypatch.setattr(db.os, "geteuid", lambda: actual_owner + 1)
    with pytest.raises(ValueError, match="belong to the server user"):
        db._private_sqlite_file(path, create=False)
    assert path.read_text(encoding="utf-8") == "Keep this content and mode."
    assert path.stat().st_mode & 0o777 == 0o640


def test_password_work_capacity_is_shared_and_does_not_block_normal_reads(app, monkeypatch):
    admin, admin_headers, _ = sign_in(app, "admin")
    owner, owner_headers, _ = sign_in(app)
    credentials = []
    for _ in range(app.config["HASH_CONCURRENCY"] + 1):
        client = app.test_client()
        client.get("/login")
        with client.session_transaction() as state:
            credentials.append((client, state["login_csrf"]))
    entered, resume, lock = threading.Event(), threading.Event(), threading.Lock()
    calls = []

    def blocked_verification(*_args, **_kwargs):
        with lock:
            calls.append(1)
            if len(calls) == app.config["HASH_CONCURRENCY"]:
                entered.set()
        assert resume.wait(5)
        return False

    monkeypatch.setattr(minicodebridge, "check_password_hash", blocked_verification)
    with ThreadPoolExecutor(max_workers=app.config["HASH_CONCURRENCY"]) as pool:
        pending = [pool.submit(client.post, "/login", data={
            "username": "alice", "password": "wrong", "csrf_token": csrf,
        }) for client, csrf in credentials[:-1]]
        try:
            assert entered.wait(5)
            extra, csrf = credentials[-1]
            assert extra.post("/login", data={
                "username": "alice", "password": "wrong", "csrf_token": csrf,
            }).status_code == 429
            assert admin.post("/api/admin/users", headers=admin_headers, json={
                "username": "cannot-hash-now", "password": PASSWORD,
            }).status_code == 429
            assert owner.post("/api/me/password", headers=owner_headers, json={
                "current_password": PASSWORD, "new_password": "x", "confirm_password": "x",
            }).status_code == 429
            assert admin.get("/api/admin/users").status_code == 200
            assert owner.get("/api/me").status_code == 200
            assert extra.get("/login").status_code == 200
        finally:
            resume.set()
        assert all(result.result(timeout=5).status_code == 401 for result in pending)
    assert len(calls) == app.config["HASH_CONCURRENCY"]
    assert_all_password_slots_available(app)


@pytest.mark.parametrize("endpoint", ["login", "create", "password"])
def test_password_capacity_is_released_after_unexpected_hash_errors(app, monkeypatch, endpoint):
    client, headers, _ = sign_in(app, "admin")

    def failed_hash(*_args, **_kwargs):
        raise RuntimeError("Injected hash failure")

    if endpoint == "create":
        monkeypatch.setattr(db, "generate_password_hash", failed_hash)
        path, arguments = "/api/admin/users", {"headers": headers, "json": {
            "username": "hash-failed", "password": PASSWORD,
        }}
    elif endpoint == "password":
        monkeypatch.setattr(minicodebridge, "check_password_hash", failed_hash)
        path, arguments = "/api/me/password", {"headers": headers, "json": {
            "current_password": PASSWORD, "new_password": "x", "confirm_password": "x",
        }}
    else:
        client = app.test_client()
        client.get("/login")
        with client.session_transaction() as state:
            csrf = state["login_csrf"]
        monkeypatch.setattr(minicodebridge, "check_password_hash", failed_hash)
        path, arguments = "/login", {"data": {
            "username": "alice", "password": PASSWORD, "csrf_token": csrf,
        }}
    with pytest.raises(RuntimeError, match="Injected hash failure"):
        client.post(path, **arguments)
    assert_all_password_slots_available(app)


@pytest.mark.parametrize("body", [
    b'{"username":"invalid-json-admin","password":"x","ignored":"\\ud800"}',
    b'{"username":"invalid-json-admin","password":"x","\\udfff":0}',
    b'{"username":"invalid-json-admin","password":"x","ignored":"\xff"}',
    b'{"username":"invalid-json-admin","password":"x","password":"y"}',
])
def test_invalid_outer_json_never_creates_an_account_or_leaks_hash_slots(app, body):
    admin, headers, _ = sign_in(app, "admin")
    response = admin.post("/api/admin/users", headers=headers, data=body, content_type="application/json")
    assert response.status_code == 400
    with app.app_context():
        assert db.get_db().execute("SELECT id FROM users WHERE username='invalid-json-admin'").fetchone() is None
    assert_all_password_slots_available(app)


def test_active_rate_limit_cannot_be_evicted_by_many_new_keys(monkeypatch):
    timestamp = [1000]
    monkeypatch.setattr(minicodebridge.time, "monotonic", lambda: timestamp[0])
    limiter = minicodebridge.RateLimiter()
    protected = ("password", "owner")
    assert limiter.allow(protected, 1, 600)
    for index in range(4095):
        assert limiter.allow(("register", str(index)), 1, 60)
    assert not limiter.allow(("register", "overflow"), 1, 60)
    assert not limiter.allow(protected, 1, 600)
    assert len(limiter.buckets) == 4096
    timestamp[0] += 60
    assert limiter.allow(("register", "new-after-expiry"), 1, 60)
    assert not limiter.allow(protected, 1, 600)
    timestamp[0] += 540
    assert limiter.allow(protected, 1, 600)


def test_failed_websocket_upgrade_does_not_leak_stream_capacity(app):
    owner, headers, _ = sign_in(app)
    credentials = pair(app, owner, headers)
    capacity = app.extensions["stream_capacity"]
    for _ in range(3):
        response = app.test_client().get("/api/agent/connect", headers={
            "Authorization": "Bearer " + credentials["device_token"],
        })
        assert response.status_code == 400
        assert not capacity.active and not capacity.users and not capacity.keys


@pytest.mark.parametrize("hello", [
    {"type": "hello", "protocol": 0, "version": "0.1.1", "platform": "linux"},
    {"type": "hello", "protocol": 1, "version": "\ud800", "platform": "linux"},
])
def test_rejected_websocket_hello_releases_preupgrade_capacity(app, hello):
    owner, headers, _ = sign_in(app)
    credentials = pair(app, owner, headers)
    socket = agent_hello(app, credentials["device_token"], hello)
    assert socket.closed
    capacity = app.extensions["stream_capacity"]
    assert not capacity.active and not capacity.users and not capacity.keys
    assert not app.extensions["bridge"].connections


def test_rejected_per_device_stream_admission_does_not_release_existing_leases(app):
    owner, headers, user = sign_in(app)
    credentials = pair(app, owner, headers)
    capacity = app.extensions["stream_capacity"]
    releases = [capacity.acquire(user["id"], ("agent", credentials["device_id"]), 2) for _ in range(2)]
    try:
        response = app.test_client().get("/api/agent/connect", headers={
            "Authorization": "Bearer " + credentials["device_token"],
        })
        assert response.status_code == 429
        assert len(capacity.active) == 2
        assert capacity.users[user["id"]] == 2
    finally:
        for release in releases:
            release()
            release()
    assert not capacity.active and not capacity.users and not capacity.keys


@pytest.mark.parametrize("unexpected", [False, True])
def test_rpc_failures_release_capacity_even_when_unexpected(app, monkeypatch, unexpected):
    owner, headers, _ = sign_in(app)
    device_id = pair(app, owner, headers)["device_id"]

    def failed_request(*_args, **_kwargs):
        if unexpected:
            raise RuntimeError("Injected transport failure")
        raise minicodebridge.BridgeError("Access was revoked.", 403)

    monkeypatch.setattr(app.extensions["bridge"], "request", failed_request)
    arguments = {"headers": headers, "json": {"method": "GET", "path": "/api/project", "body": None}}
    if unexpected:
        with pytest.raises(RuntimeError, match="Injected transport failure"):
            owner.post(f"/api/devices/{device_id}/request", **arguments)
    else:
        assert owner.post(f"/api/devices/{device_id}/request", **arguments).status_code == 403
    capacity = app.extensions["rpc_capacity"]
    assert not capacity.active and not capacity.users and not capacity.keys
