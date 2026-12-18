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
    if scope == "question" or scope == "form" then
      field = "directory"
      if scope == "form" then field = "location[directory]" end if
      if key != field or not boundedText(value, 4096) then return false end if
    else if scope == "automation" then
      if key != "directory" and key != "sessionID" then return false end if
      if key == "directory" and not boundedText(value, 4096) then return false end if
      if key == "sessionID" and (not identifier(value) or not strings.startsWith(value, "ses")) then return false end if
    else
      if key != "directory" and key != "location[directory]" and key != "project" and key != "cursor" and key != "limit" and key != "order" and key != "search" and key != "parentID" and key != "archived" and key != "resume" then return false end if
      if scope != "all" and key != scope then return false end if
    end if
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
    if scope == "resume" and value != "false" then return false end if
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

function automationId(value)
  return identifier(value) and len(value) > 4 and strings.startsWith(value, "aut_")
end function

function questionId(value)
  return identifier(value) and strings.startsWith(value, "que")
end function

function formId(value)
  return identifier(value) and len(value) > 4 and strings.startsWith(value, "frm_")
end function

function formSessionId(value)
  // Session-specific forms must never address OpenCode's global sentinel.
  return identifier(value) and strings.startsWith(value, "ses")
end function

function messageDetailPath(path)
  // Ask for one original message so the browser can show its own attachments.
  // Only that single-message response skips the connector's data-URI stripping.
  parts = strings.split(path, "/")
  return len(parts) == 5 and parts[1] == "session" and identifier(parts[2]) and parts[3] == "message" and len(parts[4]) > 4 and strings.startsWith(parts[4], "msg_") and identifier(parts[4])
end function

function messageDetail(method, target)
  // This decision must match the route exactly: only the single-message read
  // keeps its payload, and only with the same narrow query scope.
  if method != "GET" or typeof(target) != "string" then return false end if
  at = strings.indexOf(target, "?", 0)
  path = target
  query = ""
  if at >= 0 then
    path = strings.substr(target, 0, at)
    query = strings.substr(target, at + 1, len(target) - at - 1)
  end if
  if strings.startsWith(path, "/api/") then
    if len(query) != 0 then return false end if
    path = strings.substr(path, 4, len(path) - 4)
  else
    if not allowedQuery(query, "directory") then return false end if
  end if
  return messageDetailPath(path)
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
  if method == "POST" then
    scope = "directory"
    if strings.startsWith(path, "/api/") then scope = "none" end if
    if strings.startsWith(path, "/api/session/") and strings.endsWith(path, "/interrupt") then scope = "resume" end if
  end if
  automationBase = "/api/experimental/automation"
  automation = path == automationBase or strings.startsWith(path, automationBase + "/")
  if automation then
    scope = "none"
    if method == "GET" and path == automationBase then scope = "automation" end if
  end if
  question = path == "/question" or strings.startsWith(path, "/question/")
  parts = strings.split(path, "/")
  form = path == "/api/form" or (len(parts) >= 5 and parts[1] == "api" and parts[2] == "session" and parts[4] == "form")
  if question then scope = "question" end if
  if form then
    scope = "none"
    if method == "GET" and path == "/api/form" then scope = "form" end if
  end if
  // The single-message read keeps only what the connector would forward:
  // no query for the current API, the original directory for the legacy API.
  detailPath = path
  if strings.startsWith(detailPath, "/api/") then detailPath = strings.substr(detailPath, 4, len(detailPath) - 4) end if
  if method == "GET" and messageDetailPath(detailPath) then
    scope = "directory"
    if strings.startsWith(path, "/api/") then scope = "none" end if
  end if
  if not allowedQuery(query, scope) then return false end if
  if question then
    if path == "/question" then return method == "GET" end if
    if len(parts) != 4 or not questionId(parts[2]) or method != "POST" then return false end if
    return parts[3] == "reply" or parts[3] == "reject"
  end if
  if form then
    if path == "/api/form" then return method == "GET" end if
    if not formSessionId(parts[3]) then return false end if
    if len(parts) == 5 then return method == "GET" end if
    if not formId(parts[5]) then return false end if
    if len(parts) == 6 then return method == "GET" or method == "DELETE" end if
    return len(parts) == 7 and method == "POST" and parts[6] == "reply"
  end if
  if automation then
    if path == automationBase then return method == "GET" end if
    parts = strings.split(path, "/")
    if len(parts) < 5 or not automationId(parts[4]) then return false end if
    if method == "GET" then return len(parts) == 5 end if
    if method != "POST" or len(parts) != 6 then return false end if
    return parts[5] == "pause" or parts[5] == "resume"
  end if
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
    if len(parts) == 5 and parts[3] == "message" then return messageDetailPath(path) end if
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

function allowedFields(object, fields)
  if not (object is json.Object) then return false end if
  for each key in object.keys
    found = false
    for each field in fields
      if key == field then found = true; break end if
    end for
    if not found then return false end if
  end for
  return true
end function

function hasField(object, field)
  for each key in object.keys
    if key == field then return true end if
  end for
  return false
end function

function messageId(value)
  return identifier(value) and len(value) > 4 and strings.startsWith(value, "msg_")
end function

function promptText(value)
  // User text is JSON data, not a header or terminal instruction. Preserve
  // multiline text and all valid Unicode instead of rewriting its contents.
  return typeof(value) == "string" and len(value) > 0 and len(value) <= 1048576
end function

function answerText(value)
  // Answers are user data. Empty strings, newlines and tabs retain their
  // original meaning; JSON parsing has already checked valid Unicode.
  return typeof(value) == "string" and len(value) <= 65536
end function

function answerKey(value)
  if typeof(value) != "string" or len(value) < 1 or len(value) > 128 then return false end if
  for each c in bytes(value)
    if c < 32 or c == 127 then return false end if
  end for
  return true
end function

function answerStrings(value)
  if typeof(value) != "array" or len(value) > 128 then return false end if
  for each item in value
    if not answerText(item) then return false end if
  end for
  return true
end function

function answerNumber(value)
  if typeof(value) == "int" then return value >= -9007199254740991 and value <= 9007199254740991 end if
  if not (value is json.Decimal) then return false end if
  // Compare the validated decimal spelling exactly, without platform float
  // conversion or changing the body sent to OpenCode. Normalized exponents
  // outside the safe-number range are rejected; underflowing values are valid.
  source = bytes(value.text); index = 0
  if source[0] == 45 then index = 1 end if
  before = 0; digits = 0; first = -1; fraction = false
  significant = bytes(16, 48); used = 0; tail = false
  while index < len(source)
    c = source[index]
    if c == 101 or c == 69 then index = index + 1; break end if
    if c == 46 then
      fraction = true
    else
      if not fraction then before = before + 1 end if
      if first < 0 and c != 48 then first = digits end if
      if first >= 0 then
        if used < 16 then significant[used] = c; used = used + 1
        else if c != 48 then tail = true end if
      end if
      digits = digits + 1
    end if
    index = index + 1
  end while
  if first < 0 then return true end if
  negative = false; exponent = 0
  if index < len(source) and (source[index] == 45 or source[index] == 43) then
    negative = source[index] == 45; index = index + 1
  end if
  while index < len(source)
    // The entire reply is at most 1 MiB, so larger exponents cannot be
    // cancelled by the mantissa's decimal position. Saturation avoids overflow.
    if exponent < 2097152 then
      exponent = exponent * 10 + source[index] - 48
      if exponent > 2097152 then exponent = 2097152 end if
    end if
    index = index + 1
  end while
  if negative then exponent = -exponent end if
  places = before - first + exponent
  if places < 16 then return true end if
  if places > 16 then return false end if
  limit = bytes("9007199254740991")
  index = 0
  while index < 16
    if significant[index] < limit[index] then return true end if
    if significant[index] > limit[index] then return false end if
    index = index + 1
  end while
  return not tail
end function

function formAnswer(value)
  if not (value is json.Object) or len(value.keys) > 64 then return false end if
  index = 0
  while index < len(value.keys)
    if not answerKey(value.keys[index]) then return false end if
    item = value.values[index]
    if not answerText(item) and typeof(item) != "bool" and not answerNumber(item) and not answerStrings(item) then return false end if
    index = index + 1
  end while
  return true
end function

function modelReference(model, modern)
  modelKey = "modelID"
  fields = ["providerID", "modelID"]
  if modern then modelKey = "id"; fields = ["providerID", "id", "variant"] end if
  if not allowedFields(model, fields) then return false end if
  if not boundedText(json.get(model, "providerID"), 1024) or not boundedText(json.get(model, modelKey), 1024) then return false end if
  if hasField(model, "variant") and not boundedText(json.get(model, "variant"), 1024) then return false end if
  return true
end function

// Every mutation has an independent minimal schema. Upstream create/prompt
// objects also accept permission, tool, attachment and runtime overrides.
function allowedBody(method, target, body)
  if not allowed(method, target) then return false end if
  if method == "GET" or method == "DELETE" then return typeof(body) == "void" end if
  path = strings.split(target, "?")[0]
  modern = strings.startsWith(path, "/api/")
  if method == "POST" and strings.startsWith(path, "/question/") and strings.endsWith(path, "/reject") then return typeof(body) == "void" end if
  formReply = modern and strings.endsWith(path, "/reply")
  noOptions = method == "POST" and (strings.endsWith(path, "/interrupt") or strings.endsWith(path, "/abort") or strings.startsWith(path, "/api/experimental/automation/"))
  if noOptions and typeof(body) == "void" then return true end if
  if typeof(body) != "string" or len(body) > 1048576 then return false end if
  document = try(json.parse(body, 256, formReply))
  if not (document is json.Object) then return false end if
  if noOptions then return len(document.keys) == 0 end if
  if formReply then return len(document.keys) == 1 and document.keys[0] == "answer" and formAnswer(json.get(document, "answer")) end if
  if strings.startsWith(path, "/question/") then
    if len(document.keys) != 1 or document.keys[0] != "answers" then return false end if
    answers = json.get(document, "answers")
    if typeof(answers) != "array" or len(answers) > 64 then return false end if
    for each answer in answers
      if not answerStrings(answer) then return false end if
    end for
    return true
  end if
  if method == "PATCH" then
    return len(document.keys) == 1 and document.keys[0] == "title" and boundedText(json.get(document, "title"), 4096)
  end if
  if path == "/api/session" or path == "/session" then
    fields = ["title"]
    if modern then fields = ["title", "location"] end if
    if not allowedFields(document, fields) then return false end if
    if hasField(document, "title") and not boundedText(json.get(document, "title"), 4096) then return false end if
    if hasField(document, "location") then
      location = json.get(document, "location")
      if not allowedFields(location, ["directory"]) or not boundedText(json.get(location, "directory"), 4096) then return false end if
    end if
    return true
  end if
  if modern and strings.endsWith(path, "/model") then
    return len(document.keys) == 1 and document.keys[0] == "model" and modelReference(json.get(document, "model"), true)
  end if
  if modern then
    if not strings.endsWith(path, "/prompt") or not allowedFields(document, ["text", "id"]) then return false end if
    if not promptText(json.get(document, "text")) then return false end if
    return not hasField(document, "id") or messageId(json.get(document, "id"))
  end if
  if not strings.endsWith(path, "/prompt_async") and not strings.endsWith(path, "/message") then return false end if
  if not allowedFields(document, ["parts", "model", "variant", "messageID"]) then return false end if
  parts = json.get(document, "parts")
  if typeof(parts) != "array" or len(parts) < 1 or len(parts) > 256 then return false end if
  for each part in parts
    if not allowedFields(part, ["type", "text"]) or json.get(part, "type") != "text" or not promptText(json.get(part, "text")) then return false end if
  end for
  if hasField(document, "model") and not modelReference(json.get(document, "model"), false) then return false end if
  if hasField(document, "variant") and not boundedText(json.get(document, "variant"), 1024) then return false end if
  if hasField(document, "messageID") and not messageId(json.get(document, "messageID")) then return false end if
  return true
end function

function catalogVersion(method, target)
  if method != "GET" or typeof(target) != "string" then return 0 end if
  path = strings.split(target, "?")[0]
  if path == "/api/model" then return 2 end if
  if path == "/provider" then return 1 end if
  return 0
end function
