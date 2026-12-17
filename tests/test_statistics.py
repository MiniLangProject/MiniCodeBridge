"""Operational statistics measure actual payloads without storing transcripts."""

import io
import json
import sqlite3
import uuid
from datetime import datetime, timezone

import pytest
from flask import Response, request

from minicodebridge import create_app, db
from minicodebridge import statistics as statistics_module
from minicodebridge.statistics import COUNTERS, CountingInput, CountingIterable, MeteredSocket
from test_server import PASSWORD, app, agent_hello, attach, pair, sign_in


def snapshot(app, days=7):
    return app.extensions["statistics"].snapshot(days, app.extensions["bridge"].online)


def totals(app):
    return snapshot(app)["totals"]


def relay_reader(app, client, headers, device_id):
    connection, socket = attach(app, device_id)

    def relay(path, document=None, *, method="GET", status=200, raw=None):
        body = raw if raw is not None else json.dumps(document, ensure_ascii=False)

        def reply(message):
            connection.resolve({"type": "response", "id": message["id"], "status": status, "body": body})

        socket.on_send = reply
        return client.post(f"/api/devices/{device_id}/request", headers=headers, json={
            "method": method, "path": path, "body": '{"text":"Statistics fixture"}' if method == "POST" else None,
        }, buffered=True)

    return relay, connection, socket


def test_http_counts_consumed_input_and_emitted_utf8_not_declared_size(app):
    @app.post("/test/statistics/echo")
    def echo():
        return Response(request.get_data(), mimetype="application/octet-stream")

    @app.post("/test/statistics/ignore")
    def ignore():
        return Response(b"ok")

    @app.get("/test/statistics/empty")
    def empty():
        return Response(b"must not be emitted", status=204)

    client = app.test_client()
    body = "Grüße 🌍\n".encode("utf-8")
    before = totals(app)
    response = client.post("/test/statistics/echo", data=body, content_type="application/octet-stream", buffered=True)
    assert response.status_code == 200 and response.data == body
    current = totals(app)
    assert current["http_requests"] - before["http_requests"] == 1
    assert current["http_received_bytes"] - before["http_received_bytes"] == len(body)
    assert current["http_sent_bytes"] - before["http_sent_bytes"] == len(body)

    unread = io.BytesIO(b"a body deliberately left unread")
    response = client.post("/test/statistics/ignore", environ_overrides={
        "wsgi.input": unread, "CONTENT_LENGTH": "999999999",
    }, buffered=True)
    assert response.status_code == 200 and unread.tell() == 0
    assert totals(app)["http_received_bytes"] == current["http_received_bytes"]
    assert totals(app)["http_sent_bytes"] - current["http_sent_bytes"] == 2

    before = totals(app)
    assert client.head("/healthz", buffered=True).data == b""
    assert client.get("/test/statistics/empty", buffered=True).data == b""
    assert totals(app)["http_sent_bytes"] == before["http_sent_bytes"]
    assert totals(app)["http_requests"] - before["http_requests"] == 2

    before = totals(app)
    response = client.post("/api/pairing-codes", data=b'{"secret":"unread"}', content_type="application/json", buffered=True)
    assert response.status_code == 401
    current = totals(app)
    assert current["http_errors"] - before["http_errors"] == 1
    assert current["http_received_bytes"] == before["http_received_bytes"]
    assert current["http_sent_bytes"] - before["http_sent_bytes"] == len(response.data)

    before = totals(app)
    static = client.get("/static/theme-init.js", buffered=True)
    assert static.status_code == 200
    assert totals(app)["http_sent_bytes"] - before["http_sent_bytes"] == len(static.data)


def test_input_and_output_wrappers_preserve_read_and_close_contracts():
    source = io.BytesIO(b"ab\ncd\nef\n")
    stream = CountingInput(source)
    assert stream.read1(1) == b"a"
    buffer = bytearray(2)
    assert stream.readinto(buffer) == 2 and buffer == b"b\n"
    assert stream.readline() == b"cd\n"
    assert stream.readlines() == [b"ef\n"]
    assert stream.bytes_read == 9
    assert stream.read() == b"" and stream.bytes_read == 9
    stream.close()
    assert source.closed and stream.closed
    stream = CountingInput(io.BytesIO(b"first\nsecond\n"))
    assert list(stream) == [b"first\n", b"second\n"]
    assert stream.bytes_read == 13

    class ReadOnly:
        def read(self, size):
            return b"abc"[:size]

    buffer = bytearray(2)
    stream = CountingInput(ReadOnly())
    assert stream.readinto1(buffer) == 2 and buffer == b"ab"
    assert stream.bytes_read == 2

    closed, counts = [], []

    def chunks():
        try:
            yield "🌍"
            yield b"second"
        finally:
            closed.append(True)

    class Counter:
        def record(self, **values):
            counts.append(values)

    output = CountingIterable(chunks(), Counter())
    assert next(output) == "🌍"
    assert counts == [{"http_sent_bytes": 4}]
    output.close()
    output.close()
    assert closed == [True]


def test_real_sse_stream_is_metered_incrementally_and_unsubscribes_on_close(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    before = totals(app)
    response = client.get(f"/api/devices/{device_id}/events", buffered=False)
    output = iter(response.response)
    first, second = next(output), next(output)
    assert b"event: status" in first and b"event: resync" in second
    assert totals(app)["http_sent_bytes"] - before["http_sent_bytes"] == len(first) + len(second)
    assert app.extensions["bridge"].subscribers[device_id]
    response.close()
    assert device_id not in app.extensions["bridge"].subscribers


def test_websocket_messages_have_separate_directions_and_failed_handshakes_are_http(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    before = totals(app)
    hello = {"type": "hello", "protocol": 1, "version": "0.1.1", "platform": "linux"}
    agent_hello(app, paired["device_token"], hello)
    current = totals(app)
    assert current["ws_received_messages"] - before["ws_received_messages"] == 1
    assert current["ws_received_bytes"] - before["ws_received_bytes"] == len(json.dumps(hello).encode())
    assert current["ws_sent_messages"] - before["ws_sent_messages"] == 1
    assert current["ws_sent_bytes"] - before["ws_sent_bytes"] == len(json.dumps({"type": "welcome", "protocol": 1}).encode())
    assert current["link_sent_bytes"] - before["link_sent_bytes"] == len(json.dumps({"type": "welcome", "protocol": 1}).encode())
    assert current["link_received_bytes"] - before["link_received_bytes"] == len(json.dumps(hello).encode())
    assert current["http_requests"] == before["http_requests"]

    response = app.test_client().get("/api/agent/connect", buffered=True)
    assert response.status_code == 401
    assert totals(app)["http_errors"] - current["http_errors"] == 1
    assert totals(app)["http_sent_bytes"] - current["http_sent_bytes"] == len(response.data)
    assert totals(app)["ws_sent_bytes"] == current["ws_sent_bytes"]

    class Socket:
        def send(self, value):
            raise OSError("failed write")

        def receive(self):
            return "🌍"

    metered = MeteredSocket(Socket(), app.extensions["statistics"])
    before = totals(app)
    with pytest.raises(OSError):
        metered.send("unconfirmed bytes")
    assert metered.receive() == "🌍"
    assert totals(app)["ws_sent_bytes"] == before["ws_sent_bytes"]
    assert totals(app)["ws_received_bytes"] - before["ws_received_bytes"] == 4


def test_websocket_payloads_are_split_by_wire_function(app):
    sent_messages = [
        json.dumps({"type": "welcome", "protocol": 1}),
        json.dumps({"type": "request", "id": "1", "method": "GET", "path": "/api/session"}),
        json.dumps({"type": "codex", "method": "thread/list", "params": "{}"}),
        json.dumps({"type": "monitor", "id": "m-1", "schema": 1}),
        json.dumps({"type": "someday"}),
        "unparseable",
    ]
    received_messages = [
        json.dumps({"type": "hello", "protocol": 1}),
        json.dumps({"type": "response", "id": "1", "status": 200, "body": "[]"}),
        json.dumps({"type": "event", "payload": "{}"}),
        json.dumps({"type": "telemetry", "sample": {}}),
        json.dumps({"type": "heartbeat"}),
        json.dumps({"type": "someday"}),
        "unparseable",
    ]
    incoming = list(received_messages)
    outgoing = []

    class Socket:
        def send(self, value, *args, **kwargs):
            outgoing.append(value)

        def receive(self, *args, **kwargs):
            return incoming.pop(0) if incoming else None

    metered = MeteredSocket(Socket(), app.extensions["statistics"])
    before = totals(app)
    for value in sent_messages:
        metered.send(value)
    for _ in received_messages:
        metered.receive()
    current = totals(app)

    def size(value):
        return len(value.encode("utf-8"))

    assert current["ws_sent_messages"] - before["ws_sent_messages"] == len(sent_messages)
    assert current["ws_sent_bytes"] - before["ws_sent_bytes"] == sum(map(size, sent_messages))
    assert current["link_sent_bytes"] - before["link_sent_bytes"] == size(sent_messages[0])
    assert current["relay_sent_bytes"] - before["relay_sent_bytes"] == size(sent_messages[1]) + size(sent_messages[2])
    assert current["monitor_sent_bytes"] - before["monitor_sent_bytes"] == size(sent_messages[3])
    assert current["ws_received_messages"] - before["ws_received_messages"] == len(received_messages)
    assert current["ws_received_bytes"] - before["ws_received_bytes"] == sum(map(size, received_messages))
    assert current["link_received_bytes"] - before["link_received_bytes"] == size(received_messages[0]) + size(received_messages[4])
    assert current["relay_received_bytes"] - before["relay_received_bytes"] == size(received_messages[1]) + size(received_messages[2])
    assert current["monitor_received_bytes"] - before["monitor_received_bytes"] == size(received_messages[3])


def test_history_reads_deduplicate_original_ids_across_pages_polling_and_api_versions(app):
    client, headers, _ = sign_in(app)
    paired = pair(app, client, headers)
    relay, _, _ = relay_reader(app, client, headers, paired["device_id"])
    assert relay("/api/session", {"data": [{"id": "ses-a"}, {"id": "ses-b"}]}).status_code == 200
    assert relay("/api/session/ses-a", {"data": {"id": "ses-a", "title": "Private title"}}).status_code == 200
    assert relay("/api/session/ses-a/children", [{"id": "ses-child"}]).status_code == 200
    first = [
        {"id": "msg-user", "sessionID": "ses-a", "role": "user", "text": "Never persist this 🌍"},
        {"id": "msg-assistant", "sessionID": "ses-a", "role": "assistant", "tokens": {"output": 42}},
        {"info": {"id": "msg-legacy", "sessionID": "ses-a", "role": "assistant"}, "parts": [{"text": "Private reasoning"}]},
    ]
    second = first + [
        {"id": "msg-other", "role": ["malformed but harmless"]},
        {"role": "assistant", "text": "An anonymous source record cannot be deduplicated."},
        {"id": "msg-foreign", "sessionID": "another-session", "role": "user"},
    ]
    assert relay("/api/session/ses-a/message?limit=50", {"data": first, "cursor": {"next": "next-page"}}).status_code == 200
    assert relay("/api/session/ses-a/message?cursor=next-page", {"items": second}).status_code == 200
    assert relay("/session/ses-a/message?directory=C%3A%5Cprivate", second).status_code == 200
    assert relay("/api/session/ses-a/message", {"messages": second}).status_code == 200
    assert relay("/api/session/ses-b/message", [{"id": "msg-assistant", "role": "assistant"}]).status_code == 200
    assert relay("/session/status", {"ses-status": {"type": "idle"}}).status_code == 200
    assert relay("/api/session", raw="not valid JSON").status_code == 200
    current = totals(app)
    assert current["observed_sessions"] == 3
    assert current["observed_messages"] == 5
    assert current["observed_user_messages"] == 1
    assert current["observed_assistant_messages"] == 3
    assert current["observed_other_messages"] == 1
    assert current["relay_requests"] == current["relay_succeeded"] == 10
    assert current["relay_failed"] == 0

    second_device = pair(app, client, headers, "Second device")["device_id"]
    other, _, _ = relay_reader(app, client, headers, second_device)
    other("/api/session/ses-a/message", [first[0]])
    assert totals(app)["observed_sessions"] == 4
    assert totals(app)["observed_messages"] == 6
    with app.app_context():
        rows = [dict(row) for row in db.get_db().execute("SELECT * FROM statistics_seen")]
        assert all(len(row["id_hash"]) == 64 for row in rows)
        stored = json.dumps(rows)
        for value in ("ses-a", "msg-user", "Never persist", "Private reasoning", paired["device_token"], PASSWORD):
            assert value not in stored


def test_relay_failures_and_accepted_prompts_are_distinct_and_never_replayed(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    endpoint = f"/api/devices/{device_id}/request"
    query = {"method": "GET", "path": "/api/session", "body": None}
    assert client.post(endpoint, headers=headers, json=query, buffered=True).status_code == 503
    relay, _, socket = relay_reader(app, client, headers, device_id)
    assert relay("/api/session", {"error": "upstream failed"}, status=500).json["status"] == 500
    assert relay("/api/session/ses-a/prompt", method="POST", status=204, raw="").json["status"] == 204
    sent = socket.sent.qsize()
    socket.on_send = None
    timeout = client.post(endpoint, headers=headers, json={"method": "POST", "path": "/api/session/ses-a/prompt", "body": '{"text":"Timeout fixture"}'}, buffered=True)
    assert timeout.status_code == 504
    assert socket.sent.qsize() == sent + 1
    assert client.post(endpoint, headers=headers, json={"method": "GET", "path": "/config", "body": None}, buffered=True).status_code == 400
    current = totals(app)
    assert current["relay_requests"] == 5
    assert current["relay_succeeded"] == 1 and current["relay_failed"] == 4
    assert current["prompts_accepted"] == 1
    assert current["observed_messages"] == 0
    other, other_headers, _ = sign_in(app, "admin")
    assert other.post(endpoint, headers=other_headers, json=query, buffered=True).status_code == 404
    assert totals(app)["relay_requests"] == 5


def test_statistics_are_admin_only_zero_filled_and_report_current_inventory(app):
    alice, alice_headers, _ = sign_in(app)
    first = pair(app, alice, alice_headers)["device_id"]
    revoked = pair(app, alice, alice_headers, "Revoked")["device_id"]
    bob, bob_headers, _ = sign_in(app, "bob")
    disabled = pair(app, bob, bob_headers)["device_id"]
    attach(app, first)
    attach(app, disabled)
    with app.app_context():
        db.get_db().execute("UPDATE users SET active=0 WHERE username='bob'")
        db.get_db().execute("UPDATE devices SET revoked_at=? WHERE id=?", (db.now(), revoked))
    assert app.test_client().get("/api/admin/statistics").status_code == 401
    assert alice.get("/api/admin/statistics").status_code == 403
    admin, _, _ = sign_in(app, "admin")
    for window in (7, 30, 90):
        response = admin.get(f"/api/admin/statistics?days={window}")
        assert response.status_code == 200
        data = response.json
        assert data["days"] == window and len(data["daily"]) == window
        assert data["timezone"] == "UTC"
        assert len({row["date"] for row in data["daily"]}) == window
        assert set(data["totals"]) == set(COUNTERS)
        assert all(type(value) is int and value >= 0 for value in data["totals"].values())
        assert data["period"] == {name: sum(row[name] for row in data["daily"]) for name in COUNTERS}
        assert data["inventory"] == {
            "users_total": 3, "users_active": 2, "users_admin": 1,
            "devices_total": 3, "devices_active": 1, "devices_revoked": 1, "devices_online": 1,
        }
        assert data["capture"] == {"degraded": False, "failures": 0, "last_failure_at": None}
        assert not any(word in json.dumps(data) for word in ("password", "csrf_token", "device_token", "Private title"))
    for query in ("days=1", "days=7&days=30", "days=all", "unknown=true"):
        assert admin.get("/api/admin/statistics?" + query).status_code == 400


def test_daily_windows_use_first_observed_utc_dates_and_survive_restart(app, monkeypatch):
    store = app.extensions["statistics"]
    started = snapshot(app)["tracking_started_at"]
    current = [datetime(2026, 8, 1, 0, 0, tzinfo=timezone.utc).timestamp()]
    monkeypatch.setattr(statistics_module.time, "time", lambda: current[0])
    store.record(http_requests=9)
    current[0] = datetime(2026, 12, 7, 23, 59, 59, tzinfo=timezone.utc).timestamp()
    operation = {"method": "GET", "path": "/api/session/ses-old/message"}
    result = {"body": json.dumps([{"id": "msg-old", "role": "assistant", "time": {"created": 1000}}])}
    store.relay_finished("device", operation, result, True)
    store.record(http_requests=2)
    current[0] = datetime(2026, 12, 8, 0, 0, 1, tzinfo=timezone.utc).timestamp()
    store.relay_finished("device", operation, result, True)
    store.record(http_requests=3)
    data = snapshot(app)
    assert [row["date"] for row in data["daily"]][-2:] == ["2026-12-07", "2026-12-08"]
    assert data["daily"][-2]["observed_messages"] == 1
    assert data["daily"][-1]["observed_messages"] == 0
    assert data["totals"]["http_requests"] == 14
    assert data["period"]["http_requests"] == 5
    restarted = create_app(dict(app.config))
    restored = snapshot(restarted)
    assert restored["tracking_started_at"] == started
    assert restored["totals"] == data["totals"]
    assert restored["daily"] == data["daily"]
    restarted.extensions["statistics"].relay_finished("device", operation, result, True)
    assert totals(restarted)["observed_messages"] == 1
    assert restored["inventory"]["users_total"] == 3


def test_export_reports_are_owner_csrf_protected_deduplicated_and_not_http_downloads(app):
    alice, headers, _ = sign_in(app)
    device_id = pair(app, alice, headers)["device_id"]
    endpoint = f"/api/devices/{device_id}/exports"
    report = {"export_id": str(uuid.uuid4()), "bytes": 1234567, "messages": 60, "pages": 2}
    assert app.test_client().post(endpoint, json=report).status_code == 401
    assert alice.post(endpoint, json=report).status_code == 403
    admin, admin_headers, _ = sign_in(app, "admin")
    assert admin.post(endpoint, headers=admin_headers, json=report).status_code == 404
    before = totals(app)
    first = alice.post(endpoint, headers=headers, json=report, buffered=True)
    duplicate = alice.post(endpoint, headers=headers, json=report, buffered=True)
    assert first.status_code == duplicate.status_code == 202
    assert first.json == {"recorded": True} and duplicate.json == {"recorded": False}
    current = totals(app)
    assert current["exports"] == 1
    assert current["export_bytes"] == report["bytes"]
    assert current["export_messages"] == 60 and current["export_pages"] == 2
    assert current["http_sent_bytes"] - before["http_sent_bytes"] == len(first.data) + len(duplicate.data)
    assert current["http_sent_bytes"] - before["http_sent_bytes"] != report["bytes"]
    restarted = create_app(dict(app.config))
    assert not restarted.extensions["statistics"].export_report(device_id, report)
    assert totals(restarted)["exports"] == 1
    with app.app_context():
        stored = str([tuple(row) for row in db.get_db().execute("SELECT * FROM statistics_export_reports")])
        assert report["export_id"] not in stored and device_id not in stored


@pytest.mark.parametrize("field,value", [
    ("export_id", "not-a-uuid"), ("bytes", True), ("bytes", 0), ("bytes", 128 * 1024 * 1024 + 1),
    ("messages", -1), ("pages", 0), ("pages", 10001), ("transcript", "must not be accepted"),
])
def test_export_report_rejects_unbounded_or_extra_data(app, field, value):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    report = {"export_id": str(uuid.uuid4()), "bytes": 100, "messages": 1, "pages": 1, field: value}
    assert client.post(f"/api/devices/{device_id}/exports", headers=headers, json=report).status_code == 400
    assert totals(app)["exports"] == 0


def test_capture_failure_does_not_fail_or_repeat_accepted_prompt_and_gap_is_visible(app, monkeypatch):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    relay, _, socket = relay_reader(app, client, headers, device_id)
    store = app.extensions["statistics"]
    connect = store._connect

    def unavailable():
        raise sqlite3.OperationalError("private implementation detail must not be exposed")

    monkeypatch.setattr(store, "_connect", unavailable)
    result = relay("/api/session/ses-a/prompt", method="POST", status=204, raw="")
    assert result.status_code == 200 and result.json["status"] == 204
    assert socket.sent.qsize() == 1
    monkeypatch.setattr(store, "_connect", connect)
    data = snapshot(app)
    assert data["capture"]["degraded"] and data["capture"]["failures"] >= 3
    assert data["capture"]["last_failure_at"] is not None
    assert "private implementation detail" not in json.dumps(data)
    # A successful capture persists the gap marker across process restarts;
    # lost counts remain missing rather than replaying a local prompt.
    client.get("/healthz", buffered=True)
    restarted = create_app(dict(app.config))
    assert snapshot(restarted)["capture"] == data["capture"]
    assert totals(restarted)["prompts_accepted"] == 0
    assert socket.sent.qsize() == 1
