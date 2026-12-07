"""Local browser acceptance fixture; never talks to a user's OpenCode.

Run from the repository with npm run test:browser after installing the Python
requirements and a Playwright Chromium browser. See README.md in this directory.
"""
import json
import os
import sys
import subprocess
import tempfile
import threading
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from flask import jsonify, request
from werkzeug.serving import WSGIRequestHandler, make_server
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "server"))

from minicodebridge import create_app, db
from minicodebridge.bridge import AgentConnection


class QuietHandler(WSGIRequestHandler):
    def log(self, *args, **kwargs):
        pass


class FixtureSocket:
    def __init__(self):
        self.on_send = None

    def send(self, value):
        self.on_send(json.loads(value))

    def close(self, **kwargs):
        pass


with tempfile.TemporaryDirectory(prefix="mcb-browser-") as temporary:
    app = create_app({
        "SECRET_KEY": "temporary-browser-fixture-secret-over-32-characters",
        "DATABASE": str(Path(temporary) / "test.sqlite3"),
        "ALLOW_HTTP": True, "TESTING": True, "RPC_TIMEOUT": 3,
    })
    @app.get("/_fixture")
    def fixture_state():
        return jsonify(devices=devices, records=records)

    @app.post("/_fixture")
    def fixture_change():
        value = request.get_json()
        item = devices[value.get("device", "Windows workstation")]
        if "fail" in value:
            item["fail"] = value["fail"]
        if value.get("revision"):
            item["revision"] += 1
        if "model" in value:
            item["sessions"]["ses_primary"]["model"] = value["model"]
        for key in ("postMode", "failDetail", "failCatalog", "long_history", "failHistoryPage", "holdHistoryPage"):
            if key in value:
                item[key] = value[key]
        if "holdHistoryPage" in value:
            gate = history_gates[value.get("device", "Windows workstation")]
            gate.clear() if value["holdHistoryPage"] else gate.set()
        return jsonify(ok=True)

    with app.app_context():
        db.create_user("reviewer", "browser-fixture-password")
        db.create_user("administrator", "browser-fixture-admin-password", is_admin=True)
    client = app.test_client()
    client.get("/login")
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    client.post("/login", data={"username": "reviewer", "password": "browser-fixture-password", "csrf_token": csrf})
    headers = {"X-CSRF-Token": client.get("/api/me").json["csrf_token"]}
    directory = "K:\\Projects\\MiniCodeBridge"
    sample_markdown = """## Aktueller Stand

**Die Verbindung läuft.** Deine Projekte und Chats bleiben auf dem lokalen Rechner.

### Erledigt

- **Markdown** mit Überschriften, Listen und Tabellen
- `Codeblöcke` lassen sich direkt kopieren
- Modellwahl und Sessionverwaltung

| Bereich | Status |
| --- | --- |
| Server | bereit |
| MiniLang-Client | verbunden |

```powershell
& .\\client\\build\\minicodebridge-agent.exe connect
```

> Nächster Schritt: Die Änderungen ausprobieren.
"""
    devices = {}
    records = []
    history_gates = {}
    for label, api_version, agent_version in (("Windows workstation", 2, "0.1.1"), ("Linux legacy API", 1, "0.1.1"), ("Older connector", 2, "0.1.0")):
        code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
        paired = app.test_client().post("/api/agent/register", json={"code": code, "name": label, "platform": "windows" if api_version == 2 else "linux", "version": agent_version}).json
        device_id = paired["device_id"]
        sessions = {
            "ses_primary": {"id": "ses_primary", "title": "MiniCodeBridge · Überblick", "location": {"directory": directory}, "directory": directory, "model": {"id": "chat-fast", "providerID": "local-provider"}, "time": {"created": 1796633400000}},
            "ses_child": {"id": "ses_child", "parentID": "ses_primary", "title": "Unteraufgabe", "location": {"directory": directory + "-worktree"}, "directory": directory + "-worktree"},
            "ses_other": {"id": "ses_other", "title": "Zweite Unterhaltung", "location": {"directory": directory}, "directory": directory},
        }
        entry = {"id": device_id, "version": api_version, "agent": agent_version, "sessions": sessions, "fail": None, "revision": 0}
        devices[label] = entry
        history_gate = threading.Event()
        history_gate.set()
        history_gates[label] = history_gate
        socket = FixtureSocket()
        connection = AgentConnection(device_id, socket)
        with app.app_context():
            app.extensions["bridge"].attach(connection, lambda device_id=device_id: db.device_authorized(device_id))

        def respond(message, entry=entry, connection=connection, history_gate=history_gate):
            method, path = message["method"], urlsplit(message["path"]).path
            query = parse_qs(urlsplit(message["path"]).query)
            body = json.loads(message["body"]) if message.get("body") else None
            records.append({"device": entry["id"], "method": method, "path": message["path"], "body": body})
            status, payload = 200, {}
            prefix = "/api" if entry["version"] == 2 else ""
            if entry["fail"] == method and method != "GET":
                entry["fail"] = None
                status, payload = 503, {"error": "fixture unavailable"}
            elif path == "/api/info":
                status, payload = (200, {"version": "2.4.1"}) if entry["version"] == 2 else (404, {})
            elif path == "/global/health":
                payload = {"healthy": True}
            elif path == prefix + "/project":
                payload = [{"id": "project-demo", "name": "MiniCodeBridge", "canonical": directory, "worktree": directory}]
            elif path in ("/api/model", "/provider"):
                payload = {"data": [
                    {"id": "chat-fast", "providerID": "local-provider", "name": "Fast model", "enabled": True},
                    {"id": "chat-deep", "providerID": "local-provider", "name": "Reasoning model", "enabled": True},
                ]}
                location = query.get("location[directory]", query.get("directory", [""]))[0]
                if location.endswith("-worktree"):
                    payload = {"data": [{"id": "worktree-model", "providerID": "worktree-provider", "name": "Worktree model", "enabled": True}]}
                if entry.get("failCatalog"):
                    status, payload = 503, {"error": "Catalog unavailable"}
            elif path == prefix + "/session":
                payload = {"data": list(entry["sessions"].values())}
            elif path.startswith(prefix + "/session/"):
                sid = path.split("/")[3 if prefix else 2]
                session = entry["sessions"].get(sid)
                if session is None:
                    status, payload = 404, {"error": "Session not found"}
                elif path.endswith("/message"):
                    messages = [
                        {"id": "msg_user", "role": "user", "time": {"created": 1796633400000}, "content": [{"type": "text", "text": "Wie ist der aktuelle Stand?"}]},
                        {"id": "msg_think", "role": "assistant", "parentID": "msg_user", "time": {"created": 1796633410000, "firstToken": 1796633410100, "streamed": 1796633412100, "completed": 1796633413000}, "tokens": {"input": 1200, "output": 12, "reasoning": 18, "cache": {"read": 400, "write": 100}}, "model": {"id": "chat-fast", "providerID": "local-provider"}, "content": [{"id": "part_think", "type": "reasoning", "text": "Ich prüfe die Änderungen **Schritt für Schritt**."}, {"id": "part_tool", "type": "tool", "tool": "shell", "state": {"status": "completed", "input": {"command": "git status"}, "content": [{"type": "text", "text": "working tree clean"}]}}]},
                        {"id": "msg_answer", "role": "assistant", "parentID": "msg_user", "time": {"created": 1796633420000, "firstToken": 1796633420200, "streamed": 1796633424200, "completed": 1796633424500}, "tokens": {"input": 1600, "output": 80, "reasoning": 20, "cache": {"read": 800, "write": 0}}, "model": {"id": "chat-fast", "providerID": "local-provider"}, "content": [{"type": "text", "text": sample_markdown}]},
                        {"id": "msg_idle", "type": "idle", "time": {"created": 1796633430000}, "revision": entry["revision"]},
                    ]
                    if sid != "ses_primary":
                        messages = [{"id": "msg_other", "role": "user", "content": [{"type": "text", "text": "Andere Session"}]}]
                    elif entry.get("long_history"):
                        # The visible workspace starts with four records. Export
                        # must fetch this older history from every source page.
                        older = [
                            {"id": f"msg_archive_{index:03d}", "role": "assistant" if index % 2 else "user", "time": {"created": 1796633300000 + index * 1000}, "content": [{"id": f"part_archive_{index:03d}", "type": "text", "text": f"Unveränderter Archivtext {index}: äöü ✓"}]}
                            for index in range(56)
                        ]
                        messages = older + messages
                    if entry["version"] == 1:
                        for item in messages:
                            if item.get("role") == "assistant" and "streamed" in item.get("time", {}):
                                source_time = item["time"]
                                item["time"] = {"created": source_time["created"], "completed": source_time["created"] + source_time["streamed"] - source_time["firstToken"]}
                        messages = [{"info": {**m, "modelID": "chat-fast", "providerID": "local-provider"}, "parts": m.get("content", [])} for m in messages]
                        payload = {"data": messages}
                    else:
                        messages.reverse()
                        offset = int(query.get("cursor", ["history-0"])[0].removeprefix("history-"))
                        limit = int(query.get("limit", ["50"])[0])
                        following = offset + limit
                        payload = {"data": messages[offset:following], "cursor": {"next": f"history-{following}" if following < len(messages) else None}}
                        if offset and entry.get("holdHistoryPage"):
                            history_gate.wait(timeout=6)
                        if offset and entry.get("failHistoryPage"):
                            status, payload = 503, {"error": "History page unavailable"}
                elif method == "PATCH":
                    session["title"] = body["title"]
                    status, payload = 204, None
                elif method == "DELETE":
                    remove = {sid}
                    for child in list(entry["sessions"].values()):
                        if child.get("parentID") in remove:
                            remove.add(child["id"])
                    for child_id in remove:
                        entry["sessions"].pop(child_id, None)
                    status, payload = 204, None
                elif path.endswith("/model"):
                    session["model"] = body["model"]
                    status, payload = 204, None
                    mode = entry.pop("postMode", None)
                    if mode:
                        status, payload = 500, {"error": "Response lost after acceptance"}
                        if mode == "unconfirmed":
                            entry["failDetail"] = True
                elif path.endswith("/prompt") or path.endswith("/prompt_async"):
                    status, payload = 204, None
                else:
                    payload = session
                    if entry.get("failDetail"):
                        status, payload = 503, {"error": "Session read unavailable"}
            else:
                status, payload = 404, {"error": "Unimplemented fixture"}
            connection.resolve({"type": "response", "id": message["id"], "status": status, "body": "" if payload is None else json.dumps(payload)})

        socket.on_send = respond

    server = make_server("127.0.0.1", 0, app, threaded=True, request_handler=QuietHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        result = subprocess.run(["node", str(Path(__file__).with_name("workspace.mjs")), f"http://127.0.0.1:{server.server_port}", os.environ.get("MCB_BROWSER_SCREENSHOT_DIR", str(Path(temporary) / "screenshots"))], check=False, timeout=180)
    finally:
        server.shutdown()
    raise SystemExit(result.returncode)
