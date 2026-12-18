"""Bounded, single-process RPC relay and event subscriptions.

There is deliberately no replay of an RPC after timeout or disconnection:
the local OpenCode process may already have accepted it.
"""

from __future__ import annotations

import json
import math
import queue
import re
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from urllib.parse import parse_qsl, urlsplit


MAX_BODY = 4 * 1024 * 1024
MAX_REQUEST_BODY = 1024 * 1024
MAX_EVENT = 1024 * 1024
# The initial native connector executes one local HTTP request at a time.
# Bound the in-flight window so queued RPC frames cannot starve WS Ping/Pong.
MAX_PENDING = 1
MAX_WAITING = 3
MAX_SUBSCRIBERS = 8
MAX_QUEUED_EVENT_BYTES = 4 * 1024 * 1024
MAX_ANSWER_TEXT = 65536
MAX_ANSWER_NUMBER = 9007199254740991


class BridgeError(Exception):
    def __init__(self, message: str, status: int = 503, *, delivery_unknown: bool = False):
        super().__init__(message)
        self.status = status
        self.delivery_unknown = delivery_unknown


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


def _prompt_text(value):
    # Prompt contents are data, not HTTP headers: retain newlines and tabs.
    return isinstance(value, str) and bool(value) and len(value.encode("utf-8")) <= MAX_REQUEST_BODY


def _message_id(value):
    return isinstance(value, str) and re.fullmatch(r"msg_[A-Za-z0-9_-]{1,124}", value) is not None


def _model_reference(value, legacy=False):
    required = {"modelID" if legacy else "id", "providerID"}
    allowed = required if legacy else required | {"variant"}
    return (
        isinstance(value, dict) and required <= set(value) <= allowed
        and all(_bounded_text(item, 1024) for item in value.values())
    )


def _reject_json_constant(value):
    raise ValueError("Non-finite numbers are not valid JSON.")


def _answer_decimal(value):
    try:
        return Decimal(value)
    except InvalidOperation as exc:
        raise ValueError("Invalid form answer number.") from exc


def strict_json(value, *, precise_numbers=False):
    """Reject ambiguous keys and non-JSON numeric extensions at trust boundaries."""
    document = json.loads(value, object_pairs_hook=_unique_json_object, parse_constant=_reject_json_constant,
                          parse_float=_answer_decimal if precise_numbers else float)
    pending = [(document, 0)]
    visited = 0
    while pending:
        item, depth = pending.pop()
        visited += 1
        if depth > 16 or visited > 65536:
            raise ValueError("JSON structure exceeds the protocol limits.")
        if isinstance(item, float) and not math.isfinite(item):
            raise ValueError("Non-finite numbers are not valid JSON.")
        if isinstance(item, Decimal) and not item.is_finite():
            raise ValueError("Non-finite numbers are not valid JSON.")
        if isinstance(item, str):
            try:
                item.encode("utf-8")
            except UnicodeEncodeError as exc:
                raise ValueError("JSON strings must contain valid Unicode.") from exc
        elif isinstance(item, (dict, list)):
            if len(item) > 16384:
                raise ValueError("JSON collection exceeds the protocol limit.")
            if isinstance(item, dict):
                pending.extend((key, depth + 1) for key in item)
                pending.extend((child, depth + 1) for child in item.values())
            else:
                pending.extend((child, depth + 1) for child in item)
    return document


def _answer_text(value):
    # Form answers are content: preserve empty strings, newlines and tabs.
    return isinstance(value, str) and len(value.encode("utf-8")) <= MAX_ANSWER_TEXT


def _answer_strings(value):
    return isinstance(value, list) and len(value) <= 128 and all(_answer_text(item) for item in value)


def _answer_key(value):
    # Field keys are opaque upstream identifiers, including literal spaces.
    return (isinstance(value, str) and 1 <= len(value.encode("utf-8")) <= 128
            and not any(ord(character) < 32 or ord(character) == 127 for character in value))


def _form_value(value):
    if isinstance(value, str):
        return _answer_text(value)
    if isinstance(value, bool):
        return True
    if isinstance(value, (int, Decimal)):
        # Compare decimals before binary floating-point rounding; the native
        # policy enforces the same bound on the original JSON number lexeme.
        return -MAX_ANSWER_NUMBER <= value <= MAX_ANSWER_NUMBER
    return _answer_strings(value)


def _validate_mutation_body(path, document):
    modern = path.startswith("/api/")
    if path.startswith("/question/"):
        if path.endswith("/reject"):
            if document is not None:
                raise ValueError("Rejecting a question accepts no request body.")
        elif (not isinstance(document, dict) or set(document) != {"answers"}
              or not isinstance(document["answers"], list) or len(document["answers"]) > 64
              or not all(_answer_strings(answer) for answer in document["answers"])):
            raise ValueError("Question replies require at most 64 ordered arrays of bounded answer strings.")
    elif modern and "/form/" in path and path.endswith("/reply"):
        if not isinstance(document, dict) or set(document) != {"answer"}:
            raise ValueError("Form replies require only an answer object.")
        answer = document["answer"]
        if (not isinstance(answer, dict) or len(answer) > 64
                or not all(_answer_key(key) and _form_value(value) for key, value in answer.items())):
            raise ValueError("Form answers require bounded field keys and string, number, boolean or string-array values.")
    elif path in {"/api/session", "/session"}:
        allowed = {"title", "location"} if modern else {"title"}
        if not isinstance(document, dict) or set(document) - allowed:
            raise ValueError("Session creation only accepts title and, for OpenCode 2, location.directory.")
        if "title" in document and not _bounded_text(document["title"], 4096):
            raise ValueError("Invalid session title.")
        if "location" in document:
            location = document["location"]
            if not isinstance(location, dict) or set(location) != {"directory"} or not _bounded_text(location["directory"], 4096):
                raise ValueError("Session location must contain only a bounded directory.")
    elif path.endswith(("/abort", "/interrupt")):
        if document is not None and document != {}:
            raise ValueError("Stopping a session accepts no options in its body.")
    elif path.startswith("/api/experimental/automation/"):
        if document is not None and document != {}:
            raise ValueError("Pausing or resuming an automation accepts no options in its body.")
    elif path.endswith("/model"):
        if not isinstance(document, dict) or set(document) != {"model"} or not _model_reference(document["model"]):
            raise ValueError("A model reference with id, providerID and optional variant is required.")
    elif modern:
        if (
            not isinstance(document, dict) or set(document) - {"text", "id"}
            or not _prompt_text(document.get("text"))
            or ("id" in document and not _message_id(document["id"]))
        ):
            raise ValueError("Prompts require text and an optional original message ID.")
    else:
        if not isinstance(document, dict) or set(document) - {"parts", "model", "variant", "messageID"}:
            raise ValueError("Legacy prompts only accept text parts, a model, variant and message ID.")
        parts = document.get("parts")
        if (
            not isinstance(parts, list) or not 1 <= len(parts) <= 256
            or any(not isinstance(part, dict) or set(part) != {"type", "text"}
                   or part["type"] != "text" or not _prompt_text(part["text"]) for part in parts)
            or ("model" in document and not _model_reference(document["model"], legacy=True))
            or ("variant" in document and not _bounded_text(document["variant"], 1024))
            or ("messageID" in document and not _message_id(document["messageID"]))
        ):
            raise ValueError("Invalid legacy text prompt or model reference.")


def validate_request(value: object) -> dict:
    if not isinstance(value, dict):
        raise ValueError("A JSON request object is required.")
    if set(value) - {"method", "path", "body"}:
        raise ValueError("Unexpected relay request fields.")
    method = value.get("method")
    path = value.get("path")
    body = value.get("body")
    if not isinstance(method, str) or method not in {"GET", "POST", "PATCH", "DELETE"}:
        raise ValueError("This HTTP method is not allowed.")
    if not isinstance(path, str) or not 1 <= len(path) <= 8192:
        raise ValueError("A bounded relative OpenCode path is required.")
    if any(ord(c) <= 32 or ord(c) == 127 for c in path):
        raise ValueError("Raw spaces and control characters are not allowed in paths.")
    path.encode("utf-8")
    parsed = urlsplit(path)
    if (
        parsed.scheme or parsed.netloc or parsed.fragment
        or not path.startswith("/") or path.startswith("//")
        or "%" in parsed.path or "\\" in path or "#" in path
    ):
        raise ValueError("Only canonical relative OpenCode paths are allowed.")
    session_id = r"[A-Za-z0-9_-]{1,128}"
    automation_base = "/api/experimental/automation"
    automation_id = r"aut_[A-Za-z0-9_-]{1,124}"
    automation = parsed.path == automation_base or parsed.path.startswith(automation_base + "/")
    question_id = r"que[A-Za-z0-9_-]{0,125}"
    question = parsed.path == "/question" or parsed.path.startswith("/question/")
    form_session_id = r"ses[A-Za-z0-9_-]{0,125}"
    form_id = r"frm_[A-Za-z0-9_-]{1,124}"
    form_base = rf"/api/session/{form_session_id}/form"
    form_detail = rf"{form_base}/{form_id}"
    form = parsed.path == "/api/form" or bool(re.fullmatch(rf"{form_base}(?:/{form_id}(?:/reply)?)?", parsed.path))
    message_detail = method == "GET" and bool(re.fullmatch(
        rf"/(?:api/)?session/{session_id}/message/msg_[A-Za-z0-9_-]{{1,124}}", parsed.path,
    ))
    allowed = False
    if method == "GET":
        allowed = parsed.path in {
            "/api/info", "/global/health", "/api/project", "/project",
            "/api/session", "/session", "/session/status", "/api/session/active",
            "/api/model", "/provider", automation_base, "/question", "/api/form",
        } or bool(re.fullmatch(
            rf"/(?:api/)?session/{session_id}(?:/(?:message|children|todo|diff))?",
            parsed.path,
        )) or message_detail or bool(re.fullmatch(
            rf"{automation_base}/{automation_id}", parsed.path,
        )) or bool(re.fullmatch(
            rf"{form_base}(?:/{form_id})?", parsed.path,
        ))
    elif method == "POST":
        allowed = parsed.path in {"/api/session", "/session"} or bool(re.fullmatch(
            rf"/api/session/{session_id}/(?:prompt|interrupt|model)", parsed.path
        )) or bool(re.fullmatch(
            rf"/session/{session_id}/(?:message|prompt_async|abort)", parsed.path
        )) or bool(re.fullmatch(
            rf"{automation_base}/{automation_id}/(?:pause|resume)", parsed.path
        )) or bool(re.fullmatch(
            rf"/question/{question_id}/(?:reply|reject)", parsed.path
        )) or bool(re.fullmatch(
            rf"{form_detail}/reply", parsed.path
        ))
    elif method in {"PATCH", "DELETE"}:
        allowed = bool(re.fullmatch(rf"/(?:api/)?session/{session_id}", parsed.path))
        if method == "DELETE":
            allowed = allowed or bool(re.fullmatch(form_detail, parsed.path))
    if not allowed:
        raise ValueError("This OpenCode operation is not exposed by the bridge.")
    # Keep query values (including Windows directories) intact, but never let
    # an arbitrary query switch a backend host or inject HTTP headers.
    allowed_query = {
        "directory", "location[directory]", "project", "cursor", "limit",
        "order", "search", "parentID", "archived", "resume",
    }
    if question:
        allowed_query = {"directory"}
    elif form:
        allowed_query = {"location[directory]"} if parsed.path == "/api/form" else set()
    elif automation:
        allowed_query = {"directory", "sessionID"} if method == "GET" and parsed.path == automation_base else set()
    elif parsed.path == "/api/model":
        allowed_query = {"location[directory]"}
    elif parsed.path == "/provider":
        allowed_query = {"directory"}
    elif message_detail:
        allowed_query = set() if parsed.path.startswith("/api/") else {"directory"}
    elif method in {"PATCH", "DELETE"}:
        allowed_query = set() if parsed.path.startswith("/api/") else {"directory"}
    elif method == "POST":
        allowed_query = set() if parsed.path.startswith("/api/") else {"directory"}
        if parsed.path.endswith("/interrupt"):
            allowed_query = {"resume"}
    try:
        if re.search(r"%(?![0-9A-Fa-f]{2})", parsed.query):
            raise ValueError("Invalid percent encoding.")
        pairs = parse_qsl(parsed.query, keep_blank_values=True, strict_parsing=True, errors="strict", max_num_fields=12)
    except ValueError as exc:
        raise ValueError("Invalid query string.") from exc
    if len(pairs) > 12 or len({key for key, _ in pairs}) != len(pairs):
        raise ValueError("Duplicate or excessive query parameters are not allowed.")
    for key, item in pairs:
        if key not in allowed_query or len(item) > 4096:
            raise ValueError("Unsupported query parameter.")
        if any(ord(c) < 32 or ord(c) == 127 for c in item):
            raise ValueError("Control characters are not allowed in query values.")
        if automation and key == "directory" and not _bounded_text(item, 4096):
            raise ValueError("Automation directory must be nonempty and at most 4096 UTF-8 bytes.")
        if (question or form) and key in {"directory", "location[directory]"} and not _bounded_text(item, 4096):
            raise ValueError("Question directory must be nonempty and at most 4096 UTF-8 bytes.")
        if automation and key == "sessionID" and not re.fullmatch(r"ses[A-Za-z0-9_-]{0,125}", item):
            raise ValueError("Invalid automation session filter.")
        if key == "limit" and (not item.isascii() or not item.isdigit() or not 1 <= int(item) <= 500):
            raise ValueError("limit must be between 1 and 500.")
        if key == "order" and item not in {"asc", "desc"}:
            raise ValueError("Invalid session order.")
        if key in {"archived", "resume"} and item not in {"true", "false"}:
            raise ValueError("Invalid boolean query value.")
        if key == "resume" and method == "POST" and item != "false":
            raise ValueError("The bridge exposes stopping, not resuming a session.")
    document = None
    if body is not None:
        if not isinstance(body, str) or len(body.encode("utf-8")) > MAX_REQUEST_BODY:
            raise ValueError("Request body must be a JSON string of at most 1 MiB.")
        try:
            document = strict_json(body, precise_numbers=form and method == "POST")
        except (ValueError, RecursionError) as exc:
            raise ValueError("Request body is not valid JSON.") from exc
        if not isinstance(document, dict):
            raise ValueError("OpenCode request bodies must be JSON objects.")
    if method in {"GET", "DELETE"} and body is not None:
        raise ValueError("GET and DELETE requests cannot include a body.")
    if method == "PATCH":
        if not isinstance(document, dict) or set(document) != {"title"} or not _bounded_text(document["title"], 4096):
            raise ValueError("Session updates may only contain a nonempty title of at most 4096 UTF-8 bytes.")
    if method == "POST":
        _validate_mutation_body(parsed.path, document)
    return {"method": method, "path": path, "body": body}


@dataclass
class Pending:
    ready: threading.Event = field(default_factory=threading.Event)
    response: dict | None = None
    error: str | None = None


class AgentConnection:
    def __init__(self, device_id: str, socket, services=("opencode",)):
        self.device_id = device_id
        self.socket = socket
        self.services = frozenset(services)
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.send_lock = threading.Lock()
        self.pending: dict[str, Pending] = {}
        self.waiting: deque[object] = deque()
        self.closed = False

    def submit(self, request: dict, timeout: float, before_send=None) -> dict:
        # Waiting is local to this live connection and consumes the caller's
        # existing deadline. Only the FIFO head can become an on-wire request.
        # A replacement connection never inherits work from this queue.
        deadline = time.monotonic() + timeout
        request_id = uuid.uuid4().hex
        item = Pending()
        ticket = object()
        with self.changed:
            if self.closed:
                raise BridgeError("Device is offline.")
            if len(self.waiting) >= MAX_WAITING:
                raise BridgeError("Device has too many pending requests.", 429)
            self.waiting.append(ticket)
            try:
                while True:
                    if self.closed:
                        raise BridgeError("Device disconnected before delivery.")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise BridgeError("Device request timed out before delivery.", 429)
                    if self.waiting[0] is ticket and len(self.pending) < MAX_PENDING:
                        self.waiting.popleft()
                        self.pending[request_id] = item
                        break
                    self.changed.wait(remaining)
            finally:
                if ticket in self.waiting:
                    self.waiting.remove(ticket)
                    self.changed.notify_all()
        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not self.send_lock.acquire(timeout=remaining):
                raise BridgeError("Device request timed out before delivery.", 429)
            try:
                # Authorization can change while a writer is queued. Admit at
                # the final dispatch boundary, not only when choosing a link.
                if before_send is not None:
                    before_send()
                with self.lock:
                    if self.closed:
                        raise BridgeError("Device disconnected before delivery.")
                    if time.monotonic() >= deadline:
                        raise BridgeError("Device request timed out before delivery.", 429)
                try:
                    self.socket.send(json.dumps({"type": "request", "id": request_id, **request}))
                except Exception as exc:
                    self.close("Device connection failed; delivery may be unknown.")
                    raise BridgeError("Device connection failed; delivery may be unknown.", delivery_unknown=True) from exc
            finally:
                self.send_lock.release()
            item.ready.wait(max(0.0, deadline - time.monotonic()))
            with self.changed:
                # Decide response versus timeout under the same lock as
                # resolve/close. Never release the wire slot before poisoning
                # a timed-out link: the native operation may still be running.
                timed_out = not item.ready.is_set()
                if timed_out:
                    close_socket = self._close_locked("Device response timed out; delivery may be unknown.")
                else:
                    close_socket = False
            if timed_out:
                if close_socket:
                    self._close_socket("Device response timed out; delivery may be unknown.")
                raise BridgeError(
                    "Device response timed out. Delivery is unknown; inspect the chat before retrying.",
                    504,
                    delivery_unknown=True,
                )
            if item.error:
                raise BridgeError(item.error, delivery_unknown=True)
            return item.response
        finally:
            with self.changed:
                self.pending.pop(request_id, None)
                self.changed.notify_all()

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

    def _close_locked(self, reason: str) -> bool:
        if self.closed:
            return False
        self.closed = True
        for item in self.pending.values():
            item.error = reason
            item.ready.set()
        self.pending.clear()
        self.waiting.clear()
        self.changed.notify_all()
        return True

    def _close_socket(self, reason: str) -> None:
        try:
            # Do not wait for a blocked writer before waking pending callers.
            self.socket.close(reason=1008, message=reason[:100])
        except Exception:
            pass

    def close(self, reason: str) -> None:
        with self.changed:
            close_socket = self._close_locked(reason)
        if close_socket:
            self._close_socket(reason)


class EventQueue(queue.Queue):
    """Bound both item count and serialized event bytes for slow consumers."""

    def __init__(self):
        super().__init__(maxsize=32)
        self.payload_bytes = 0

    def offer(self, kind, payload, size):
        with self.not_full:
            if self._qsize() >= self.maxsize or self.payload_bytes + size > MAX_QUEUED_EVENT_BYTES:
                raise queue.Full
            self._put((kind, payload, size))
            self.payload_bytes += size
            self.unfinished_tasks += 1
            self.not_empty.notify()

    def _get(self):
        kind, payload, size = super()._get()
        self.payload_bytes -= size
        return kind, payload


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
        service = "codex" if request.get("type") == "codex" else "opencode"
        with self.lock:
            if not authorize():
                raise BridgeError("Device authorization was revoked.", 403)
            connection = self.connections.get(device_id)
            if connection is None or connection.closed:
                raise BridgeError("Device is offline.")
            if service not in connection.services:
                raise BridgeError("This service is not enabled in the connected computer's connector.", 409)

        def admit():
            with self.lock:
                if self.connections.get(device_id) is not connection or connection.closed:
                    raise BridgeError("Device connection changed before delivery.")
                if not authorize():
                    raise BridgeError("Device authorization was revoked.", 403)
                if service not in connection.services:
                    raise BridgeError("This service is not enabled in the connected computer's connector.", 409)

        return connection.submit(request, timeout, before_send=admit)

    def subscribe(self, device_id: str) -> queue.Queue:
        with self.lock:
            channels = self.subscribers.setdefault(device_id, [])
            if len(channels) >= MAX_SUBSCRIBERS:
                raise BridgeError("Too many live views for this device.", 429)
            channel = EventQueue()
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
        size = len(json.dumps(payload, separators=(",", ":")).encode("utf-8")) + len(kind)
        with self.lock:
            for channel in self.subscribers.get(device_id, []):
                try:
                    channel.offer(kind, payload, size)
                except queue.Full:
                    while True:
                        try:
                            channel.get_nowait()
                        except queue.Empty:
                            break
                    channel.offer("resync", {"reason": "subscriber_overflow"}, 64)
