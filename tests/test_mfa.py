"""Password-only access is removed; authenticators and recovery are enforced."""

import base64
import re

import pytest

import minicodebridge
from minicodebridge import db, totp
from test_server import PASSWORD, app, enroll, sign_in  # noqa: F401  (fixture reuse)


def new_account(app, username="mfa-user", password=PASSWORD):
    with app.app_context():
        db.create_user(username, password)
    return username


def password_login(app, username, password=PASSWORD):
    client = app.test_client()
    assert client.get("/login").status_code == 200
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    response = client.post("/login", data={
        "username": username, "password": password, "csrf_token": csrf,
    })
    return client, response


def page_csrf(client, path="/account/security"):
    body = client.get(path).text
    match = re.search(r'name="csrf_token" value="([^"]+)"', body)
    assert match is not None
    return match.group(1)


def user_id(app, username):
    with app.app_context():
        return db.get_db().execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()["id"]


def current_code(secret, offset=0):
    return totp.hotp(secret, totp.counter() + offset)


def enroll_totp(app, client, username, csrf=None):
    csrf = csrf or page_csrf(client)
    assert client.post("/account/security/totp/start", data={"csrf_token": csrf}).status_code == 302
    with app.app_context():
        secret = db.totp_pending_secret(user_id(app, username))
    assert secret
    response = client.post(
        "/account/security/totp/confirm",
        data={"csrf_token": csrf, "code": current_code(secret)},
    )
    assert response.status_code == 200
    codes = re.findall(r"<li><code>([^<]+)</code></li>", response.text)
    assert len(codes) == totp.BACKUP_COUNT
    return secret, codes


def test_rfc6238_reference_vectors():
    secret = base64.b32encode(b"12345678901234567890").decode("ascii")
    vectors = {
        59: "94287082",
        1111111109: "07081804",
        1111111111: "14050471",
        1234567890: "89005924",
        2000000000: "69279037",
        20000000000: "65353130",
    }
    for timestamp, expected in vectors.items():
        assert totp.hotp(secret, timestamp // totp.STEP, digits=8) == expected


def test_drift_window_and_replay_protection():
    secret = totp.new_secret()
    step = 10_000
    assert totp.matching_step(secret, totp.hotp(secret, step), at=step * totp.STEP, last_step=0) == step
    # One step of clock drift in either direction is accepted.
    assert totp.matching_step(secret, totp.hotp(secret, step - 1), at=step * totp.STEP) == step - 1
    assert totp.matching_step(secret, totp.hotp(secret, step + 1), at=step * totp.STEP) == step + 1
    # Two steps away is rejected.
    assert totp.matching_step(secret, totp.hotp(secret, step + 2), at=step * totp.STEP) is None
    # Codes from an already consumed window can no longer sign in.
    assert totp.matching_step(secret, totp.hotp(secret, step), at=(step + 5) * totp.STEP, last_step=step) is None


def test_backup_code_normalization_and_hashing():
    code = totp.new_backup_codes(1)[0]
    assert totp.normalize_backup_code(code.lower()) == totp.normalize_backup_code(code.replace("-", " "))
    assert len(totp.backup_code_hash(code)) == 64
    assert totp.normalize_backup_code("nope") == ""


def test_secret_is_sealed_and_bound_to_the_server_key():
    secret = totp.new_secret()
    sealed = totp.seal(secret, "k" * 40)
    assert sealed.startswith(totp.SEAL_PREFIX)
    assert secret not in sealed
    assert totp.open_sealed(sealed, "k" * 40) == secret
    with pytest.raises(ValueError):
        totp.open_sealed(sealed, "x" * 40)


def test_password_alone_never_reaches_devices_or_portal(app):
    username = new_account(app)
    client, response = password_login(app, username)
    assert response.status_code == 302
    assert client.get("/").headers["Location"].endswith("/account/security")
    blocked = client.get("/api/devices")
    assert blocked.status_code == 403
    assert "authenticator" in blocked.json["error"].lower() or "passkey" in blocked.json["error"].lower()
    assert client.get("/account/security").status_code == 200
    assert client.get("/api/me").status_code == 200
    # Only after confirming a factor does the rest of the portal open.
    enroll_totp(app, client, username)
    assert client.get("/").status_code == 200
    assert client.get("/api/devices").status_code == 200


def test_totp_login_requires_the_code_and_sets_a_session(app):
    username = new_account(app)
    first, _ = password_login(app, username)
    secret, _ = enroll_totp(app, first, username)

    second, response = password_login(app, username)
    assert response.status_code == 302
    assert response.headers["Location"].endswith("/login/mfa")
    assert second.get("/api/me").status_code == 401
    csrf = page_csrf(second, "/login/mfa")

    wrong = second.post("/login/mfa", data={"csrf_token": csrf, "code": "000000"})
    assert wrong.status_code == 401
    accepted = second.post("/login/mfa", data={"csrf_token": csrf, "code": current_code(secret)})
    assert accepted.status_code == 302
    assert accepted.headers["Location"] == "/"
    assert second.get("/api/me").json["username"] == username


def test_backup_code_signs_in_once_and_is_counted(app):
    username = new_account(app)
    first, _ = password_login(app, username)
    secret, codes = enroll_totp(app, first, username)

    second, _ = password_login(app, username)
    csrf = page_csrf(second, "/login/mfa")
    accepted = second.post("/login/mfa", data={"csrf_token": csrf, "code": codes[0]})
    assert accepted.status_code == 302
    assert second.get("/api/me").status_code == 200
    with app.app_context():
        assert db.mfa_status(user_id(app, username))["backup_codes"] == totp.BACKUP_COUNT - 1

    third, _ = password_login(app, username)
    csrf = page_csrf(third, "/login/mfa")
    replay = third.post("/login/mfa", data={"csrf_token": csrf, "code": codes[0]})
    assert replay.status_code == 401
    with app.app_context():
        assert db.mfa_status(user_id(app, username))["backup_codes"] == totp.BACKUP_COUNT - 1


def test_enrollment_shows_codes_once_and_stores_only_hashes(app):
    username = new_account(app)
    client, _ = password_login(app, username)
    secret, codes = enroll_totp(app, client, username)

    with app.app_context():
        uid = user_id(app, username)
        row = db.get_db().execute("SELECT secret FROM user_totp WHERE user_id=?", (uid,)).fetchone()
        assert row["secret"].startswith(totp.SEAL_PREFIX)
        assert secret not in row["secret"]
        stored = {
            row["code_hash"] for row in db.get_db().execute(
                "SELECT code_hash FROM totp_backup_codes WHERE user_id=?", (uid,),
            )
        }
        assert stored == {totp.backup_code_hash(code) for code in codes}
        assert not stored & {code for code in codes}
        assert db.totp_pending_secret(uid) is None
        assert db.mfa_status(uid) == {
            "totp": True, "totp_setup": False, "passkeys": 0,
            "backup_codes": totp.BACKUP_COUNT, "enrolled": True,
        }


def test_enrollment_requires_a_valid_code_and_csrf(app):
    username = new_account(app)
    client, _ = password_login(app, username)
    assert client.post("/account/security/totp/start", data={}).status_code == 403
    csrf = page_csrf(client)
    client.post("/account/security/totp/start", data={"csrf_token": csrf})
    rejected = client.post("/account/security/totp/confirm", data={"csrf_token": csrf, "code": "123456"})
    assert rejected.status_code == 302
    with app.app_context():
        assert db.mfa_status(user_id(app, username))["totp"] is False
        assert db.mfa_status(user_id(app, username))["totp_setup"] is True


def test_authenticator_cannot_be_removed_without_another_factor(app):
    username = new_account(app)
    client, _ = password_login(app, username)
    secret, _ = enroll_totp(app, client, username)
    csrf = page_csrf(client)
    response = client.post("/account/security/totp/disable", data={
        "csrf_token": csrf, "password": PASSWORD, "code": current_code(secret),
    })
    assert response.status_code == 302
    with app.app_context():
        assert db.mfa_status(user_id(app, username))["totp"] is True


def test_replacing_the_authenticator_requires_password_and_code(app):
    username = new_account(app)
    client, _ = password_login(app, username)
    secret, _ = enroll_totp(app, client, username)
    csrf = page_csrf(client)

    wrong = client.post("/account/security/totp/replace", data={
        "csrf_token": csrf, "password": "wrong", "code": current_code(secret),
    })
    assert wrong.status_code == 302
    with app.app_context():
        assert db.mfa_status(user_id(app, username))["totp"] is True

    right = client.post("/account/security/totp/replace", data={
        "csrf_token": csrf, "password": PASSWORD, "code": current_code(secret),
    })
    assert right.status_code == 302
    with app.app_context():
        status = db.mfa_status(user_id(app, username))
        assert status["totp"] is False and status["totp_setup"] is True
        assert status["enrolled"] is False
    # The setup page stays reachable while the account re-enrolls.
    assert client.get("/account/security").status_code == 200
    assert client.get("/").headers["Location"].endswith("/account/security")


def test_wrong_codes_are_rate_limited(app):
    username = new_account(app)
    first, _ = password_login(app, username)
    enroll_totp(app, first, username)
    second, _ = password_login(app, username)
    csrf = page_csrf(second, "/login/mfa")
    codes = [
        second.post("/login/mfa", data={"csrf_token": csrf, "code": "000000"}).status_code
        for _ in range(6)
    ]
    assert codes[:5] == [401] * 5
    assert codes[5] == 429


def test_reset_mfa_cli_restores_enrollment_requirement(app):
    username = new_account(app)
    client, _ = password_login(app, username)
    enroll_totp(app, client, username)
    assert client.get("/api/devices").status_code == 200

    runner = app.test_cli_runner()
    result = runner.invoke(args=["reset-mfa", username, "--yes"])
    assert result.exit_code == 0, result.output
    with app.app_context():
        assert db.mfa_status(user_id(app, username))["enrolled"] is False
    assert client.get("/api/devices").status_code == 401

    again, _ = password_login(app, username)
    assert again.get("/").headers["Location"].endswith("/account/security")
