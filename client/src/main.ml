// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.json as json
import bridge.transport as http
import bridge.websocket as ws
import bridge.storage as storage
import bridge.policy as policy
import bridge.catalog as catalog
import std.encoding.base64 as base64
import std.process as process
import std.platform as platform
import std.string as strings
import std.fs as fs
import std.time as clock

const VERSION = "0.1.1"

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
end struct

struct Configuration
  server
  opencode
  deviceId
  token
  caFile
  passwordEnv
end struct

function help()
  print "MiniCodeBridge native agent " + VERSION
  print ""
  print "pair --server https://bridge.example --code CODE --name NAME"
  print "     --opencode http://127.0.0.1:PORT [--config FILE] [--ca-file PEM]"
  print "     [--password-env OPENCODE_PASSWORD] [--replace]"
  print "connect [--config FILE] [--once]"
  print "status [--config FILE]"
  print "probe --opencode http://127.0.0.1:PORT [--password-env NAME]"
  print "version"
  print ""
  print "Development only: pair --allow-http-loopback permits HTTP only to localhost."
  print "The OpenCode password is read from the named environment variable, never stored."
  return 0
end function

function parseArguments(args)
  result = Arguments("help", "", "", "", "", "", "", "OPENCODE_PASSWORD", false, false, false)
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
    else
      if i + 1 >= len(args) then return error(716, "option needs a value: " + option) end if
      i = i + 1; value = args[i]
      if option == "--server" then result.server = value
      else if option == "--code" then result.code = value
      else if option == "--name" then result.name = value
      else if option == "--opencode" then result.opencode = value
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

function authorization(environmentName)
  if not policy.identifier(environmentName) then return error(716, "invalid password environment-variable name") end if
  password = process.environment(environmentName)
  if typeof(password) != "string" or len(password) == 0 then return "" end if
  return "Basic " + base64.toBase64(bytes("opencode:" + password))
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
  if typeof(serverText) != "string" or typeof(opencodeText) != "string" or typeof(token) != "string" or typeof(id) != "string" then return error(716, "incomplete pairing configuration") end if
  if typeof(allowHttp) != "bool" or typeof(caFile) != "string" or typeof(passwordEnv) != "string" then return error(716, "invalid pairing configuration") end if
  if not policy.identifier(id) or len(token) < 16 or len(token) > 1024 or not http.safeHeader(token) then return error(716, "invalid device credentials") end if
  return Configuration(serverUrl(serverText, allowHttp), opencodeUrl(opencodeText), id, token, caFile, passwordEnv)
end function

function pair(args)
  if len(args.server) == 0 or len(args.code) == 0 or len(args.opencode) == 0 then return error(716, "pair needs --server, --code and --opencode") end if
  if len(args.code) > 256 then return error(716, "pairing code is too long") end if
  if len(args.name) == 0 then args.name = platform.operatingSystem() + " computer" end if
  if len(args.name) > 128 then return error(716, "device name is too long") end if
  if not policy.identifier(args.passwordEnv) then return error(716, "invalid password environment-variable name") end if
  if len(args.config) == 0 then args.config = storage.defaultPath() end if
  if fs.exists(args.config) and not args.replace then return error(716, "configuration already exists; use --replace for an intentional new pairing") end if
  server = serverUrl(args.server, args.allowHttp)
  opencodeUrl(args.opencode)
  payload = "{\"code\":" + json.quote(args.code) + ",\"name\":" + json.quote(args.name) + ",\"platform\":" + json.quote(platform.operatingSystem() + "-x64") + ",\"version\":" + json.quote(VERSION) + "}"
  response = http.request(server, "POST", "/api/agent/register", payload, "", args.caFile)
  if response.status != 200 and response.status != 201 then return error(716, "pairing rejected (HTTP " + response.status + "); check the one-use code") end if
  object = json.parse(response.body)
  id = json.get(object, "device_id"); token = json.get(object, "device_token")
  if typeof(id) != "string" or typeof(token) != "string" or not policy.identifier(id) or len(token) < 16 or len(token) > 1024 or not http.safeHeader(token) then return error(716, "server returned invalid device credentials") end if
  dev = "false"
  if args.allowHttp then dev = "true" end if
  record = "{\"format\":1,\"server\":" + json.quote(args.server) + ",\"opencode\":" + json.quote(args.opencode) + ",\"device_id\":" + json.quote(id) + ",\"device_token\":" + json.quote(token) + ",\"ca_file\":" + json.quote(args.caFile) + ",\"password_env\":" + json.quote(args.passwordEnv) + ",\"allow_http_loopback\":" + dev + "}\n"
  saved = try(storage.save(args.config, record))
  if typeof(saved) == "error" then return error(716, "paired, but credentials could not be saved; revoke this device in the portal and pair again") end if
  print "Paired device " + id + ". Credentials saved securely."
  print "Run connect with the same --config path to start the bridge."
  return 0
end function

function responseEnvelope(id, status, body)
  return "{\"type\":\"response\",\"id\":" + json.quote(id) + ",\"status\":" + status + ",\"body\":" + json.quote(body) + "}"
end function

function handleRequest(connection, config, message)
  id = json.get(message, "id")
  if not policy.identifier(id) then return error(716, "invalid request identifier") end if
  method = json.get(message, "method"); path = json.get(message, "path"); body = json.get(message, "body")
  if not policy.allowed(method, path) then return ws.sendText(connection, responseEnvelope(id, 403, "{\"error\":\"operation_not_allowed\"}")) end if
  if typeof(body) != "string" and typeof(body) != "void" then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"body_must_be_json_string_or_null\"}")) end if
  if method == "GET" and typeof(body) != "void" then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"get_body_not_allowed\"}")) end if
  if typeof(body) == "string" and len(body) > 1048576 then return ws.sendText(connection, responseEnvelope(id, 413, "{\"error\":\"request_too_large\"}")) end if
  if not policy.allowedBody(method, path, body) then return ws.sendText(connection, responseEnvelope(id, 400, "{\"error\":\"request_body_not_allowed\"}")) end if
  auth = authorization(config.passwordEnv)
  result = try(http.request(config.opencode, method, path, body, auth, void))
  if typeof(result) == "error" then
    return ws.sendText(connection, responseEnvelope(id, 502, "{\"error\":\"local_request_failed\",\"delivery\":\"unknown\",\"message\":\"Refresh the local session before retrying a mutation.\"}"))
  end if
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
  envelope = responseEnvelope(id, result.status, result.body)
  if len(envelope) > ws.MAX_MESSAGE then envelope = responseEnvelope(id, 413, "{\"error\":\"response_too_large\"}") end if
  return ws.sendText(connection, envelope)
end function

function session(connection, config)
  hello = "{\"type\":\"hello\",\"protocol\":1,\"version\":" + json.quote(VERSION) + ",\"platform\":" + json.quote(platform.operatingSystem() + "-x64") + "}"
  ws.sendText(connection, hello)
  first = json.parse(ws.receiveText(connection))
  if json.get(first, "type") != "welcome" or json.get(first, "protocol") != 1 then return error(714, "server protocol version is not supported") end if
  print "Connected. Relaying allowed requests to the configured local OpenCode service."
  while true
    message = json.parse(ws.receiveText(connection))
    kind = json.get(message, "type")
    if kind == "request" then handleRequest(connection, config, message)
    else if kind == "ping" then ws.sendText(connection, "{\"type\":\"heartbeat\"}")
    else return error(716, "unknown bridge message type") end if
  end while
end function

function connect(args)
  config = configuration(args)
  delay = 1000
  result = void
  while true
    connection = try(ws.connect(config.server, config.token, config.caFile))
    if typeof(connection) == "error" then
      result = connection
    else
      delay = 1000
      result = try(session(connection, config))
      http.close(connection)
    end if
    if typeof(result) == "error" then
      if args.once or result.code == 714 then return result end if
      print "Connection interrupted. Reconnecting; previous mutations are not replayed."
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

function run(args)
  parsed = parseArguments(args)
  if parsed.command == "help" then return help() end if
  if parsed.command == "version" then print "MiniCodeBridge " + VERSION + " " + platform.operatingSystem() + "-x64"; return 0 end if
  if parsed.command == "pair" then return pair(parsed) end if
  if parsed.command == "connect" then return connect(parsed) end if
  if parsed.command == "probe" then return probe(parsed) end if
  if parsed.command == "status" then
    config = configuration(parsed)
    print "Paired device: " + config.deviceId
    print "Server: " + config.server.scheme + "://" + config.server.authority
    print "OpenCode: http://" + config.opencode.authority
    print "This reports saved configuration, not the live connection state."
    return 0
  end if
  return error(716, "unknown command; use --help")
end function

function main(args)
  result = try(run(args))
  if typeof(result) == "error" then print "MiniCodeBridge: " + result.message; return 1 end if
  return result
end function
