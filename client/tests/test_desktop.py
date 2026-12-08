"""Execute desktop configuration and status IPC against the native Linux build.

Windows DPAPI, actual tray messages and Explorer integration need Windows
acceptance; this suite executes the same shared connector/worker logic.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import test_security as peers


@unittest.skipUnless(os.name == "posix" and os.environ.get("MCB_NATIVE_CLIENT"),
                     "Set MCB_NATIVE_CLIENT on Linux to execute shared native worker logic")
class DesktopWorker(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.config = Path(self.temporary.name) / "with spaces" / "agent.json"
        self.config.parent.mkdir(mode=0o700)
        self.record = {
            "format": 1, "server": "https://bridge.example.test", "opencode": "http://127.0.0.1:4096",
            "device_id": "fixture_original", "device_token": "fixture-never-log-this-device-secret",
            "ca_file": "/fixtures/deployment-ca.pem", "password_env": "OPENCODE_PASSWORD",
            "allow_http_loopback": False, "name": "Original computer",
            "local_password": "fixture-never-log-this-password",
        }
        self.write_config()

    def write_config(self):
        self.config.write_text(json.dumps(self.record), encoding="utf-8")
        self.config.chmod(0o600)

    def invoke(self, command, payload=None):
        data = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False) + "\n" if payload is not None else None
        result = subprocess.run([os.environ["MCB_NATIVE_CLIENT"], command, "--config", str(self.config)],
                                input=data, capture_output=True, text=True, timeout=5)
        self.assertNotIn(self.record["device_token"], result.stdout + result.stderr)
        self.assertNotIn(self.record["local_password"], result.stdout + result.stderr)
        return result

    def payload(self, **changes):
        value = {"server_url": self.record["server"], "opencode_url": "http://localhost:5000",
                 "device_name": "Büro computer", "password_env": "LOCAL_OPENCODE_PASSWORD",
                 "local_password": "", "password_action": "keep", "pairing_code": "", "repair": False}
        value.update(changes)
        return value

    def assert_rejected_unchanged(self, payload):
        original = self.config.read_bytes()
        result = self.invoke("desktop-config", payload)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertEqual(len(result.stdout.splitlines()), 1, result.stdout)
        self.assertTrue(result.stdout.startswith("MCB_RESULT "), result.stdout)
        self.assertFalse(json.loads(result.stdout.removeprefix("MCB_RESULT "))["ok"])
        self.assertEqual(self.config.read_bytes(), original)

    def test_snapshot_contains_no_secrets_and_legacy_pairing_is_preserved(self):
        snapshot = self.invoke("desktop-snapshot")
        self.assertEqual(snapshot.returncode, 0, snapshot.stdout)
        value = json.loads(snapshot.stdout)
        self.assertEqual(set(value), {"paired", "server_url", "opencode_url", "device_name", "password_env", "password_saved",
                                     "opencode_enabled", "codex_enabled", "codex_executable", "codex_socket"})
        self.assertTrue(value["paired"])
        self.assertTrue(value["password_saved"])
        self.assertTrue(value["opencode_enabled"])
        self.assertFalse(value["codex_enabled"])
        self.assertEqual(value["codex_executable"], "codex")
        ipc = subprocess.run([os.environ["MCB_NATIVE_CLIENT"], "desktop-snapshot", "--status-events", "--config", str(self.config)],
                             capture_output=True, text=True, timeout=5)
        self.assertEqual(ipc.returncode, 0)
        self.assertTrue(ipc.stdout.startswith("MCB_SNAPSHOT "))
        self.assertEqual(json.loads(ipc.stdout.removeprefix("MCB_SNAPSHOT ")), value)
        self.assertNotIn(self.record["device_token"], ipc.stdout)
        self.assertNotIn(self.record["local_password"], ipc.stdout)
        del self.record["local_password"]
        del self.record["name"]
        self.write_config()
        result = subprocess.run([os.environ["MCB_NATIVE_CLIENT"], "desktop-snapshot", "--config", str(self.config)],
                                capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0)
        self.assertTrue(json.loads(result.stdout)["paired"])
        self.assertFalse(json.loads(result.stdout)["password_saved"])

    def test_absent_configuration_opens_unpaired_setup(self):
        self.config.unlink()
        result = self.invoke("desktop-snapshot")
        self.assertEqual(result.returncode, 0)
        self.assertFalse(json.loads(result.stdout)["paired"])
        self.assertFalse(self.config.exists())

    def test_edit_preserves_device_credentials_and_private_mode(self):
        result = self.invoke("desktop-config", self.payload())
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(json.loads(result.stdout.removeprefix("MCB_RESULT "))["ok"])
        saved = json.loads(self.config.read_text())
        for key in ("device_id", "device_token", "ca_file", "local_password", "allow_http_loopback"):
            self.assertEqual(saved[key], self.record[key], key)
        self.assertEqual(saved["opencode"], "http://localhost:5000")
        self.assertEqual(saved["password_env"], "LOCAL_OPENCODE_PASSWORD")
        self.assertEqual(saved["name"], "Büro computer")
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)

    def test_password_save_keep_and_explicit_clear(self):
        secret = "saved-fixture-pässword-🌍"
        result = self.invoke("desktop-config", self.payload(password_action="set", local_password=secret))
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertNotIn(secret, result.stdout + result.stderr)
        self.assertEqual(json.loads(self.config.read_text())["local_password"], secret)
        self.assertEqual(self.invoke("desktop-config", self.payload()).returncode, 0)
        self.assertEqual(json.loads(self.config.read_text())["local_password"], secret)
        self.assertEqual(self.invoke("desktop-config", self.payload(password_action="clear")).returncode, 0)
        self.assertEqual(json.loads(self.config.read_text())["local_password"], "")

    def test_codex_only_desktop_settings_preserve_original_identity(self):
        payload = self.payload(opencode_enabled=False, opencode_url="", codex_enabled=True,
                               codex_executable="/opt/Codex/bin/codex", codex_socket="/tmp/user runtime.sock")
        result = self.invoke("desktop-config", payload)
        self.assertEqual(result.returncode, 0, result.stdout)
        saved = json.loads(self.config.read_text())
        self.assertEqual(saved["device_id"], self.record["device_id"])
        self.assertEqual(saved["device_token"], self.record["device_token"])
        self.assertEqual(saved["local_password"], self.record["local_password"])
        self.assertFalse(saved["opencode_enabled"])
        self.assertTrue(saved["codex_enabled"])
        self.assertEqual(saved["codex_socket"], "/tmp/user runtime.sock")
        self.assert_rejected_unchanged(dict(payload, codex_enabled=False))
        self.assert_rejected_unchanged(dict(payload, opencode_enabled="false"))

    def test_invalid_settings_and_implicit_repair_never_change_existing_pairing(self):
        for changes in [
            {"server_url": "https://another.example.test"},
            {"opencode_url": "http://remote.example.test:4096"},
            {"server_url": "http://bridge.example.test"},
            {"server_url": "https://user:password@bridge.example.test"},
            {"password_env": "bad name"}, {"password_action": "unknown"},
            {"password_action": "set", "local_password": ""},
            {"local_password": "not-explicitly-saved"},
            {"pairing_code": "must-not-be-used"}, {"repair": True},
            {"device_name": "bad\nname"}, {"device_name": "ü" * 65},
            {"arbitrary_setting": True}, {"repair": "true"},
        ]:
            with self.subTest(changes=changes):
                self.assert_rejected_unchanged(self.payload(**changes))

    def test_bounded_unambiguous_input_and_bad_permissions_are_rejected(self):
        for raw in ['{"repair":false,"repair":true}\n', "x" * 16385 + "\n", "{}", "{}\n{}\n", "[]\n"]:
            with self.subTest(raw=raw[:60]):
                self.assert_rejected_unchanged(raw)
        self.config.chmod(0o644)
        self.assert_rejected_unchanged(self.payload())
        self.assertNotEqual(self.invoke("desktop-snapshot").returncode, 0)

    def test_connected_event_requires_welcome_and_disconnect_turns_it_off(self):
        fixture = peers.NativeSecurity()
        def finish(peer):
            peer.sendall(peers.encoded(b"\x03\xe8", opcode=8))
            self.assertEqual(peers.receive(peer), (8, b"\x03\xe8"))
        result, _ = fixture.run_peer(finish, extra_args=("--status-events",))
        states = [json.loads(line.removeprefix("MCB_STATE "))["state"] for line in result.stdout.splitlines()]
        self.assertEqual(states, ["connecting", "connected", "disconnected", "error"])
        result, _ = fixture.run_peer(finish, welcome=False, extra_args=("--status-events",))
        states = [json.loads(line.removeprefix("MCB_STATE "))["state"] for line in result.stdout.splitlines()]
        self.assertEqual(states, ["connecting", "disconnected", "error"])

    def test_incompatible_welcome_never_reports_connected(self):
        def incompatible(peer):
            peer.sendall(peers.encoded(b'{"type":"welcome","protocol":999}'))
        result, _ = peers.NativeSecurity().run_peer(incompatible, welcome=False, extra_args=("--status-events",))
        states = [json.loads(line.removeprefix("MCB_STATE "))["state"] for line in result.stdout.splitlines()]
        self.assertEqual(states, ["connecting", "disconnected", "error"])


if __name__ == "__main__":
    unittest.main()
