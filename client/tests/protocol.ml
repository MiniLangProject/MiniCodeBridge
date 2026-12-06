// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.json as json
import bridge.policy as policy
import bridge.transport as http
import bridge.websocket as ws
import std.test as test

function main(args)
  value = json.parse("{\"text\":\"Gr\\u00fc\\u00dfe \\ud83c\\udf0d\",\"n\":1}")
  test.assertEqual(json.get(value, "text"), "Grüße 🌍", "Unicode escape pairs")
  test.assertEqual(json.parse(json.quote("quoted \" \\ \n Grüße 🌍")), "quoted \" \\ \n Grüße 🌍", "JSON byte-safe roundtrip")
  test.assertEqual(typeof(try(json.parse("{\"x\":1,\"x\":2}"))), "error", "duplicate keys rejected")
  test.assertEqual(typeof(try(json.parse("\"\\ud800\""))), "error", "unpaired surrogate rejected")
  test.assertEqual(typeof(try(json.parse("[1,]"))), "error", "trailing comma rejected")
  test.assertEqual(typeof(try(json.parse("{} trailing"))), "error", "trailing content rejected")
  test.assertEqual(json.validUtf8(bytes([0xC0, 0x80])), false, "overlong UTF-8 rejected")
  test.assertEqual(json.validUtf8(bytes([0xED, 0xA0, 0x80])), false, "UTF-8 surrogate rejected")

  permitted = ["/api/info", "/global/health", "/api/project", "/project", "/session", "/api/session?project=p_1&limit=50", "/session/s_1/message", "/api/session/s_1/message", "/session?directory=C%3A%5CUsers%5CName", "/api/session?location%5Bdirectory%5D=%2Fhome%2Fnils"]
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
  test.assertEqual(policy.allowed("DELETE", "/api/session/s_1"), false, "unsupported method denied")

  endpoint = http.parseUrl("https://bridge.example:8443/")
  test.assertEqual(endpoint.host, "bridge.example", "URL host")
  test.assertEqual(endpoint.port, 8443, "URL port")
  test.assertEqual(typeof(try(http.parseUrl("https://user:secret@example.com"))), "error", "URL credentials rejected")
  test.assertEqual(typeof(try(http.parseUrl("https://example.com/path"))), "error", "base paths rejected")
  stream = http.Stream(-1, void, bytes("123456\r\n"), 0)
  test.assertEqual(typeof(try(http.line(stream, 5))), "error", "buffered HTTP line limit")
  test.assertEqual(ws.expectedAccept("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455 handshake example")
  print "MiniCodeBridge protocol checks passed."
  return 0
end function
