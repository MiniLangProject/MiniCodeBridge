// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Pure helpers shared by the Windows shell and host-native regression tests.
package desktop.protocol
import bridge.json as json
import std.string as strings

const MAX_LINE = 16384
const MAX_PENDING = 65536

function absoluteConfigPath(path)
  if typeof(path) != "string" or len(path) < 3 then return false end if
  data = bytes(path)
  if ((data[0] >= 65 and data[0] <= 90) or (data[0] >= 97 and data[0] <= 122)) and data[1] == 58 and (data[2] == 92 or data[2] == 47) then return true end if
  // UNC paths require both a server and a share. Device namespaces are not
  // configuration files, and drive-relative C:foo changes with the cwd.
  if data[0] != 92 or data[1] != 92 or data[2] == 92 or data[2] == 63 or data[2] == 46 then return false end if
  serverEnd = 2
  while serverEnd < len(data) and data[serverEnd] != 92
    serverEnd = serverEnd + 1
  end while
  if serverEnd >= len(data) - 1 or data[serverEnd + 1] == 92 then return false end if
  shareEnd = serverEnd + 1
  while shareEnd < len(data) and data[shareEnd] != 92
    shareEnd = shareEnd + 1
  end while
  return shareEnd > serverEnd + 1 and shareEnd < len(data) - 1
end function

// Quote a single CommandLineToArgvW/CRT argument. Never use a command shell.
function quoteArgument(value)
  source = bytes(value); output = bytes(len(source) * 2 + 2, 0)
  output[0] = 34; position = 1; slashes = 0
  for each c in source
    if c == 92 then
      slashes = slashes + 1
    else
      count = slashes
      if c == 34 then count = count * 2 + 1 end if
      while count > 0
        output[position] = 92; position = position + 1; count = count - 1
      end while
      slashes = 0
      output[position] = c; position = position + 1
    end if
  end for
  while slashes > 0
    output[position] = 92; output[position + 1] = 92
    position = position + 2; slashes = slashes - 1
  end while
  output[position] = 34
  return decode(slice(output, 0, position + 1))
end function

function workerCommand(executable, command, config)
  return quoteArgument(executable) + " --desktop-worker " + command + " --status-events --config " + quoteArgument(config)
end function

function startupCommand(executable, config, defaultConfig)
  result = quoteArgument(executable)
  if config != defaultConfig then result = result + " --config " + quoteArgument(config) end if
  return result
end function

// Human log lines never control the lamp or become configuration results.
function event(line)
  if typeof(line) != "string" or len(line) > MAX_LINE then return end if
  prefix = ""; kind = ""
  if strings.startsWith(line, "MCB_STATE ") then prefix = "MCB_STATE "; kind = "state"
  else if strings.startsWith(line, "MCB_RESULT ") then prefix = "MCB_RESULT "; kind = "result"
  else if strings.startsWith(line, "MCB_SNAPSHOT ") then prefix = "MCB_SNAPSHOT "; kind = "snapshot"
  else return end if
  object = try(json.parse(strings.substr(line, len(prefix), len(line) - len(prefix))))
  if typeof(object) == "error" or not (object is json.Object) then return end if
  if kind == "snapshot" then
    if (len(object.keys) != 6 and len(object.keys) != 10) or typeof(json.get(object, "paired")) != "bool" or typeof(json.get(object, "password_saved")) != "bool" then return end if
    for each field in ["server_url", "opencode_url", "device_name", "password_env"]
      value = json.get(object, field)
      if typeof(value) != "string" or len(value) > 2048 then return end if
    end for
    if len(object.keys) == 10 then
      if typeof(json.get(object, "opencode_enabled")) != "bool" or typeof(json.get(object, "codex_enabled")) != "bool" then return end if
      for each field in ["codex_executable", "codex_socket"]
        value = json.get(object, field)
        if typeof(value) != "string" or len(bytes(value)) > 4096 then return end if
      end for
    end if
    return [kind, object]
  end if
  if kind == "state" then
    state = json.get(object, "state")
    if state != "connected" and state != "connecting" and state != "disconnected" and state != "error" then return end if
    message = ""
    for each key in object.keys
      if key == "message" then
        message = json.get(object, key)
        if typeof(message) != "string" or len(message) > 1024 then return end if
      end if
    end for
    // Keep only the bounded display message, never unrelated worker fields.
    return [kind, state, message]
  end if
  ok = json.get(object, "ok"); message = json.get(object, "message")
  if typeof(ok) != "bool" or typeof(message) != "string" or len(message) > 1024 then return end if
  return [kind, ok, message]
end function
