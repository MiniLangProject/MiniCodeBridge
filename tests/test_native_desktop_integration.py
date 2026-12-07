"""Shared desktop worker execution with real TLS and authenticated local HTTP.

This verifies the native worker behavior; Windows UI and DPAPI execution remain
separate target-platform acceptance checks.
"""
from __future__ import annotations

import json
import os
import re
import ssl
import subprocess
from pathlib import Path

import httpx
import pytest

from test_native_integration import _bridge_server, _opencode_fixture, _wait_for


@pytest.mark.skipif(not os.environ.get("MCB_NATIVE_CLIENT"), reason="Set MCB_NATIVE_CLIENT to execute the real connector")
def test_native_desktop_password_precedence_configuration_and_explicit_repair(tmp_path):
    binary = str(Path(os.environ["MCB_NATIVE_CLIENT"]).resolve())
    config = tmp_path / "desktop agent.json"
    with _opencode_fixture() as (opencode_url, local), _bridge_server(tmp_path) as (base_url, ca, app):
        with httpx.Client(base_url=base_url, verify=ssl.create_default_context(cafile=str(ca)), trust_env=False, timeout=15) as browser:
            page = browser.get("/login")
            csrf = re.search(r'name="csrf_token"\s+value="([^"]+)"', page.text)[1]
            assert browser.post("/login", data={"username": "owner", "password": "fixture-owner-password", "csrf_token": csrf}).status_code == 302
            browser.headers["X-CSRF-Token"] = browser.get("/api/me").json()["csrf_token"]
            pairing = browser.post("/api/pairing-codes").json()
            paired = subprocess.run([binary, "pair", "--server", base_url, "--code", pairing["code"], "--name", "Desktop fixture",
                                     "--opencode", opencode_url, "--config", str(config), "--ca-file", str(ca)],
                                    capture_output=True, text=True, timeout=20)
            assert paired.returncode == 0, paired.stdout + paired.stderr
            original = json.loads(config.read_text())
            device_id = original["device_id"]

            def save(password, *, repair=False, code=""):
                payload = {"server_url": base_url, "opencode_url": opencode_url, "device_name": "Desktop fixture",
                           "password_env": "OPENCODE_PASSWORD", "local_password": password,
                           "password_action": "set", "pairing_code": code, "repair": repair}
                result = subprocess.run([binary, "desktop-config", "--config", str(config)],
                                        input=json.dumps(payload) + "\n", capture_output=True, text=True, timeout=20)
                assert result.returncode == 0, result.stdout + result.stderr
                assert json.loads(result.stdout.removeprefix("MCB_RESULT "))["ok"]
                assert password not in result.stdout + result.stderr
                assert original["device_token"] not in result.stdout + result.stderr

            def check_connection(environment):
                process = subprocess.Popen([binary, "connect", "--config", str(config), "--once", "--status-events"],
                                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=environment)
                try:
                    _wait_for(lambda: browser.get("/api/devices").json()["devices"][0]["online"])
                    result = browser.post(f"/api/devices/{device_id}/request", json={"method": "GET", "path": "/api/info", "body": None})
                    assert result.status_code == 200 and result.json()["status"] == 200
                    assert json.loads(result.json()["body"])["id"] == "local-fixture"
                finally:
                    process.terminate()
                    try:
                        output = process.communicate(timeout=5)[0]
                    except subprocess.TimeoutExpired:
                        process.kill()
                        output = process.communicate(timeout=5)[0]
                    assert "fixture-password" not in output
                    assert original["device_token"] not in output
                    assert '"state":"connected"' in output
                    _wait_for(lambda: not browser.get("/api/devices").json()["devices"][0]["online"])

            # A nonempty environment setting takes priority over an optional
            # saved password. Autostart can then work without that variable.
            save("deliberately-wrong-fixture-password")
            environment = os.environ.copy()
            environment["OPENCODE_PASSWORD"] = "fixture-password"
            check_connection(environment)
            save("fixture-password")
            environment.pop("OPENCODE_PASSWORD", None)
            check_connection(environment)
            current = json.loads(config.read_text())
            assert current["device_id"] == device_id and current["device_token"] == original["device_token"]
            assert current["ca_file"] == str(ca)
            assert local["prompt_count"] == 0

            # Re-pairing happens only with an explicit request and a fresh code,
            # using the same verified TLS endpoint and protected config store.
            fresh = browser.post("/api/pairing-codes").json()
            save("fixture-password", repair=True, code=fresh["code"])
            replaced = json.loads(config.read_text())
            assert replaced["device_id"] != device_id
            assert replaced["device_token"] != original["device_token"]
            assert replaced["local_password"] == "fixture-password"
            assert config.stat().st_mode & 0o077 == 0
            snapshot = subprocess.run([binary, "desktop-snapshot", "--config", str(config)], capture_output=True, text=True, timeout=5)
            assert snapshot.returncode == 0
            assert json.loads(snapshot.stdout)["password_saved"]
            assert replaced["device_token"] not in snapshot.stdout
            assert "fixture-password" not in snapshot.stdout
