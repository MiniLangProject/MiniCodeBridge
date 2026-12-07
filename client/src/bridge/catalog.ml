// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Project local model catalogs before they leave the computer. Upstream model
// records can contain API headers, custom request bodies and provider options.
package bridge.catalog
import bridge.json as json
import bridge.policy as policy
import std.ds.list as lists
import std.string as strings

function modelRecord(value, providerID, fallbackID, modern)
  if not (value is json.Object) then return end if
  id = json.get(value, "id")
  if not policy.boundedText(id, 1024) then id = fallbackID end if
  if modern then providerID = json.get(value, "providerID") end if
  if not policy.boundedText(id, 1024) or not policy.boundedText(providerID, 1024) then return end if
  kind = json.get(value, "type")
  if typeof(kind) == "string" and kind != "chat" then return end if
  enabled = json.get(value, "enabled")
  if typeof(enabled) == "bool" and not enabled then return end if
  name = json.get(value, "name")
  if not policy.boundedText(name, 4096) then name = id end if
  variants = lists.List.new()
  source = json.get(value, "variants")
  if typeof(source) == "array" then
    for each item in source
      variant = json.get(item, "id")
      if typeof(item) == "string" then variant = item end if
      if policy.boundedText(variant, 1024) then variants.add(json.quote(variant)) end if
    end for
  else if source is json.Object then
    for each variant in source.keys
      if policy.boundedText(variant, 1024) then variants.add(json.quote(variant)) end if
    end for
  end if
  return "{\"id\":" + json.quote(id) + ",\"providerID\":" + json.quote(providerID) + ",\"name\":" + json.quote(name) + ",\"enabled\":true,\"variants\":[" + strings.join(variants.toArray(), ",") + "]}"
end function

function project(version, text)
  // Local catalog snapshots can be larger than protocol envelopes. HTTP still
  // bounds their input to 4 MiB; depth, UTF-8 and duplicate-key checks remain.
  document = json.parse(text, 16384, true)
  if not (document is json.Object) then return error(717, "unsupported model catalog") end if
  models = lists.List.new()
  if version == 2 then
    data = json.get(document, "data")
    if typeof(data) != "array" then return error(717, "unsupported model catalog") end if
    for each value in data
      record = modelRecord(value, void, void, true)
      if typeof(record) == "string" then models.add(record) end if
    end for
  else if version == 1 then
    providers = json.get(document, "all")
    connected = json.get(document, "connected")
    if typeof(providers) != "array" or typeof(connected) != "array" then return error(717, "unsupported provider catalog") end if
    for each provider in providers
      providerID = json.get(provider, "id")
      active = false
      for each id in connected
        if typeof(id) == "string" and id == providerID then active = true end if
      end for
      entries = json.get(provider, "models")
      if active and (entries is json.Object) then
        i = 0
        while i < len(entries.keys)
          record = modelRecord(entries.values[i], providerID, entries.keys[i], false)
          if typeof(record) == "string" then models.add(record) end if
          i = i + 1
        end while
      end if
    end for
  else
    return error(717, "unsupported catalog version")
  end if
  return "{\"data\":[" + strings.join(models.toArray(), ",") + "]}"
end function
