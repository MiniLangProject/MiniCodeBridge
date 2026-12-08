#!/usr/bin/env python3
"""Test-only replacement for the real `codex app-server proxy` executable.

It copies raw control-socket bytes, just like Codex's documented proxy. This
lets the actual MiniLang connector own and verify the WebSocket protocol.
It never starts an app server, reads an account, or invokes a model.
"""
import os
import json
import selectors
import socket
import sys

if len(sys.argv) != 5 or sys.argv[1:4] != ["app-server", "proxy", "--sock"]:
    raise SystemExit(64)

# The host runner may forbid AF_UNIX. Codex owns the real Unix/Windows socket
# connection; our connector only sees pipes. A synthetic loopback daemon gives
# this test the same raw pipe protocol without depending on AF_UNIX permission.
with open(sys.argv[4], encoding="utf-8") as source:
    endpoint = json.load(source)
peer = socket.create_connection(("127.0.0.1", endpoint["port"]))
selector = selectors.DefaultSelector()
selector.register(0, selectors.EVENT_READ)
selector.register(peer, selectors.EVENT_READ)

while True:
    for key, _ in selector.select():
        if key.fileobj == 0:
            data = os.read(0, 65536)
            if not data:
                raise SystemExit(0)
            peer.sendall(data)
        else:
            data = peer.recv(65536)
            if not data:
                raise SystemExit(0)
            while data:
                count = os.write(1, data)
                data = data[count:]
