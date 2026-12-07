// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.json as json
import bridge.policy as policy
import bridge.catalog as catalog
import bridge.transport as http
import bridge.websocket as ws
import std.test as test
import std.string as strings
import std.ds.list as lists

function main(args)
  value = json.parse("{\"text\":\"Gr\\u00fc\\u00dfe \\ud83c\\udf0d\",\"n\":1}")
  test.assertEqual(json.get(value, "text"), "Grüße 🌍", "Unicode escape pairs")
  test.assertEqual(json.parse(json.quote("quoted \" \\ \n Grüße 🌍")), "quoted \" \\ \n Grüße 🌍", "JSON byte-safe roundtrip")
  test.assertEqual(typeof(try(json.parse("{\"x\":1,\"x\":2}"))), "error", "duplicate keys rejected")
  test.assertEqual(typeof(try(json.parse("{\"z\":0,\"x\":1,\"a\":2,\"\\u0078\":3}"))), "error", "nonadjacent decoded duplicate keys rejected")
  ordered = json.parse("{\"z\":0,\"a\":1,\"m\":2}")
  test.assertEqual(ordered.keys, ["z", "a", "m"], "duplicate-key validation preserves source order")
  test.assertEqual(ordered.values, [0, 1, 2], "duplicate-key validation preserves key/value association")
  test.assertEqual(typeof(try(json.parse("\"\\ud800\""))), "error", "unpaired surrogate rejected")
  test.assertEqual(typeof(try(json.parse("[1,]"))), "error", "trailing comma rejected")
  test.assertEqual(typeof(try(json.parse("{} trailing"))), "error", "trailing content rejected")
  test.assertEqual(json.validUtf8(bytes([0xC0, 0x80])), false, "overlong UTF-8 rejected")
  test.assertEqual(json.validUtf8(bytes([0xED, 0xA0, 0x80])), false, "UTF-8 surrogate rejected")
  decimal = json.parse("1.25", 256, true)
  test.assertEqual(decimal.text, "1.25", "catalog decimal spelling retained")
  exponent = json.parse("1e-3", 256, true)
  test.assertEqual(exponent.text, "1e-3", "catalog exponent spelling retained")
  test.assertEqual(typeof(try(json.parse("1e+", 256, true))), "error", "incomplete exponent rejected")
  test.assertEqual(typeof(try(json.parse("1.", 256, true))), "error", "incomplete fraction rejected")
  test.assertEqual(typeof(try(json.parse("Infinity", 256, true))), "error", "non-JSON number rejected")
  test.assertEqual(typeof(try(json.parse("1.0"))), "error", "wire envelopes still require integer numbers")

  permitted = ["/api/info", "/global/health", "/api/project", "/project", "/session", "/api/session?project=p_1&limit=50", "/session/s_1/message", "/api/session/s_1/message", "/session?directory=C%3A%5CUsers%5CName", "/api/session?location%5Bdirectory%5D=%2Fhome%2Fnils", "/api/model?location%5Bdirectory%5D=C%3A%5CProjects", "/provider?directory=%2Fwork"]
  for each path in permitted
    test.assertEqual(policy.allowed("GET", path), true, "allow " + path)
  end for
  denied = ["https://evil.example/api/info", "//evil/api/info", "/api/config", "/api/credential", "/api/session/%2e%2e/message", "/api/session/../message", "/api//project", "/api/project#x", "/api/project\r\nX-Test:x", "/api/session?host=evil", "/api/session?limit=501", "/api/session?limit=0", "/api/session?limit=2&limit=3", "/api/session?search=%0d%0aevil", "/api/session?search=%zz", "/api/session?archived=maybe", "/api/session?order=reverse"]
  for each path in denied
    test.assertEqual(policy.allowed("GET", path), false, "deny " + path)
  end for
  test.assertEqual(policy.allowed("POST", "/api/session/s_1/prompt"), true, "v2 prompt")
  test.assertEqual(policy.allowed("POST", "/session/s_1/prompt_async"), true, "v1 asynchronous prompt")
  test.assertEqual(policy.allowed("POST", "/api/session/s_1/prompt_async"), false, "wrong API version denied")
  test.assertEqual(policy.allowed("POST", "/api/session/s_1/model"), true, "v2 session model")
  test.assertEqual(policy.allowed("POST", "/session/s_1/model"), false, "no v1 model mutation")
  test.assertEqual(policy.allowed("PATCH", "/api/session/s_1"), true, "v2 session rename")
  test.assertEqual(policy.allowed("PATCH", "/session/s_1?directory=%2Fwork"), true, "v1 scoped session rename")
  test.assertEqual(policy.allowed("DELETE", "/api/session/s_1"), true, "v2 session delete")
  test.assertEqual(policy.allowed("DELETE", "/session/s_1?directory=%2Fwork"), true, "v1 scoped session delete")
  test.assertEqual(policy.allowed("PATCH", "/api/config"), false, "config cannot be changed")
  test.assertEqual(policy.allowed("DELETE", "/api/project"), false, "project cannot be deleted")
  test.assertEqual(policy.allowed("GET", "/api/provider"), false, "full v2 provider records are not exposed")
  test.assertEqual(policy.allowed("GET", "/provider/auth"), false, "provider credentials are not exposed")
  test.assertEqual(policy.allowed("GET", "/api/model?types=image"), false, "catalog limited to chat models")
  test.assertEqual(policy.allowed("GET", "/api/model?directory=%2Fwrong"), false, "v2 catalog scope must be explicit")
  test.assertEqual(policy.allowed("DELETE", "/api/session/s_1?archived=true"), false, "deletion cannot change query semantics")
  test.assertEqual(policy.allowedBody("PATCH", "/api/session/s_1", "{\"title\":\"A better title 🌍\"}"), true, "rename body")
  test.assertEqual(policy.allowedBody("PATCH", "/session/s_1?directory=%2Fwork", "{\"title\":\"Local title\"}"), true, "v1 rename body")
  test.assertEqual(policy.allowedBody("PATCH", "/api/session/s_1", "{\"title\":\"Title\",\"permissions\":[]}"), false, "rename cannot change permissions")
  test.assertEqual(policy.allowedBody("PATCH", "/api/session/s_1", "{\"title\":\"\"}"), false, "empty title rejected")
  test.assertEqual(policy.allowedBody("PATCH", "/api/session/s_1", "{\"title\":\"Title\\n\"}"), false, "title control characters rejected")
  test.assertEqual(policy.allowedBody("PATCH", "/api/session/s_1", "{\"title\":\"A\",\"title\":\"B\"}"), false, "duplicate rename field rejected")
  test.assertEqual(policy.allowedBody("DELETE", "/api/session/s_1", void), true, "delete has no body")
  test.assertEqual(policy.allowedBody("DELETE", "/api/session/s_1", "{}"), false, "delete body rejected")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/model", "{\"model\":{\"providerID\":\"openrouter\",\"id\":\"vendor/model-alias\",\"variant\":\"high\"}}"), true, "catalog alias and variant preserved")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/model", "{\"model\":{\"providerID\":\"test\",\"modelID\":\"wrong\"}}"), false, "v2 model ref requires id")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/model", "{\"model\":{\"providerID\":\"test\",\"id\":\"x\",\"headers\":{}}}"), false, "model cannot inject runtime options")
  test.assertEqual(policy.allowedBody("POST", "/api/session", "{\"title\":\"New chat\",\"location\":{\"directory\":\"C:\\\\Work\"}}"), true, "v2 creation preserves explicit local directory")
  test.assertEqual(policy.allowedBody("POST", "/session?directory=%2Fwork", "{}"), true, "v1 empty create object")
  test.assertEqual(policy.allowedBody("POST", "/api/session", void), false, "create requires an object")
  test.assertEqual(policy.allowedBody("POST", "/api/session", "{\"permissions\":[{\"permission\":\"*\",\"action\":\"allow\"}]}"), false, "create cannot override local permissions")
  test.assertEqual(policy.allowedBody("POST", "/api/session", "{\"location\":{\"directory\":\"/work\",\"type\":\"remote\"}}"), false, "create location cannot inject runtime fields")
  test.assertEqual(policy.allowedBody("POST", "/api/session", "{\"agent\":\"privileged\"}"), false, "create cannot choose an unexposed agent")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/prompt", "{\"text\":\"First line\\nGrüße 🌍\",\"id\":\"msg_original\"}"), true, "v2 multiline prompt and original message identity")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/prompt", "{\"text\":\"Hello\",\"system\":\"override\"}"), false, "prompt cannot supply system overrides")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/prompt", "{\"text\":\"Hello\",\"id\":\"session_id\"}"), false, "prompt ID must be a message ID")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/prompt", "{\"text\":\"Hello\",\"id\":null}"), false, "explicit null ID is not an omitted ID")
  test.assertEqual(policy.allowedBody("POST", "/session/s_1/prompt_async?directory=%2Fwork", "{\"parts\":[{\"type\":\"text\",\"text\":\"Hello\"}],\"model\":{\"providerID\":\"test\",\"modelID\":\"alias\"},\"variant\":\"fast\",\"messageID\":\"msg_original\"}"), true, "v1 prompt, model and message identity")
  test.assertEqual(policy.allowedBody("POST", "/session/s_1/prompt_async", "{\"parts\":[{\"type\":\"file\",\"url\":\"file:///secret\"}]}"), false, "prompt cannot attach a local file")
  test.assertEqual(policy.allowedBody("POST", "/session/s_1/prompt_async", "{\"parts\":[{\"type\":\"text\",\"text\":\"Hello\",\"synthetic\":true}]}"), false, "prompt cannot forge native part metadata")
  test.assertEqual(policy.allowedBody("POST", "/session/s_1/prompt_async", "{\"parts\":[]}"), false, "prompt requires text parts")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/interrupt?resume=false", void), true, "interrupt accepts null")
  test.assertEqual(policy.allowedBody("POST", "/api/session/s_1/interrupt?resume=false", "{}"), true, "interrupt accepts empty object")
  test.assertEqual(policy.allowedBody("POST", "/session/s_1/abort", "{\"resume\":true}"), false, "stop cannot carry unexposed controls")
  test.assertEqual(policy.allowed("POST", "/api/session/s_1/interrupt?resume=true"), false, "stop cannot resume execution")
  test.assertEqual(policy.allowed("POST", "/api/session/s_1/prompt?resume=false"), false, "prompt query is operation-specific")
  test.assertEqual(policy.allowed("POST", "/session?project=other"), false, "v1 creation query only selects directory")

  automation = "/api/experimental/automation"
  test.assertEqual(policy.allowed("GET", automation), true, "v2 automation list")
  test.assertEqual(policy.allowed("GET", automation + "?directory=C%3A%5CWork%20Files&sessionID=ses_original"), true, "automation filters retain original directory and session")
  test.assertEqual(policy.allowed("GET", automation + "/aut_original"), true, "automation detail by original identity")
  test.assertEqual(policy.allowed("GET", automation + "/aut_" + decode(bytes(124, 97))), true, "automation identifier upper bound")
  for each suffix in ["?project=p", "?cursor=next", "?limit=50", "?sessionID=aut_other", "?directory=", "?directory=%20", "?directory=%FF", "?sessionID=ses_one&%73essionID=ses_two", "/aut_", "/ses_other", "/aut_%61", "/aut_original?directory=%2Fwork", "/aut_original/pause"]
    test.assertEqual(policy.allowed("GET", automation + suffix), false, "deny automation read " + suffix)
  end for
  test.assertEqual(policy.allowed("GET", automation + "/aut_" + decode(bytes(125, 97))), false, "oversized automation identifier rejected")
  test.assertEqual(policy.allowed("GET", automation + "?directory=" + decode(bytes(4097, 97))), false, "bounded automation directory")
  test.assertEqual(policy.allowed("GET", "/api/session?sessionID=ses_original"), false, "automation filter cannot expand session query")
  test.assertEqual(policy.allowed("GET", "/api/automation"), false, "no invented stable automation route")
  test.assertEqual(policy.allowed("GET", "/experimental/automation"), false, "no legacy automation route")
  test.assertEqual(policy.allowed("POST", automation), false, "automation creation is not exposed")
  test.assertEqual(policy.allowed("POST", automation + "/aut_original/run"), false, "automation manual execution is not exposed")
  test.assertEqual(policy.allowed("PATCH", automation + "/aut_original"), false, "automation editing is not exposed")
  test.assertEqual(policy.allowed("DELETE", automation + "/aut_original"), false, "automation deletion is not exposed")
  for each action in ["pause", "resume"]
    path = automation + "/aut_original/" + action
    test.assertEqual(policy.allowedBody("POST", path, void), true, "automation control without body " + action)
    test.assertEqual(policy.allowedBody("POST", path, "{}"), true, "automation control empty object " + action)
    test.assertEqual(policy.allowedBody("POST", path, "{\"prompt\":\"replace\"}"), false, "automation control cannot edit definition " + action)
    test.assertEqual(policy.allowedBody("POST", path, "{\"x\":0,\"\\u0078\":1}"), false, "automation duplicate keys rejected " + action)
    test.assertEqual(policy.allowedBody("POST", path, "null"), false, "serialized null is not no body " + action)
    test.assertEqual(policy.allowed("POST", path + "?resume=true"), false, "automation control has no query " + action)
  end for

  projected = catalog.project(2, "{\"location\":{\"directory\":\"/work\"},\"data\":[{\"id\":\"alias\",\"modelID\":\"upstream\",\"providerID\":\"local\",\"name\":\"Local model\",\"enabled\":true,\"cost\":[0.001,1e-3],\"headers\":{\"Authorization\":\"SECRET\"},\"settings\":{\"apiKey\":\"SECRET\"},\"body\":{\"secret\":\"SECRET\"},\"variants\":[{\"id\":\"high\",\"headers\":{\"key\":\"SECRET\"}}]}]}")
  test.assertEqual(strings.contains(projected, "SECRET"), false, "model credentials stay on the computer")
  clean = json.get(json.parse(projected), "data")[0]
  test.assertEqual(json.get(clean, "id"), "alias", "use v2 catalog ID not upstream model ID")
  test.assertEqual(json.get(clean, "variants")[0], "high", "variant IDs retained without settings")
  legacy = catalog.project(1, "{\"all\":[{\"id\":\"local\",\"key\":\"SECRET\",\"options\":{\"apiKey\":\"SECRET\"},\"models\":{\"my-model\":{\"name\":\"Model\",\"variants\":{\"fast\":{\"apiKey\":\"SECRET\"}}}}},{\"id\":\"offline\",\"models\":{\"unavailable\":{}}}],\"connected\":[\"local\"],\"default\":{\"local\":\"my-model\"}}")
  test.assertEqual(strings.contains(legacy, "SECRET"), false, "v1 provider options removed before relay")
  test.assertEqual(strings.contains(legacy, "unavailable"), false, "unconnected provider models are omitted")
  test.assertEqual(json.get(json.get(json.parse(legacy), "data")[0], "id"), "my-model", "v1 catalog map key retained")
  many = "["
  index = 0
  while index < 300
    if index > 0 then many = many + "," end if
    many = many + "{\"id\":\"m" + index + "\",\"providerID\":\"test\"}"
    index = index + 1
  end while
  many = many + "]"
  test.assertEqual(typeof(try(json.parse(many))), "error", "wire collection limit remains bounded")
  safeMany = catalog.project(2, "{\"data\":" + many + "}")
  test.assertEqual(len(json.get(json.parse(safeMany, 16384), "data")), 300, "larger local catalog is projected")
  wideParts = lists.List.new(); index = 16383
  while index >= 0
    wideParts.add(json.quote("key-" + index) + ":0")
    index = index - 1
  end while
  wide = "{" + strings.join(wideParts.toArray(), ",") + "}"
  test.assertEqual(len(json.parse(wide, 16384).keys), 16384, "largest allowed object has bounded duplicate-key work")
  repeated = "{" + strings.join(wideParts.toArray(), ",") + ",\"key-16383\":1}"
  test.assertEqual(typeof(try(json.parse(repeated, 16384))), "error", "oversized object remains rejected")
  providers = lists.List.new(); connected = lists.List.new(); index = 16383
  while index >= 0
    providerId = "provider-" + index
    providers.add("{\"id\":" + json.quote(providerId) + ",\"models\":{}}")
    connected.add(json.quote(providerId)); index = index - 1
  end while
  largeLegacy = "{\"all\":[" + strings.join(providers.toArray(), ",") + "],\"connected\":[" + strings.join(connected.toArray(), ",") + "]}"
  test.assertEqual(catalog.project(1, largeLegacy), "{\"data\":[]}", "large legacy provider membership lookup remains bounded")
  entries = lists.List.new(); index = 0
  while index < 4096
    entries.add(json.quote("m" + index) + ":{}")
    index = index + 1
  end while
  longProvider = decode(bytes(1024, 97))
  expanding = "{\"all\":[{\"id\":" + json.quote(longProvider) + ",\"models\":{" + strings.join(entries.toArray(), ",") + "}}],\"connected\":[" + json.quote(longProvider) + "]}"
  test.assertEqual(typeof(try(catalog.project(1, expanding))), "error", "small raw catalog cannot amplify beyond projection limit")
  variantRecords = lists.List.new(); index = 0
  while index < 4096
    variantRecords.add(json.quote(longProvider)); index = index + 1
  end while
  excessiveVariants = "{\"data\":[{\"id\":\"m\",\"providerID\":\"p\",\"variants\":[" + strings.join(variantRecords.toArray(), ",") + "]}]}"
  test.assertEqual(typeof(try(catalog.project(2, excessiveVariants))), "error", "model-level projection failure propagates instead of skipping the model")

  endpoint = http.parseUrl("https://bridge.example:8443/")
  test.assertEqual(endpoint.host, "bridge.example", "URL host")
  test.assertEqual(endpoint.port, 8443, "URL port")
  test.assertEqual(typeof(try(http.parseUrl("https://user:secret@example.com"))), "error", "URL credentials rejected")
  test.assertEqual(typeof(try(http.parseUrl("https://example.com/path"))), "error", "base paths rejected")
  stream = http.Stream(-1, void, bytes("123456\r\n"), 0)
  test.assertEqual(typeof(try(http.line(stream, 5))), "error", "buffered HTTP line limit")
  duplicateHeaders = http.Stream(-1, void, bytes("HTTP/1.1 200 OK\r\nContent-Length: 1\r\nX-Test: value\r\ncOnTeNt-LeNgTh: 2\r\n\r\n"), 0)
  test.assertEqual(typeof(try(http.head(duplicateHeaders))), "error", "HTTP duplicate framing headers rejected across intervening fields")
  test.assertEqual(ws.expectedAccept("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455 handshake example")
  print "MiniCodeBridge protocol checks passed."
  return 0
end function
