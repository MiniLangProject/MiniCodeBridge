"""Bounded, single-process RPC relay and event subscriptions.

There is deliberately no replay of an RPC after timeout or disconnection:
the local OpenCode process may already have accepted it.
"""

from __future__ import annotations

import json
import queue
import re
import threading
import uuid
from dataclasses import dataclass, field
from urllib.parse import parse_qsl, urlsplit


MAX_BODY = 4 * 1024 * 1024
MAX_REQUEST_BODY = 1024 * 1024
MAX_EVENT = 1024 * 1024
# The initial native connector executes one local HTTP request at a time.
# Bound the in-flight window so queued RPC frames cannot starve WS Ping/Pong.
MAX_PENDING = 1
MAX_SUBSCRIBERS = 8


class BridgeError(Exception):
    def __init__(self, message: str, status: int = 503):
        super().__init__(message)
        self.status = status


def _unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON object key.")
        result[key] = value
    return result


def _bounded_text(value, maximum):
    return (
        isinstance(value, str) and bool(value.strip(" "))
        and len(value.encode("utf-8")) <= maximum
        and not any(ord(c) < 32 or ord(c) == 127 for c in value)
    )


def validate_request(value: object) -> dict:
    if not isinstance(value, dict):
        raise ValueError("A JSON request object is required.")
    if set(value) - {"method", "path", "body"}:
        raise ValueError("Unexpected relay request fields.")
    method = value.get("method")
    path = value.get("path")
    body = value.get("body")
    if method not in {"GET", "POST", "PATCH", "DELETE"}:
        raise ValueError("This HTTP method is not allowed.")
    if not isinstance(path, str) or not 1 <= len(path) <= 8192:
        raise ValueError("A bounded relative OpenCode path is required.")
    if any(ord(c) <= 32 or ord(c) == 127 for c in path):
        raise ValueError("Raw spaces and control characters are not allowed in paths.")
    parsed = urlsplit(path)
    if (
        parsed.scheme or parsed.netloc or parsed.fragment
        or not path.startswith("/") or path.startswith("//")
        or "%" in parsed.path or "\\" in path or "#" in path
    ):
        raise ValueError("Only canonical relative OpenCode paths are allowed.")
    session_id = r"[A-Za-z0-9_-]{1,128}"
    allowed = False
    if method == "GET":
        allowed = parsed.path in {
            "/api/info", "/global/health", "/api/project", "/project",
            "/api/session", "/session", "/session/status", "/api/session/active",
            "/api/model", "/provider",
        } or bool(re.fullmatch(
            rf"/(?:api/)?session/{session_id}(?:/(?:message|children|todo|diff))?",
            parsed.path,
        ))
    elif method == "POST":
        allowed = parsed.path in {"/api/session", "/session"} or bool(re.fullmatch(
            rf"/api/session/{session_id}/(?:prompt|interrupt|model)", parsed.path
        )) or bool(re.fullmatch(
            rf"/session/{session_id}/(?:message|prompt_async|abort)", parsed.path
        ))
    elif method in {"PATCH", "DELETE"}:
        allowed = bool(re.fullmatch(rf"/(?:api/)?session/{session_id}", parsed.path))
    if not allowed:
        raise ValueError("This OpenCode operation is not exposed by the bridge.")
    # Keep query values (including Windows directories) intact, but never let
    # an arbitrary query switch a backend host or inject HTTP headers.
    allowed_query = {
        "directory", "location[directory]", "project", "cursor", "limit",
        "order", "search", "parentID", "archived", "resume",
    }
    model_change = method == "POST" and bool(re.fullmatch(rf"/api/session/{session_id}/model", parsed.path))
    if parsed.path == "/api/model":
        allowed_query = {"location[directory]"}
    elif parsed.path == "/provider":
        allowed_query = {"directory"}
    elif method in {"PATCH", "DELETE"}:
        allowed_query = set() if parsed.path.startswith("/api/") else {"directory"}
    elif model_change:
        allowed_query = set()
    try:
        pairs = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True)
    except ValueError as exc:
        raise ValueError("Invalid query string.") from exc
    if len(pairs) > 12 or len({key for key, _ in pairs}) != len(pairs):
        raise ValueError("Duplicate or excessive query parameters are not allowed.")
    for key, item in pairs:
        if key not in allowed_query or len(item) > 4096:
            raise ValueError("Unsupported query parameter.")
        if any(ord(c) < 32 or ord(c) == 127 for c in item):
            raise ValueError("Control characters are not allowed in query values.")
        if key == "limit" and (not item.isascii() or not item.isdigit() or not 1 <= int(item) <= 500):
            raise ValueError("limit must be between 1 and 500.")
        if key == "order" and item not in {"asc", "desc"}:
            raise ValueError("Invalid session order.")
        if key in {"archived", "resume"} and item not in {"true", "false"}:
            raise ValueError("Invalid boolean query value.")
    document = None
    if body is not None:
        if not isinstance(body, str) or len(body.encode("utf-8")) > MAX_REQUEST_BODY:
            raise ValueError("Request body must be a JSON string of at most 1 MiB.")
        try:
            document = json.loads(body, object_pairs_hook=_unique_json_object)
        except (ValueError, RecursionError) as exc:
            raise ValueError("Request body is not valid JSON.") from exc
        if not isinstance(document, dict):
            raise ValueError("OpenCode request bodies must be JSON objects.")
    if method in {"GET", "DELETE"} and body is not None:
        raise ValueError("GET and DELETE requests cannot include a body.")
    if method == "PATCH":
        if not isinstance(document, dict) or set(document) != {"title"} or not _bounded_text(document["title"], 4096):
            raise ValueError("Session updates may only contain a nonempty title of at most 4096 UTF-8 bytes.")
    if model_change:
        model = document.get("model") if isinstance(document, dict) else None
        if (
            not isinstance(document, dict) or set(document) != {"model"}
            or not isinstance(model, dict) or not {"id", "providerID"} <= set(model)
            or set(model) - {"id", "providerID", "variant"}
            or not all(_bounded_text(value, 1024) for value in model.values())
        ):
            raise ValueError("A model reference with id, providerID and optional variant is required.")
    return {"method": method, "path": path, "body": body}


@dataclass
class Pending:
    ready: threading.Event = field(default_factory=threading.Event)
    response: dict | None = None
    error: str | None = None


class AgentConnection:
    def __init__(self, device_id: str, socket):
        self.device_id = device_id
        self.socket = socket
        self.lock = threading.RLock()
        self.send_lock = threading.Lock()
        self.pending: dict[str, Pending] = {}
        self.closed = False

    def submit(self, request: dict, timeout: float) -> dict:
        request_id = uuid.uuid4().hex
        item = Pending()
        with self.lock:
            if self.closed:
                raise BridgeError("Device is offline.")
            if len(self.pending) >= MAX_PENDING:
                raise BridgeError("Device has too many pending requests.", 429)
            self.pending[request_id] = item
        try:
            with self.send_lock:
                with self.lock:
                    if self.closed:
                        raise BridgeError("Device disconnected before delivery.")
                self.socket.send(json.dumps({"type": "request", "id": request_id, **request}))
        except Exception as exc:
            with self.lock:
                self.pending.pop(request_id, None)
            if isinstance(exc, BridgeError):
                raise
            self.close("Device connection failed; delivery may be unknown.")
            raise BridgeError("Device connection failed; delivery may be unknown.") from exc
        completed = item.ready.wait(timeout)
        with self.lock:
            self.pending.pop(request_id, None)
        if not completed:
            raise BridgeError(
                "Device response timed out. Delivery is unknown; inspect the chat before retrying.",
                504,
            )
        if item.error:
            raise BridgeError(item.error)
        return item.response

    def resolve(self, message: dict) -> None:
        request_id, status, body = message.get("id"), message.get("status"), message.get("body")
        if not isinstance(request_id, str) or len(request_id) > 128:
            raise ValueError("Invalid response identifier.")
        if isinstance(status, bool) or not isinstance(status, int) or not 100 <= status <= 599:
            raise ValueError("Invalid response status.")
        if body is not None and (not isinstance(body, str) or len(body.encode("utf-8")) > MAX_BODY):
            raise ValueError("Invalid response body.")
        with self.lock:
            item = self.pending.get(request_id)
            if item is not None and not item.ready.is_set():
                item.response = {"status": status, "body": body}
                item.ready.set()

    def close(self, reason: str) -> None:
        with self.lock:
            if self.closed:
                return
            self.closed = True
            for item in self.pending.values():
                item.error = reason
                item.ready.set()
            self.pending.clear()
        try:
            # Do not wait for a blocked writer before waking pending callers.
            self.socket.close(reason=1008, message=reason[:100])
        except Exception:
            pass


class Bridge:
    def __init__(self):
        self.lock = threading.RLock()
        self.connections: dict[str, AgentConnection] = {}
        self.subscribers: dict[str, list[queue.Queue]] = {}

    def online(self, device_id: str) -> bool:
        with self.lock:
            connection = self.connections.get(device_id)
            return connection is not None and not connection.closed

    def attach(self, connection: AgentConnection, authorize) -> None:
        with self.lock:
            # This check is serialized with disconnect after DB revocation.
            if not authorize():
                raise BridgeError("Device authorization was revoked.", 403)
            old = self.connections.get(connection.device_id)
            self.connections[connection.device_id] = connection
        if old is not None:
            old.close("Connection replaced; delivery of pending requests may be unknown.")
        self.publish(connection.device_id, "status", {"online": True})
        self.publish(connection.device_id, "resync", {"reason": "agent_connected"})

    def detach(self, connection: AgentConnection) -> None:
        with self.lock:
            if self.connections.get(connection.device_id) is not connection:
                connection.close("Connection ended.")
                return
            del self.connections[connection.device_id]
        connection.close("Device disconnected; delivery of pending requests may be unknown.")
        self.publish(connection.device_id, "status", {"online": False})

    def disconnect(self, device_id: str, reason="Device authorization was revoked.") -> None:
        with self.lock:
            connection = self.connections.pop(device_id, None)
        if connection is not None:
            connection.close(reason)
        self.publish(device_id, "status", {"online": False})

    def request(self, device_id: str, request: dict, timeout: float, authorize) -> dict:
        with self.lock:
            if not authorize():
                raise BridgeError("Device authorization was revoked.", 403)
            connection = self.connections.get(device_id)
            if connection is None or connection.closed:
                raise BridgeError("Device is offline.")
        return connection.submit(request, timeout)

    def subscribe(self, device_id: str) -> queue.Queue:
        with self.lock:
            channels = self.subscribers.setdefault(device_id, [])
            if len(channels) >= MAX_SUBSCRIBERS:
                raise BridgeError("Too many live views for this device.", 429)
            channel = queue.Queue(maxsize=32)
            channels.append(channel)
            return channel

    def unsubscribe(self, device_id: str, channel: queue.Queue) -> None:
        with self.lock:
            channels = self.subscribers.get(device_id, [])
            if channel in channels:
                channels.remove(channel)
            if not channels:
                self.subscribers.pop(device_id, None)

    def publish(self, device_id: str, kind: str, payload: object) -> None:
        with self.lock:
            for channel in self.subscribers.get(device_id, []):
                try:
                    channel.put_nowait((kind, payload))
                except queue.Full:
                    while True:
                        try:
                            channel.get_nowait()
                        except queue.Empty:
                            break
                    channel.put_nowait(("resync", {"reason": "subscriber_overflow"}))
