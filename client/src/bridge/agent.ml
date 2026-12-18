// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
package bridge.agent
import bridge.json as json
import bridge.transport as http
import bridge.websocket as ws
import bridge.storage as storage
import bridge.policy as policy
import bridge.catalog as catalog
import bridge.media as media
import bridge.monitoring as monitoring
import bridge.codex as codex
import desktop.protocol as ipc
import std.encoding.base64 as base64
import std.process as process
import std.platform as platform
import std.string as strings
import std.fs as fs
import std.time as clock
import std.bytes as buffers

const VERSION = "0.1.9"

struct Arguments
  command
  server
  code
  name
  opencode
  config
  caFile
  passwordEnv
  allowHttp
  once
  replace
  statusEvents
  localPassword
  opencodeEnabled = void
  codexEnabled = void
  codexExecutable = void
  codexSocket = void
end struct

struct Configuration
  server
  opencode
  deviceId
  token
  caFile
  passwordEnv
  localPassword
  name
  allowHttp
  opencodeEnabled = true
  codexEnabled = false
  codexExecutable = "codex"
  codexSocket = ""
  opencodeText = ""
end struct

function help()
  print "MiniCodeBridge native agent " + VERSION
  print ""
  print "pair --server https://bridge.example --code CODE --name NAME"
  print "     --opencode http://127.0.0.1:PORT [--config FILE] [--ca-file PEM]"
  print "     [--password-env OPENCODE_PASSWORD] [--replace]"
  print "connect [--config FILE] [--once] [--status-events]"
  print "status [--config FILE]"
  print "configure [--config FILE] [--codex | --no-codex] [--codex-executable FILE]"
  print "          [--codex-socket PATH] [--opencode URL | --no-opencode]"
  print "Pair also accepts the same service options; at least one must be enabled."
  print "probe --opencode http://127.0.0.1:PORT [--password-env NAME]"
  print "version"
  print ""
  print "Development only: pair --allow-http-loopback permits HTTP only to localhost."
  print "The CLI reads the OpenCode password from the named environment variable."
  print "The Windows configuration window can optionally save it with user DPAPI protection."
  return 0
end function

function parseArguments(args)
  result = Arguments("help", "", "", "", "", "", "", "OPENCODE_PASSWORD", false, false, false, false, "")
  if len(args) == 0 then return result end if
  result.command = args[0]
  if result.command == "--help" or result.command == "-h" then result.command = "help" end if
  if result.command == "--version" then result.command = "version" end if
  i = 1
  while i < len(args)
    option = args[i]
    if option == "--allow-http-loopback" then result.allowHttp = true
    else if option == "--once" then result.once = true
    else if option == "--replace" then result.replace = true
    else if option == "--status-events" then result.statusEvents = true
    else if option == "--codex" then result.codexEnabled = true
    else if option == "--no-codex" then result.codexEnabled = false
    else if option == "--no-opencode" then result.opencodeEnabled = false
    else if option == "--enable-opencode" then result.opencodeEnabled = true
    else
      if i + 1 >= len(args) then return error(716, "option needs a value: " + option) end if
      i = i + 1; value = args[i]
      if option == "--server" then result.server = value
      else if option == "--code" then result.code = value
      else if option == "--name" then result.name = value
      else if option == "--opencode" then result.opencode = value; result.opencodeEnabled = true
      else if option == "--codex-executable" then result.codexExecutable = value
      else if option == "--codex-socket" then result.codexSocket = value
      else if option == "--config" then result.config = value
      else if option == "--ca-file" then result.caFile = value
      else if option == "--password-env" then result.passwordEnv = value
      else return error(716, "unknown option: " + option) end if
    end if
    i = i + 1
  end while
  return result
end function

function serverUrl(text, allowHttp)
  url = http.parseUrl(text)
  if url.scheme != "https" and not (allowHttp and http.loopback(url.host)) then
    return error(716, "server must use HTTPS; HTTP is only permitted with --allow-http-loopback for localhost")
  end if
  return url
end function

function opencodeUrl(text)
  url = http.parseUrl(text)
  if url.scheme != "http" or not http.loopback(url.host) then return error(716, "OpenCode must use HTTP on localhost or 127.0.0.1") end if
  return url
end function

function authorization(environmentName, savedPassword = "")
  if not policy.identifier(environmentName) then return error(716, "invalid password environment-variable name") end if
  password = process.environment(environmentName)
  if typeof(password) != "string" or len(password) == 0 then password = savedPassword end if
  if typeof(password) != "string" or len(password) == 0 then return "" end if
  return "Basic " + base64.toBase64(bytes("opencode:" + password))
end function

function serviceValue(object, key, fallback)
  if not policy.hasField(object, key) then return fallback end if
  return json.get(object, key)
end function

function validLocalText(value, maximum, allowEmpty = false)
  return typeof(value) == "string" and len(bytes(value)) <= maximum and (allowEmpty or len(value) > 0) and http.safeHeader(value)
end function

function validateServices(opencodeEnabled, codexEnabled, executable, socket)
  if typeof(opencodeEnabled) != "bool" or typeof(codexEnabled) != "bool" or (not opencodeEnabled and not codexEnabled) then return error(716, "Enable OpenCode, Codex or both services") end if
  if not validLocalText(executable, 4096) or not validLocalText(socket, 4096, true) then return error(716, "Invalid local Codex executable or socket path") end if
  if executable != "codex" and executable != "codex.exe" and not strings.startsWith(executable, "/") and not ipc.absoluteConfigPath(executable) then return error(716, "Codex executable must be an absolute path or codex") end if
  return true
end function

function booleanText(value)
  if value then return "true" end if
  return "false"
end function

function serviceRecord(opencodeEnabled, codexEnabled, executable, socket)
  return ",\"opencode_enabled\":" + booleanText(opencodeEnabled) + ",\"codex_enabled\":" + booleanText(codexEnabled) + ",\"codex_executable\":" + json.quote(executable) + ",\"codex_socket\":" + json.quote(socket)
end function

function record(args, id, token)
  return "{\"format\":1,\"server\":" + json.quote(args.server) + ",\"opencode\":" + json.quote(args.opencode) + ",\"device_id\":" + json.quote(id) + ",\"device_token\":" + json.quote(token) + ",\"ca_file\":" + json.quote(args.caFile) + ",\"password_env\":" + json.quote(args.passwordEnv) + ",\"allow_http_loopback\":" + booleanText(args.allowHttp) + ",\"name\":" + json.quote(args.name) + ",\"local_password\":" + json.quote(args.localPassword) + serviceRecord(args.opencodeEnabled, args.codexEnabled, args.codexExecutable, args.codexSocket) + "}\n"
end function

function configuration(args)
  if len(args.config) == 0 then args.config = storage.defaultPath() end if
  object = json.parse(storage.load(args.config))
  if not (object is json.Object) or json.get(object, "format") != 1 then return error(716, "unsupported configuration format") end if
  serverText = json.get(object, "server")
  opencodeText = json.get(object, "opencode")
  id = json.get(object, "device_id")
  token = json.get(object, "device_token")
  caFile = json.get(object, "ca_file")
  passwordEnv = json.get(object, "password_env")
  allowHttp = json.get(object, "allow_http_loopback")
  password = json.get(object, "local_password")
  name = json.get(object, "name")
  if typeof(password) == "void" then password = "" end if
  if typeof(name) == "void" then name = "" end if
  if typeof(serverText) != "string" or typeof(opencodeText) != "string" or typeof(token) != "string" or typeof(id) != "string" then return error(716, "incomplete pairing configuration") end if
  if typeof(allowHttp) != "bool" or typeof(caFile) != "string" or typeof(passwordEnv) != "string" then return error(716, "invalid pairing configuration") end if
  if not policy.identifier(id) or len(token) < 16 or len(token) > 1024 or not http.safeHeader(token) then return error(716, "invalid device credentials") end if
  if not policy.identifier(passwordEnv) then return error(716, "invalid password environment-variable name") end if
  if typeof(password) != "string" or len(bytes(password)) > 4096 or typeof(name) != "string" or len(bytes(name)) > 128 then return error(716, "invalid local configuration") end if
  opencodeEnabled = serviceValue(object, "opencode_enabled", true)
  codexEnabled = serviceValue(object, "codex_enabled", false)
  executable = serviceValue(object, "codex_executable", "codex")
  socket = serviceValue(object, "codex_socket", "")
  validateServices(opencodeEnabled, codexEnabled, executable, socket)
  endpoint = void
  if opencodeEnabled then endpoint = opencodeUrl(opencodeText) end if
  config = Configuration(serverUrl(serverText, allowHttp), endpoint, id, token, caFile, passwordEnv, password, name, allowHttp)
  config.opencodeEnabled = opencodeEnabled; config.codexEnabled = codexEnabled
  config.codexExecutable = executable; config.codexSocket = socket; config.opencodeText = opencodeText
  return config
end function

function pair(args)
  if typeof(args.opencodeEnabled) == "void" then args.opencodeEnabled = len(args.opencode) > 0 end if
  if typeof(args.codexEnabled) == "void" then args.codexEnabled = false end if
  if typeof(args.codexExecutable) == "void" then args.codexExecutable = "codex" end if
  if typeof(args.codexSocket) == "void" then args.codexSocket = "" end if
  validateServices(args.opencodeEnabled, args.codexEnabled, args.codexExecutable, args.codexSocket)
  if len(args.server) == 0 or len(args.code) == 0 or (args.opencodeEnabled and len(args.opencode) == 0) then return error(716, "pair needs --server, --code and an enabled local service") end if
  if len(args.code) > 256 then return error(716, "pairing code is too long") end if
  if len(args.name) == 0 then args.name = platform.operatingSystem() + " computer" end if
  if len(args.name) > 128 then return error(716, "device name is too long") end if
  if not policy.identifier(args.passwordEnv) then return error(716, "invalid password environment-variable name") end if
  if len(args.config) == 0 then args.config = storage.defaultPath() end if
  if fs.exists(args.config) and not args.replace then return error(716, "configuration already exists; use --replace for an intentional new pairing") end if
  server = serverUrl(args.server, args.allowHttp)
  if args.opencodeEnabled then opencodeUrl(args.opencode) end if
  payload = "{\"code\":" + json.quote(args.code) + ",\"name\":" + json.quote(args.name) + ",\"platform\":" + json.quote(platform.operatingSystem() + "-x64") + ",\"version\":" + json.quote(VERSION) + "}"
  response = http.request(server, "POST", "/api/agent/register", payload, "", args.caFile)
  if response.status != 200 and response.status != 201 then return error(716, "pairing rejected (HTTP " + response.status + "); check the one-use code") end if
  object = json.parse(response.body)
  id = json.get(object, "device_id"); token = json.get(object, "device_token")
  if typeof(id) != "string" or typeof(token) != "string" or not policy.identifier(id) or len(token) < 16 or len(token) > 1024 or not http.safeHeader(token) then return error(716, "server returned invalid device credentials") end if
  recordText = record(args, id, token)
  saved = try(storage.save(args.config, recordText))
  if typeof(saved) == "error" then return error(716, "paired, but credentials could not be saved; revoke this device in the portal and pair again") end if
  if not args.statusEvents then
    print "Paired device " + id + ". Credentials saved securely."
    print "Run connect with the same --config path to start the bridge."
  end if
  return 0
end function

function responseEnvelope(id, status, body)
  return "{\"type\":\"response\",\"id\":" + json.quote(id) + ",\"status\":" + status + ",\"body\":" + json.quote(body) + "}"
end function

function handleRequest(connection, config, message, monitor = void)
  id = json.get(message, "id")
  if not policy.identifier(id) then return error(716, "invalid request identifier") end if
  if not config.opencodeEnabled then return ws.sendText(connection, responseEnvelope(id, 503, "{\"error\":\"opencode_disabled\"}")) end if
  method = json.get(message, "method"); path = json.get(message, "path"); body = json.get(message, "body")
  if not policy.allowed(method, path) then return ws.sendText(connection, responseEnvelope(id, 403, "{\"error\":\"operation_not_allowed\"}")) end if
  if typeof(body) != "string" and typeof(body) != "void" then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"body_must_be_json_string_or_null\"}")) end if
  if method == "GET" and typeof(body) != "void" then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"get_body_not_allowed\"}")) end if
  if typeof(body) == "string" and len(body) > 1048576 then return ws.sendText(connection, responseEnvelope(id, 413, "{\"error\":\"request_too_large\"}")) end if
  if not policy.allowedBody(method, path, body) then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"request_body_not_allowed\"}")) end if
  auth = authorization(config.passwordEnv, config.localPassword)
  result = try(http.request(config.opencode, method, path, body, auth, void))
  if typeof(result) == "error" then
    return ws.sendText(connection, responseEnvelope(id, 502, "{\"error\":\"local_request_failed\",\"delivery\":\"unknown\",\"message\":\"Refresh the local session before retrying a mutation.\"}"))
  end if
  try(monitoring.observe(monitor, method, path, result))
  catalogVersion = policy.catalogVersion(method, path)
  if catalogVersion > 0 then
    if result.status == 200 then
      projected = try(catalog.project(catalogVersion, result.body))
      if typeof(projected) != "string" then return ws.sendText(connection, responseEnvelope(id, 502, "{\"error\":\"model_catalog_invalid\",\"message\":\"The local model catalog could not be read safely.\"}")) end if
      result.body = projected
    else
      result.body = "{\"error\":\"model_catalog_unavailable\",\"message\":\"OpenCode could not provide the model catalog for this project.\"}"
    end if
  end if
  if typeof(result.body) == "string" and not policy.messageDetail(method, path) then
    stripped = try(media.stripDataUris(result.body))
    if typeof(stripped) == "string" then result.body = stripped end if
  end if
  envelope = responseEnvelope(id, result.status, result.body)
  if len(envelope) > ws.MAX_MESSAGE then envelope = responseEnvelope(id, 413, "{\"error\":\"response_too_large\"}") end if
  return ws.sendText(connection, envelope)
end function

function handleMonitor(connection, config, message, monitor, codexState = void)
  if not monitoring.validRequest(message) then return error(716, "invalid monitoring command") end if
  codex.pump(codexState)
  auth = try(authorization(config.passwordEnv, config.localPassword))
  if typeof(auth) != "string" or not config.opencodeEnabled then auth = void end if
  sample = monitoring.sample(monitor, config.opencode, auth)
  envelope = "{\"type\":\"telemetry\",\"id\":" + json.quote(json.get(message, "id")) + ",\"sample\":" + sample + "}"
  if len(envelope) > 98304 then return error(716, "monitoring sample exceeds limit") end if
  return ws.sendText(connection, envelope)
end function

function stateEvent(args, state, message = "")
  if args.statusEvents then print "MCB_STATE {\"state\":" + json.quote(state) + ",\"message\":" + json.quote(message) + "}" end if
  return 0
end function

function handleCodex(connection, message, state)
  id = json.get(message, "id")
  if not policy.identifier(id) then return error(716, "invalid Codex relay identifier") end if
  if not policy.allowedFields(message, ["type", "id", "method", "params"]) then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"codex_envelope_invalid\"}")) end if
  result = try(codex.rpc(state, json.get(message, "method"), json.get(message, "params")))
  if typeof(result) == "error" then
    codex.close(state)
    return ws.sendText(connection, responseEnvelope(id, 502, "{\"error\":\"codex_delivery_unknown\",\"delivery\":\"unknown\"}"))
  end if
  return ws.sendText(connection, responseEnvelope(id, result.status, result.body))
end function

function services(config)
  if config.opencodeEnabled and config.codexEnabled then return "[\"opencode\",\"codex\"]" end if
  if config.codexEnabled then return "[\"codex\"]" end if
  return "[\"opencode\"]"
end function

function session(connection, config, args, monitor, codexState)
  hello = "{\"type\":\"hello\",\"protocol\":1,\"version\":" + json.quote(VERSION) + ",\"platform\":" + json.quote(platform.operatingSystem() + "-x64") + ",\"services\":" + services(config) + "}"
  ws.sendText(connection, hello)
  first = json.parse(ws.receiveText(connection))
  if json.get(first, "type") != "welcome" or json.get(first, "protocol") != 1 then return error(714, "server protocol version is not supported") end if
  stateEvent(args, "connected")
  if not args.statusEvents then print "Connected. Relaying allowed requests to the configured local services." end if
  while true
    message = json.parse(ws.receiveText(connection))
    kind = json.get(message, "type")
    if kind == "request" then handleRequest(connection, config, message, monitor)
    else if kind == "codex" then handleCodex(connection, message, codexState)
    else if kind == "monitor" then handleMonitor(connection, config, message, monitor, codexState)
    else if kind == "ping" then ws.sendText(connection, "{\"type\":\"heartbeat\"}")
    else return error(716, "unknown bridge message type") end if
  end while
end function

function connect(args)
  config = configuration(args)
  delay = 1000
  result = void
  while true
    stateEvent(args, "connecting")
    connection = try(ws.connect(config.server, config.token, config.caFile))
    if typeof(connection) == "error" then
      result = connection
    else
      delay = 1000
      monitor = monitoring.newState()
      codexState = codex.newState(config.codexEnabled, config.codexExecutable, config.codexSocket)
      result = try(session(connection, config, args, monitor, codexState))
      codex.close(codexState)
      monitoring.close(monitor)
      http.close(connection)
    end if
    if typeof(result) == "error" then
      stateEvent(args, "disconnected")
      if args.once or result.code == 714 then return result end if
      if not args.statusEvents then print "Connection interrupted. Reconnecting; previous mutations are not replayed." end if
    end if
    clock.sleep(delay)
    if delay < 30000 then delay = delay * 2 end if
    if delay > 30000 then delay = 30000 end if
  end while
end function

function probe(args)
  if len(args.opencode) == 0 then return error(716, "probe needs --opencode http://127.0.0.1:PORT") end if
  endpoint = opencodeUrl(args.opencode)
  auth = authorization(args.passwordEnv)
  result = http.request(endpoint, "GET", "/api/info", "", auth, void)
  if result.status == 200 then print "OpenCode API v2 is reachable."; return 0 end if
  if result.status == 404 then
    result = http.request(endpoint, "GET", "/global/health", "", auth, void)
    if result.status == 200 then print "OpenCode API v1 is reachable."; return 0 end if
  end if
  return error(716, "OpenCode probe failed (HTTP " + result.status + "); check endpoint and password environment")
end function

// The GUI and its connector worker communicate over inherited anonymous pipes.
// This protocol never places a pairing code/password in a process command line.
#if TARGET_OS == "windows"
extern function inputHandle(kind as i32) from "kernel32.dll" symbol "GetStdHandle" returns ptr
extern function readInput(handle as ptr, data as bytes, size as u32, actual as bytes, overlapped as ptr) from "kernel32.dll" symbol "ReadFile" returns bool
#else
extern function readInput(file as i32, data as bytes, size as u64) from "libc.so.6" symbol "read" returns i64
#endif

function desktopInput()
  data = bytes(16385, 0); used = 0
  while used < len(data)
    part = bytes(1024, 0)
    count = 0
#if TARGET_OS == "windows"
    actual = bytes(4, 0)
    if not readInput(inputHandle(-10), part, len(part), actual, 0) then return error(716, "cannot read desktop configuration input") end if
    count = buffers.readU32LE(actual, 0)
#else
    count = readInput(0, part, len(part))
#endif
    if count <= 0 then return error(716, "desktop configuration input is incomplete") end if
    i = 0
    while i < count
      if part[i] == 10 then
        if i + 1 != count then return error(716, "desktop configuration expects exactly one JSON line") end if
        return json.parse(decode(slice(data, 0, used)))
      end if
      if used >= 16384 then return error(716, "desktop configuration input exceeds 16 KiB") end if
      data[used] = part[i]; used = used + 1; i = i + 1
    end while
  end while
  return error(716, "desktop configuration input exceeds 16 KiB")
end function

function desktopSnapshot(path)
  args = parseArguments([])
  args.config = path
  if len(args.config) == 0 then args.config = storage.defaultPath() end if
  if not fs.exists(args.config) then
    return "{\"paired\":false,\"server_url\":\"\",\"opencode_url\":\"http://127.0.0.1:4096\",\"device_name\":\"My computer\",\"password_env\":\"OPENCODE_PASSWORD\",\"password_saved\":false,\"opencode_enabled\":true,\"codex_enabled\":false,\"codex_executable\":\"codex\",\"codex_socket\":\"\"}"
  end if
  config = configuration(args)
  saved = "false"
  if len(config.localPassword) > 0 then saved = "true" end if
  name = config.name
  if len(name) == 0 then name = platform.operatingSystem() + " computer" end if
  return "{\"paired\":true,\"server_url\":" + json.quote(config.server.scheme + "://" + config.server.authority) + ",\"opencode_url\":" + json.quote(config.opencodeText) + ",\"device_name\":" + json.quote(name) + ",\"password_env\":" + json.quote(config.passwordEnv) + ",\"password_saved\":" + saved + serviceRecord(config.opencodeEnabled, config.codexEnabled, config.codexExecutable, config.codexSocket) + "}"
end function

function desktopConfigure(args, input)
  if not (input is json.Object) then return error(716, "desktop configuration must be an object") end if
  for each key in input.keys
    if key != "server_url" and key != "opencode_url" and key != "device_name" and key != "password_env" and key != "local_password" and key != "password_action" and key != "pairing_code" and key != "repair" and key != "opencode_enabled" and key != "codex_enabled" and key != "codex_executable" and key != "codex_socket" then return error(716, "unknown desktop configuration field") end if
  end for
  serverText = json.get(input, "server_url")
  opencodeText = json.get(input, "opencode_url")
  name = json.get(input, "device_name")
  passwordEnv = json.get(input, "password_env")
  password = json.get(input, "local_password")
  action = json.get(input, "password_action")
  code = json.get(input, "pairing_code")
  repair = json.get(input, "repair")
  if typeof(serverText) != "string" or typeof(opencodeText) != "string" or typeof(name) != "string" or typeof(passwordEnv) != "string" or typeof(password) != "string" or typeof(action) != "string" or typeof(code) != "string" or typeof(repair) != "bool" then return error(716, "invalid desktop configuration fields") end if
  if len(bytes(name)) == 0 or len(bytes(name)) > 128 or not http.safeHeader(name) then return error(716, "device name must contain 1 to 128 UTF-8 bytes without control characters") end if
  if not policy.identifier(passwordEnv) then return error(716, "invalid password environment-variable name") end if
  if len(bytes(password)) > 4096 or len(bytes(code)) > 256 then return error(716, "password or pairing code exceeds limit") end if
  if action != "keep" and action != "set" and action != "clear" then return error(716, "invalid saved password action") end if
  if action == "set" and len(password) == 0 then return error(716, "enter a password to save, or explicitly clear the saved password") end if
  if action != "set" and len(password) > 0 then return error(716, "select save before supplying a local password") end if
  if len(args.config) == 0 then args.config = storage.defaultPath() end if
  existing = void
  if fs.exists(args.config) then existing = configuration(args) end if
  allowHttp = false
  if typeof(existing) != "void" then allowHttp = existing.allowHttp end if
  server = serverUrl(serverText, allowHttp)
  opencodeEnabled = true; codexEnabled = false; executable = "codex"; socket = ""
  if typeof(existing) != "void" then
    opencodeEnabled = existing.opencodeEnabled; codexEnabled = existing.codexEnabled
    executable = existing.codexExecutable; socket = existing.codexSocket
  end if
  opencodeEnabled = serviceValue(input, "opencode_enabled", opencodeEnabled)
  codexEnabled = serviceValue(input, "codex_enabled", codexEnabled)
  executable = serviceValue(input, "codex_executable", executable)
  socket = serviceValue(input, "codex_socket", socket)
  validateServices(opencodeEnabled, codexEnabled, executable, socket)
  if opencodeEnabled then opencodeUrl(opencodeText) end if
  savedPassword = ""
  caFile = ""
  if typeof(existing) != "void" then
    savedPassword = existing.localPassword
    caFile = existing.caFile
    same = server.scheme == existing.server.scheme and server.host == existing.server.host and server.port == existing.server.port
    if not same and not repair then return error(716, "changing the portal requires explicit re-pairing with a fresh code") end if
    if not same then caFile = "" end if
  end if
  if action == "set" then savedPassword = password end if
  if action == "clear" then savedPassword = "" end if
  args.server = serverText; args.opencode = opencodeText; args.name = name
  args.passwordEnv = passwordEnv; args.localPassword = savedPassword
  args.code = code; args.caFile = caFile; args.allowHttp = allowHttp
  args.statusEvents = true
  args.opencodeEnabled = opencodeEnabled; args.codexEnabled = codexEnabled
  args.codexExecutable = executable; args.codexSocket = socket
  if typeof(existing) == "void" or repair then
    if len(code) == 0 then return error(716, "enter a fresh one-use pairing code from the portal") end if
    args.replace = repair
    return pair(args)
  end if
  if len(code) > 0 then return error(716, "select explicit re-pairing before redeeming another code") end if
  storage.save(args.config, record(args, existing.deviceId, existing.token))
  return 0
end function

function configureServices(args)
  config = configuration(args)
  if len(args.opencode) == 0 then args.opencode = config.opencodeText end if
  if typeof(args.opencodeEnabled) == "void" then args.opencodeEnabled = config.opencodeEnabled end if
  if typeof(args.codexEnabled) == "void" then args.codexEnabled = config.codexEnabled end if
  if typeof(args.codexExecutable) == "void" then args.codexExecutable = config.codexExecutable end if
  if typeof(args.codexSocket) == "void" then args.codexSocket = config.codexSocket end if
  validateServices(args.opencodeEnabled, args.codexEnabled, args.codexExecutable, args.codexSocket)
  if args.opencodeEnabled then opencodeUrl(args.opencode) end if
  args.server = config.server.scheme + "://" + config.server.authority
  args.caFile = config.caFile; args.allowHttp = config.allowHttp
  args.name = config.name; args.passwordEnv = config.passwordEnv; args.localPassword = config.localPassword
  storage.save(args.config, record(args, config.deviceId, config.token))
  print "Services saved. Restart the connector to apply; pairing is preserved."
  return 0
end function

function run(args)
  parsed = parseArguments(args)
  if parsed.command == "help" then return help() end if
  if parsed.command == "version" then print "MiniCodeBridge " + VERSION + " " + platform.operatingSystem() + "-x64"; return 0 end if
  if parsed.command == "pair" then return pair(parsed) end if
  if parsed.command == "connect" then return connect(parsed) end if
  if parsed.command == "probe" then return probe(parsed) end if
  if parsed.command == "configure" then return configureServices(parsed) end if
  if parsed.command == "desktop-config" then return desktopConfigure(parsed, desktopInput()) end if
  if parsed.command == "desktop-snapshot" then
    snapshot = desktopSnapshot(parsed.config)
    if parsed.statusEvents then print "MCB_SNAPSHOT " + snapshot else print snapshot end if
    return 0
  end if
  if parsed.command == "status" then
    config = configuration(parsed)
    print "Paired device: " + config.deviceId
    print "Server: " + config.server.scheme + "://" + config.server.authority
    print "OpenCode enabled: " + booleanText(config.opencodeEnabled)
    print "OpenCode: " + config.opencodeText
    print "Codex enabled: " + booleanText(config.codexEnabled)
    print "Codex executable: " + config.codexExecutable
    print "Codex socket: " + config.codexSocket
    print "This reports saved configuration, not the live connection state."
    return 0
  end if
  return error(716, "unknown command; use --help")
end function

function entry(args)
  result = try(run(args))
  desktop = len(args) > 0 and args[0] == "desktop-config"
  if typeof(result) == "error" then
    if desktop then
      print "MCB_RESULT {\"ok\":false,\"message\":" + json.quote(result.message) + "}"
    else
      events = false
      for each argument in args
        if argument == "--status-events" then events = true end if
      end for
      if events then print "MCB_STATE {\"state\":\"error\",\"message\":" + json.quote(result.message) + "}"
      else print "MiniCodeBridge: " + result.message end if
    end if
    return 1
  end if
  if desktop then print "MCB_RESULT {\"ok\":true,\"message\":\"Configuration saved securely.\"}" end if
  return result
end function
