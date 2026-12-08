// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Independent minimal Codex capability boundary. No generic JSON-RPC tunnel.
package bridge.codex_policy
import bridge.json as json
import bridge.policy as policy
import std.ds.list as lists
import std.string as strings

const MAX_PROJECTED = 4194304
const MAX_PARAMS = 1048576

function member(value, choices)
  for each choice in choices
    if value == choice then return true end if
  end for
  return false
end function

function text(value, maximum, empty = false, controls = false)
  if typeof(value) != "string" or len(value) > maximum or not json.validUtf8(bytes(value)) then return false end if
  if empty and controls then return true end if
  nonspace = false
  for each c in bytes(value)
    if not controls and (c < 32 or c == 127) then return false end if
    if c != 32 then nonspace = true end if
  end for
  return empty or nonspace
end function

function stringArray(value, maximum, count, empty = false, controls = false)
  if typeof(value) != "array" or len(value) > count then return false end if
  for each item in value
    if not text(item, maximum, empty, controls) then return false end if
  end for
  return true
end function

function absoluteDirectory(value)
  if not text(value, 4096) or strings.contains(value, "://") then return false end if
  source = bytes(value)
  if source[0] == 47 then return len(source) < 2 or source[1] != 47 end if
  if len(source) >= 3 and ((source[0] >= 65 and source[0] <= 90) or (source[0] >= 97 and source[0] <= 122)) and source[1] == 58 and (source[2] == 92 or source[2] == 47) then return true end if
  return false
end function

function pick(value, fields)
  if not (value is json.Object) then return error(718, "Invalid Codex object") end if
  keys = lists.List.new(); values = lists.List.new()
  for each field in fields
    if policy.hasField(value, field) then
      keys.add(field); values.add(json.get(value, field))
    end if
  end for
  return json.Object(keys.toArray(), values.toArray())
end function

function replace(value, name, replacement)
  if not (value is json.Object) then return error(718, "Invalid Codex object") end if
  keys = lists.List.new(); values = lists.List.new(); index = 0; found = false
  while index < len(value.keys)
    key = value.keys[index]; item = value.values[index]
    if key == name then item = replacement; found = true end if
    keys.add(key); values.add(item); index = index + 1
  end while
  if not found then keys.add(name); values.add(replacement) end if
  return json.Object(keys.toArray(), values.toArray())
end function

function serializeValue(value, depth)
  if depth > 16 then return error(718, "Codex JSON nesting limit") end if
  kind = typeof(value)
  if kind == "void" then return "null" end if
  if kind == "bool" then
    if value then return "true" else return "false" end if
  end if
  if kind == "int" then return "" + value end if
  if kind == "string" then
    if len(value) > MAX_PROJECTED then return error(718, "Codex JSON size limit") end if
    result = json.quote(value)
    if typeof(result) != "string" then return result end if
    if len(result) > MAX_PROJECTED then return error(718, "Codex JSON size limit") end if
    return result
  end if
  if value is json.Decimal then
    // Decimal values originate in the bounded strict parser. Revalidate so
    // callers cannot construct a Decimal that injects additional JSON tokens.
    if not text(value.text, MAX_PROJECTED, false, false) then return error(718, "Invalid Codex decimal") end if
    checked = try(json.parse(value.text, 256, true))
    if not (checked is json.Decimal) and typeof(checked) != "int" then return error(718, "Invalid Codex decimal") end if
    return value.text
  end if
  object = value is json.Object
  if kind != "array" and not object then return error(718, "Invalid Codex JSON value") end if
  items = value
  if object then
    if len(value.keys) != len(value.values) then return error(718, "Invalid Codex object") end if
    items = value.values
  end if
  if len(items) > 16384 then return error(718, "Codex JSON collection limit") end if
  parts = lists.List.new(); size = 2; index = 0
  for each item in items
    encoded = serializeValue(item, depth + 1)
    if typeof(encoded) != "string" then return encoded end if
    if object then
      key = json.quote(value.keys[index])
      if typeof(key) != "string" then return key end if
      if len(key) + len(encoded) + 1 > MAX_PROJECTED then return error(718, "Codex JSON size limit") end if
      encoded = key + ":" + encoded
    end if
    size = size + len(encoded) + 1
    if size > MAX_PROJECTED then return error(718, "Codex JSON size limit") end if
    parts.add(encoded); index = index + 1
  end for
  if object then return "{" + strings.join(parts.toArray(), ",") + "}" end if
  return "[" + strings.join(parts.toArray(), ",") + "]"
end function

function serialize(value)
  return serializeValue(value, 0)
end function

function responseShape(value)
  if not (value is json.Object) then return false end if
  if len(value.keys) == 1 and policy.hasField(value, "decision") then
    return member(json.get(value, "decision"), ["accept", "decline", "cancel"])
  end if
  if len(value.keys) == 1 and policy.hasField(value, "answers") then
    answers = json.get(value, "answers")
    if not (answers is json.Object) or len(answers.keys) > 64 then return false end if
    index = 0
    while index < len(answers.keys)
      answer = answers.values[index]
      if not text(answers.keys[index], 128) or not policy.allowedFields(answer, ["answers"]) or not policy.hasField(answer, "answers") then return false end if
      if not stringArray(json.get(answer, "answers"), 65536, 128, true, true) then return false end if
      index = index + 1
    end while
    return true
  end if
  if policy.allowedFields(value, ["action", "content"]) and policy.hasField(value, "action") then
    action = json.get(value, "action"); content = json.get(value, "content")
    if not member(action, ["accept", "decline", "cancel"]) then return false end if
    if typeof(content) == "void" then return true end if
    if action != "accept" or not policy.formAnswer(content) then return false end if
    for each key in content.keys
      if not text(key, 128) then return false end if
    end for
    return true
  end if
  if policy.allowedFields(value, ["permissions", "scope"]) and policy.hasField(value, "permissions") then
    permissions = json.get(value, "permissions")
    if not (permissions is json.Object) or len(permissions.keys) != 0 then return false end if
    return not policy.hasField(value, "scope") or json.get(value, "scope") == "turn"
  end if
  return false
end function

function allowed(method, params)
  if not (params is json.Object) then return false end if
  fields = void; required = []
  if method == "bridge/status" then fields = []
  else if method == "bridge/requests/list" then fields = ["threadId"]; required = fields
  else if method == "bridge/requests/respond" then fields = ["threadId", "requestId", "response"]; required = fields
  else if method == "project/list" then fields = ["cursor", "limit", "sortKey", "sortDirection"]
  else if method == "project/read" then fields = ["projectId"]; required = fields
  else if method == "thread/list" then fields = ["cursor", "limit", "projectId", "cwd", "archived", "sortKey", "sortDirection", "sourceKinds", "modelProviders", "searchTerm", "parentThreadId", "ancestorThreadId", "currentAccountOnly"]
  else if method == "thread/read" then fields = ["threadId", "includeTurns"]; required = ["threadId"]
  else if method == "thread/resume" then fields = ["threadId", "excludeTurns"]; required = ["threadId"]
  else if method == "thread/start" then fields = ["cwd", "projectId", "model"]; required = ["cwd"]
  else if method == "thread/turns/list" then fields = ["threadId", "cursor", "limit", "sortDirection", "itemsView"]; required = ["threadId"]
  else if method == "thread/items/list" then fields = ["threadId", "turnId", "cursor", "limit", "sortDirection"]; required = ["threadId"]
  else if method == "thread/items/read" then fields = ["threadId", "turnId", "itemIds"]; required = fields
  else if method == "thread/loaded/list" then fields = ["cursor", "limit"]
  else if method == "thread/unsubscribe" or method == "thread/delete" then fields = ["threadId"]; required = fields
  else if method == "thread/name/set" then fields = ["threadId", "name"]; required = fields
  else if method == "turn/start" then fields = ["threadId", "input", "model", "effort"]; required = ["threadId", "input"]
  else if method == "turn/steer" then fields = ["threadId", "expectedTurnId", "input"]; required = fields
  else if method == "turn/interrupt" then fields = ["threadId", "turnId"]; required = fields
  else if method == "model/list" then fields = ["cursor", "limit", "includeHidden", "modelProvider"]
  else if method == "environment/info" or method == "environment/status" then fields = ["environmentId"]; required = fields
  end if
  if typeof(fields) != "array" or not policy.allowedFields(params, fields) then return false end if
  for each key in required
    if not policy.hasField(params, key) then return false end if
  end for
  index = 0
  while index < len(params.keys)
    key = params.keys[index]; value = params.values[index]; null = typeof(value) == "void"
    if member(key, ["threadId", "turnId", "expectedTurnId", "requestId", "projectId", "parentThreadId", "ancestorThreadId", "environmentId"]) then
      nullable = member(key, ["parentThreadId", "ancestorThreadId"]) or (key == "projectId" and method != "project/read") or (key == "turnId" and method == "thread/items/list")
      if not (nullable and null) and not policy.identifier(value) then return false end if
    else if key == "limit" then
      if not null and (typeof(value) != "int" or value < 1 or value > 500) then return false end if
    else if key == "cursor" then
      if not null and not text(value, 4096) then return false end if
    else if member(key, ["includeTurns", "excludeTurns", "currentAccountOnly"]) then
      if typeof(value) != "bool" then return false end if
    else if key == "archived" or key == "includeHidden" then
      if not null and typeof(value) != "bool" then return false end if
    else if key == "sortDirection" then
      if not null and not member(value, ["asc", "desc"]) then return false end if
    else if key == "sortKey" then
      choices = ["created_at", "updated_at", "recency_at", "section_position"]
      if method == "project/list" then choices = ["position", "recencyAt"] end if
      if not null and not member(value, choices) then return false end if
    else if key == "itemsView" then
      if not null and not member(value, ["notLoaded", "summary", "full"]) then return false end if
    else if member(key, ["model", "modelProvider", "effort", "searchTerm"]) then
      if not null and not text(value, 1024) then return false end if
    else if key == "name" then
      if not text(value, 4096) then return false end if
    else if key == "cwd" then
      if not null and not text(value, 4096) then
        if method != "thread/list" or not stringArray(value, 4096, 32) or len(value) == 0 then return false end if
      end if
    else if key == "sourceKinds" then
      if not null then
        choices = ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"]
        if not stringArray(value, 32, 10) then return false end if
        seen = lists.List.new()
        for each source in value
          if not member(source, choices) or member(source, seen.toArray()) then return false end if
          seen.add(source)
        end for
      end if
    else if key == "modelProviders" then
      if not null and not stringArray(value, 1024, 32) then return false end if
    else if key == "itemIds" then
      if typeof(value) != "array" or len(value) < 1 or len(value) > 100 then return false end if
      seen = lists.List.new()
      for each id in value
        if not policy.identifier(id) or member(id, seen.toArray()) then return false end if
        seen.add(id)
      end for
    else if key == "input" then
      if typeof(value) != "array" or len(value) < 1 or len(value) > 256 then return false end if
      for each part in value
        if not policy.allowedFields(part, ["type", "text", "text_elements"]) or json.get(part, "type") != "text" or not text(json.get(part, "text"), MAX_PARAMS, false, true) then return false end if
        if policy.hasField(part, "text_elements") then
          elements = json.get(part, "text_elements")
          if typeof(elements) != "array" or len(elements) != 0 then return false end if
        end if
      end for
    else if key == "response" then
      if not responseShape(value) then return false end if
    end if
    index = index + 1
  end while
  if typeof(json.get(params, "parentThreadId")) != "void" and typeof(json.get(params, "ancestorThreadId")) != "void" then return false end if
  if method == "thread/start" and not absoluteDirectory(json.get(params, "cwd")) then return false end if
  if method == "project/list" and typeof(json.get(params, "sortDirection")) != "void" and typeof(json.get(params, "sortKey")) == "void" then return false end if
  encoded = try(serialize(params))
  return typeof(encoded) == "string" and len(encoded) <= MAX_PARAMS
end function

function samePrimitive(left, right)
  a = try(serialize(left)); b = try(serialize(right))
  return typeof(a) == "string" and typeof(b) == "string" and a == b
end function

function formField(value, schema)
  if not (schema is json.Object) then return false end if
  // Complex schemas stay local. We do not execute regexes, resolve references,
  // or infer values for objects the web form cannot represent faithfully.
  if not policy.allowedFields(schema, ["type", "title", "description", "enum", "enumNames", "default", "format", "minLength", "maxLength", "minimum", "maximum", "pattern", "items", "minItems", "maxItems", "uniqueItems"]) then return false end if
  kind = json.get(schema, "type")
  valid = false
  if kind == "string" then valid = policy.answerText(value)
  else if kind == "boolean" then valid = typeof(value) == "bool"
  else if kind == "integer" then valid = typeof(value) == "int" and policy.answerNumber(value)
  else if kind == "number" then valid = policy.answerNumber(value)
  else if kind == "array" then
    items = json.get(schema, "items")
    if json.get(items, "type") != "string" or not stringArray(value, 65536, 128, true, true) then return false end if
    valid = true
    for each item in value
      if not formField(item, items) then return false end if
    end for
  end if
  if not valid then return false end if
  choices = json.get(schema, "enum")
  if typeof(choices) != "void" then
    if typeof(choices) != "array" or len(choices) > 256 then return false end if
    found = false
    for each choice in choices
      if samePrimitive(value, choice) then found = true; break end if
    end for
    if not found then return false end if
  end if
  return true
end function

function validResponse(method, originalParams, response)
  if not (originalParams is json.Object) or not responseShape(response) then return false end if
  encoded = try(serialize(response))
  if typeof(encoded) != "string" or len(encoded) > MAX_PARAMS then return false end if
  if method == "item/tool/requestUserInput" then
    if not policy.hasField(response, "answers") then return false end if
    questions = json.get(originalParams, "questions"); answers = json.get(response, "answers")
    if typeof(questions) != "array" or len(questions) > 64 then return false end if
    if len(answers.keys) != len(questions) then return false end if
    seen = lists.List.new()
    for each question in questions
      id = json.get(question, "id")
      if not text(id, 128) or member(id, seen.toArray()) or not policy.hasField(answers, id) then return false end if
      seen.add(id)
      selected = json.get(json.get(answers, id), "answers")
      options = json.get(question, "options")
      free = json.get(question, "isOther") == true or typeof(options) == "void"
      if typeof(options) == "array" and len(options) == 0 then free = true end if
      if not free then
        if typeof(options) != "array" then return false end if
        for each answer in selected
          found = false
          for each option in options
            if json.get(option, "label") == answer then found = true; break end if
          end for
          if not found then return false end if
        end for
      end if
    end for
    return true
  end if
  if method == "item/commandExecution/requestApproval" or method == "item/fileChange/requestApproval" then
    if not policy.hasField(response, "decision") then return false end if
    choices = json.get(originalParams, "availableDecisions")
    if typeof(choices) == "void" then return true end if
    return typeof(choices) == "array" and member(json.get(response, "decision"), choices)
  end if
  if method == "item/permissions/requestApproval" then return policy.hasField(response, "permissions") end if
  if method != "mcpServer/elicitation/request" or not policy.hasField(response, "action") then return false end if
  action = json.get(response, "action"); content = json.get(response, "content")
  if action != "accept" then return typeof(content) == "void" end if
  mode = json.get(originalParams, "mode")
  if mode == "url" then return typeof(content) == "void" end if
  if not member(mode, ["form", "openai/form", "openaiForm"]) or not (content is json.Object) then return false end if
  schema = json.get(originalParams, "requestedSchema")
  if not displaySchema(schema) then return false end if
  if not policy.allowedFields(schema, ["$schema", "type", "properties", "required", "additionalProperties", "title", "description"]) or json.get(schema, "type") != "object" then return false end if
  properties = json.get(schema, "properties")
  if not (properties is json.Object) or len(properties.keys) > 64 then return false end if
  required = json.get(schema, "required")
  if typeof(required) != "void" then
    if not stringArray(required, 128, 64) then return false end if
    for each key in required
      if not policy.hasField(content, key) then return false end if
    end for
  end if
  index = 0
  while index < len(content.keys)
    key = content.keys[index]
    if not policy.hasField(properties, key) or not formField(content.values[index], json.get(properties, key)) then return false end if
    index = index + 1
  end while
  return true
end function

function displayField(schema, depth = 0)
  if depth > 1 or not policy.allowedFields(schema, ["type", "title", "description", "enum", "enumNames", "default", "format", "minLength", "maxLength", "minimum", "maximum", "pattern", "items", "minItems", "maxItems", "uniqueItems"]) then return false end if
  kind = json.get(schema, "type")
  if not member(kind, ["string", "number", "integer", "boolean", "array"]) then return false end if
  for each key in ["title", "description", "format", "pattern"]
    value = json.get(schema, key)
    if typeof(value) != "void" and not text(value, 65536, true, true) then return false end if
  end for
  for each key in ["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"]
    value = json.get(schema, key)
    if typeof(value) != "void" and not policy.answerNumber(value) then return false end if
  end for
  value = json.get(schema, "uniqueItems")
  if typeof(value) != "void" and typeof(value) != "bool" then return false end if
  value = json.get(schema, "enumNames")
  if typeof(value) != "void" and not stringArray(value, 65536, 256, true, true) then return false end if
  value = json.get(schema, "enum")
  if typeof(value) != "void" then
    if typeof(value) != "array" or len(value) > 256 then return false end if
    for each option in value
      if not policy.answerText(option) and typeof(option) != "bool" and not policy.answerNumber(option) then return false end if
    end for
  end if
  value = json.get(schema, "default")
  if typeof(value) != "void" and not policy.answerText(value) and typeof(value) != "bool" and not policy.answerNumber(value) and not policy.answerStrings(value) then return false end if
  items = json.get(schema, "items")
  if kind == "array" then return json.get(items, "type") == "string" and displayField(items, depth + 1) end if
  return typeof(items) == "void"
end function

function displaySchema(schema)
  if not policy.allowedFields(schema, ["$schema", "type", "properties", "required", "additionalProperties", "title", "description"]) or json.get(schema, "type") != "object" then return false end if
  for each key in ["$schema", "title", "description"]
    value = json.get(schema, key)
    if typeof(value) != "void" and not text(value, 65536, true, true) then return false end if
  end for
  value = json.get(schema, "additionalProperties")
  if typeof(value) != "void" and typeof(value) != "bool" then return false end if
  value = json.get(schema, "required")
  if typeof(value) != "void" and not stringArray(value, 128, 64) then return false end if
  properties = json.get(schema, "properties")
  if not (properties is json.Object) or len(properties.keys) > 64 then return false end if
  index = 0
  while index < len(properties.keys)
    if not text(properties.keys[index], 128) or not displayField(properties.values[index]) then return false end if
    index = index + 1
  end while
  return true
end function

function projectPermissions(value)
  if typeof(value) == "void" then return void end if
  result = pick(value, ["fileSystem", "network"])
  network = json.get(result, "network")
  if network is json.Object then result = replace(result, "network", pick(network, ["enabled"])) end if
  files = json.get(result, "fileSystem")
  if files is json.Object then
    files = pick(files, ["read", "write", "entries", "globScanMaxDepth"])
    entries = json.get(files, "entries")
    if typeof(entries) == "array" then
      clean = lists.List.new()
      for each entry in entries
        item = pick(entry, ["access", "path"]); path = json.get(item, "path")
        if path is json.Object then
          path = pick(path, ["type", "path", "pattern", "value"]); special = json.get(path, "value")
          if special is json.Object then path = replace(path, "value", pick(special, ["kind", "path", "subpath"])) end if
          item = replace(item, "path", path)
        end if
        if typeof(item) == "error" then return item end if
        clean.add(item)
      end for
      files = replace(files, "entries", clean.toArray())
    end if
    result = replace(result, "fileSystem", files)
  end if
  return result
end function

// Keep full original params only in the connector's pending map. This view is
// enough to review an action; account challenges and opaque metadata stay local.
function pending(method, params)
  base = pick(params, ["threadId", "turnId", "itemId", "startedAtMs", "environmentId"])
  if typeof(base) == "error" then return base end if
  if method == "item/tool/requestUserInput" then
    result = pick(params, ["threadId", "turnId", "itemId", "isBlocking", "questions"])
    questions = json.get(params, "questions")
    if typeof(questions) != "array" or len(questions) > 64 then return error(718, "Invalid Codex questions") end if
    clean = lists.List.new()
    for each question in questions
      item = pick(question, ["id", "header", "question", "isOther", "isSecret", "options"])
      options = json.get(item, "options")
      if typeof(options) == "array" then
        choices = lists.List.new()
        for each option in options
          projected = pick(option, ["label", "description"])
          if typeof(projected) == "error" then return projected end if
          choices.add(projected)
        end for
        item = replace(item, "options", choices.toArray())
      end if
      if typeof(item) == "error" then return item end if
      clean.add(item)
    end for
    return replace(result, "questions", clean.toArray())
  end if
  if method == "item/commandExecution/requestApproval" then
    result = pick(params, ["threadId", "turnId", "itemId", "startedAtMs", "approvalId", "kind", "reason", "command", "cwd", "environmentId", "networkApprovalContext", "additionalPermissions"])
    decisions = json.get(params, "availableDecisions")
    if typeof(decisions) == "array" then
      clean = lists.List.new()
      for each decision in decisions
        if member(decision, ["accept", "decline", "cancel"]) then clean.add(decision) end if
      end for
      result = replace(result, "availableDecisions", clean.toArray())
    end if
    network = json.get(result, "networkApprovalContext")
    if network is json.Object then result = replace(result, "networkApprovalContext", pick(network, ["host", "protocol"])) end if
    permissions = json.get(result, "additionalPermissions")
    if permissions is json.Object then result = replace(result, "additionalPermissions", projectPermissions(permissions)) end if
    return result
  end if
  if method == "item/fileChange/requestApproval" then return pick(params, ["threadId", "turnId", "itemId", "startedAtMs", "reason", "grantRoot"]) end if
  if method == "item/permissions/requestApproval" then
    result = pick(params, ["threadId", "turnId", "itemId", "startedAtMs", "reason", "cwd", "environmentId"])
    return replace(result, "permissions", projectPermissions(json.get(params, "permissions")))
  end if
  if method == "mcpServer/elicitation/request" then
    result = pick(params, ["threadId", "turnId", "environmentId", "serverName", "message", "mode"])
    mode = json.get(params, "mode")
    if mode == "url" then return replace(result, "url", json.get(params, "url")) end if
    schema = json.get(params, "requestedSchema")
    if member(mode, ["form", "openai/form", "openaiForm"]) and displaySchema(schema) then return replace(result, "requestedSchema", schema) end if
    return replace(result, "mode", "unsupported")
  end if
  return base
end function

function projectThread(thread)
  value = pick(thread, ["id", "sessionId", "parentThreadId", "forkedFromId", "attachedToThreadId", "projectId", "name", "preview", "cwd", "source", "threadSource", "originator", "agentNickname", "agentRole", "modelProvider", "model", "reasoningEffort", "createdAt", "updatedAt", "recencyAt", "status", "environments", "canAcceptDirectInput", "historyMode", "turns", "ephemeral", "cliVersion"])
  environments = json.get(value, "environments")
  if typeof(environments) == "array" then
    selected = lists.List.new()
    for each item in environments
      clean = pick(item, ["environmentId", "cwd", "runtimeWorkspaceRoots"])
      if typeof(clean) == "error" then return clean end if
      selected.add(clean)
    end for
    value = replace(value, "environments", selected.toArray())
  end if
  status = json.get(value, "status")
  if status is json.Object then value = replace(value, "status", pick(status, ["type", "activeFlags"])) end if
  return value
end function

function projectProject(project)
  value = pick(project, ["id", "name", "roots", "createdAt", "updatedAt", "recencyAt"])
  roots = json.get(value, "roots")
  if typeof(roots) == "array" then
    clean = lists.List.new()
    for each root in roots
      item = pick(root, ["path"])
      if typeof(item) == "error" then return item end if
      clean.add(item)
    end for
    value = replace(value, "roots", clean.toArray())
  end if
  return value
end function

function projectModel(model)
  value = pick(model, ["id", "model", "displayName", "description", "hidden", "isDefault", "defaultReasoningEffort", "supportedReasoningEfforts", "inputModalities"])
  efforts = json.get(value, "supportedReasoningEfforts")
  if typeof(efforts) == "array" then
    clean = lists.List.new()
    for each effort in efforts
      item = pick(effort, ["reasoningEffort", "description"])
      if typeof(item) == "error" then return item end if
      clean.add(item)
    end for
    value = replace(value, "supportedReasoningEfforts", clean.toArray())
  end if
  return value
end function

function project(method, result)
  if not (result is json.Object) then return error(718, "Invalid Codex result") end if
  if member(method, ["project/list", "thread/list", "model/list"]) then
    value = pick(result, ["data", "nextCursor", "backwardsCursor"]); data = json.get(result, "data")
    if typeof(data) != "array" then return error(718, "Invalid Codex list") end if
    rows = lists.List.new()
    for each item in data
      clean = void
      if method == "project/list" then clean = projectProject(item)
      else if method == "thread/list" then clean = projectThread(item)
      else clean = projectModel(item) end if
      if typeof(clean) == "error" then return clean end if
      rows.add(clean)
    end for
    return replace(value, "data", rows.toArray())
  end if
  if method == "project/read" then
    clean = projectProject(json.get(result, "project"))
    if typeof(clean) == "error" then return clean end if
    return json.Object(["project"], [clean])
  end if
  if member(method, ["thread/read", "thread/resume", "thread/start"]) then
    clean = projectThread(json.get(result, "thread"))
    if typeof(clean) == "error" then return clean end if
    value = pick(result, ["thread", "model", "modelProvider", "reasoningEffort", "cwd", "serviceTier", "turnsBackwardsCursor", "itemsBackwardsCursor"])
    return replace(value, "thread", clean)
  end if
  if member(method, ["thread/turns/list", "thread/items/list", "thread/items/read", "thread/loaded/list"]) then return pick(result, ["data", "nextCursor", "backwardsCursor"]) end if
  if method == "turn/start" then return pick(result, ["turn"]) end if
  if method == "turn/steer" then return pick(result, ["turnId"]) end if
  if method == "thread/unsubscribe" then return pick(result, ["status"]) end if
  if method == "environment/status" then return pick(result, ["status", "error"]) end if
  if method == "environment/info" then
    value = pick(result, ["cwd", "shell"]); shell = json.get(value, "shell")
    if shell is json.Object then value = replace(value, "shell", pick(shell, ["name", "path"])) end if
    return value
  end if
  if member(method, ["turn/interrupt", "thread/name/set", "thread/delete"]) then return json.Object([], []) end if
  return error(718, "Codex result method is not exposed")
end function
