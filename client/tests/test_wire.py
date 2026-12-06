"""Exercise native WebSocket masking, fragmentation and interleaved Ping/Pong.

MCB_NATIVE_CLIENT=/absolute/path/to/agent python -m unittest discover -s client/tests
Uses a synthetic protected Linux configuration and a loopback-only wire fixture.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path


def exact(peer, count):
    result = b""
    while len(result) < count:
        part = peer.recv(count - len(result))
        if not part:
            raise AssertionError("Unexpected native client disconnect")
        result += part
    return result


def frame(peer):
    first, second = exact(peer, 2)
    assert second & 128, "Every client frame must be masked"
    size = second & 127
    if size == 126:
        size = struct.unpack("!H", exact(peer, 2))[0]
    elif size == 127:
        size = struct.unpack("!Q", exact(peer, 8))[0]
    assert size <= 8192
    mask = exact(peer, 4)
    payload = exact(peer, size)
    return first & 15, bytes(value ^ mask[index % 4] for index, value in enumerate(payload))


@unittest.skipUnless(os.name == "posix" and os.environ.get("MCB_NATIVE_CLIENT"),
                     "Set MCB_NATIVE_CLIENT on Linux to test the actual binary")
class NativeWebSocketWire(unittest.TestCase):
    def test_fragmented_welcome_with_interleaved_ping(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(8)
        port = listener.getsockname()[1]
        failures = []

        def server():
            try:
                with listener.accept()[0] as peer:
                    peer.settimeout(8)
                    headers = b""
                    while b"\r\n\r\n" not in headers:
                        headers += peer.recv(4096)
                        assert len(headers) < 65536
                    request = headers.decode("ascii")
                    key = next(line.split(":", 1)[1].strip() for line in request.split("\r\n")
                               if line.lower().startswith("sec-websocket-key:"))
                    accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
                    peer.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
                    opcode, payload = frame(peer)
                    self.assertEqual(opcode, 1)
                    self.assertEqual(json.loads(payload)["type"], "hello")
                    welcome = b'{"type":"welcome","protocol":1}'
                    peer.sendall(bytes([1, 8]) + welcome[:8] + bytes([137, 5]) + b"probe" + bytes([128, len(welcome) - 8]) + welcome[8:])
                    self.assertEqual(frame(peer), (10, b"probe"))
                    peer.sendall(b"\x88\x02\x03\xe8")
                    self.assertEqual(frame(peer), (8, b"\x03\xe8"))
            except BaseException as exc:
                failures.append(exc)
            finally:
                listener.close()

        thread = threading.Thread(target=server, daemon=True)
        thread.start()
        with tempfile.TemporaryDirectory() as temporary:
            config = Path(temporary) / "agent.json"
            token = "fixture-device-token-never-log-this"
            config.write_text(json.dumps({
                "format": 1, "server": f"http://localhost:{port}",
                "opencode": "http://127.0.0.1:1", "device_id": "fixture_device",
                "device_token": token, "ca_file": "", "password_env": "OPENCODE_PASSWORD",
                "allow_http_loopback": True,
            }))
            config.chmod(0o600)
            result = subprocess.run([os.environ["MCB_NATIVE_CLIENT"], "connect", "--config", str(config), "--once"],
                                    capture_output=True, text=True, timeout=12)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertNotIn(token, result.stdout + result.stderr)
        thread.join(timeout=9)
        self.assertFalse(thread.is_alive(), "Wire fixture did not finish")
        if failures:
            raise failures[0]


if __name__ == "__main__":
    unittest.main()
