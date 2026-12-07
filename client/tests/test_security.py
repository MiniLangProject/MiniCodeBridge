"""Adversarial peer checks against the actual native connector, without Flask.

Run with MCB_NATIVE_CLIENT set to the freshly built Linux executable. The fake
portal intentionally bypasses the server allowlist to exercise independent
connector enforcement. All services and credentials are synthetic and local.
"""
from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path


def exact(peer, count):
    result = bytearray()
    while len(result) < count:
        part = peer.recv(count - len(result))
        if not part:
            raise AssertionError("Unexpected native client disconnect")
        result.extend(part)
    return bytes(result)


def receive(peer, maximum=8192):
    first, second = exact(peer, 2)
    assert second & 128, "Every connector frame must be masked"
    size = second & 127
    if size == 126:
        size = struct.unpack("!H", exact(peer, 2))[0]
    elif size == 127:
        size = struct.unpack("!Q", exact(peer, 8))[0]
    assert size <= maximum
    mask = exact(peer, 4)
    return first & 15, bytes(value ^ mask[i % 4] for i, value in enumerate(exact(peer, size)))


def encoded(payload, opcode=1, final=True):
    flag = opcode | (128 if final else 0)
    if len(payload) < 126:
        prefix = bytes([flag, len(payload)])
    elif len(payload) < 65536:
        prefix = bytes([flag, 126]) + struct.pack("!H", len(payload))
    else:
        prefix = bytes([flag, 127]) + struct.pack("!Q", len(payload))
    return prefix + payload


@unittest.skipUnless(os.name == "posix" and os.environ.get("MCB_NATIVE_CLIENT"),
                     "Set MCB_NATIVE_CLIENT on Linux to test the actual binary")
class NativeSecurity(unittest.TestCase):
    @unittest.skipUnless(shutil.which("strace"), "Install strace to observe Linux durability syscalls")
    def test_pair_synchronizes_file_and_renamed_parent_directory(self):
        class Portal(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                payload = json.dumps({"device_id": "fixture_device",
                                      "device_token": "fixture-pairing-credential-for-storage-test"}).encode()
                self.send_response(201)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Portal) as portal, tempfile.TemporaryDirectory() as temporary:
            thread = threading.Thread(target=portal.serve_forever, daemon=True)
            thread.start()
            config = Path(temporary) / "private" / "agent.json"
            trace = Path(temporary) / "storage.trace"
            try:
                result = subprocess.run([
                    "strace", "-yy", "-o", str(trace), "-e", "trace=open,openat,fsync,rename",
                    os.environ["MCB_NATIVE_CLIENT"], "pair", "--server", f"http://127.0.0.1:{portal.server_port}",
                    "--code", "fixture-code", "--name", "Fixture", "--opencode", "http://127.0.0.1:1",
                    "--config", str(config), "--allow-http-loopback",
                ], capture_output=True, text=True, timeout=12)
                if "ptrace" in result.stderr and "Operation not permitted" in result.stderr:
                    self.skipTest("Host does not permit strace")
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual(config.stat().st_mode & 0o777, 0o600)
                self.assertEqual(json.loads(config.read_text())["device_id"], "fixture_device")
                calls = trace.read_text()
                file_sync = re.search(r"fsync\(\d+<" + re.escape(str(config)) + r"\.tmp-[^>]+>\)\s+= 0", calls)
                rename = re.search(r"rename\([^\n]+" + re.escape(str(config)) + r'"\)\s+= 0', calls)
                directory_sync = re.search(r"fsync\(\d+<" + re.escape(str(config.parent)) + r">\)\s+= 0", calls)
                self.assertIsNotNone(file_sync, calls)
                self.assertIsNotNone(rename, calls)
                self.assertIsNotNone(directory_sync, calls)
                self.assertLess(file_sync.start(), rename.start())
                self.assertLess(rename.start(), directory_sync.start())
                self.assertEqual(list(config.parent.glob("*.tmp-*")), [])
            finally:
                portal.shutdown()
                thread.join()

    def run_peer(self, exchange, *, opencode_port=1, welcome=True, timeout=12, extra_args=()):
        failures = []
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(timeout)
            port = listener.getsockname()[1]

            def serve():
                try:
                    with listener.accept()[0] as peer:
                        peer.settimeout(timeout)
                        headers = bytearray()
                        while b"\r\n\r\n" not in headers:
                            chunk = peer.recv(4096)
                            assert chunk, "Connector closed before handshake"
                            headers.extend(chunk)
                            assert len(headers) < 65536
                        key = next(line.split(b":", 1)[1].strip() for line in bytes(headers).split(b"\r\n")
                                   if line.lower().startswith(b"sec-websocket-key:"))
                        proof = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
                        peer.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + proof + b"\r\n\r\n")
                        kind, hello = receive(peer)
                        self.assertEqual(kind, 1)
                        self.assertEqual(json.loads(hello)["type"], "hello")
                        if welcome:
                            peer.sendall(encoded(b'{"type":"welcome","protocol":1}'))
                        exchange(peer)
                except BaseException as exc:
                    failures.append(exc)

            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            with tempfile.TemporaryDirectory() as temporary:
                config = Path(temporary) / "agent.json"
                token = "fixture-device-token-not-a-real-credential"
                config.write_text(json.dumps({
                    "format": 1, "server": f"http://127.0.0.1:{port}",
                    "opencode": f"http://127.0.0.1:{opencode_port}",
                    "device_id": "fixture_device", "device_token": token,
                    "ca_file": "", "password_env": "MCB_SECURITY_TEST_UNUSED_PASSWORD",
                    "allow_http_loopback": True,
                }))
                config.chmod(0o600)
                started = time.monotonic()
                result = subprocess.run([os.environ["MCB_NATIVE_CLIENT"], "connect", "--config", str(config), "--once", *extra_args],
                                        capture_output=True, text=True, timeout=timeout + 3)
                duration = time.monotonic() - started
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertNotIn(token, result.stdout + result.stderr)
            thread.join(timeout=timeout)
            self.assertFalse(thread.is_alive(), "Peer fixture did not finish")
            if failures:
                raise failures[0]
            return result, duration

    def test_request_schemas_hold_when_portal_validation_is_bypassed(self):
        observed = []

        class OpenCode(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                observed.append((self.path, body))
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                pass

        denied = [
            ("/api/session", {"permissions": [{"permission": "*", "action": "allow"}]}),
            ("/api/session", {"agent": "privileged"}),
            ("/api/session", {"location": {"directory": "/work", "type": "remote"}}),
            ("/session", {"permission": {"bash": "allow"}}),
            ("/api/session/s/prompt", {"text": "hello", "system": "override"}),
            ("/api/session/s/prompt", {"text": "hello", "tools": {"bash": True}}),
            ("/api/session/s/prompt", {"text": "hello", "id": "ses_other"}),
            ("/api/session/s/prompt", {"text": "hello", "id": None}),
            ("/session/s/prompt_async", {"parts": [{"type": "file", "url": "file:///secret"}]}),
            ("/session/s/prompt_async", {"parts": [{"type": "text", "text": "hello", "synthetic": True}]}),
            ("/session/s/message", {"parts": [{"type": "text", "text": "hello"}], "model": {"providerID": "p", "modelID": "m", "headers": {"key": "secret"}}}),
            ("/session/s/abort", {"resume": True}),
            ("/api/session", None),
            ("/api/session/s/prompt", {"text": ""}),
        ]
        accepted = [
            ("/api/session", {}),
            ("/api/session", {"title": "Original title", "location": {"directory": "C:\\Work"}}),
            ("/session?directory=%2Fwork", {"title": "Local title"}),
            ("/api/session/s/prompt", {"text": "First line\nGrüße 🌍", "id": "msg_original"}),
            ("/session/s/prompt_async?directory=%2Fwork", {"parts": [{"type": "text", "text": "Hello"}], "model": {"providerID": "p", "modelID": "m"}, "variant": "fast", "messageID": "msg_original"}),
            ("/api/session/s/interrupt?resume=false", None),
            ("/session/s/abort", {}),
        ]
        invalid_queries = ["/api/session/s/interrupt?resume=true", "/api/session?resume=false",
                           "/api/session/s/prompt?directory=%2Fwork", "/session?project=other"]
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), OpenCode) as upstream:
            thread = threading.Thread(target=upstream.serve_forever, daemon=True)
            thread.start()

            def exchange(peer):
                def request(path, body, expected, raw=False):
                    wire_body = body if raw or body is None else json.dumps(body, ensure_ascii=False)
                    payload = json.dumps({"type": "request", "id": "request_1", "method": "POST", "path": path, "body": wire_body}).encode()
                    peer.sendall(encoded(payload))
                    kind, reply = receive(peer)
                    self.assertEqual(kind, 1)
                    self.assertEqual(json.loads(reply)["status"], expected, path)

                for path, body in denied:
                    request(path, body, 400)
                request("/api/session", '{"title":"safe","\\u0074itle":"other"}', 400, True)
                for path in invalid_queries:
                    request(path, {}, 403)
                for path, body in accepted:
                    request(path, body, 200)

            try:
                self.run_peer(exchange, opencode_port=upstream.server_port)
            finally:
                upstream.shutdown()
                thread.join()
        self.assertEqual(len(observed), len(accepted), "Denied requests must never reach local OpenCode")
        for actual, expected in zip(observed, accepted):
            self.assertEqual(actual[0], expected[0])
            self.assertEqual(json.loads(actual[1]) if actual[1] else None, expected[1])

    def test_automation_policy_holds_when_portal_validation_is_bypassed(self):
        observed = []
        base = "/api/experimental/automation"

        class OpenCode(http.server.BaseHTTPRequestHandler):
            def forward(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                observed.append((self.command, self.path, body))
                record = {"id": "aut_original", "status": "paused" if self.path.endswith("/pause") else "active"}
                payload = json.dumps({"data": [record] if self.path.split("?")[0] == base else record}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = forward
            do_POST = forward
            do_PATCH = forward
            do_DELETE = forward

            def log_message(self, *args):
                pass

        accepted = [
            ("GET", base + "?directory=C%3A%5CWork%20Files&sessionID=ses_original", None),
            ("GET", base + "/aut_original", None),
            ("POST", base + "/aut_original/pause", None),
            ("POST", base + "/aut_original/resume", "{}"),
        ]
        denied = [
            ("GET", base + "?limit=50", None, 403),
            ("GET", base + "?sessionID=ses_one&%73essionID=ses_two", None, 403),
            ("GET", base + "/aut_original?directory=%2Fwork", None, 403),
            ("GET", base + "/aut_%61", None, 403),
            ("GET", base + "/aut_original", "{}", 400),
            ("GET", "/api/session?sessionID=ses_original", None, 403),
            ("POST", base, "{}", 403),
            ("POST", base + "/aut_original/run", None, 403),
            ("PATCH", base + "/aut_original", "{}", 403),
            ("DELETE", base + "/aut_original", None, 403),
            ("POST", base + "/aut_original/pause", '{"prompt":"replace"}', 400),
            ("POST", base + "/aut_original/resume", '{"x":0,"\\u0078":1}', 400),
            ("POST", base + "/aut_original/pause?sessionID=ses_other", None, 403),
        ]
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), OpenCode) as upstream:
            thread = threading.Thread(target=upstream.serve_forever, daemon=True)
            thread.start()

            def exchange(peer):
                cases = denied + [(method, path, body, 200) for method, path, body in accepted]
                for index, (method, path, body, expected) in enumerate(cases):
                    request_id = f"automation_{index}"
                    payload = json.dumps({"type": "request", "id": request_id, "method": method,
                                          "path": path, "body": body}).encode()
                    peer.sendall(encoded(payload))
                    kind, raw_reply = receive(peer)
                    self.assertEqual(kind, 1)
                    reply = json.loads(raw_reply)
                    self.assertEqual(reply["id"], request_id)
                    self.assertEqual(reply["status"], expected, path)
                    if expected == 200:
                        document = json.loads(reply["body"])["data"]
                        record = document[0] if isinstance(document, list) else document
                        self.assertEqual(record["id"], "aut_original")

            try:
                self.run_peer(exchange, opencode_port=upstream.server_port)
            finally:
                upstream.shutdown()
                thread.join()
        self.assertEqual(observed, [(method, path, (body or "").encode()) for method, path, body in accepted],
                         "Only the four explicitly exposed operations may reach local OpenCode")

    def test_fragment_growth_preserves_utf8_and_interleaved_ping(self):
        # A long rejected path avoids involving an upstream service; the full
        # request still has to be assembled/decoded before the 403 is possible.
        payload = json.dumps({"type": "request", "id": "request_1", "method": "GET",
                              "path": "/forbidden", "body": "Grüße 🌍\n" * 20000}, ensure_ascii=False).encode()

        def exchange(peer):
            pieces = [payload[i:i + 257] for i in range(0, len(payload), 257)]
            for index, piece in enumerate(pieces):
                peer.sendall(encoded(piece, 1 if index == 0 else 0, index == len(pieces) - 1))
                if index == 10:
                    peer.sendall(encoded(b"probe", 9))
                    self.assertEqual(receive(peer), (10, b"probe"))
            kind, reply = receive(peer)
            self.assertEqual(kind, 1)
            self.assertEqual(json.loads(reply)["status"], 403)

        self.run_peer(exchange)

    def test_empty_continuation_flood_is_bounded(self):
        def exchange(peer):
            peer.sendall(encoded(b"", 1, False) + encoded(b"", 0, False) * 4096)
            self.assertEqual(peer.recv(1), b"")

        result, _ = self.run_peer(exchange)
        self.assertIn("fragment count exceeds limit", result.stdout)

    def test_oversized_declared_frame_is_rejected_before_payload(self):
        def exchange(peer):
            peer.sendall(bytes([129, 127]) + struct.pack("!Q", 8388609))
            self.assertEqual(peer.recv(1), b"")

        result, _ = self.run_peer(exchange)
        self.assertIn("message exceeds limit", result.stdout)

    def test_invalid_close_reason_is_not_echoed(self):
        def exchange(peer):
            peer.sendall(encoded(b"\x03\xe8\xc0\x80", 8))
            self.assertEqual(peer.recv(1), b"")

        result, _ = self.run_peer(exchange)
        self.assertIn("invalid WebSocket close reason", result.stdout)

    def test_ping_does_not_leave_short_idle_timeout(self):
        def exchange(peer):
            peer.sendall(encoded(b"probe", 9))
            self.assertEqual(receive(peer), (10, b"probe"))
            time.sleep(6)
            peer.sendall(encoded(b'{"type":"ping"}'))
            self.assertEqual(json.loads(receive(peer)[1]), {"type": "heartbeat"})

        self.run_peer(exchange)

    def test_fragment_trickle_cannot_extend_message_deadline(self):
        def exchange(peer):
            peer.sendall(encoded(b"{", 1, False))
            peer.settimeout(0.25)
            stopped = time.monotonic() + 18
            while time.monotonic() < stopped:
                try:
                    peer.sendall(encoded(b"", 0, False))
                    data = peer.recv(1)
                    self.assertEqual(data, b"")
                    return
                except socket.timeout:
                    continue
                except (BrokenPipeError, ConnectionResetError):
                    return
            self.fail("Fragment trickle kept the connector occupied beyond its deadline")

        _, duration = self.run_peer(exchange, timeout=22)
        self.assertLess(duration, 18)


if __name__ == "__main__":
    unittest.main()
