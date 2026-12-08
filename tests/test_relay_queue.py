"""Bounded per-computer ordering and known-unsent versus unknown delivery."""

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest

from minicodebridge import bridge as bridge_module, db
from minicodebridge.bridge import AgentConnection, Bridge, BridgeError, MAX_WAITING
from test_server import FakeSocket, app, attach, pair, sign_in


READ = {"method": "GET", "path": "/session/status", "body": None}
WRITE = {"method": "POST", "path": "/api/session/s/prompt", "body": '{"text":"private queued prompt"}'}


def wait_queued(connection, count):
    deadline = time.perf_counter() + 2
    while time.perf_counter() < deadline:
        with connection.lock:
            if len(connection.waiting) == count:
                return
        time.sleep(0.001)
    raise AssertionError(f"Expected {count} waiting requests")


def reply(connection, message, body="{}"):
    connection.resolve({"id": message["id"], "status": 200, "body": body})


def test_fifo_is_bounded_and_shared_by_opencode_and_codex():
    socket = FakeSocket()
    connection = AgentConnection("device", socket, ("opencode", "codex"))
    requests = [READ, {"type": "codex", "method": "thread/list", "params": "{}"}, WRITE,
                {"method": "GET", "path": "/question", "body": None}]
    assert MAX_WAITING == 3
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(connection.submit, requests[0], 3)]
        message = socket.sent.get(timeout=1)
        for index, value in enumerate(requests[1:], 1):
            futures.append(pool.submit(connection.submit, value, 3))
            wait_queued(connection, index)
            assert socket.sent.empty() and len(connection.pending) == 1
        with pytest.raises(BridgeError) as rejected:
            connection.submit(READ, 3)
        assert rejected.value.status == 429 and not rejected.value.delivery_unknown
        identifiers = set()
        for index, value in enumerate(requests):
            assert all(message[key] == expected for key, expected in value.items())
            identifiers.add(message["id"])
            reply(connection, message, str(index))
            assert futures[index].result(timeout=1) == {"status": 200, "body": str(index)}
            if index < len(requests) - 1:
                message = socket.sent.get(timeout=1)
        assert len(identifiers) == len(requests)
    assert not connection.pending and not connection.waiting and not socket.closed


def test_waiting_expiry_never_sends_or_closes_the_active_request():
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    with ThreadPoolExecutor(max_workers=1) as pool:
        active = pool.submit(connection.submit, READ, 2)
        message = socket.sent.get(timeout=1)
        with pytest.raises(BridgeError) as expired:
            connection.submit(WRITE, 0.03)
        assert expired.value.status == 429 and not expired.value.delivery_unknown
        assert "before delivery" in str(expired.value)
        assert socket.sent.empty() and not socket.closed and not connection.waiting
        assert len(connection.pending) == 1
        reply(connection, message)
        assert active.result(timeout=1)["status"] == 200
    socket.on_send = lambda value: reply(connection, value)
    assert connection.submit(READ, 1)["status"] == 200


def test_waiting_time_consumes_the_response_budget(monkeypatch):
    clock = [0.0]
    timeouts = []

    class RecordedEvent(threading.Event):
        def wait(self, timeout=None):
            timeouts.append(timeout)
            return super().wait(timeout)

    monkeypatch.setattr(bridge_module.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(bridge_module, "Pending", lambda: SimpleNamespace(
        ready=RecordedEvent(), response=None, error=None,
    ))
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(connection.submit, READ, 10)
        first = socket.sent.get(timeout=1)
        queued = pool.submit(connection.submit, WRITE, 3)
        wait_queued(connection, 1)
        clock[0] = 2.5
        socket.on_send = lambda value: reply(connection, value)
        reply(connection, first)
        assert active.result(timeout=1)["status"] == 200
        assert queued.result(timeout=1)["status"] == 200
    assert timeouts[-1] == pytest.approx(0.5)


def test_final_admission_cannot_send_after_the_deadline(monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(bridge_module.time, "monotonic", lambda: clock[0])
    socket = FakeSocket()
    connection = AgentConnection("device", socket)

    def authorize():
        clock[0] = 2.0

    with pytest.raises(BridgeError) as expired:
        connection.submit(WRITE, 1, before_send=authorize)
    assert expired.value.status == 429 and not expired.value.delivery_unknown
    assert socket.sent.empty() and not connection.closed
    assert not connection.pending and not connection.waiting


def test_writer_wait_has_the_same_deadline_and_preserves_known_unsent():
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    connection.send_lock.acquire()
    try:
        with pytest.raises(BridgeError) as expired:
            connection.submit(WRITE, 0.03)
    finally:
        connection.send_lock.release()
    assert expired.value.status == 429 and not expired.value.delivery_unknown
    assert socket.sent.empty() and not connection.closed
    assert not connection.pending and not connection.waiting


def test_revocation_is_rechecked_after_fifo_wait():
    bridge = Bridge()
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    authorized = [True]
    bridge.attach(connection, lambda: authorized[0])
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(bridge.request, "device", READ, 2, lambda: authorized[0])
        first = socket.sent.get(timeout=1)
        queued = pool.submit(bridge.request, "device", WRITE, 2, lambda: authorized[0])
        wait_queued(connection, 1)
        authorized[0] = False
        reply(connection, first)
        assert active.result(timeout=1)["status"] == 200
        with pytest.raises(BridgeError) as revoked:
            queued.result(timeout=1)
    assert revoked.value.status == 403 and not revoked.value.delivery_unknown
    assert socket.sent.empty() and not connection.pending and not connection.waiting


def test_replacement_does_not_transfer_queued_mutations():
    bridge = Bridge()
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    bridge.attach(connection, lambda: True)
    replacement_socket = FakeSocket()
    replacement = AgentConnection("device", replacement_socket)
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(bridge.request, "device", READ, 2, lambda: True)
        first = socket.sent.get(timeout=1)
        queued = pool.submit(bridge.request, "device", WRITE, 2, lambda: True)
        wait_queued(connection, 1)
        bridge.attach(replacement, lambda: True)
        with pytest.raises(BridgeError) as interrupted:
            active.result(timeout=1)
        with pytest.raises(BridgeError) as unsent:
            queued.result(timeout=1)
        assert interrupted.value.delivery_unknown and not unsent.value.delivery_unknown
        assert socket.sent.empty() and replacement_socket.sent.empty()
        fresh = pool.submit(bridge.request, "device", READ, 2, lambda: True)
        next_message = replacement_socket.sent.get(timeout=1)
        reply(replacement, first)
        assert not fresh.done()
        reply(replacement, next_message)
        assert fresh.result(timeout=1)["status"] == 200
    assert not connection.pending and not connection.waiting


def test_active_timeout_closes_link_without_dispatching_a_waiter():
    socket = FakeSocket()
    connection = AgentConnection("device", socket)
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(connection.submit, WRITE, 0.1)
        first = socket.sent.get(timeout=1)
        queued = pool.submit(connection.submit, READ, 2)
        wait_queued(connection, 1)
        with pytest.raises(BridgeError) as timed_out:
            active.result(timeout=1)
        with pytest.raises(BridgeError) as unsent:
            queued.result(timeout=1)
    assert timed_out.value.status == 504 and timed_out.value.delivery_unknown
    assert not unsent.value.delivery_unknown
    assert socket.closed and connection.closed and socket.sent.empty()
    reply(connection, first)
    assert not connection.pending and not connection.waiting


def test_send_failure_closes_and_wakes_unsent_waiters():
    entered, finish = threading.Event(), threading.Event()

    class FailingSocket(FakeSocket):
        def send(self, value):
            self.sent.put(json.loads(value))
            entered.set()
            assert finish.wait(2)
            raise OSError("synthetic partial write")

    socket = FailingSocket()
    connection = AgentConnection("device", socket)
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(connection.submit, WRITE, 2)
        assert entered.wait(1)
        queued = pool.submit(connection.submit, READ, 2)
        try:
            wait_queued(connection, 1)
        finally:
            finish.set()
        with pytest.raises(BridgeError) as failed:
            active.result(timeout=1)
        with pytest.raises(BridgeError) as unsent:
            queued.result(timeout=1)
    assert failed.value.delivery_unknown and not unsent.value.delivery_unknown
    assert socket.sent.qsize() == 1 and socket.closed
    assert not connection.pending and not connection.waiting


def test_close_wakes_waiters_before_potentially_blocking_socket_close():
    closing, finish = threading.Event(), threading.Event()

    class SlowCloseSocket(FakeSocket):
        def close(self, **kwargs):
            closing.set()
            assert finish.wait(2)
            super().close(**kwargs)

    socket = SlowCloseSocket()
    connection = AgentConnection("device", socket)
    with ThreadPoolExecutor(max_workers=3) as pool:
        active = pool.submit(connection.submit, READ, 3)
        socket.sent.get(timeout=1)
        queued = pool.submit(connection.submit, WRITE, 3)
        wait_queued(connection, 1)
        closer = pool.submit(connection.close, "revoked")
        try:
            assert closing.wait(1)
            with pytest.raises(BridgeError) as sent:
                active.result(timeout=1)
            with pytest.raises(BridgeError) as unsent:
                queued.result(timeout=1)
            assert sent.value.delivery_unknown and not unsent.value.delivery_unknown
            assert not closer.done() and socket.sent.empty()
        finally:
            finish.set()
        closer.result(timeout=1)
    assert not connection.pending and not connection.waiting


def test_expired_unsent_mutation_is_audited_as_rejected(app):
    client, headers, _ = sign_in(app)
    device_id = pair(app, client, headers)["device_id"]
    connection, socket = attach(app, device_id)
    with ThreadPoolExecutor(max_workers=1) as pool:
        active = pool.submit(connection.submit, READ, 2)
        first = socket.sent.get(timeout=1)
        response = client.post(f"/api/devices/{device_id}/request", headers=headers, json=WRITE)
        assert response.status_code == 429 and "before delivery" in response.json["error"]
        assert socket.sent.empty() and not connection.waiting
        reply(connection, first)
        assert active.result(timeout=1)["status"] == 200
    assert not app.extensions["rpc_capacity"].active
    with app.app_context():
        records = [dict(row) for row in db.get_db().execute("SELECT * FROM relay_audit").fetchall()]
    assert len(records) == 1 and records[0]["outcome"] == "rejected"
    assert records[0]["upstream_status"] is None
    assert "private queued prompt" not in str(records)


def test_two_browser_sessions_share_the_device_queue_and_preserve_owner_isolation(app):
    app.config["RPC_TIMEOUT"] = 3
    first_client, first_headers, _ = sign_in(app)
    second_client, second_headers, _ = sign_in(app)
    other_client, other_headers, _ = sign_in(app, "bob")
    device_id = pair(app, first_client, first_headers)["device_id"]
    socket = FakeSocket()
    connection = AgentConnection(device_id, socket, ("opencode", "codex"))
    with app.app_context():
        app.extensions["bridge"].attach(connection, lambda: db.device_authorized(device_id))
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(first_client.post, f"/api/devices/{device_id}/request",
                            headers=first_headers, json=READ)
        first_message = socket.sent.get(timeout=1)
        second = pool.submit(second_client.post, f"/api/devices/{device_id}/codex",
                             headers=second_headers, json={"method": "thread/list", "params": {}})
        wait_queued(connection, 1)
        assert socket.sent.empty()
        assert other_client.post(f"/api/devices/{device_id}/request",
                                 headers=other_headers, json=WRITE).status_code == 404
        assert len(connection.waiting) == 1 and len(connection.pending) == 1
        reply(connection, first_message)
        assert first.result(timeout=1).status_code == 200
        second_message = socket.sent.get(timeout=1)
        assert second_message["type"] == "codex" and second_message["method"] == "thread/list"
        reply(connection, second_message, '{"data":[]}')
        assert second.result(timeout=1).status_code == 200
    assert not app.extensions["rpc_capacity"].active
    assert not connection.pending and not connection.waiting and socket.sent.empty()
