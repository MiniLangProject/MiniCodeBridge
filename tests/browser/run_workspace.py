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
import time
from copy import deepcopy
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


scenario = os.environ.get("MCB_BROWSER_SCENARIO", "workspace")
if scenario not in {"workspace", "questions", "selection", "media", "layout"}:
    raise SystemExit("MCB_BROWSER_SCENARIO must be workspace, questions, selection, media or layout")


with tempfile.TemporaryDirectory(prefix="mcb-browser-") as temporary:
    app = create_app({
        "SECRET_KEY": "temporary-browser-fixture-secret-over-32-characters",
        "DATABASE": str(Path(temporary) / "test.sqlite3"),
        "ALLOW_HTTP": True, "TESTING": True, "RPC_TIMEOUT": 3,
    })

    def monitoring_fixture(entry, *, stale=False):
        """Use the production store; these are invented, content-free samples."""
        sample = {
            "cpu_percent": 37, "memory_total_bytes": 32 * 1024**3,
            "memory_available_bytes": 12 * 1024**3,
            "agents_available": True, "agents_complete": True, "agent_total": 3,
            "agents": [
                {"id": "ses_primary", "project_id": "project-demo", "directory": directory,
                 "name": "Main fixture agent", "state": "running", "parent_id": None},
                {"id": "ses_child", "project_id": "project-demo", "directory": directory + "-worktree",
                 "name": "Child fixture agent", "state": "busy", "parent_id": "ses_primary"},
                {"id": "ses_retry", "project_id": "project-second", "directory": "K:\\Projects\\Other",
                 "name": "Retry fixture agent", "state": "retry", "parent_id": None},
            ],
            "volumes": [{"id": "fixture-volume-k", "path": "K:\\", "total_bytes": 1024**4,
                         "available_bytes": 512 * 1024**3}], "errors": [],
        }
        stamp = int(time.time()) - (120 if stale else 0)
        for offset in range(20, -1, -1):
            if offset in {9, 10, 11}:
                continue  # An explicit sampling gap must not become zero.
            value = deepcopy(sample)
            value["cpu_percent"] = 37 if offset == 0 else 20 + offset % 5 * 9
            value["memory_available_bytes"] += offset * 64 * 1024**2
            assert app.extensions["monitoring"].record(entry["id"], value, timestamp=stamp - offset * 60)
    @app.get("/_fixture")
    def fixture_state():
        return jsonify(devices=devices, records=records, rich_fixture={"command": rich_command, "output": rich_output, "patch": rich_patch})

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
        for key in ("postMode", "failDetail", "failCatalog", "long_history", "failHistoryPage", "holdHistoryPage", "session_pages", "malformedDetailID", "activity"):
            if key in value:
                item[key] = value[key]
        # These are invented OpenCode prompts, never a user's pending requests.
        if "forms" in value:
            item["forms"] = {form["id"]: {**deepcopy(form), "state": {"status": "pending"}}
                             for form in value["forms"]}
        if "questions" in value:
            item["questions"] = {question["id"]: deepcopy(question) for question in value["questions"]}
        if "questionSessions" in value:
            item["sessions"].update({session["id"]: deepcopy(session) for session in value["questionSessions"]})
        if "questionMode" in value:
            item["questionMode"] = value["questionMode"]
        if "settleForm" in value:
            item["forms"][value["settleForm"]]["state"] = {"status": "answered", "answer": {"other": "client"}}
        if "settleQuestion" in value:
            item["questions"].pop(value["settleQuestion"], None)
        if "questionEvent" in value:
            app.extensions["bridge"].publish(item["id"], "opencode", value["questionEvent"])
        if "holdHistoryPage" in value:
            gate = history_gates[value.get("device", "Windows workstation")]
            gate.clear() if value["holdHistoryPage"] else gate.set()
        if value.get("rich_activity"):
            item["sessions"]["ses_rich"] = {"id": "ses_rich", "title": "Rich activity fixture", "location": {"directory": directory}, "directory": directory, "model": {"id": "chat-fast", "providerID": "local-provider"}}
        if value.get("rename_regression"):
            item["sessions"]["ses_rename"] = {"id": "ses_rename", "title": "Rename lifecycle fixture", "location": {"directory": directory}, "directory": directory, "model": {"id": "chat-fast", "providerID": "local-provider"}}
            item.setdefault("histories", {})["ses_rename"] = [
                {"id": "msg_rename_original_user", "sessionID": "ses_rename", "type": "user", "text": "An existing fixture request.", "time": {"created": 1796633500000}},
                {"id": "msg_rename_original_assistant", "sessionID": "ses_rename", "type": "assistant", "model": {"id": "chat-fast", "providerID": "local-provider"}, "content": [{"id": "part_rename_original", "type": "text", "text": "Existing **fixture history** remains in its original session."}], "time": {"created": 1796633501000}},
            ]
        if value.get("session_pages"):
            for index in range(100):
                sid = f"ses_page_{index:03d}"
                item["sessions"][sid] = {"id": sid, "title": f"Pagination fixture {index:03d}", "directory": directory}
            for suffix in ("a", "b"):
                sid = "ses_same_" + suffix
                item["sessions"][sid] = {"id": sid, "title": "Identical fixture title", "directory": directory}
        if "holdSessionFirstPage" in value:
            item["holdSessionFirstPage"] = value["holdSessionFirstPage"]
            gate = session_gates[value.get("device", "Windows workstation")]
            gate.clear() if value["holdSessionFirstPage"] else gate.set()
        if "holdModelWrite" in value:
            item["holdModelWrite"] = value["holdModelWrite"]
            gate = model_gates[value.get("device", "Windows workstation")]
            gate.clear() if value["holdModelWrite"] else gate.set()
        if value.get("session_event"):
            app.extensions["bridge"].publish(item["id"], "opencode", {"type": "session.updated", "sessionID": "ses_rename"})
        if value.get("monitoring"):
            monitoring_fixture(item, stale=bool(value.get("monitoring_stale")))
        return jsonify(ok=True)

    with app.app_context():
        db.create_user("reviewer", "browser-fixture-password")
        db.create_user("administrator", "browser-fixture-admin-password", is_admin=True)
        # Password-only access is no longer allowed.  The fixture marks both
        # accounts as having a confirmed second factor so the browser flow keeps
        # testing the workspace rather than enrollment.  The dedicated MFA tests
        # exercise the real enrollment and code checks.
        connection = db.get_db()
        with connection:
            connection.execute("UPDATE users SET mfa_enrolled_at=? WHERE mfa_enrolled_at IS NULL", (db.now(),))
    client = app.test_client()
    client.get("/login")
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    client.post("/login", data={"username": "reviewer", "password": "browser-fixture-password", "csrf_token": csrf})
    headers = {"X-CSRF-Token": client.get("/api/me").json["csrf_token"]}
    directory = "K:\\Projects\\MiniCodeBridge"
    # An invented attachment fixture. Paged history carries the connector's
    # stripped marker; the connector keeps the payload only for the single
    # original message, which this fixture therefore serves separately.
    media_stripped = "data:image/png;base64,"
    media_original = media_stripped + (
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    def restore_media(value):
        if isinstance(value, str):
            return media_original if value == media_stripped else value
        if isinstance(value, list):
            return [restore_media(item) for item in value]
        if isinstance(value, dict):
            return {key: restore_media(item) for key, item in value.items()}
        return value

    def media_messages():
        created = 1796633600000
        return [
            {"id": "msg_media_user", "sessionID": "ses_media", "type": "user",
             "text": "Show the invented fixture image.", "time": {"created": created}},
            {"id": "msg_media_answer", "sessionID": "ses_media", "type": "assistant", "parentID": "msg_media_user",
             "model": {"id": "chat-fast", "providerID": "local-provider"}, "time": {"created": created + 1000},
             "content": [
                 {"id": "part_media_text", "type": "text", "text": "The fixture image is attached."},
                 {"id": "part_media_file", "type": "tool", "tool": "generate", "state": {
                     "status": "completed", "input": {"prompt": "invented fixture village"},
                     "content": [{"type": "file", "uri": media_stripped, "mime": "image/png", "name": "village.png"}],
                 }},
             ]},
        ]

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
    # Entirely invented activity fixtures; never import a user's export here.
    rich_command = 'pwsh -NoProfile -File "C:\\Example Project\\check.ps1"\nWrite-Output "<fixture>"'
    rich_output = "\x1b[33m" + "fixture diagnostic " * 80 + "\x1b[0m\r\n    bad syntax\r\n    ^\r\n<img src=\"https://example.test/never-fetch\" onerror=\"alert(1)\">\r\n\r\n==== SUMMARY ====\r\n" + "\r\n".join(f"fixture_{name} COMPILE_FAIL" for name in ("alpha", "beta", "gamma", "delta", "epsilon"))
    rich_patch = "--- before.py\n+++ after.py\n@@ -1 +1 @@\n-print('before')\n+print('after')\n"

    def rich_messages(entry):
        result = [
            {"id": "rich_user", "type": "user", "text": "Please show the fixture results."},
            {"id": "rich_launch", "type": "assistant", "content": [{"id": "rich_launch_part", "type": "tool", "name": "shell", "executed": False, "state": {"status": "completed", "input": {"command": rich_command, "background": True, "workdir": "C:\\Example Project"}, "metadata": {"status": "running", "shellID": "fixture-job-a", "pid": 1234, "truncated": False}, "content": [{"type": "text", "text": "Background task accepted."}]}}]},
            {"id": "rich_background", "type": "synthetic", "metadata": {"source": "shell", "shellID": "fixture-job-a", "jobID": "fixture-job-a", "state": "completed", "exit": 0, "truncated": False}, "text": '<background-result kind="shell" id="fixture-job-a" state="completed" command="' + rich_command + '">\r\n' + rich_output + '\r\n</background-result>'},
            {"id": "rich_tools", "type": "assistant", "content": [
                {"type": "text", "text": "## Rendering fixture\n\nThe process ended. **Reported compilations failed.**"},
                {"id": "rich_terminal", "type": "tool", "name": "shell", "state": {"status": "completed", "input": {"command": "example-command"}, "metadata": {"exit": 1, "truncated": True}, "content": [{"type": "text", "text": "\x1b[31mexample error\x1b[0m\r\n    problem\r\n    ^\r\n"}, {"type": "text", "text": '{"id":900719925474099312345,"same":1,"same":2}'}]}},
                {"id": "rich_write", "type": "tool", "name": "write", "state": {"status": "completed", "input": {"path": "example.py", "content": 'print("fixture")\n'}, "metadata": {"truncated": False}, "content": [{"type": "text", "text": "File saved."}]}},
                {"id": "rich_patch", "type": "tool", "name": "edit", "state": {"status": "completed", "input": {"path": "example.py", "oldString": "print('before')", "newString": "print('after')"}, "metadata": {"files": [{"file": "example.py", "patch": rich_patch, "additions": 1, "deletions": 1, "status": "modified"}], "truncated": False}, "content": [{"type": "text", "text": "One file changed."}]}},
                {"id": "rich_execute", "type": "tool", "name": "execute", "state": {"status": "completed", "input": {"code": "const value = await example();\nreturn value;"}, "metadata": {"toolCalls": [{"tool": "query", "status": "completed", "input": {"query": "fixture"}}]}, "content": [{"type": "text", "text": '{"fixture":true}'}]}},
            ]},
            {"id": "rich_automation", "type": "user", "text": "## Scheduled fixture\n\n" + "Run the example checks and report their recorded outcome.\n" * 20, "metadata": {"automation": {"id": "fixture-schedule", "name": "Nightly fixture", "run": 3, "dueAt": 1796633400000, "late": False}}},
            {"id": "rich_reply", "type": "assistant", "content": [{"type": "text", "text": "Scheduled fixture **ready**."}]},
            {"id": "rich_compaction", "type": "compaction", "status": "completed", "reason": "auto", "summary": "## Retained context\n\n- Invented fixture state\n- Original records remain local", "metadata": {"keepID": "rich_reply"}},
            {"id": "rich_system", "type": "system", "description": "Fixture instruction source", "text": "## Project instructions\n\nThis is example context, displayed as source text.", "metadata": {"notice": "instructions", "instructionSources": ["EXAMPLE.md"]}},
            {"id": "rich_idle", "type": "idle", "outcome": "succeeded", "revision": entry["revision"]},
            {"id": "rich_unpaired", "type": "synthetic", "metadata": {"source": "shell", "shellID": "fixture-missing", "jobID": "fixture-missing", "state": "completed", "exit": 0, "truncated": False}, "text": '<background-result kind="shell" id="fixture-missing" state="completed" command="unpaired <literal>">\nopaque original output\n</background-result>'},
            {"id": "rich_unknown", "type": "assistant", "content": [{"type": "future-part", "value": "retained future field"}]},
        ]
        for index, message in enumerate(result):
            created = 1796633500000 + index * 1000
            message["time"] = {"created": created}
            message["sessionID"] = "ses_rich"
            if message["type"] == "assistant":
                message["model"] = {"id": "chat-fast", "providerID": "local-provider"}
                message["time"].update(firstToken=created + 10, streamed=created + 100, completed=created + 100)
                message["tokens"] = {"input": 100, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}
        return result
    devices = {}
    records = []
    history_gates = {}
    session_gates = {}
    model_gates = {}
    current_agent = "0.1.6" if scenario == "questions" else "0.1.4"
    for label, api_version, agent_version in (("Windows workstation", 2, current_agent), ("Linux legacy API", 1, current_agent), ("Older connector", 2, "0.1.0")):
        code = client.post("/api/pairing-codes", headers=headers, json={}).json["code"]
        paired = app.test_client().post("/api/agent/register", json={"code": code, "name": label, "platform": "windows" if api_version == 2 else "linux", "version": agent_version}).json
        device_id = paired["device_id"]
        sessions = {
            "ses_primary": {"id": "ses_primary", "title": "MiniCodeBridge · Überblick", "location": {"directory": directory}, "directory": directory, "model": {"id": "chat-fast", "providerID": "local-provider"}, "time": {"created": 1796633400000}},
            "ses_child": {"id": "ses_child", "parentID": "ses_primary", "title": "Unteraufgabe", "location": {"directory": directory + "-worktree"}, "directory": directory + "-worktree"},
            "ses_other": {"id": "ses_other", "title": "Zweite Unterhaltung", "location": {"directory": directory + "-worktree"}, "directory": directory + "-worktree"},
        }
        if scenario == "media":
            sessions["ses_media"] = {"id": "ses_media", "title": "Image fixture", "location": {"directory": directory}, "directory": directory, "model": {"id": "chat-fast", "providerID": "local-provider"}, "time": {"created": 1796633600000}}
        stamp = int(time.time() * 1000)
        automation = {"id": "aut_fixture", "name": "Evening project check", "projectID": "project-demo", "directory": directory,
                      "trigger": {"type": "cron", "cron": "0 19 * * 1-5"}, "tz": "Europe/Berlin",
                      "action": {"type": "prompt", "prompt": "Inspect this fixture project. <img src=x onerror=alert(1)>", "to": {"session": "ses_primary"}},
                      "status": "active", "runCount": 3, "time": {"created": stamp - 86400000, "updated": stamp},
                      "nextDueAt": stamp + 3600000, "lastRunAt": stamp - 86400000, "lastOutcome": "fired"}
        entry = {"id": device_id, "version": api_version, "agent": agent_version, "sessions": sessions, "fail": None, "revision": 0,
                 "activity": {}, "automations": {automation["id"]: automation}, "forms": {}, "questions": {}}
        if scenario == "media":
            entry["histories"] = {"ses_media": media_messages()}
        devices[label] = entry
        history_gate = threading.Event()
        history_gate.set()
        history_gates[label] = history_gate
        session_gate = threading.Event()
        session_gate.set()
        session_gates[label] = session_gate
        model_gate = threading.Event()
        model_gate.set()
        model_gates[label] = model_gate
        socket = FixtureSocket()
        connection = AgentConnection(device_id, socket)
        with app.app_context():
            app.extensions["bridge"].attach(connection, lambda device_id=device_id: db.device_authorized(device_id))

        def respond(message, entry=entry, connection=connection, history_gate=history_gate, session_gate=session_gate, model_gate=model_gate):
            method, path = message["method"], urlsplit(message["path"]).path
            query = parse_qs(urlsplit(message["path"]).query)
            body = json.loads(message["body"]) if message.get("body") else None
            records.append({"device": entry["id"], "method": method, "path": message["path"], "body": body})
            status, payload = 200, {}
            prefix = "/api" if entry["version"] == 2 else ""
            segments = [part for part in path.split("/") if part]
            if entry["fail"] == method and method != "GET":
                entry["fail"] = None
                status, payload = 503, {"error": "fixture unavailable"}
            elif path == "/api/info":
                status, payload = (200, {"version": "2.4.1"}) if entry["version"] == 2 else (404, {})
            elif path == "/global/health":
                payload = {"healthy": True}
            elif path == "/api/session/active":
                payload = {"data": deepcopy(entry["activity"])}
            elif path == "/session/status":
                scoped = query.get("directory", [""])[0]
                payload = {sid: value for sid, value in entry["activity"].items()
                           if entry["sessions"].get(sid, {}).get("directory") == scoped}
            elif path == "/api/form" and entry["version"] == 2:
                scoped = query.get("location[directory]", [directory])[0]
                payload = {"location": {"directory": scoped}, "data": [
                    {key: deepcopy(value) for key, value in form.items() if key != "state"}
                    for form in entry["forms"].values()
                    if form["state"]["status"] == "pending"
                    and entry["sessions"].get(form["sessionID"], {}).get("directory") == scoped
                ]}
            elif path.startswith("/api/session/") and "/form" in path and entry["version"] == 2:
                parts = path.split("/")
                sid = parts[3]
                form = entry["forms"].get(parts[5]) if len(parts) > 5 else None
                if sid not in entry["sessions"]:
                    status, payload = 404, {"error": "Session not found"}
                elif len(parts) == 5 and method == "GET":
                    payload = {"data": [
                        {key: deepcopy(value) for key, value in form.items() if key != "state"}
                        for form in entry["forms"].values()
                        if form["sessionID"] == sid and form["state"]["status"] == "pending"
                    ]}
                elif form is None or form["sessionID"] != sid:
                    status, payload = 404, {"error": "Form not found"}
                elif method == "GET" and len(parts) == 6:
                    payload = {"data": deepcopy(form)}
                elif (method == "POST" and len(parts) == 7 and parts[6] == "reply") or (method == "DELETE" and len(parts) == 6):
                    if form["state"]["status"] != "pending":
                        status, payload = 409, {"error": "Form already settled"}
                    else:
                        mode = entry.pop("questionMode", None)
                        if mode != "drop-pending":
                            form["state"] = {"status": "answered", "answer": deepcopy(body["answer"])} if method == "POST" else {"status": "cancelled"}
                        if mode in {"accepted-timeout", "drop-pending"}:
                            return  # Real bridge timeout; no synthetic HTTP success.
                        status, payload = 204, None
                else:
                    status, payload = 404, {"error": "Unsupported form fixture operation"}
            elif (path == "/question" or path.startswith("/question/")) and entry["version"] == 1:
                scoped = query.get("directory", [directory])[0]
                parts = path.split("/")
                question = entry["questions"].get(parts[2]) if len(parts) > 2 else None
                if path == "/question" and method == "GET":
                    payload = [deepcopy(question) for question in entry["questions"].values()
                               if entry["sessions"].get(question["sessionID"], {}).get("directory") == scoped]
                elif question is None or entry["sessions"].get(question["sessionID"], {}).get("directory") != scoped:
                    status, payload = 404, {"error": "Question not found"}
                elif method == "POST" and len(parts) == 4 and parts[3] in {"reply", "reject"}:
                    mode = entry.pop("questionMode", None)
                    if mode != "drop-pending":
                        entry["questions"].pop(question["id"])
                    if mode in {"accepted-timeout", "drop-pending"}:
                        return
                    payload = True
                else:
                    status, payload = 404, {"error": "Unsupported question fixture operation"}
            elif path.startswith("/api/experimental/automation"):
                parts = path.split("/")
                automation = entry["automations"].get(parts[4]) if len(parts) > 4 else None
                if entry["version"] != 2:
                    status, payload = 404, {"error": "Automation API unavailable"}
                elif len(parts) == 4 and method == "GET":
                    payload = {"data": list(entry["automations"].values())}
                elif automation is None:
                    status, payload = 404, {"error": "Automation not found"}
                elif len(parts) == 6 and method == "POST" and parts[5] in {"pause", "resume"}:
                    automation["status"] = "paused" if parts[5] == "pause" else "active"
                    automation["time"]["updated"] = int(time.time() * 1000)
                    payload = {"data": deepcopy(automation)}
                elif len(parts) == 5 and method == "GET":
                    payload = {"data": deepcopy(automation)}
                else:
                    status, payload = 404, {"error": "Unsupported fixture operation"}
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
                sessions = list(entry["sessions"].values())
                if entry["version"] == 2 and entry.get("session_pages"):
                    # Keep the renamed target on page one. Each response is a
                    # genuine snapshot of the source state when it is read.
                    sessions.sort(key=lambda session: (session["id"] != "ses_rename", session["id"]))
                    offset = int(query.get("cursor", ["session-page-0"])[0].removeprefix("session-page-"))
                    limit = int(query.get("limit", ["50"])[0])
                    following = offset + limit
                    payload = {"data": deepcopy(sessions[offset:following]), "cursor": {"next": f"session-page-{following}" if following < len(sessions) else None}}
                else:
                    payload = {"data": deepcopy(sessions)}
                if not query.get("cursor") and entry.get("holdSessionFirstPage"):
                    entry["holdingSessionFirstPage"] = True
                    session_gate.wait(timeout=6)
                    entry["holdingSessionFirstPage"] = False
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
                    if sid in entry.get("histories", {}):
                        # The authoritative fixture keeps chronological source
                        # history; response pagination/reversal must not alter it.
                        messages = deepcopy(entry["histories"][sid])
                    elif sid == "ses_rich":
                        messages = rich_messages(entry)
                    elif sid != "ses_primary":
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
                elif len(segments) in (4, 5) and segments[-2] == "message":
                    # One original message keeps its own attachments, exactly
                    # like the connector's single-message exception.
                    message_id = segments[-1]
                    original = next((item for item in entry.get("histories", {}).get(sid, [])
                                     if item.get("id") == message_id), None)
                    if original is None:
                        status, payload = 404, {"error": "Message not found"}
                    else:
                        restored = restore_media(deepcopy(original))
                        if entry["version"] == 1:
                            info = {key: value for key, value in restored.items() if key not in {"content", "text"}}
                            payload = {"info": {**info, "modelID": "chat-fast", "providerID": "local-provider"},
                                       "parts": restored.get("content", [])}
                        else:
                            payload = {"data": restored}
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
                    if entry.get("holdModelWrite"):
                        entry["holdingModelWrite"] = True
                        model_gate.wait(timeout=6)
                        entry["holdingModelWrite"] = False
                    session["model"] = body["model"]
                    status, payload = 204, None
                    mode = entry.pop("postMode", None)
                    if mode:
                        status, payload = 500, {"error": "Response lost after acceptance"}
                        if mode == "unconfirmed":
                            entry["failDetail"] = True
                elif path.endswith("/prompt") or path.endswith("/prompt_async"):
                    if method == "POST" and sid in entry.get("histories", {}):
                        history = entry["histories"][sid]
                        prompt_id = body.get("id") or f"msg_fixture_prompt_{len(history)}"
                        prompt_text = body.get("text") or "\n".join(part.get("text", "") for part in body.get("parts", []) if part.get("type") == "text")
                        history.append({"id": prompt_id, "sessionID": sid, "type": "user", "text": prompt_text, "time": {"created": 1796633510000}})
                        history.append({"id": "reply_" + prompt_id, "sessionID": sid, "type": "assistant", "parentID": prompt_id, "model": {"id": "chat-fast", "providerID": "local-provider"}, "content": [{"type": "text", "text": "The same fixture session received this message."}], "time": {"created": 1796633511000}})
                    status, payload = 204, None
                else:
                    payload = session
                    if sid == "ses_rename" and entry.get("malformedDetailID"):
                        # Explicitly malformed API response for identity-guard
                        # coverage; never claim this is normal OpenCode behavior.
                        payload = deepcopy(entry["sessions"][entry["malformedDetailID"]])
                    if entry.get("failDetail"):
                        status, payload = 503, {"error": "Session read unavailable"}
            else:
                status, payload = 404, {"error": "Unimplemented fixture"}
            connection.resolve({"type": "response", "id": message["id"], "status": status, "body": "" if payload is None else json.dumps(payload)})

        socket.on_send = respond

    server = make_server("127.0.0.1", 0, app, threaded=True, request_handler=QuietHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        result = subprocess.run(["node", str(Path(__file__).with_name(scenario + ".mjs")), f"http://127.0.0.1:{server.server_port}", os.environ.get("MCB_BROWSER_SCREENSHOT_DIR", str(Path(temporary) / "screenshots"))], check=False, timeout=180)
    finally:
        server.shutdown()
    raise SystemExit(result.returncode)
