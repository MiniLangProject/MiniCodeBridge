"""Real native connector + owned raw proxy + existing-runtime fixture tests.

All tokens, directories and RPCs are synthetic. No account is accessed and no
real Codex daemon or model is started. Set MCB_NATIVE_CLIENT to the Linux binary.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest

from test_security import encoded, receive


THREAD = "019b0080-1234-7000-8000-0123456789ab"
OTHER = "019b0080-1234-7000-8000-0123456789ac"
TURN = "019b0080-1234-7000-8000-0123456789ad"


def send(peer, value):
    peer.sendall(encoded(json.dumps(value, ensure_ascii=False).encode()))


def take(peer):
    opcode, data = receive(peer, 4 * 1024 * 1024)
    assert opcode == 1, (opcode, data)
    return json.loads(data)


def upgrade(peer, *, portal=False, invalid=False):
    headers = bytearray()
    while b"\r\n\r\n" not in headers:
        chunk = peer.recv(4096)
        assert chunk, "Closed before HTTP upgrade"
        headers.extend(chunk)
        assert len(headers) < 65536
    target = b"/api/agent/connect" if portal else b"/"
    assert headers.startswith(b"GET " + target + b" HTTP/1.1\r\n"), headers
    if not portal:
        assert b"authorization:" not in headers.lower(), "Portal token must not reach local Codex"
    key = next(line.split(b":", 1)[1].strip() for line in bytes(headers).split(b"\r\n")
               if line.lower().startswith(b"sec-websocket-key:"))
    proof = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
    if invalid:
        proof = b"invalid"
    peer.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + proof + b"\r\n\r\n")


def initialize(peer):
    upgrade(peer)
    init = take(peer)
    assert init["method"] == "initialize"
    assert init["params"]["capabilities"] == {"experimentalApi": True, "requiredHumanApproval": True}
    assert init["params"]["clientInfo"]["name"] == "minicodebridge"
    send(peer, {"id": init["id"], "result": {"userAgent": "fixture", "platformOs": "linux"}})
    assert take(peer) == {"method": "initialized"}


def thread_result():
    return {"thread": {"id": THREAD, "cwd": "/remote/original", "projectId": "project_remote",
                       "status": {"type": "active", "activeFlags": ["waitingOnUserInput"]},
                       "environments": [{"environmentId": "remote_fixture", "cwd": "/remote/original"}],
                       "extra": {"private": "do-not-project"}},
            "model": "fixture-model", "permissions": {"private": "do-not-project"}}


@unittest.skipUnless(os.name == "posix" and os.environ.get("MCB_NATIVE_CLIENT"),
                     "Set MCB_NATIVE_CLIENT on Linux to test the actual binary")
class NativeCodex(unittest.TestCase):
    def run_bridge(self, scenario, on_rpc=None, *, services=("codex",), invalid_upgrade=False,
                   missing_proxy=False, on_control=None, timeout=15):
        failures = []
        calls = []
        replies = []
        stop = threading.Event()
        with tempfile.TemporaryDirectory(prefix="mcb-codex-") as temporary:
            directory = Path(temporary)
            # Shell metacharacters and spaces stay one executable argument.
            executable = directory / "codex fixture $(literal)"
            shutil.copyfile(Path(__file__).with_name("codex_proxy_fixture.py"), executable)
            executable.chmod(0o700)
            if missing_proxy:
                executable.unlink()
            socket_path = directory / "runtime socket"
            with socket.socket() as daemon, socket.socket() as portal:
                daemon.bind(("127.0.0.1", 0)); daemon.listen(2); daemon.settimeout(.2)
                socket_path.write_text(json.dumps({"port": daemon.getsockname()[1]}))
                portal.bind(("127.0.0.1", 0)); portal.listen(1); portal.settimeout(timeout)

                def runtime():
                    while not stop.is_set():
                        try:
                            peer, _ = daemon.accept()
                        except socket.timeout:
                            continue
                        try:
                            with peer:
                                peer.settimeout(timeout)
                                if invalid_upgrade:
                                    upgrade(peer, invalid=True)
                                    assert not peer.recv(1), "Invalid upgrade must close proxy"
                                    continue
                                initialize(peer)
                                while not stop.is_set():
                                    try:
                                        opcode, raw = receive(peer, 4 * 1024 * 1024)
                                        if opcode == 10:
                                            if on_control is not None:
                                                on_control(opcode, raw)
                                            continue
                                        self.assertEqual(opcode, 1)
                                        message = json.loads(raw)
                                    except AssertionError as exc:
                                        if "disconnect" in str(exc):
                                            break
                                        raise
                                    if "method" not in message:
                                        replies.append(message)
                                        continue
                                    calls.append(message)
                                    if on_rpc is not None:
                                        result = on_rpc(peer, message)
                                        if result is False:
                                            break
                                        if result is not None:
                                            send(peer, {"id": message["id"], "result": result})
                                    else:
                                        send(peer, {"id": message["id"], "result": {"data": [], "nextCursor": None}})
                        except BaseException as exc:
                            failures.append(exc)
                            break

                def web():
                    try:
                        with portal.accept()[0] as peer:
                            peer.settimeout(timeout)
                            upgrade(peer, portal=True)
                            hello = take(peer)
                            self.assertEqual(hello["type"], "hello")
                            self.assertEqual(hello["services"], list(services))
                            self.assertEqual(hello["version"], "0.1.8")
                            send(peer, {"type": "welcome", "protocol": 1})
                            scenario(peer)
                    except BaseException as exc:
                        failures.append(exc)
                    finally:
                        stop.set()

                workers = [threading.Thread(target=runtime, daemon=True), threading.Thread(target=web, daemon=True)]
                for worker in workers:
                    worker.start()
                config = directory / "agent.json"
                token = "fixture-device-token-not-a-real-credential"
                config.write_text(json.dumps({
                    "format": 1, "server": f"http://127.0.0.1:{portal.getsockname()[1]}",
                    "opencode": "http://127.0.0.1:1" if "opencode" in services else "",
                    "device_id": "fixture_device", "device_token": token, "ca_file": "",
                    "password_env": "MCB_UNUSED_FIXTURE_PASSWORD", "allow_http_loopback": True,
                    "opencode_enabled": "opencode" in services, "codex_enabled": "codex" in services,
                    "codex_executable": str(executable), "codex_socket": str(socket_path),
                })); config.chmod(0o600)
                try:
                    result = subprocess.run([os.environ["MCB_NATIVE_CLIENT"], "connect", "--config", str(config), "--once"],
                                            capture_output=True, text=True, timeout=timeout + 4)
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertNotIn(token, result.stdout + result.stderr)
                finally:
                    stop.set()
                    for worker in workers:
                        worker.join(timeout=3)
                self.assertTrue(all(not worker.is_alive() for worker in workers), "Fixture thread did not finish")
                if failures:
                    raise failures[0]
        return calls, replies

    def rpc(self, peer, method, params, expected=200):
        send(peer, {"type": "codex", "id": "relay_original", "method": method,
                    "params": json.dumps(params, ensure_ascii=False)})
        reply = take(peer)
        self.assertEqual(reply["type"], "response")
        self.assertEqual(reply["id"], "relay_original")
        self.assertEqual(reply["status"], expected, reply)
        return json.loads(reply["body"])

    def test_existing_runtime_remote_context_and_projected_catalog(self):
        def backend(peer, message):
            if message["method"] == "project/list":
                return {"data": [{"id": "project_remote", "name": "Remote project", "roots": [{"path": "/remote/original"}],
                                  "metadata": {"credential": "must-stay-local"}}], "nextCursor": None}
            if message["method"] == "thread/read":
                return thread_result()
            if message["method"] == "thread/resume":
                self.assertEqual(message["params"], {"threadId": THREAD, "excludeTurns": True})
                return thread_result()
            if message["method"] == "turn/start":
                self.assertEqual(set(message["params"]), {"threadId", "input"})
                return {"turn": {"id": TURN, "status": "inProgress", "items": []}}
            if message["method"] == "turn/interrupt":
                return {}
            raise AssertionError(message)

        def web(peer):
            status = self.rpc(peer, "bridge/status", {})
            self.assertTrue(status["connected"])
            projects = self.rpc(peer, "project/list", {})
            self.assertEqual(projects["data"][0]["id"], "project_remote")
            self.assertNotIn("metadata", projects["data"][0])
            restored = self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
            self.assertEqual(restored["thread"]["environments"][0]["environmentId"], "remote_fixture")
            self.assertNotIn("permissions", restored)
            self.assertNotIn("extra", restored["thread"])
            self.rpc(peer, "turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "Grüße 🌍"}]})
            self.rpc(peer, "turn/interrupt", {"threadId": THREAD, "turnId": TURN})

        calls, _ = self.run_bridge(web, backend, services=("opencode", "codex"))
        self.assertEqual([x["method"] for x in calls], ["project/list", "thread/read", "thread/resume", "thread/read", "turn/start", "turn/interrupt"])

    def test_questions_bind_original_id_thread_values_and_resolved_state(self):
        question = {"threadId": THREAD, "turnId": TURN, "itemId": "tool_question",
                    "questions": [{"id": "destination", "header": "Project", "question": "Where?",
                                   "options": [{"label": "Original", "description": "Use original"}], "isOther": False}]}

        def backend(peer, message):
            if message["method"] == "thread/resume":
                send(peer, {"id": 71, "method": "item/tool/requestUserInput", "params": question})
                # Both IDs coexist; numeric 71 and string "71" are distinct.
                send(peer, {"id": "71", "method": "item/commandExecution/requestApproval", "params": {
                    "threadId": THREAD, "turnId": TURN, "itemId": "tool_command", "command": "echo fixture",
                    "availableDecisions": ["accept", "decline", "cancel"]}})
                return thread_result()
            if message["method"] == "thread/read":
                send(peer, {"method": "serverRequest/resolved", "params": {"threadId": THREAD, "requestId": "71"}})
                return thread_result()
            raise AssertionError(message)

        def web(peer):
            self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
            pending = self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})["data"]
            self.assertEqual(len(pending), 2)
            question_token, command_token = [item["requestId"] for item in pending]
            self.assertNotEqual(question_token, command_token)
            self.assertEqual(self.rpc(peer, "bridge/requests/list", {"threadId": OTHER})["data"], [])
            answer = {"answers": {"destination": {"answers": ["Original"]}}}
            self.rpc(peer, "bridge/requests/respond", {"threadId": OTHER, "requestId": question_token, "response": answer}, 409)
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": question_token,
                     "response": {"answers": {"destination": {"answers": ["invented"]}}}}, 400)
            delivered = self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": question_token, "response": answer})
            self.assertEqual(delivered["delivery"], "sent")
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": question_token, "response": answer}, 409)
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": command_token,
                     "response": {"decision": "acceptForSession"}}, 403)
            self.rpc(peer, "thread/read", {"threadId": THREAD, "includeTurns": False})
            self.assertEqual(self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})["data"], [])
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": command_token,
                     "response": {"decision": "accept"}}, 409)

        _, replies = self.run_bridge(web, backend)
        self.assertEqual(replies, [{"id": 71, "result": {"answers": {"destination": {"answers": ["Original"]}}}}])

    def test_new_chat_requires_local_environment_preflight_and_explicit_target(self):
        starts = []

        def backend(peer, message):
            if message["method"] == "environment/status":
                self.assertEqual(message["params"], {"environmentId": "local"})
                return {"status": "ready"}
            if message["method"] == "thread/start":
                starts.append(message["params"])
                result = thread_result()
                result["thread"]["cwd"] = "/local/work"
                result["thread"]["environments"] = [{"environmentId": "local", "cwd": "/local/work", "runtimeWorkspaceRoots": []}]
                return result
            raise AssertionError(message)

        def web(peer):
            for denied in ({}, {"cwd": "relative"}, {"cwd": "//remote/share"},
                           {"cwd": "/local/work", "environments": []},
                           {"cwd": "/local/work", "approvalPolicy": "never"}):
                self.rpc(peer, "thread/start", denied, 403)
            self.rpc(peer, "thread/start", {"cwd": "/local/work", "projectId": "project_remote"})

        self.run_bridge(web, backend)
        self.assertEqual(starts, [{"cwd": "/local/work", "projectId": "project_remote",
                                  "environments": [{"environmentId": "local", "cwd": "/local/work"}]}])

    def test_unavailable_local_environment_never_starts_in_default_remote(self):
        def backend(peer, message):
            self.assertEqual(message["method"], "environment/status")
            return {"status": "unknown", "error": "private local detail"}

        def web(peer):
            failure = self.rpc(peer, "thread/start", {"cwd": "/local/work"}, 503)
            self.assertEqual(failure["delivery"], "not_sent")
            self.assertNotIn("private", json.dumps(failure))

        calls, _ = self.run_bridge(web, backend)
        self.assertEqual(len(calls), 1)

    def test_forbidden_rpc_never_reaches_process(self):
        def web(peer):
            for method, params in [
                ("account/read", {}), ("command/exec", {"command": ["sh"]}),
                ("config/write", {"value": "never"}),
                ("thread/resume", {"threadId": THREAD, "cwd": "/copy"}),
                ("thread/resume", {"threadId": THREAD, "environments": []}),
                ("turn/start", {"threadId": THREAD, "input": [{"type": "image", "url": "file:///secret"}]}),
            ]:
                self.rpc(peer, method, params, 403)
            send(peer, {"type": "request", "id": "open_disabled", "method": "GET", "path": "/api/info", "body": None})
            self.assertEqual(take(peer)["status"], 503)

        calls, _ = self.run_bridge(web)
        self.assertEqual(calls, [])

    def test_invalid_proxy_upgrade_is_not_a_connected_service(self):
        def web(peer):
            result = self.rpc(peer, "bridge/status", {})
            self.assertFalse(result["connected"])

        self.run_bridge(web, invalid_upgrade=True)

    def test_missing_codex_is_unavailable_without_starting_another_runtime(self):
        def web(peer):
            self.assertFalse(self.rpc(peer, "bridge/status", {})["connected"])
            result = self.rpc(peer, "thread/list", {}, 503)
            self.assertEqual(result["delivery"], "not_sent")

        calls, _ = self.run_bridge(web, missing_proxy=True)
        self.assertEqual(calls, [])

    def test_partial_callback_frames_and_pending_projection(self):
        def backend(peer, message):
            if message["method"] == "thread/read":
                return thread_result()
            self.assertEqual(message["method"], "thread/resume")
            send(peer, {"id": message["id"], "result": thread_result()})
            callback = {"id": "approval_original", "method": "item/commandExecution/requestApproval", "params": {
                "threadId": THREAD, "turnId": TURN, "itemId": "tool_command", "command": "echo fixture",
                "availableDecisions": ["accept", "acceptForSession", "decline", "cancel"],
                "_meta": {"token": "must-stay-local"}, "privateCapability": "must-stay-local"}}
            raw = json.dumps(callback).encode()
            cut = len(raw) // 2
            peer.sendall(encoded(raw[:cut], final=False))
            time.sleep(.3)
            peer.sendall(encoded(raw[cut:], opcode=0))

        def web(peer):
            self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
            pending = []
            for attempt in range(10):
                pending = self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})["data"]
                if pending:
                    break
                time.sleep(.02)
            self.assertEqual(len(pending), 1)
            self.assertNotIn("must-stay-local", json.dumps(pending))
            self.assertEqual(pending[0]["params"]["availableDecisions"], ["accept", "decline", "cancel"])
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": pending[0]["requestId"],
                     "response": {"decision": "accept"}})
            # A synchronous RPC proves the pending reply reached the fixture.
            self.assertTrue(self.rpc(peer, "bridge/status", {})["connected"])
            time.sleep(.05)

        _, replies = self.run_bridge(web, backend)
        self.assertEqual(replies, [{"id": "approval_original", "result": {"decision": "accept"}}])

    def test_reconnect_replay_gets_fresh_token_and_old_token_cannot_answer(self):
        def backend(peer, message):
            if message["method"] == "thread/read":
                return thread_result()
            if message["method"] == "thread/resume":
                send(peer, {"id": "pending_original", "method": "item/fileChange/requestApproval", "params": {
                    "threadId": THREAD, "turnId": TURN, "itemId": "tool_file", "reason": "Fixture change"}})
                return thread_result()
            if message["method"] == "model/list":
                return False
            raise AssertionError(message)

        def web(peer):
            def token():
                self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
                return self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})["data"][0]["requestId"]
            previous = token()
            self.rpc(peer, "model/list", {}, 502)
            current = token()
            self.assertNotEqual(current, previous)
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": previous,
                     "response": {"decision": "accept"}}, 409)
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": current,
                     "response": {"decision": "decline"}})
            time.sleep(.05)

        _, replies = self.run_bridge(web, backend)
        self.assertEqual(replies, [{"id": "pending_original", "result": {"decision": "decline"}}])

    def test_idle_ping_drain_keeps_pending_token_and_connection(self):
        pong = threading.Event()
        ping_requested = threading.Event()
        def backend(peer, message):
            if message["method"] == "thread/read":
                return thread_result()
            if message["method"] == "thread/resume":
                send(peer, {"id": "approval", "method": "item/fileChange/requestApproval", "params": {
                    "threadId": THREAD, "turnId": TURN, "itemId": "tool_file", "reason": "Fixture"}})
                return thread_result()
            if message["method"] == "model/list":
                send(peer, {"id": message["id"], "result": {"data": []}})
                peer.sendall(encoded(b"still-here", opcode=9))
                ping_requested.set()
                return None
            raise AssertionError(message)

        def control(opcode, payload):
            self.assertEqual(payload, b"still-here")
            pong.set()

        def web(peer):
            self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
            original = self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})["data"][0]["requestId"]
            self.rpc(peer, "model/list", {})
            self.assertTrue(ping_requested.wait(1))
            for attempt in range(10):
                result = self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})
                self.assertEqual(result["data"][0]["requestId"], original)
                if pong.wait(.02):
                    break
            self.assertTrue(pong.is_set(), "Daemon did not receive Pong")
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": original,
                     "response": {"decision": "decline"}})
            time.sleep(.05)

        _, replies = self.run_bridge(web, backend, on_control=control)
        self.assertEqual(replies, [{"id": "approval", "result": {"decision": "decline"}}])

    def test_mutation_disconnect_has_unknown_delivery_and_is_not_replayed(self):
        def backend(peer, message):
            if message["method"] in ("thread/read", "thread/resume"):
                return thread_result()
            self.assertEqual(message["method"], "turn/start")
            return False

        def web(peer):
            self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
            result = self.rpc(peer, "turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "one attempt"}]}, 502)
            self.assertEqual(result["delivery"], "unknown")
            self.assertTrue(self.rpc(peer, "bridge/status", {})["connected"])

        calls, _ = self.run_bridge(web, backend)
        self.assertEqual([x["method"] for x in calls].count("turn/start"), 1)

    def test_cold_history_is_readable_but_cannot_resume_or_start_a_turn(self):
        def backend(peer, message):
            if message["method"] == "thread/read":
                result = thread_result()
                result["thread"]["environments"] = None
                return result
            if message["method"] == "thread/turns/list":
                return {"data": [{"id": TURN, "status": "completed", "items": []}], "nextCursor": None}
            raise AssertionError("Cold mutation reached runtime: " + message["method"])

        def web(peer):
            history = self.rpc(peer, "thread/turns/list", {"threadId": THREAD, "itemsView": "full"})
            self.assertEqual(history["data"][0]["id"], TURN)
            for method, params in [
                ("thread/resume", {"threadId": THREAD, "excludeTurns": True}),
                ("turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "continue"}]}),
                ("turn/steer", {"threadId": THREAD, "expectedTurnId": TURN, "input": [{"type": "text", "text": "steer"}]}),
            ]:
                result = self.rpc(peer, method, params, 409)
                self.assertEqual(result["error"], "codex_thread_requires_local_resume")

        calls, _ = self.run_bridge(web, backend)
        self.assertTrue(all(x["method"] in ("thread/read", "thread/turns/list") for x in calls))

    def test_resume_race_and_changed_workspace_do_not_authorize_turns(self):
        changed = False
        def backend(peer, message):
            nonlocal changed
            result = thread_result()
            if message["method"] == "thread/resume":
                changed = True
            if changed:
                result["thread"]["environments"] = [{"environmentId": "local", "cwd": "/local/fallback", "runtimeWorkspaceRoots": []}]
            self.assertIn(message["method"], ("thread/read", "thread/resume"))
            return result

        def web(peer):
            self.assertEqual(self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True}, 409)["error"], "codex_thread_context_changed")
            self.rpc(peer, "turn/start", {"threadId": THREAD, "input": [{"type": "text", "text": "must not run"}]}, 409)

        calls, _ = self.run_bridge(web, backend)
        self.assertNotIn("turn/start", [x["method"] for x in calls])

    def test_same_rpc_id_with_changed_command_invalidates_stale_approval(self):
        def backend(peer, message):
            if message["method"] == "thread/read":
                return thread_result()
            if message["method"] == "thread/resume":
                send(peer, {"id": "approval", "method": "item/commandExecution/requestApproval", "params": {
                    "threadId": THREAD, "turnId": TURN, "itemId": "tool_command", "command": "echo original"}})
                return thread_result()
            if message["method"] == "model/list":
                send(peer, {"id": "approval", "method": "item/commandExecution/requestApproval", "params": {
                    "threadId": THREAD, "turnId": TURN, "itemId": "tool_command", "command": "echo changed"}})
                return {"data": []}
            raise AssertionError(message)

        def web(peer):
            self.rpc(peer, "thread/resume", {"threadId": THREAD, "excludeTurns": True})
            token = self.rpc(peer, "bridge/requests/list", {"threadId": THREAD})["data"][0]["requestId"]
            self.rpc(peer, "model/list", {}, 502)
            self.rpc(peer, "bridge/requests/respond", {"threadId": THREAD, "requestId": token,
                     "response": {"decision": "accept"}}, 409)

        _, replies = self.run_bridge(web, backend)
        self.assertEqual(replies, [])

    def test_settings_enable_codex_without_replacing_pairing(self):
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "agent.json"
            old = {"format": 1, "server": "https://portal.example", "opencode": "http://127.0.0.1:4096",
                   "device_id": "original_device", "device_token": "fixture-original-pairing-credential",
                   "ca_file": "", "password_env": "OPENCODE_PASSWORD", "allow_http_loopback": False,
                   "name": "Original PC", "local_password": "fixture-local-password"}
            config.write_text(json.dumps(old)); config.chmod(0o600)
            def execute(*args):
                return subprocess.run([os.environ["MCB_NATIVE_CLIENT"], *args, "--config", str(config)],
                                      capture_output=True, text=True, timeout=5)
            enabled = execute("configure", "--codex", "--codex-executable", "/opt/codex/bin/codex", "--codex-socket", "/tmp/runtime.sock")
            self.assertEqual(enabled.returncode, 0, enabled.stdout + enabled.stderr)
            saved = json.loads(config.read_text())
            for key, value in old.items():
                self.assertEqual(saved[key], value, key)
            self.assertTrue(saved["opencode_enabled"])
            self.assertTrue(saved["codex_enabled"])
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)
            self.assertEqual(execute("configure", "--no-opencode").returncode, 0)
            before_invalid = config.read_bytes()
            self.assertEqual(execute("configure", "--no-codex").returncode, 1)
            self.assertEqual(config.read_bytes(), before_invalid)
            self.assertEqual(execute("configure", "--codex-executable", "C:relative.exe").returncode, 1)
            self.assertEqual(config.read_bytes(), before_invalid)
            snapshot = execute("desktop-snapshot")
            self.assertEqual(snapshot.returncode, 0, snapshot.stdout)
            visible = json.loads(snapshot.stdout)
            self.assertEqual(visible["codex_executable"], "/opt/codex/bin/codex")
            self.assertFalse(visible["opencode_enabled"])
            self.assertNotIn("fixture-original", snapshot.stdout)
            self.assertNotIn("fixture-local", snapshot.stdout)


if __name__ == "__main__":
    unittest.main()
