"""Narrow Codex app-server operations for an already paired computer.

This is not a general JSON-RPC tunnel. The native connector repeats these
checks, owns the local connection, and binds callback replies to an outstanding
request in that connection. Browser input cannot select a process, socket,
credential, permission profile, or replacement execution environment.
"""

from __future__ import annotations

import json
import math
import re
from decimal import Decimal

from .bridge import MAX_REQUEST_BODY, MAX_ANSWER_NUMBER, MAX_ANSWER_TEXT, strict_json


SERVICES = frozenset({"opencode", "codex"})
SOURCE_KINDS = frozenset({
    "cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
    "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown",
})
MUTATIONS = {
    "thread/start": "codex_create",
    "turn/start": "codex_prompt",
    "turn/steer": "codex_steer",
    "turn/interrupt": "codex_stop",
    "thread/name/set": "codex_rename",
    "thread/delete": "codex_delete",
    "bridge/requests/respond": "codex_request_reply",
}
PAGINATION = {"cursor", "limit"}
METHOD_FIELDS = {
    "bridge/status": (set(), set()),
    "bridge/requests/list": ({"threadId"}, {"threadId"}),
    "bridge/requests/respond": ({"threadId", "requestId", "response"}, {"threadId", "requestId", "response"}),
    "project/list": (set(), PAGINATION | {"sortKey", "sortDirection"}),
    "project/read": ({"projectId"}, {"projectId"}),
    "thread/list": (set(), PAGINATION | {
        "projectId", "cwd", "archived", "sortKey", "sortDirection", "sourceKinds",
        "modelProviders", "searchTerm", "parentThreadId", "ancestorThreadId", "currentAccountOnly",
    }),
    "thread/read": ({"threadId"}, {"threadId", "includeTurns"}),
    "thread/resume": ({"threadId"}, {"threadId", "excludeTurns"}),
    "thread/start": ({"cwd"}, {"cwd", "projectId", "model"}),
    "thread/turns/list": ({"threadId"}, {"threadId", "sortDirection", "itemsView"} | PAGINATION),
    "thread/items/list": ({"threadId"}, {"threadId", "turnId", "sortDirection"} | PAGINATION),
    "thread/items/read": ({"threadId", "turnId", "itemIds"}, {"threadId", "turnId", "itemIds"}),
    "thread/loaded/list": (set(), PAGINATION),
    "thread/unsubscribe": ({"threadId"}, {"threadId"}),
    "thread/name/set": ({"threadId", "name"}, {"threadId", "name"}),
    "thread/delete": ({"threadId"}, {"threadId"}),
    "turn/start": ({"threadId", "input"}, {"threadId", "input", "model", "effort"}),
    "turn/steer": ({"threadId", "expectedTurnId", "input"}, {"threadId", "expectedTurnId", "input"}),
    "turn/interrupt": ({"threadId", "turnId"}, {"threadId", "turnId"}),
    "model/list": (set(), PAGINATION | {"includeHidden", "modelProvider"}),
    "environment/info": ({"environmentId"}, {"environmentId"}),
    "environment/status": ({"environmentId"}, {"environmentId"}),
}


def validate_services(value):
    """Capabilities are supplied by the authenticated connector, not browsers."""
    if (not isinstance(value, (list, tuple)) or not 1 <= len(value) <= 2
            or any(not isinstance(item, str) or item not in SERVICES for item in value)
            or len(set(value)) != len(value)):
        raise ValueError("Connector services must contain OpenCode, Codex, or both once.")
    return tuple(value)


def public_services(value):
    """Stored capabilities remain useful while the computer is offline."""
    try:
        return list(validate_services(strict_json(value)))
    except (ValueError, TypeError, RecursionError):
        return []


def _text(value, maximum, *, empty=False, controls=False):
    if not isinstance(value, str):
        return False
    try:
        return ((empty or bool(value.strip(" ")))
                and len(value.encode("utf-8")) <= maximum
                and (controls or not any(ord(c) < 32 or ord(c) == 127 for c in value)))
    except UnicodeEncodeError:
        return False


def _identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None


def _absolute_local_directory(value):
    # Interpret native paths only, never URL/remote-host syntax. The user must
    # deliberately choose a local directory for a new local Codex thread.
    return (_text(value, 4096) and "://" not in value
            and ((value.startswith("/") and not value.startswith("//"))
                 or re.match(r"^[A-Za-z]:[\\/]", value) is not None))


def _strings(value, maximum, count, *, empty=False, controls=False):
    return (isinstance(value, list) and len(value) <= count
            and all(_text(item, maximum, empty=empty, controls=controls) for item in value))


def _form_value(value):
    if isinstance(value, str):
        return _text(value, MAX_ANSWER_TEXT, empty=True, controls=True)
    if isinstance(value, bool):
        return True
    if isinstance(value, (int, Decimal)):
        return (not isinstance(value, Decimal) or value.is_finite()) and -MAX_ANSWER_NUMBER <= value <= MAX_ANSWER_NUMBER
    if isinstance(value, float):
        return math.isfinite(value) and -MAX_ANSWER_NUMBER <= value <= MAX_ANSWER_NUMBER
    return _strings(value, MAX_ANSWER_TEXT, 128, empty=True, controls=True)


def _callback_response(value):
    if not isinstance(value, dict):
        return False
    if set(value) == {"decision"}:
        # A reply cannot install a policy or blanket approval for later work.
        return isinstance(value["decision"], str) and value["decision"] in {"accept", "decline", "cancel"}
    if set(value) == {"answers"}:
        answers = value["answers"]
        return (isinstance(answers, dict) and len(answers) <= 64
                and all(_text(key, 128)
                        and isinstance(answer, dict) and set(answer) == {"answers"}
                        and _strings(answer["answers"], MAX_ANSWER_TEXT, 128, empty=True, controls=True)
                        for key, answer in answers.items()))
    if set(value) in ({"action"}, {"action", "content"}):
        action, content = value.get("action"), value.get("content")
        if not isinstance(action, str) or action not in {"accept", "decline", "cancel"}:
            return False
        if content is None:
            return True
        return (action == "accept" and isinstance(content, dict) and len(content) <= 64
                and all(_text(key, 128) and _form_value(item) for key, item in content.items()))
    if set(value) in ({"permissions"}, {"permissions", "scope"}):
        # Unsupported permission grants are handled locally. Explicit denial
        # sends an empty grant, never a browser-defined filesystem/network rule.
        return value["permissions"] == {} and value.get("scope", "turn") == "turn"
    return False


def encode_params(value):
    """Retain finite decimal answers without a binary floating-point roundtrip."""
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError("Codex parameters must contain finite numbers.")
        return str(value)
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(key, ensure_ascii=False) + ":" + encode_params(item)
                               for key, item in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(encode_params(item) for item in value) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def validate_codex_request(value):
    if not isinstance(value, dict) or set(value) - {"method", "params"}:
        raise ValueError("A Codex method and parameter object are required.")
    method = value.get("method")
    if not isinstance(method, str) or method not in METHOD_FIELDS:
        raise ValueError("This Codex operation is not exposed by the bridge.")
    params = value.get("params", {})
    required, allowed = METHOD_FIELDS[method]
    if not isinstance(params, dict) or not required <= set(params) <= allowed:
        raise ValueError("Unsupported Codex operation parameters.")
    for key, item in params.items():
        if key in {"threadId", "turnId", "expectedTurnId", "requestId", "projectId", "parentThreadId", "ancestorThreadId", "environmentId"}:
            nullable = (key in {"parentThreadId", "ancestorThreadId"}
                        or (key == "projectId" and method in {"thread/list", "thread/start"})
                        or (key == "turnId" and method == "thread/items/list"))
            if not ((nullable and item is None) or _identifier(item)):
                raise ValueError("Invalid Codex identity.")
        elif key == "limit":
            if item is not None and (type(item) is not int or not 1 <= item <= 500):
                raise ValueError("Codex page size must be between 1 and 500.")
        elif key == "cursor":
            if item is not None and not _text(item, 4096):
                raise ValueError("Invalid Codex continuation cursor.")
        elif key in {"includeTurns", "excludeTurns", "currentAccountOnly"}:
            if type(item) is not bool:
                raise ValueError("Invalid Codex boolean option.")
        elif key in {"archived", "includeHidden"}:
            if item is not None and type(item) is not bool:
                raise ValueError("Invalid Codex boolean filter.")
        elif key == "sortDirection":
            if item is not None and (not isinstance(item, str) or item not in {"asc", "desc"}):
                raise ValueError("Invalid Codex sort direction.")
        elif key == "sortKey":
            choices = {"position", "recencyAt"} if method == "project/list" else {"created_at", "updated_at", "recency_at", "section_position"}
            if item is not None and (not isinstance(item, str) or item not in choices):
                raise ValueError("Invalid Codex sort key.")
        elif key == "itemsView":
            if item is not None and (not isinstance(item, str) or item not in {"notLoaded", "summary", "full"}):
                raise ValueError("Invalid Codex history view.")
        elif key in {"model", "modelProvider", "effort", "searchTerm"}:
            if item is not None and not _text(item, 1024):
                raise ValueError("Invalid Codex model, effort or search text.")
        elif key == "name":
            if not _text(item, 4096):
                raise ValueError("A bounded Codex conversation name is required.")
        elif key == "cwd":
            if method == "thread/start" and not _absolute_local_directory(item):
                raise ValueError("A new local Codex conversation requires an explicit absolute local directory.")
            if item is not None and not (_text(item, 4096) or
                    (method == "thread/list" and _strings(item, 4096, 32) and len(item) > 0)):
                raise ValueError("Invalid Codex working directory.")
        elif key == "sourceKinds":
            if item is not None and not (_strings(item, 32, len(SOURCE_KINDS))
                    and len(set(item)) == len(item) and all(source in SOURCE_KINDS for source in item)):
                raise ValueError("Invalid Codex source filter.")
        elif key == "modelProviders":
            if item is not None and not _strings(item, 1024, 32):
                raise ValueError("Invalid Codex provider filter.")
        elif key == "itemIds":
            if (not isinstance(item, list) or not 1 <= len(item) <= 100
                    or not all(_identifier(identifier) for identifier in item)
                    or len(set(item)) != len(item)):
                raise ValueError("Codex item reads require one to 100 original item IDs.")
        elif key == "input":
            if (not isinstance(item, list) or not 1 <= len(item) <= 256
                    or any(not isinstance(part, dict) or not {"type", "text"} <= set(part) <= {"type", "text", "text_elements"}
                           or part.get("type") != "text" or not _text(part.get("text"), MAX_REQUEST_BODY, controls=True)
                           or ("text_elements" in part and part["text_elements"] != []) for part in item)):
                raise ValueError("Codex input accepts bounded plain text only.")
        elif key == "response" and not _callback_response(item):
            raise ValueError("Invalid Codex request response.")
    if params.get("parentThreadId") is not None and params.get("ancestorThreadId") is not None:
        raise ValueError("Choose a Codex parent or ancestor filter, not both.")
    if method == "project/list" and params.get("sortDirection") is not None and params.get("sortKey") is None:
        raise ValueError("A project sort direction requires a sort key.")
    try:
        encoded = encode_params(params)
        if len(encoded.encode("utf-8")) > MAX_REQUEST_BODY:
            raise ValueError("Codex parameters exceed 1 MiB.")
        # Also bound depth/items for callers other than Flask's strict parser.
        strict_json(encoded, precise_numbers=True)
    except (TypeError, OverflowError, UnicodeEncodeError, RecursionError) as exc:
        raise ValueError("Invalid Codex parameter encoding.") from exc
    return {"type": "codex", "method": method, "params": encoded}
