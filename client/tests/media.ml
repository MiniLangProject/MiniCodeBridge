// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.media as media
import std.test as test

function bytesOf(count, fill)
  return decode(bytes(count, fill))
end function

function main(args)
  large = bytesOf(2048, 65)
  body = "{\"content\":[{\"type\":\"file\",\"uri\":\"data:image/jpeg;base64," + large + "\",\"mime\":\"image/jpeg\",\"name\":\"map.png\"}]}"
  stripped = media.stripDataUris(body)
  test.assertEqual(stripped, "{\"content\":[{\"type\":\"file\",\"uri\":\"data:image/jpeg;base64,\",\"mime\":\"image/jpeg\",\"name\":\"map.png\"}]}", "embedded payload removed and attachment metadata kept")
  test.assertEqual(len(stripped) < 256, true, "relayed body becomes small")
  test.assertEqual(len(body) > 2000, true, "fixture actually exceeded the relay limit")

  short = "{\"uri\":\"data:image/png;base64," + bytesOf(16, 66) + "\"}"
  test.assertEqual(media.stripDataUris(short), short, "short data URI stays untouched")

  prose = "{\"text\":\"see data:image/png here and no ;base64, payload\"}"
  test.assertEqual(media.stripDataUris(prose), prose, "ordinary prose mentioning data URIs stays untouched")

  unit = "Grüße 🌍"
  mixed = "{\"a\":\"data:image/png;base64," + bytesOf(1025, 67) + "\",\"b\":\"" + unit + "\",\"c\":\"data:application/octet-stream;charset=utf-8;base64," + bytesOf(1500, 68) + "\"}"
  test.assertEqual(media.stripDataUris(mixed), "{\"a\":\"data:image/png;base64,\",\"b\":\"Grüße 🌍\",\"c\":\"data:application/octet-stream;charset=utf-8;base64,\"}", "repeated payloads removed while Unicode and parameters stay")

  alphabet = ""
  index = 0
  while index < 1200
    alphabet = alphabet + decode(bytes(1, [43, 47, 61, 65][index & 3]))
    index = index + 1
  end while
  encoded = "{\"uri\":\"data:image/gif;base64," + alphabet + "\"}"
  test.assertEqual(media.stripDataUris(encoded), "{\"uri\":\"data:image/gif;base64,\"}", "base64 alphabet accepts +, / and =")

  unterminated = "{\"uri\":\"data:image/gif;base64," + bytesOf(2000, 65)
  test.assertEqual(media.stripDataUris(unterminated), unterminated, "unterminated string is not rewritten")

  test.assertEqual(typeof(media.stripDataUris(void)), "void", "non-string bodies pass through")
  test.assertEqual(media.stripDataUris(""), "", "empty body passes through")
end function
