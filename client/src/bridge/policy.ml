// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
package bridge.policy
import std.string as strings
import std.ds.list as lists
import bridge.json as json

function hexDigit(value)
  if value >= 48 and value <= 57 then return value - 48 end if
  if value >= 65 and value <= 70 then return value - 55 end if
  if value >= 97 and value <= 102 then return value - 87 end if
  return -1
end function

function decodeQuery(value)
  source = bytes(value); output = bytes(len(source), 0)
  i = 0; count = 0
  while i < len(source)
    c = source[i]
    if c == 37 then
      if i + 2 >= len(source) then return end if
      high = hexDigit(source[i + 1]); low = hexDigit(source[i + 2])
      if high < 0 or low < 0 then return end if
      c = high * 16 + low; i = i + 2
    else if c == 43 then c = 32 end if
    if c < 32 or c == 127 then return end if
    output[count] = c; count = count + 1; i = i + 1
  end while
  data = slice(output, 0, count)
  if not json.validUtf8(data) then return end if
  return decode(data)
end function

function allowedQuery(query, scope = "all")
  if len(query) == 0 then return true end if
  pairs = strings.split(query, "&")
  if len(pairs) > 12 then return false end if
  seen = lists.List.new()
  for each pair in pairs
    at = strings.indexOf(pair, "=", 0)
    if at < 1 then return false end if
    key = decodeQuery(strings.substr(pair, 0, at))
    value = decodeQuery(strings.substr(pair, at + 1, len(pair) - at - 1))
    if typeof(key) != "string" or typeof(value) != "string" or len(value) > 4096 then return false end if
    if key != "directory" and key != "location[directory]" and key != "project" and key != "cursor" and key != "limit" and key != "order" and key != "search" and key != "parentID" and key != "archived" and key != "resume" then return false end if
    if scope != "all" and key != scope then return false end if
    for each prior in seen.toArray()
      if prior == key then return false end if
    end for
    seen.add(key)
    if key == "limit" then
      if len(value) == 0 then return false end if
      n = 0
      for each c in bytes(value)
        if c < 48 or c > 57 then return false end if
        n = n * 10 + c - 48
        if n > 500 then return false end if
      end for
      if n < 1 then return false end if
    end if
    if key == "order" and value != "asc" and value != "desc" then return false end if
    if (key == "archived" or key == "resume") and value != "true" and value != "false" then return false end if
  end for
  return true
end function

function identifier(value)
  if typeof(value) != "string" or len(value) < 1 or len(value) > 128 then return false end if
  for each c in bytes(value)
    if not ((c >= 65 and c <= 90) or (c >= 97 and c <= 122) or (c >= 48 and c <= 57) or c == 95 or c == 45) then return false end if
  end for
  return true
end function

function allowed(method, target)
  if method != "GET" and method != "POST" and method != "PATCH" and method != "DELETE" then return false end if
  if typeof(target) != "string" or len(target) < 1 or len(target) > 8192 then return false end if
  for each c in bytes(target)
    if c <= 32 or c == 127 or c == 92 or c == 35 then return false end if
  end for
  at = strings.indexOf(target, "?", 0)
  path = target
  query = ""
  if at >= 0 then
    path = strings.substr(target, 0, at)
    query = strings.substr(target, at + 1, len(target) - at - 1)
  end if
  if strings.contains(path, "%") or strings.contains(path, "//") or not strings.startsWith(path, "/") then return false end if
  scope = "all"
  if path == "/api/model" then scope = "location[directory]" end if
  if path == "/provider" then scope = "directory" end if
  if method == "PATCH" or method == "DELETE" then
    scope = "directory"
    if strings.startsWith(path, "/api/") then scope = "none" end if
  end if
  if method == "POST" and strings.startsWith(path, "/api/session/") and strings.endsWith(path, "/model") then scope = "none" end if
  if not allowedQuery(query, scope) then return false end if
  if method == "GET" and (path == "/global/health" or path == "/api/info") then return true end if
  if method == "GET" and (path == "/api/model" or path == "/provider") then return true end if
  current = strings.startsWith(path, "/api/")
  if current then path = strings.substr(path, 4, len(path) - 4) end if
  if method == "GET" then
    if path == "/project" or path == "/session" then return true end if
    if current and path == "/session/active" then return true end if
    if not current and path == "/session/status" then return true end if
  end if
  if method == "POST" and path == "/session" then return true end if
  parts = strings.split(path, "/")
  if len(parts) < 3 or parts[1] != "session" or not identifier(parts[2]) then return false end if
  if method == "PATCH" or method == "DELETE" then return len(parts) == 3 end if
  if method == "GET" then
    if len(parts) == 3 then return true end if
    if len(parts) == 4 and (parts[3] == "message" or parts[3] == "children" or parts[3] == "todo" or parts[3] == "diff") then return true end if
    return false
  end if
  if len(parts) != 4 then return false end if
  if current then return parts[3] == "prompt" or parts[3] == "interrupt" or parts[3] == "model" end if
  return parts[3] == "message" or parts[3] == "prompt_async" or parts[3] == "abort"
end function

function boundedText(value, maximum)
  if typeof(value) != "string" or len(value) < 1 or len(value) > maximum then return false end if
  nonspace = false
  for each c in bytes(value)
    if c < 32 or c == 127 then return false end if
    if c != 32 then nonspace = true end if
  end for
  return nonspace
end function

// PATCH is deliberately title-only: upstream also accepts permission changes.
function allowedBody(method, target, body)
  if method == "GET" or method == "DELETE" then return typeof(body) == "void" end if
  path = strings.split(target, "?")[0]
  modelChange = method == "POST" and strings.startsWith(path, "/api/session/") and strings.endsWith(path, "/model")
  if method != "PATCH" and not modelChange then return true end if
  if typeof(body) != "string" or len(body) > 1048576 then return false end if
  document = try(json.parse(body))
  if not (document is json.Object) or len(document.keys) != 1 then return false end if
  if method == "PATCH" then return document.keys[0] == "title" and boundedText(json.get(document, "title"), 4096) end if
  if document.keys[0] != "model" then return false end if
  model = json.get(document, "model")
  if not (model is json.Object) or len(model.keys) < 2 or len(model.keys) > 3 then return false end if
  if not boundedText(json.get(model, "id"), 1024) or not boundedText(json.get(model, "providerID"), 1024) then return false end if
  for each key in model.keys
    if key != "id" and key != "providerID" and key != "variant" then return false end if
    if not boundedText(json.get(model, key), 1024) then return false end if
  end for
  return true
end function

function catalogVersion(method, target)
  if method != "GET" or typeof(target) != "string" then return 0 end if
  path = strings.split(target, "?")[0]
  if path == "/api/model" then return 2 end if
  if path == "/provider" then return 1 end if
  return 0
end function
