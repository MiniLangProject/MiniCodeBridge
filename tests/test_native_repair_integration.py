"""Re-pair a revoked computer with its original name using the native worker.

This executes Linux native code against local TLS/HTTP fixtures. Windows UI,
DPAPI and Schannel require separate target-platform acceptance.
"""
from __future__ import annotations

import copy
import json
import os
import re
import ssl
import subprocess
from pathlib import Path

import httpx
import pytest

from minicodebridge import db
from test_native_integration import _bridge_server, _opencode_fixture, _wait_for


@pytest.mark.skipif(not os.environ.get("MCB_NATIVE_CLIENT"), reason="Set MCB_NATIVE_CLIENT to execute the real connector")
@pytest.mark.parametrize("renamed_config", [False, True], ids=["replace-saved-identity", "renamed-config"])
def test_native_desktop_repair_of_revoked_computer_preserves_local_history(tmp_path, renamed_config):
    binary = str(Path(os.environ["MCB_NATIVE_CLIENT"]).resolve())
    config = tmp_path / "desktop agent.json"
    with _opencode_fixture() as (opencode_url, local), _bridge_server(tmp_path) as (base_url, ca, app):
        original_session = copy.deepcopy(local["session"])
        original_messages = copy.deepcopy(local["messages"])
        environment = os.environ.copy()
        environment.pop("OPENCODE_PASSWORD", None)
        if renamed_config:
            environment["OPENCODE_PASSWORD"] = "fixture-password"
        # A renamed config no longer contains its deployment CA. Trust the
        # fixture certificate through OpenSSL's normal trust-store setting.
        environment["SSL_CERT_FILE"] = str(ca)
        with httpx.Client(base_url=base_url, verify=ssl.create_default_context(cafile=str(ca)), trust_env=False, timeout=15) as browser:
            page = browser.get("/login")
            csrf = re.search(r'name="csrf_token"\s+value="([^"]+)"', page.text)[1]
            assert browser.post("/login", data={"username": "owner", "password": "fixture-owner-password", "csrf_token": csrf}).status_code == 302
            browser.headers["X-CSRF-Token"] = browser.get("/api/me").json()["csrf_token"]
            old_code = browser.post("/api/pairing-codes").json()["code"]
            paired = subprocess.run([binary, "pair", "--server", base_url, "--code", old_code, "--name", "NILSPC1",
                                     "--opencode", opencode_url, "--config", str(config), "--ca-file", str(ca)],
                                    capture_output=True, text=True, timeout=20, env=environment)
            assert paired.returncode == 0, paired.stdout + paired.stderr
            original_config = config.read_bytes()
            old = json.loads(original_config)
            assert browser.post(f"/api/devices/{old['device_id']}/revoke").status_code == 200

            # Revocation remains effective after re-pairing; the new device
            # must never reactivate or overwrite the old portal registration.
            rejected = subprocess.run([binary, "connect", "--config", str(config), "--once", "--status-events"],
                                      capture_output=True, text=True, timeout=20, env=environment)
            assert rejected.returncode != 0
            assert '"state":"connected"' not in rejected.stdout
            assert old["device_token"] not in rejected.stdout + rejected.stderr
            if renamed_config:
                config.rename(config.with_suffix(".json.bak"))

            payload = {"server_url": base_url, "opencode_url": opencode_url, "device_name": "NILSPC1",
                       "password_env": "OPENCODE_PASSWORD", "local_password": "" if renamed_config else "fixture-password",
                       "password_action": "keep" if renamed_config else "set", "pairing_code": old_code, "repair": True}

            def save():
                result = subprocess.run([binary, "desktop-config", "--config", str(config)],
                                        input=json.dumps(payload) + "\n", capture_output=True, text=True,
                                        timeout=20, env=environment)
                assert old["device_token"] not in result.stdout + result.stderr
                assert "fixture-password" not in result.stdout + result.stderr
                assert payload["pairing_code"] not in result.stdout + result.stderr
                return result, json.loads(result.stdout.removeprefix("MCB_RESULT "))

            # A consumed code reports failure and preserves the previous file
            # (or leaves the fresh path absent); retry uses a newly issued code.
            failed, event = save()
            assert failed.returncode != 0 and not event["ok"]
            assert not any(not item["revoked"] for item in browser.get("/api/devices").json()["devices"])
            if renamed_config:
                assert not config.exists()
                assert config.with_suffix(".json.bak").read_bytes() == original_config
            else:
                assert config.read_bytes() == original_config
            payload["pairing_code"] = browser.post("/api/pairing-codes").json()["code"]
            saved, event = save()
            assert saved.returncode == 0 and event["ok"], saved.stdout + saved.stderr
            new = json.loads(config.read_text())
            assert new["device_id"] != old["device_id"]
            assert new["device_token"] != old["device_token"]
            assert new["local_password"] == ("" if renamed_config else "fixture-password")
            assert config.stat().st_mode & 0o077 == 0
            devices = {item["id"]: item for item in browser.get("/api/devices").json()["devices"] if not item["revoked"]}
            assert set(devices) == {new["device_id"]}
            assert devices[new["device_id"]]["revoked"] is False
            assert {item["name"] for item in devices.values()} == {"NILSPC1"}
            with app.app_context():
                # The revoked credential remains a server-side tombstone even
                # when the normal computer inventory omits removed devices.
                assert db.get_db().execute("SELECT revoked_at FROM devices WHERE id=?", (old["device_id"],)).fetchone()["revoked_at"] is not None
                assert db.agent_device(old["device_token"]) is None
                assert db.agent_device(new["device_token"])["id"] == new["device_id"]

            process = subprocess.Popen([binary, "connect", "--config", str(config), "--once", "--status-events"],
                                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=environment)
            try:
                _wait_for(lambda: any(item["id"] == new["device_id"] and item["online"]
                                      for item in browser.get("/api/devices").json()["devices"]))
                response = browser.post(f"/api/devices/{new['device_id']}/request", json={
                    "method": "GET", "path": "/api/session/ses_fixture/message", "body": None})
                assert response.status_code == 200 and response.json()["status"] == 200
                assert json.loads(response.json()["body"])["data"] == original_messages
                assert browser.post(f"/api/devices/{old['device_id']}/request", json={
                    "method": "GET", "path": "/api/session", "body": None}).status_code == 410
            finally:
                process.terminate()
                try:
                    output = process.communicate(timeout=5)[0]
                except subprocess.TimeoutExpired:
                    process.kill()
                    output = process.communicate(timeout=5)[0]
            assert '"state":"connected"' in output
            assert new["device_token"] not in output and "fixture-password" not in output
            assert local["session"] == original_session and local["messages"] == original_messages
            assert all(local[name] == 0 for name in ("prompt_count", "model_count", "rename_count", "delete_count"))
