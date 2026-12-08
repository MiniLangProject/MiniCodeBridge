// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Existing Codex App Server adapter. Browser requests cannot choose a process,
// credentials, a remote address, permission policy or execution environment.
package bridge.codex
import bridge.json as json
import bridge.policy as identity
import bridge.codex_policy as codexPolicy
import bridge.transport as http
import bridge.websocket as ws
import bridge.process_io as childio
import std.ds.list as lists
import std.string as strings
import std.time as clock
import std.crypto as crypto
import std.encoding.hex as hex

const MAX_REPLY = 4194304
const MAX_PENDING = 64
const MAX_PENDING_BYTES = 1048576
const RPC_TIMEOUT = 8000

struct Pending
  token
  originalId
  method
  params
  thread
  turn
  encodedBytes
end struct

struct Context
  thread
  signature
end struct

struct State
  enabled = false
  executable = "codex"
  socket = ""
  connection = void
  generation = ""
  sequence = 0
  pending = lists.List.new()
  pendingBytes = 0
  contexts = lists.List.new()
  lastError = ""
  platform = ""
end struct

function newState(enabled, executable, socket)
  state = State()
  state.enabled = enabled; state.executable = executable; state.socket = socket
  return state
end function

function close(state)
  if typeof(state.connection) != "void" then http.close(state.connection); state.connection = void end if
  state.pending = lists.List.new(); state.pendingBytes = 0
  state.contexts = lists.List.new()
  state.generation = ""; state.sequence = 0
  return true
end function

function forgetContext(state, thread)
  kept = lists.List.new()
  for each context in state.contexts.toArray()
    if context.thread != thread then kept.add(context) end if
  end for
  state.contexts = kept
  return true
end function

function rememberContext(state, thread, signature)
  forgetContext(state, thread)
  // Bounded subscriptions; reopening an evicted context revalidates it.
  if state.contexts.len() >= 128 then
    previous = state.contexts.toArray(); state.contexts = lists.List.new(); index = 1
    while index < len(previous)
      state.contexts.add(previous[index]); index = index + 1
    end while
  end if
  state.contexts.add(Context(thread, signature))
  return true
end function

function knownContext(state, thread)
  for each context in state.contexts.toArray()
    if context.thread == thread then return context.signature end if
  end for
  return void
end function

function contextSignature(thread, expected)
  if not (thread is json.Object) or json.get(thread, "id") != expected then return void end if
  cwd = json.get(thread, "cwd"); environments = json.get(thread, "environments")
  if not codexPolicy.text(cwd, 4096) or typeof(environments) != "array" or len(environments) > 32 then return void end if
  selected = lists.List.new()
  for each environment in environments
    id = json.get(environment, "environmentId"); directory = json.get(environment, "cwd")
    roots = json.get(environment, "runtimeWorkspaceRoots")
    if not identity.identifier(id) or not codexPolicy.text(directory, 4096) then return void end if
    if typeof(roots) != "void" and not codexPolicy.stringArray(roots, 4096, 32) then return void end if
    selected.add(json.Object(["environmentId", "cwd", "runtimeWorkspaceRoots"], [id, directory, roots]))
  end for
  signature = codexPolicy.serialize(json.Object(["cwd", "environments"], [cwd, selected.toArray()]))
  if typeof(signature) != "string" or len(bytes(signature)) > 65536 then return void end if
  return signature
end function

function response(status, body)
  return http.Response(status, [], body)
end function

function failure(status, code, uncertain = false)
  delivery = "not_sent"
  if uncertain then delivery = "unknown" end if
  return response(status, "{\"error\":" + json.quote(code) + ",\"delivery\":" + json.quote(delivery) + "}")
end function

function requestId(value)
  if typeof(value) == "int" then return value >= 0 and value <= 9007199254740991 end if
  return typeof(value) == "string" and len(bytes(value)) > 0 and len(bytes(value)) <= 256
end function

function removePending(state, original = void, thread = void, turn = void)
  kept = lists.List.new(); size = 0
  for each item in state.pending.toArray()
    matches = true
    if typeof(original) == "string" and item.originalId != original then matches = false end if
    if typeof(thread) == "string" and item.thread != thread then matches = false end if
    if typeof(turn) == "string" and item.turn != turn then matches = false end if
    if not matches then kept.add(item); size = size + item.encodedBytes end if
  end for
  state.pending = kept; state.pendingBytes = size
  return true
end function

function observe(state, message)
  method = json.get(message, "method"); params = json.get(message, "params")
  if typeof(method) != "string" or not (params is json.Object) then return true end if
  id = json.get(message, "id")
  if requestId(id) then
    thread = json.get(params, "threadId"); turn = json.get(params, "turnId")
    if not identity.identifier(thread) then return true end if
    if typeof(turn) != "void" and not identity.identifier(turn) then return true end if
    original = codexPolicy.serialize(id)
    // Replayed callbacks within one live connection keep their bridge token.
    for each prior in state.pending.toArray()
      if prior.originalId == original then
        if prior.thread != thread or prior.method != method or prior.turn != turn then return error(718, "Codex callback identity changed") end if
        if codexPolicy.serialize(prior.params) != codexPolicy.serialize(params) then return error(718, "Codex callback content changed") end if
        return true
      end if
    end for
    size = len(bytes(codexPolicy.serialize(params)))
    if state.pending.len() >= MAX_PENDING or size > 262144 or state.pendingBytes + size > MAX_PENDING_BYTES then return error(718, "Codex callback limits exceeded") end if
    token = "cr_" + state.generation + "_" + hex.encode(crypto.secureRandom(12))
    state.pending.add(Pending(token, original, method, params, thread, turn, size))
    state.pendingBytes = state.pendingBytes + size
    return true
  end if
  if method == "serverRequest/resolved" then
    original = json.get(params, "requestId"); thread = json.get(params, "threadId")
    if requestId(original) and identity.identifier(thread) then removePending(state, codexPolicy.serialize(original), thread) end if
  else if method == "turn/completed" then
    thread = json.get(params, "threadId"); turn = json.get(json.get(params, "turn"), "id")
    if identity.identifier(thread) and identity.identifier(turn) then removePending(state, void, thread, turn) end if
  else if method == "thread/closed" or method == "thread/deleted" or method == "thread/archived" then
    thread = json.get(params, "threadId")
    if identity.identifier(thread) then removePending(state, void, thread); forgetContext(state, thread) end if
  end if
  return true
end function

function receive(state, deadline, idleControl = false)
  state.connection.deadline = deadline
  text = ws.receiveText(state.connection, idleControl)
  if typeof(text) == "void" then return void end if
  if len(bytes(text)) > MAX_REPLY then return error(718, "Codex response exceeds limit") end if
  message = json.parse(text, 16384, true)
  if not (message is json.Object) then return error(718, "Codex returned an invalid RPC envelope") end if
  observe(state, message)
  return message
end function

function drain(state, budget = 2000)
  if typeof(state.connection) == "void" then return true end if
  deadline = clock.ticks() + budget; count = 0
  while len(state.connection.pending) > 0 or childio.ready(state.connection.child)
    if count >= 1024 or clock.ticks() >= deadline then return true end if
    receive(state, deadline, true)
    count = count + 1
  end while
  return true
end function

function pump(state)
  if typeof(state) == "void" or typeof(state.connection) == "void" then return true end if
  result = try(drain(state))
  if typeof(result) == "error" then close(state); state.lastError = "codex_connection_lost"; return false end if
  return true
end function

function exchange(state, method, params)
  state.sequence = state.sequence + 1
  id = "mcb_" + state.generation + "_" + state.sequence
  deadline = clock.ticks() + RPC_TIMEOUT
  state.connection.deadline = deadline
  ws.sendText(state.connection, "{\"id\":" + json.quote(id) + ",\"method\":" + json.quote(method) + ",\"params\":" + params + "}")
  count = 0
  while count < 4096 and clock.ticks() < deadline
    message = receive(state, deadline)
    if json.get(message, "id") == id and typeof(json.get(message, "method")) == "void" then
      state.connection.deadline = 0
      return message
    end if
    count = count + 1
  end while
  return error(718, "Codex RPC response timed out")
end function

function attach(state)
  if not state.enabled then return error(718, "Codex service is disabled") end if
  if typeof(state.connection) != "void" then return true end if
  state.generation = hex.encode(crypto.secureRandom(12)); state.sequence = 0
  state.connection = ws.connectProxy(state.executable, state.socket)
  // Required human callbacks are forwarded only to an explicit portal action.
  result = exchange(state, "initialize", "{\"clientInfo\":{\"name\":\"minicodebridge\",\"title\":\"MiniCodeBridge\",\"version\":\"0.1.7\"},\"capabilities\":{\"experimentalApi\":true,\"requiredHumanApproval\":true}}")
  if typeof(json.get(result, "error")) != "void" then return error(718, "Codex protocol initialization rejected") end if
  details = json.get(result, "result")
  if not (details is json.Object) then return error(718, "Codex protocol initialization invalid") end if
  state.platform = json.get(details, "platformOs")
  if typeof(state.platform) != "string" then state.platform = "" end if
  state.connection.deadline = clock.ticks() + RPC_TIMEOUT
  ws.sendText(state.connection, "{\"method\":\"initialized\"}")
  state.connection.deadline = 0; state.lastError = ""
  return true
end function

function pendingList(state, thread)
  drain(state)
  records = lists.List.new()
  for each item in state.pending.toArray()
    if item.thread == thread then
      turn = "null"
      if typeof(item.turn) == "string" then turn = json.quote(item.turn) end if
      projected = codexPolicy.pending(item.method, item.params)
      record = "{\"requestId\":" + json.quote(item.token) + ",\"method\":" + json.quote(item.method) + ",\"params\":" + codexPolicy.serialize(projected) + ",\"threadId\":" + json.quote(item.thread) + ",\"turnId\":" + turn + "}"
      records.add(record)
    end if
  end for
  return response(200, "{\"data\":[" + strings.join(records.toArray(), ",") + "]}")
end function

function reply(state, params)
  drain(state)
  token = json.get(params, "requestId"); thread = json.get(params, "threadId"); value = json.get(params, "response")
  selected = void
  for each item in state.pending.toArray()
    if item.token == token and item.thread == thread then selected = item; break end if
  end for
  if typeof(selected) == "void" then return failure(409, "codex_request_resolved_or_stale") end if
  if not codexPolicy.validResponse(selected.method, selected.params, value) then return failure(400, "codex_response_not_allowed") end if
  state.connection.deadline = clock.ticks() + RPC_TIMEOUT
  wire = "{\"id\":" + selected.originalId + ",\"result\":" + codexPolicy.serialize(value) + "}"
  sent = try(ws.sendText(state.connection, wire))
  // Never resend an answer whose bytes may have reached the authoritative
  // runtime. A new connection gets fresh bridge tokens for replayed requests.
  removePending(state, selected.originalId, selected.thread)
  if typeof(sent) == "error" then close(state); return failure(502, "codex_response_delivery_unknown", true) end if
  state.connection.deadline = 0
  return response(200, "{\"resolved\":true,\"delivery\":\"sent\"}")
end function

function rpc(state, method, raw)
  if typeof(raw) != "string" or len(bytes(raw)) > 1048576 then return failure(400, "codex_params_invalid") end if
  params = try(json.parse(raw, 256, true))
  if typeof(params) == "error" or not codexPolicy.allowed(method, params) then return failure(403, "codex_operation_not_allowed") end if
  if not state.enabled then return failure(503, "codex_disabled") end if
  opened = try(attach(state))
  if typeof(opened) == "error" then
    close(state); state.lastError = "codex_unavailable"
    if method == "bridge/status" then return response(200, "{\"configured\":true,\"connected\":false,\"error\":\"codex_unavailable\"}") end if
    return failure(503, "codex_unavailable")
  end if
  if method == "bridge/status" then
    return response(200, "{\"configured\":true,\"connected\":true,\"transport\":\"local-proxy\",\"historyScope\":\"connected-runtime\"}")
  end if
  if method == "bridge/requests/list" then
    result = try(pendingList(state, json.get(params, "threadId")))
    if typeof(result) == "error" then close(state); return failure(502, "codex_connection_lost") end if
    return result
  end if
  if method == "bridge/requests/respond" then
    result = try(reply(state, params))
    if typeof(result) == "error" then close(state); return failure(502, "codex_response_delivery_unknown", true) end if
    return result
  end if
  originalContext = void
  if method == "thread/resume" or method == "turn/start" or method == "turn/steer" then
    thread = json.get(params, "threadId")
    // History can be read cold. Continuing it requires an already loaded
    // runtime selection: cold resume uses current defaults, not old remote
    // environments. Never silently revive that history on another target.
    inspected = try(exchange(state, "thread/read", "{\"threadId\":" + json.quote(thread) + ",\"includeTurns\":false}"))
    if typeof(inspected) == "error" then close(state); return failure(503, "codex_thread_requires_local_resume") end if
    originalContext = contextSignature(json.get(json.get(inspected, "result"), "thread"), thread)
    if typeof(originalContext) != "string" then forgetContext(state, thread); return failure(409, "codex_thread_requires_local_resume") end if
    if method != "thread/resume" and knownContext(state, thread) != originalContext then
      forgetContext(state, thread); return failure(409, "codex_thread_requires_local_resume")
    end if
  end if
  // The reserved local environment is the connected host. Selecting it
  // explicitly prevents a default remote environment from handling a new
  // local chat. An empty environment list would disable local tools as well.
  // Existing chats never receive cwd/environment overrides.
  if method == "thread/start" then
    localState = try(exchange(state, "environment/status", "{\"environmentId\":\"local\"}"))
    if typeof(localState) == "error" then close(state); return failure(503, "codex_local_environment_unavailable") end if
    if typeof(json.get(localState, "error")) != "void" or json.get(json.get(localState, "result"), "status") != "ready" then return failure(503, "codex_local_environment_unavailable") end if
    keys = lists.List.fromArray(params.keys); values = lists.List.fromArray(params.values)
    localEnvironment = json.Object(["environmentId", "cwd"], ["local", json.get(params, "cwd")])
    keys.add("environments"); values.add([localEnvironment])
    raw = codexPolicy.serialize(json.Object(keys.toArray(), values.toArray()))
  end if
  result = try(exchange(state, method, raw))
  if typeof(result) == "error" then close(state); return failure(502, "codex_delivery_unknown", true) end if
  errorValue = json.get(result, "error")
  if typeof(errorValue) != "void" then
    code = json.get(errorValue, "code"); status = 502
    if code == -32601 then status = 501 end if
    if code == -32602 or code == -32600 then status = 400 end if
    if code == -32001 then status = 429 end if
    number = "null"
    if typeof(code) == "int" then number = str(code) end if
    return response(status, "{\"error\":\"codex_rpc_rejected\",\"rpc_code\":" + number + ",\"delivery\":\"rejected\"}")
  end if
  if method == "thread/resume" then
    // The upstream resume method has no atomic expected-environment option.
    // Compare its actual loaded result too. turn/start/steer only operate on
    // loaded threads upstream; neither implicitly resumes a cold thread.
    thread = json.get(params, "threadId")
    resumedContext = contextSignature(json.get(json.get(result, "result"), "thread"), thread)
    if typeof(resumedContext) != "string" or resumedContext != originalContext then
      forgetContext(state, thread); return response(409, "{\"error\":\"codex_thread_context_changed\",\"delivery\":\"rejected\"}")
    end if
    rememberContext(state, thread, resumedContext)
  else if method == "thread/start" then
    createdThread = json.get(json.get(result, "result"), "thread"); thread = json.get(createdThread, "id")
    createdContext = contextSignature(createdThread, thread)
    environments = json.get(createdThread, "environments")
    if typeof(createdContext) != "string" or len(environments) != 1 or json.get(environments[0], "environmentId") != "local" or json.get(environments[0], "cwd") != json.get(params, "cwd") then return failure(409, "codex_thread_context_changed", true) end if
    rememberContext(state, thread, createdContext)
  else if method == "thread/delete" or method == "thread/unsubscribe" then
    forgetContext(state, json.get(params, "threadId"))
  end if
  value = try(codexPolicy.project(method, json.get(result, "result")))
  if typeof(value) == "error" then return failure(502, "codex_result_invalid", true) end if
  text = try(codexPolicy.serialize(value))
  if typeof(text) != "string" or len(bytes(text)) > MAX_REPLY then return failure(502, "codex_result_invalid", true) end if
  return response(200, text)
end function
