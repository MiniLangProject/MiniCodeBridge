// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Remove embedded base64 data-URI payloads from relayed OpenCode bodies.
//
// OpenCode stores a read image as a JSON string such as
// "uri":"data:image/png;base64,<millions of characters>". The portal only
// shows the attachment's name and MIME type and never fetches its bytes, but a
// single 50-message page can exceed the relay's response and message limits
// and then drops the whole device connection. Keep the field structure and the
// identifier, drop only the payload. Non-string bodies and bodies without a
// long data URI pass through unchanged.
package bridge.media
import std.bytes as buffers
import std.ds.list as lists

const ANCHOR = "\"data:"
const PARAMETER = ";base64,"
const MIN_PAYLOAD = 1024
const QUOTE = 34

function base64Byte(value)
  // RFC 4648 alphabet only. A quote, escape or control byte ends the payload.
  if value >= 65 and value <= 90 then return true end if
  if value >= 97 and value <= 122 then return true end if
  if value >= 48 and value <= 57 then return true end if
  return value == 43 or value == 47 or value == 61
end function

function sameBytes(source, at, needle, limit)
  // Compare needle at source[at] without allocating a slice per position.
  if at + len(needle) > limit then return false end if
  index = 0
  while index < len(needle)
    if source[at + index] != needle[index] then return false end if
    index = index + 1
  end while
  return true
end function

function parameterAt(source, start, ending, parameter)
  // The data-URI parameters are short in practice. Only this string is
  // searched, so ordinary long text cannot turn the scan quadratic.
  at = start
  while at + len(parameter) <= ending
    if sameBytes(source, at, parameter, ending) then return at end if
    at = at + 1
  end while
  return -1
end function

function copyInto(output, at, source, start, length)
  index = 0
  while index < length
    output[at + index] = source[start + index]
    index = index + 1
  end while
  return at + length
end function

function stripDataUris(text)
  if typeof(text) != "string" or len(text) == 0 then return text end if
  source = bytes(text)
  anchor = bytes(ANCHOR)
  parameter = bytes(PARAMETER)
  quote = bytes("\"")
  starts = lists.List.new()
  ends = lists.List.new()
  position = 0
  while position < len(source)
    found = buffers.indexOf(source, anchor, position)
    if typeof(found) != "int" or found < 0 then break end if
    content = found + len(anchor)
    stringEnd = buffers.indexOf(source, quote, content)
    if typeof(stringEnd) != "int" or stringEnd < 0 then break end if
    marker = parameterAt(source, content, stringEnd, parameter)
    if marker >= 0 then
      payload = marker + len(parameter)
      ending = payload
      while ending < stringEnd and base64Byte(source[ending])
        ending = ending + 1
      end while
      // Require the whole remainder of the JSON string and a meaningful size;
      // short data URIs in ordinary prose remain untouched.
      if ending == stringEnd and ending - payload >= MIN_PAYLOAD then
        starts.add(payload)
        ends.add(ending)
      end if
    end if
    position = stringEnd + 1
  end while
  removed = starts.toArray()
  if len(removed) == 0 then return text end if
  removedEnds = ends.toArray()
  output = bytes(len(source), 0)
  kept = 0
  copied = 0
  index = 0
  while index < len(removed)
    kept = copyInto(output, kept, source, copied, removed[index] - copied)
    copied = removedEnds[index]
    index = index + 1
  end while
  kept = copyInto(output, kept, source, copied, len(source) - copied)
  return decode(slice(output, 0, kept))
end function
