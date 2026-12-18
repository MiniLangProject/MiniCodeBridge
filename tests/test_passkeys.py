"""Passkey ceremonies against a scripted software authenticator.

The helper below produces the same JSON a browser posts: a "none" attestation
for registration and an ES256 assertion for sign-in.  It is deliberately a
test double, not a second implementation of WebAuthn; the server verifies with
``py_webauthn`` either way.
"""

import base64
import hashlib
import json
import re
import struct

import cbor2
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec

from minicodebridge import create_app, db, passkeys, totp
from test_server import PASSWORD


RP_ID = "localhost"
ORIGIN = "http://localhost"


def b64u(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def unb64u(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * ((4 - len(value) % 4) % 4))


class SoftwareAuthenticator:
    """One ES256 platform credential with a controllable ceremony."""

    def __init__(self, rp_id=RP_ID, origin=ORIGIN):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.rp_id = rp_id
        self.origin = origin
        self.credential_id = b"fixture-credential-0123456789"
        self.counter = 0
        self.user_handle = b""

    def _cose_key(self) -> bytes:
        numbers = self.key.public_key().public_numbers()
        return cbor2.dumps({
            1: 2, 3: -7, -1: 1,
            -2: numbers.x.to_bytes(32, "big"),
            -3: numbers.y.to_bytes(32, "big"),
        })

    def registration(self, challenge: bytes, *, uv=True, rp_id=None, origin=None) -> dict:
        flags = 0x01 | (0x04 if uv else 0) | 0x40
        auth_data = (
            hashlib.sha256((rp_id or self.rp_id).encode()).digest()
            + bytes([flags]) + struct.pack(">I", 0)
            + b"\x00" * 16
            + struct.pack(">H", len(self.credential_id)) + self.credential_id
            + self._cose_key()
        )
        attestation = cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth_data})
        client_data = {
            "type": "webauthn.create", "challenge": b64u(challenge),
            "origin": origin or self.origin, "crossOrigin": False,
        }
        return {
            "id": b64u(self.credential_id), "rawId": b64u(self.credential_id),
            "type": "public-key", "clientExtensionResults": {},
            "response": {
                "clientDataJSON": b64u(json.dumps(client_data, separators=(",", ":")).encode()),
                "attestationObject": b64u(attestation),
                "transports": ["internal"],
            },
        }

    def assertion(self, challenge: bytes, *, uv=True, rp_id=None, origin=None,
                  counter=None) -> dict:
        self.counter = self.counter + 1 if counter is None else counter
        flags = 0x01 | (0x04 if uv else 0)
        auth_data = (
            hashlib.sha256((rp_id or self.rp_id).encode()).digest()
            + bytes([flags]) + struct.pack(">I", self.counter)
        )
        client_data = {
            "type": "webauthn.get", "challenge": b64u(challenge),
            "origin": origin or self.origin, "crossOrigin": False,
        }
        client_json = json.dumps(client_data, separators=(",", ":")).encode()
        signature = self.key.sign(
            auth_data + hashlib.sha256(client_json).digest(), ec.ECDSA(hashes.SHA256()),
        )
        return {
            "id": b64u(self.credential_id), "rawId": b64u(self.credential_id),
            "type": "public-key", "clientExtensionResults": {},
            "response": {
                "clientDataJSON": b64u(client_json),
                "authenticatorData": b64u(auth_data),
                "signature": b64u(signature),
                "userHandle": b64u(self.user_handle) if self.user_handle else None,
            },
        }


@pytest.fixture
def app(tmp_path):
    application = create_app({
        "TESTING": True,
        "SECRET_KEY": "passkey-test-secret-with-more-than-thirty-two-characters",
        "DATABASE": str(tmp_path / "passkeys.sqlite3"),
        "ALLOW_HTTP": True,
        "WEBAUTHN_RP_ID": RP_ID,
        "WEBAUTHN_ORIGIN": ORIGIN,
    })
    with application.app_context():
        db.create_user("alice", PASSWORD)
    return application


def password_login(app, username="alice"):
    client = app.test_client()
    assert client.get("/login").status_code == 200
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    response = client.post("/login", data={
        "username": username, "password": PASSWORD, "csrf_token": csrf,
    })
    return client, response


def page_csrf(client, path="/account/security"):
    match = re.search(r'name="csrf_token" value="([^"]+)"', client.get(path).text)
    assert match is not None
    return match.group(1)


def user_id(app, username="alice"):
    with app.app_context():
        return db.get_db().execute(
            "SELECT id FROM users WHERE username=?", (username,),
        ).fetchone()["id"]


def register(client, csrf, authenticator, *, name="Test passkey", password="", code="", **kwargs):
    response = client.post("/account/security/passkey/options", headers={"X-CSRF-Token": csrf}, json={
        "password": password, "code": code,
    })
    assert response.status_code == 200, response.text
    options = response.json
    assert options["rp"]["id"] == RP_ID
    assert options["authenticatorSelection"]["userVerification"] == "required"
    authenticator.user_handle = unb64u(options["user"]["id"])
    credential = authenticator.registration(unb64u(options["challenge"]), **kwargs)
    return client.post(
        "/account/security/passkey/register",
        headers={"X-CSRF-Token": csrf},
        json={"credential": credential, "name": name, "password": password, "code": code},
    )


def start_passkey_login(client):
    assert client.get("/login").status_code == 200
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    options = client.post("/login/passkey/options", headers={"X-CSRF-Token": csrf}, json={})
    assert options.status_code == 200, options.text
    return csrf, options.json


def finish_passkey_login(client, csrf, credential):
    return client.post(
        "/login/passkey/verify",
        headers={"X-CSRF-Token": csrf},
        json={"credential": credential},
    )


def passkey_login(app, authenticator, **kwargs):
    client = app.test_client()
    csrf, options = start_passkey_login(client)
    credential = authenticator.assertion(unb64u(options["challenge"]), **kwargs)
    return client, finish_passkey_login(client, csrf, credential), options


def enroll_totp(app, client):
    csrf = page_csrf(client)
    assert client.post("/account/security/totp/start", data={"csrf_token": csrf}).status_code == 302
    with app.app_context():
        secret = db.totp_pending_secret(user_id(app))
    response = client.post("/account/security/totp/confirm", data={
        "csrf_token": csrf, "code": totp.hotp(secret, totp.counter()),
    })
    assert response.status_code == 200
    return secret


def current_code(secret):
    return totp.hotp(secret, totp.counter())


def test_registration_creates_a_passkey_and_disables_password_login(app):
    authenticator = SoftwareAuthenticator()
    client, _ = password_login(app)
    csrf = page_csrf(client)
    response = register(client, csrf, authenticator)
    assert response.status_code == 200, response.text

    with app.app_context():
        status = db.mfa_status(user_id(app))
        assert status["passkeys"] == 1 and status["enrolled"] is True
        row = db.get_db().execute("SELECT * FROM webauthn_credentials").fetchone()
        assert row["name"] == "Test passkey"
        assert row["transports"] == "internal"
        assert row["credential_id"] == b64u(authenticator.credential_id)
        assert row["public_key"] and "passkey" not in row["public_key"]
        assert row["last_used_at"] is None

    # The session that enrolled the passkey now reaches the portal.
    assert client.get("/api/me").status_code == 200

    # A password alone no longer opens this account.
    fresh, rejected = password_login(app)
    assert rejected.status_code == 401
    assert "passkey" in rejected.text.lower()
    assert fresh.get("/api/me").status_code == 401

    # The passkey signs in without a user name.
    signed_in, accepted, options = passkey_login(app, authenticator)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json["redirect"] == "/"
    assert options["allowCredentials"] == []
    assert options["userVerification"] == "required"
    assert signed_in.get("/api/me").json["username"] == "alice"
    with app.app_context():
        assert db.get_db().execute(
            "SELECT last_used_at FROM webauthn_credentials",
        ).fetchone()["last_used_at"] is not None


def test_registration_and_assertion_require_user_verification(app):
    authenticator = SoftwareAuthenticator()
    client, _ = password_login(app)
    csrf = page_csrf(client)
    assert register(client, csrf, authenticator, uv=False).status_code == 400
    assert register(client, csrf, authenticator).status_code == 200

    for kwargs in ({"uv": False}, {"origin": "https://evil.example"}, {"rp_id": "evil.example"}):
        signed_in, response, _ = passkey_login(app, authenticator, **kwargs)
        assert response.status_code == 401, (kwargs, response.text)
        assert signed_in.get("/api/me").status_code == 401


def test_ceremony_challenge_and_csrf_are_single_use(app):
    authenticator = SoftwareAuthenticator()
    client, _ = password_login(app)
    csrf = page_csrf(client)
    assert register(client, csrf, authenticator).status_code == 200

    # A challenge from one session cannot be used to answer another session.
    stale_client = app.test_client()
    stale_csrf, stale_options = start_passkey_login(stale_client)
    fresh_client = app.test_client()
    fresh_csrf, fresh_options = start_passkey_login(fresh_client)
    stale_assertion = authenticator.assertion(unb64u(stale_options["challenge"]))
    assert finish_passkey_login(fresh_client, fresh_csrf, stale_assertion).status_code == 401
    # A failed verification consumes the server-side challenge as well.
    fresh_assertion = authenticator.assertion(unb64u(fresh_options["challenge"]))
    assert finish_passkey_login(fresh_client, fresh_csrf, fresh_assertion).status_code == 401
    assert stale_csrf  # the stale session never reached verification

    # A valid assertion cannot be replayed in another session.
    replay_client = app.test_client()
    replay_csrf, options = start_passkey_login(replay_client)
    assertion = authenticator.assertion(unb64u(options["challenge"]))
    assert finish_passkey_login(replay_client, replay_csrf, assertion).status_code == 200
    # The signed-in browser has no anonymous ceremony left.
    assert finish_passkey_login(replay_client, replay_csrf, assertion).status_code == 400
    stolen_client = app.test_client()
    stolen_csrf, _ = start_passkey_login(stolen_client)
    assert finish_passkey_login(stolen_client, stolen_csrf, assertion).status_code == 401

    # Missing CSRF tokens are rejected before any ceremony state exists.
    anonymous = app.test_client()
    anonymous.get("/login")
    assert anonymous.post("/login/passkey/options", json={}).status_code == 403


def test_counter_regression_is_rejected(app):
    authenticator = SoftwareAuthenticator()
    client, _ = password_login(app)
    assert register(client, page_csrf(client), authenticator).status_code == 200

    _, accepted, _ = passkey_login(app, authenticator, counter=7)
    assert accepted.status_code == 200
    _, replayed, _ = passkey_login(app, authenticator, counter=3)
    assert replayed.status_code == 401
    assert "passkey" in replayed.text.lower()


def test_passkey_registration_requires_reauth_when_an_authenticator_exists(app):
    client, _ = password_login(app)
    secret = enroll_totp(app, client)
    csrf = page_csrf(client)
    missing = client.post("/account/security/passkey/options", headers={"X-CSRF-Token": csrf}, json={})
    assert missing.status_code == 403
    wrong = client.post("/account/security/passkey/options", headers={"X-CSRF-Token": csrf}, json={
        "password": "wrong", "code": current_code(secret),
    })
    assert wrong.status_code == 403

    authenticator = SoftwareAuthenticator()
    options = client.post("/account/security/passkey/options", headers={"X-CSRF-Token": csrf}, json={
        "password": PASSWORD, "code": current_code(secret),
    })
    assert options.status_code == 200, options.text
    authenticator.user_handle = unb64u(options.json["user"]["id"])
    credential = authenticator.registration(unb64u(options.json["challenge"]))
    registered = client.post("/account/security/passkey/register", headers={"X-CSRF-Token": csrf}, json={
        "credential": credential, "name": "Laptop", "password": PASSWORD, "code": current_code(secret),
    })
    assert registered.status_code == 200, registered.text
    with app.app_context():
        assert db.mfa_status(user_id(app))["passkeys"] == 1

    # The next registration excludes the credential that already exists.
    repeated = client.post("/account/security/passkey/options", headers={"X-CSRF-Token": csrf}, json={
        "password": PASSWORD, "code": current_code(secret),
    })
    assert repeated.status_code == 200, repeated.text
    assert [item["id"] for item in repeated.json["excludeCredentials"]] == [b64u(authenticator.credential_id)]

    # Both offered paths keep working: password plus code, and the passkey.
    other = app.test_client()
    other.get("/login")
    with other.session_transaction() as state:
        login_csrf = state["login_csrf"]
    assert other.post("/login", data={
        "username": "alice", "password": PASSWORD, "csrf_token": login_csrf,
    }).headers["Location"].endswith("/login/mfa")
    assert other.post("/login/mfa", data={
        "csrf_token": page_csrf(other, "/login/mfa"), "code": current_code(secret),
    }).status_code == 302
    assert other.get("/api/me").status_code == 200

    signed_in, accepted, _ = passkey_login(app, authenticator)
    assert accepted.status_code == 200, accepted.text
    assert signed_in.get("/api/me").status_code == 200


def test_the_last_passkey_cannot_be_removed_but_an_authenticator_allows_it(app):
    authenticator = SoftwareAuthenticator()
    client, _ = password_login(app)
    csrf = page_csrf(client)
    assert register(client, csrf, authenticator).status_code == 200

    refused = client.post("/account/security/passkey/remove", data={
        "csrf_token": csrf, "credential": b64u(authenticator.credential_id),
    })
    assert refused.status_code == 302
    assert "Add another factor before removing the last passkey." in client.get("/account/security").text
    with app.app_context():
        assert db.mfa_status(user_id(app))["passkeys"] == 1

    # With an authenticator plus backup codes the passkey may go.
    secret = enroll_totp(app, client)
    csrf = page_csrf(client)
    removed = client.post("/account/security/passkey/remove", data={
        "csrf_token": csrf, "credential": b64u(authenticator.credential_id),
        "password": PASSWORD, "code": current_code(secret),
    })
    assert removed.status_code == 302
    with app.app_context():
        status = db.mfa_status(user_id(app))
        assert status["passkeys"] == 0 and status["totp"] is True and status["enrolled"] is True


def test_security_page_renders_qr_code_and_passkey_list(app):
    client, _ = password_login(app)
    csrf = page_csrf(client)
    assert client.post("/account/security/totp/start", data={"csrf_token": csrf}).status_code == 302
    page = client.get("/account/security").text
    assert "data:image/svg+xml;base64," in page
    assert 'alt="QR code with the authenticator setup link"' in page
    assert "Or type this secret into the app." in page

    authenticator = SoftwareAuthenticator()
    with app.app_context():
        secret = db.totp_pending_secret(user_id(app))
    client.post("/account/security/totp/confirm", data={
        "csrf_token": csrf, "code": totp.hotp(secret, totp.counter()),
    })
    assert register(
        client, csrf, authenticator, name="iPhone",
        password=PASSWORD, code=current_code(secret),
    ).status_code == 200
    page = client.get("/account/security").text
    assert "iPhone" in page
    assert "Remove a passkey" in page


def test_relying_party_configuration_is_validated():
    assert passkeys.rp_id_for(None, "minicode.example.org:443") == "minicode.example.org"
    assert passkeys.rp_id_for(None, "localhost:8000") == "localhost"
    assert passkeys.origin_for(None, "https://minicode.example.org/") == "https://minicode.example.org"
    for host in ("", "127.0.0.1", "https://example.org", "-bad.example"):
        with pytest.raises(passkeys.PasskeyError):
            passkeys.rp_id_for(None, host)
    with pytest.raises(passkeys.PasskeyError):
        passkeys.origin_for(None, "https://example.org/portal")
    with pytest.raises(passkeys.PasskeyError):
        passkeys.origin_for(None, "http://example.org")
