// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Bounded read-only monitoring. OpenCode remains the source of agent identity,
// activity and directories; a portal monitor command supplies no local path.
package bridge.monitoring
import bridge.json as json
import bridge.policy as policy
import bridge.transport as http
import bridge.monitor_metrics as metrics
import std.string as strings
import std.ds.list as lists
import std.time as clock

const MAX_AGENTS = 128
const MAX_DIRECTORIES = 32
const MAX_METADATA = 256
const METADATA_TTL = 60000
const MAX_REQUESTS = 6
const HTTP_BUDGET = 2500
const MAX_SAMPLE = 95000

struct Metadata
  id
  project
  directory
  name
  parent
  refreshed
end struct

struct Directory
  path
  project
end struct

struct Active
  id
  state
  directory
  project
end struct

struct Inventory
  rows
  total
  available
  complete
end struct

struct State
  version
  cpu
  metadata
  directories
  directoryCursor
  metadataCursor
  projectsRead
  directoryLimit
  lastSample
end struct

struct Cycle
  deadline
  requests
  errors
end struct

function newState()
  return State(0, metrics.CpuState(-1, -1, void), lists.List.new(), lists.List.new(), 0, 0, -METADATA_TTL, false, -1000)
end function

function close(state)
  metrics.closeCpu(state.cpu)
end function

function validRequest(message)
  if not (message is json.Object) or len(message.keys) != 3 then return false end if
  if not policy.allowedFields(message, ["type", "id", "schema"]) then return false end if
  return json.get(message, "type") == "monitor" and policy.identifier(json.get(message, "id")) and typeof(json.get(message, "schema")) == "int" and json.get(message, "schema") == 1
end function

function issue(cycle, code)
  for each prior in cycle.errors.toArray()
    if prior == code then return end if
  end for
  if cycle.errors.len() < 16 then cycle.errors.add(code) end if
end function

function encoded(value)
  result = ""; hex = bytes("0123456789ABCDEF")
  for each c in bytes(value)
    if (c >= 65 and c <= 90) or (c >= 97 and c <= 122) or (c >= 48 and c <= 57) or c == 45 or c == 46 or c == 95 or c == 126 then
      result = result + decode(bytes([c]))
    else
      result = result + "%" + decode(bytes([hex[c >> 4], hex[c & 15]]))
    end if
  end for
  return result
end function

function textOrNull(value, maximum)
  if not policy.boundedText(value, maximum) then return end if
  return value
end function

function displayName(value)
  if typeof(value) != "string" then return end if
  data = bytes(value)
  if len(data) > 256 then
    count = 256
    while count > 0 and not json.validUtf8(slice(data, 0, count))
      count = count - 1
    end while
    value = decode(slice(data, 0, count))
  end if
  return textOrNull(value, 256)
end function

function addDirectory(state, directory, project)
  if not policy.boundedText(directory, 4096) then return end if
  if not policy.identifier(project) then project = void end if
  for each item in state.directories.toArray()
    if item.path == directory then
      if typeof(project) == "string" then item.project = project end if
      return
    end if
  end for
  if state.directories.len() >= MAX_DIRECTORIES then state.directoryLimit = true; return end if
  state.directories.add(Directory(directory, project))
end function

function remember(state, document, expected = void)
  id = json.get(document, "id")
  if not policy.identifier(id) then return false end if
  if typeof(expected) == "string" and expected != id then return false end if
  project = json.get(document, "projectID")
  if not policy.identifier(project) then project = void end if
  directory = json.get(document, "directory")
  if typeof(directory) != "string" then directory = json.get(json.get(document, "location"), "directory") end if
  directory = textOrNull(directory, 4096)
  if typeof(project) != "string" or typeof(directory) != "string" then return false end if
  parent = json.get(document, "parentID")
  if not policy.identifier(parent) then parent = void end if
  item = Metadata(id, project, directory, displayName(json.get(document, "title")), parent, clock.ticks())
  i = 0
  while i < state.metadata.len()
    if state.metadata.get(i).id == id then
      state.metadata.set(i, item)
      if state.version == 1 then addDirectory(state, directory, project) end if
      return true
    end if
    i = i + 1
  end while
  if state.metadata.len() >= MAX_METADATA then state.metadata.removeAt(0) end if
  state.metadata.add(item)
  if state.version == 1 then addDirectory(state, directory, project) end if
  return true
end function

function cached(state, id)
  for each item in state.metadata.toArray()
    if item.id == id and clock.ticks() - item.refreshed <= METADATA_TTL then return item end if
  end for
  return
end function

function listData(document)
  if typeof(document) == "array" then return document end if
  data = json.get(document, "data")
  if typeof(data) == "array" then return data end if
  return
end function

function projects(state, document)
  items = listData(document)
  if typeof(items) != "array" then return false end if
  for each project in items
    id = json.get(project, "id")
    addDirectory(state, json.get(project, "worktree"), id)
    sandboxes = json.get(project, "sandboxes")
    if typeof(sandboxes) == "array" then
      for each directory in sandboxes
        addDirectory(state, directory, id)
      end for
    end if
  end for
  state.projectsRead = clock.ticks()
  return true
end function

function modernInfo(document)
  if not (document is json.Object) then return false end if
  // Retain the earlier connector's id-based recognition. OpenCode 2's current
  // ServerInfo contract instead identifies the process with version/pid and
  // includes urls and paths.tmp; it does not require an id field.
  if typeof(json.get(document, "id")) == "string" then return true end if
  if typeof(json.get(document, "version")) != "string" then return false end if
  pid = json.get(document, "pid")
  if typeof(pid) != "int" or pid < 0 then return false end if
  urls = json.get(document, "urls")
  if typeof(urls) != "array" then return false end if
  for each url in urls
    if typeof(url) != "string" then return false end if
  end for
  return typeof(json.get(json.get(document, "paths"), "tmp")) == "string"
end function

// Ordinary successful metadata reads warm the bounded cache. History/message,
// model and arbitrary response bodies are never parsed by this observer.
function observe(state, method, target, response)
  if typeof(state) == "void" or method != "GET" or response.status != 200 then return end if
  path = strings.split(target, "?")[0]
  parts = strings.split(path, "/")
  info = path == "/api/info" or path == "/global/health"
  project = path == "/project"
  sessions = path == "/session" or path == "/api/session"
  detail = (len(parts) == 3 and parts[1] == "session" and policy.identifier(parts[2])) or (len(parts) == 4 and parts[1] == "api" and parts[2] == "session" and policy.identifier(parts[3]))
  if not info and not project and not sessions and not detail then return end if
  document = try(json.parse(response.body, 4096, true))
  if typeof(document) == "error" then return end if
  if path == "/api/info" and modernInfo(document) then state.version = 2; return end if
  if path == "/global/health" and json.get(document, "healthy") == true then state.version = 1; return end if
  if project then projects(state, document); return end if
  if sessions then
    items = listData(document)
    if typeof(items) == "array" then
      count = 0
      for each item in items
        if count >= MAX_METADATA then break end if
        remember(state, item); count = count + 1
      end for
    end if
    return
  end if
  if detail then
    data = json.get(document, "data")
    if data is json.Object then document = data end if
    remember(state, document, parts[len(parts) - 1])
  end if
end function

function request(cycle, endpoint, auth, path)
  if cycle.requests >= MAX_REQUESTS or clock.ticks() >= cycle.deadline then return error(718, "monitor_budget") end if
  remaining = cycle.deadline - clock.ticks()
  if remaining > 750 then remaining = 750 end if
  if remaining <= 0 then return error(718, "monitor_budget") end if
  cycle.requests = cycle.requests + 1
  return http.request(endpoint, "GET", path, "", auth, void, remaining)
end function

function document(response)
  if typeof(response) == "error" or response.status != 200 then return end if
  result = try(json.parse(response.body, 4096, true))
  if typeof(result) == "error" then return end if
  return result
end function

function version(state, cycle, endpoint, auth)
  if state.version > 0 then return state.version end if
  response = try(request(cycle, endpoint, auth, "/api/info"))
  if typeof(response) == "error" then issue(cycle, "opencode_unavailable"); return 0 end if
  if response.status == 200 then
    data = document(response)
    if modernInfo(data) then state.version = 2; return 2 end if
  else if response.status != 404 then
    issue(cycle, "opencode_unavailable"); return 0
  end if
  // V1 may serve its HTML app with HTTP 200 for an unknown /api/info path.
  // A missing route or unrecognized successful body still needs a positive
  // legacy health response. Auth, transport and server failures never select
  // another adapter, and both probes share the existing request/time budget.
  response = try(request(cycle, endpoint, auth, "/global/health"))
  if typeof(response) == "error" then issue(cycle, "opencode_unavailable"); return 0 end if
  if response.status != 200 and response.status != 404 then issue(cycle, "opencode_unavailable"); return 0 end if
  data = document(response)
  if json.get(data, "healthy") == true then state.version = 1; return 1 end if
  issue(cycle, "opencode_unsupported"); return 0
end function

function addActive(inventory, id, status, directory, project)
  for each previous in inventory.rows.toArray()
    if previous.id == id then return end if
  end for
  if inventory.rows.len() < MAX_AGENTS then inventory.rows.add(Active(id, status, directory, project)) end if
end function

function readActive(inventory, cycle, data, modern, directory = void, project = void)
  if modern then
    if not (data is json.Object) or len(data.keys) != 1 or data.keys[0] != "data" then issue(cycle, "agents_invalid"); return false end if
    data = json.get(data, "data")
  end if
  if not (data is json.Object) then issue(cycle, "agents_invalid"); return false end if
  valid = true; count = 0; i = 0
  while i < len(data.keys)
    id = data.keys[i]; item = data.values[i]; status = json.get(item, "type"); i = i + 1
    accepted = status == "running"
    if not modern then accepted = status == "busy" or status == "retry" end if
    if not policy.identifier(id) or (modern and not strings.startsWith(id, "ses")) then valid = false
    else if modern and (not (item is json.Object) or len(item.keys) != 1 or item.keys[0] != "type") then valid = false
    else if accepted then
      count = count + 1; addActive(inventory, id, status, directory, project)
    else if modern or status != "idle" then valid = false end if
  end while
  if not valid then issue(cycle, "agents_invalid") end if
  if modern and valid then inventory.total = count end if
  if count > MAX_AGENTS then issue(cycle, "agents_limit"); inventory.complete = false end if
  inventory.available = true
  if not valid then inventory.complete = false end if
  return true
end function

function active(state, cycle, endpoint, auth)
  result = Inventory(lists.List.new(), void, false, false)
  if version(state, cycle, endpoint, auth) == 0 then return result end if
  if state.version == 2 then
    response = try(request(cycle, endpoint, auth, "/api/session/active"))
    if typeof(response) == "error" or response.status != 200 then
      if typeof(response) != "error" and response.status == 404 then state.version = 0 end if
      issue(cycle, "opencode_unavailable"); return result
    end if
    result.complete = true
    if not readActive(result, cycle, document(response), true) then result.complete = false end if
    return result
  end if
  // V1 stores statuses per Instance.directory, and exposes no complete global
  // snapshot. Known project roots, sandboxes and observed session directories
  // are sampled fairly; their union must never be called a complete host total.
  issue(cycle, "v1_scope_incomplete")
  if clock.ticks() - state.projectsRead >= METADATA_TTL then
    response = try(request(cycle, endpoint, auth, "/project"))
    if not projects(state, document(response)) then issue(cycle, "agents_partial") end if
  end if
  count = state.directories.len(); checked = 0
  if count == 0 then issue(cycle, "agents_partial"); return result end if
  if state.directoryCursor >= count then state.directoryCursor = 0 end if
  while checked < count and cycle.requests < 4 and clock.ticks() < cycle.deadline
    item = state.directories.get((state.directoryCursor + checked) % count)
    response = try(request(cycle, endpoint, auth, "/session/status?directory=" + encoded(item.path)))
    if typeof(response) != "error" and response.status == 200 then
      readActive(result, cycle, document(response), false, item.path, item.project)
    else
      issue(cycle, "agents_partial")
    end if
    checked = checked + 1
  end while
  state.directoryCursor = (state.directoryCursor + checked) % count
  if checked < count or state.directoryLimit then issue(cycle, "agents_partial") end if
  if not result.available then issue(cycle, "opencode_unavailable") end if
  return result
end function

function enrich(state, cycle, endpoint, auth, inventory)
  rows = inventory.rows.toArray(); count = len(rows)
  if count == 0 then return end if
  if state.metadataCursor >= count then state.metadataCursor = 0 end if
  missing = 0; first = void
  for each row in rows
    if typeof(cached(state, row.id)) == "void" then
      missing = missing + 1
      if typeof(first) == "void" then first = row end if
    end if
  end for
  // A metadata-only list warms many active records in one request. The V2
  // project filter is optional upstream; V1 is explicitly directory scoped.
  // Inactive records in this list are discarded, never sent or cached here.
  if missing >= 3 and cycle.requests < MAX_REQUESTS then
    path = "/api/session?limit=256"
    if state.version == 1 then path = "/session?limit=256&directory=" + encoded(first.directory) end if
    response = try(request(cycle, endpoint, auth, path))
    items = listData(document(response))
    if typeof(items) == "array" then
      for each item in items
        for each row in rows
          if json.get(item, "id") == row.id then remember(state, item, row.id); break end if
        end for
      end for
    end if
  end if
  checked = 0
  while checked < count and cycle.requests < MAX_REQUESTS and clock.ticks() < cycle.deadline
    row = rows[(state.metadataCursor + checked) % count]
    if typeof(cached(state, row.id)) == "void" then
      path = "/api/session/" + row.id
      if state.version == 1 then path = "/session/" + row.id + "?directory=" + encoded(row.directory) end if
      response = try(request(cycle, endpoint, auth, path))
      item = document(response)
      if state.version == 2 then item = json.get(item, "data") end if
      if not remember(state, item, row.id) then issue(cycle, "metadata_unavailable") end if
    end if
    checked = checked + 1
  end while
  state.metadataCursor = (state.metadataCursor + checked) % count
end function

function nullable(value)
  if typeof(value) == "void" then return "null" end if
  if typeof(value) == "string" then return json.quote(value) end if
  return str(value)
end function

function boolean(value)
  if value then return "true" end if
  return "false"
end function

function serialize(state, cycle, host, inventory)
  agents = lists.List.new(); activeDirectories = lists.List.new(); size = 512
  for each row in inventory.rows.toArray()
    project = row.project; directory = row.directory; name = void; parent = void
    metadata = cached(state, row.id)
    if typeof(metadata) != "void" then
      project = metadata.project; directory = metadata.directory; name = metadata.name; parent = metadata.parent
    else
      inventory.complete = false; issue(cycle, "metadata_unavailable")
    end if
    if typeof(project) != "string" or typeof(directory) != "string" then inventory.complete = false end if
    record = "{\"id\":" + json.quote(row.id) + ",\"project_id\":" + nullable(project) + ",\"directory\":" + nullable(directory) + ",\"name\":" + nullable(name) + ",\"state\":" + json.quote(row.state) + ",\"parent_id\":" + nullable(parent) + "}"
    // Reserve space for independent host metrics, bounded volume records and
    // the correlated envelope. Never send a partial JSON document.
    if size + len(record) > 60000 then inventory.complete = false; issue(cycle, "agents_limit"); break end if
    agents.add(record); size = size + len(record) + 1
    if typeof(directory) == "string" then
      found = false
      for each prior in activeDirectories.toArray()
        if prior == directory then found = true; break end if
      end for
      if not found then activeDirectories.add(directory) end if
    end if
  end for
  volumes = lists.List.new(); seen = lists.List.new()
  if activeDirectories.len() > 0 then
    mounts = try(metrics.mountTable())
    if typeof(mounts) != "string" then issue(cycle, "volumes_unavailable")
    else
      checked = 0
      for each directory in activeDirectories.toArray()
        if checked >= 32 then issue(cycle, "volumes_limit"); break end if
        checked = checked + 1
        volume = try(metrics.readVolume(directory, mounts))
        if typeof(volume) == "error" then
          code = "volumes_unavailable"
          if volume.message == "volume_scope_unsupported" then code = volume.message end if
          issue(cycle, code)
        else
          duplicate = false
          for each id in seen.toArray()
            if id == volume.id then duplicate = true; break end if
          end for
          if not duplicate then
            record = "{\"id\":" + json.quote(volume.id) + ",\"path\":" + json.quote(volume.path) + ",\"total_bytes\":" + volume.total + ",\"available_bytes\":" + volume.available + "}"
            if volumes.len() >= 8 or size + len(record) > MAX_SAMPLE - 2048 then issue(cycle, "volumes_limit"); break end if
            volumes.add(record); seen.add(volume.id); size = size + len(record) + 1
          end if
        end if
      end for
    end if
  end if
  errors = lists.List.new()
  for each code in cycle.errors.toArray()
    errors.add(json.quote(code))
  end for
  return "{\"cpu_percent\":" + nullable(host.cpu) + ",\"memory_total_bytes\":" + nullable(host.total) + ",\"memory_available_bytes\":" + nullable(host.available) + ",\"agents_available\":" + boolean(inventory.available) + ",\"agents_complete\":" + boolean(inventory.complete) + ",\"agents\":[" + strings.join(agents.toArray(), ",") + "],\"agent_total\":" + nullable(inventory.total) + ",\"volumes\":[" + strings.join(volumes.toArray(), ",") + "],\"errors\":[" + strings.join(errors.toArray(), ",") + "]}"
end function

function sample(state, endpoint, auth)
  host = metrics.host(state.cpu)
  cycle = Cycle(clock.ticks() + HTTP_BUDGET, 0, lists.List.fromArray(host.errors))
  inventory = Inventory(lists.List.new(), void, false, false)
  if clock.ticks() - state.lastSample < 1000 then issue(cycle, "monitor_rate_limited")
  else if typeof(auth) != "string" then issue(cycle, "opencode_unavailable")
  else
    state.lastSample = clock.ticks()
    inventory = active(state, cycle, endpoint, auth)
    if inventory.available then enrich(state, cycle, endpoint, auth, inventory) end if
  end if
  return serialize(state, cycle, host, inventory)
end function
