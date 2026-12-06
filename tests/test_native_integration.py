"""Opt-in end-to-end execution of the real MiniLang binary over verified TLS.

Run with MCB_NATIVE_CLIENT=/absolute/path/to/minicodebridge-agent pytest.
The OpenCode peer is a deliberately small local fixture, not a model backend.
"""

from __future__ import annotations

import base64
import contextlib
import datetime
import json
import os
import re
import ssl
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import pytest


def _certificate(directory):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=1))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
        .sign(key, hashes.SHA256())
    )
    cert_path, key_path = directory / "localhost.pem", directory / "localhost.key"
    cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ))
    key_path.chmod(0o600)
    return cert_path, key_path


@contextlib.contextmanager
def _opencode_fixture():
    state = {
        "requests": [], "prompt_count": 0,
        "messages": [{"id": "msg_local", "type": "user", "text": "A pre-existing local message"}],
    }
    expected_auth = "Basic " + base64.b64encode(b"opencode:fixture-password").decode()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def answer(self, status, value):
            raw = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            # Small writes exercise the HTTP stream rather than assuming one read.
            for start in range(0, len(raw), 17):
                self.wfile.write(raw[start:start + 17])
            self.wfile.flush()

        def do_GET(self):
            if self.headers.get("Authorization") != expected_auth:
                return self.answer(401, {"error": "OpenCode authentication is required"})
            path = urlsplit(self.path).path
            state["requests"].append(("GET", self.path))
            if path == "/api/info":
                return self.answer(200, {"version": "2.fixture", "id": "local-fixture"})
            if path == "/api/project":
                return self.answer(200, [{"id": "prj_fixture", "name": "Local project", "canonical": "/projects/fixture"}])
            if path == "/api/session":
                return self.answer(200, {"data": [{"id": "ses_fixture", "title": "Existing chat", "directory": "/projects/fixture"}], "cursor": {}})
            if path == "/api/session/ses_fixture/message":
                return self.answer(200, {"data": list(state["messages"]), "cursor": {}})
            return self.answer(404, {"error": "Unknown fixture route"})

        def do_POST(self):
            if self.headers.get("Authorization") != expected_auth:
                return self.answer(401, {"error": "OpenCode authentication is required"})
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            state["requests"].append(("POST", self.path))
            if self.path == "/api/session/ses_fixture/prompt":
                state["prompt_count"] += 1
                message = {"id": "msg_remote", "type": "user", "text": body["text"]}
                state["messages"].append(message)
                state["messages"].append({"id": "msg_reply", "type": "assistant", "content": [{"type": "text", "text": "Fixture response: Grüße 🌍"}]})
                return self.answer(200, {"data": message})
            return self.answer(404, {"error": "Unknown fixture route"})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", state
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


@contextlib.contextmanager
def _bridge_server(tmp_path):
    from minicodebridge import create_app, db
    from werkzeug.serving import make_server

    cert_path, key_path = _certificate(tmp_path)
    app = create_app({
        "SECRET_KEY": "integration-only-" + "x" * 40,
        "DATABASE": str(tmp_path / "bridge.sqlite3"),
        "ALLOW_HTTP": False, "TESTING": True, "RPC_TIMEOUT": 10,
        "SOCK_SERVER_OPTIONS": {"ping_interval": 0.5, "max_message_size": 8 * 1024 * 1024},
    })
    with app.app_context():
        db.create_user("owner", "fixture-owner-password", True)
    server = make_server("127.0.0.1", 0, app, threaded=True, ssl_context=(str(cert_path), str(key_path)))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"https://localhost:{server.server_port}", cert_path, app
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


def _wait_for(check, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError("Timed out waiting for the native connector")


@pytest.mark.skipif(not os.environ.get("MCB_NATIVE_CLIENT"), reason="Set MCB_NATIVE_CLIENT to execute the real connector")
def test_native_tls_pairing_existing_chat_prompt_and_revocation(tmp_path):
    import httpx

    binary = Path(os.environ["MCB_NATIVE_CLIENT"]).resolve()
    assert binary.is_file()
    with _opencode_fixture() as (opencode_url, local_state), _bridge_server(tmp_path) as (base_url, ca, app):
        tls = ssl.create_default_context(cafile=str(ca))
        with httpx.Client(base_url=base_url, verify=tls, trust_env=False, timeout=15) as browser:
            page = browser.get("/login")
            csrf = re.search(r'name="csrf_token"\s+value="([^"]+)"', page.text)
            assert csrf, "Login must contain a CSRF token"
            response = browser.post("/login", data={"username": "owner", "password": "fixture-owner-password", "csrf_token": csrf.group(1)})
            assert response.status_code == 302
            browser.headers["X-CSRF-Token"] = browser.get("/api/me").json()["csrf_token"]
            pairing = browser.post("/api/pairing-codes").json()
            config = tmp_path / "connector.json"
            env = os.environ.copy()
            env["OPENCODE_PASSWORD"] = "fixture-password"
            # An untrusted certificate and a trusted certificate for a different
            # hostname must both fail before consuming the one-use pairing code.
            for negative_url, ca_arguments in [
                (base_url, []),
                (base_url.replace("localhost", "127.0.0.1"), ["--ca-file", str(ca)]),
            ]:
                rejected = subprocess.run([
                    str(binary), "pair", "--server", negative_url, "--code", pairing["code"],
                    "--name", "Must not pair", "--opencode", opencode_url,
                    "--config", str(config), *ca_arguments,
                ], capture_output=True, text=True, env=env, timeout=20)
                assert rejected.returncode != 0, "TLS must reject untrusted or mismatched certificates"
                assert not config.exists()
                assert browser.get("/api/devices").json()["devices"] == []
            paired = subprocess.run([
                str(binary), "pair", "--server", base_url, "--code", pairing["code"],
                "--name", "Native integration", "--opencode", opencode_url,
                "--config", str(config), "--ca-file", str(ca),
            ], capture_output=True, text=True, env=env, timeout=20)
            assert paired.returncode == 0, paired.stdout + paired.stderr
            assert config.is_file()
            if os.name == "posix":
                assert config.stat().st_mode & 0o077 == 0
            device = browser.get("/api/devices").json()["devices"][0]
            process = subprocess.Popen([str(binary), "connect", "--config", str(config), "--once"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
            try:
                _wait_for(lambda: browser.get("/api/devices").json()["devices"][0]["online"])
                # Exercise idle Ping/Pong before sending any application RPC.
                time.sleep(1.2)

                def relay(method, path, body=None):
                    result = browser.post(f"/api/devices/{device['id']}/request", json={"method": method, "path": path, "body": json.dumps(body, ensure_ascii=False) if body is not None else None})
                    assert result.status_code == 200, result.text
                    value = result.json()
                    assert value["status"] == 200, value
                    return json.loads(value["body"])

                assert relay("GET", "/api/info")["id"] == "local-fixture"
                assert relay("GET", "/api/project")[0]["id"] == "prj_fixture"
                assert relay("GET", "/api/session?project=prj_fixture&limit=50")["data"][0]["id"] == "ses_fixture"
                assert relay("GET", "/api/session/ses_fixture/message")["data"][0]["id"] == "msg_local"
                relay("POST", "/api/session/ses_fixture/prompt", {"text": "Continue this local chat: Grüße 🌍"})
                messages = relay("GET", "/api/session/ses_fixture/message")["data"]
                assert messages[1]["text"] == "Continue this local chat: Grüße 🌍"
                assert local_state["prompt_count"] == 1
                assert messages[-1]["content"][0]["text"].endswith("Grüße 🌍")

                forbidden = browser.post(f"/api/devices/{device['id']}/request", json={"method": "GET", "path": "/api/credential", "body": None})
                assert forbidden.status_code == 400
                assert not any("credential" in path for _, path in local_state["requests"])
                assert browser.post(f"/api/devices/{device['id']}/revoke").status_code == 200
                _wait_for(lambda: not browser.get("/api/devices").json()["devices"][0]["online"])
                revoked = browser.post(f"/api/devices/{device['id']}/request", json={"method": "GET", "path": "/api/project", "body": None})
                assert revoked.status_code == 410
            finally:
                if process.poll() is None:
                    process.terminate()
                try:
                    output = process.communicate(timeout=5)[0]
                except subprocess.TimeoutExpired:
                    process.kill()
                    output = process.communicate(timeout=5)[0]
                assert "fixture-password" not in output
