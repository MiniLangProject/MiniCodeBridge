// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Bounded JSON used for the bridge envelope. No evaluation or native deserialization.
package bridge.json
import std.ds.list as lists
import std.sort as sorting

const MAX_JSON = 8388608
struct Object
  keys
  values
end struct
// Decimal-enabled consumers validate or discard numeric tokens themselves.
// Preserve their spelling without platform-specific floating conversion.
struct Decimal
  text
end struct
struct Parser
  data
  pos
  depth
  collectionLimit
  decimalTokens
end struct

function fail(message)
  return error(710, "JSON: " + message)
end function

function keyBytesLess(left, right)
  return bytesCompare(left, right) < 0
end function

function validUtf8(data)
  i = 0
  while i < len(data)
    c = data[i]
    if c < 128 then
      i = i + 1
    else
      count = 0
      if c >= 194 and c <= 223 then count = 1 end if
      if c >= 224 and c <= 239 then count = 2 end if
      if c >= 240 and c <= 244 then count = 3 end if
      if count == 0 or i + count >= len(data) then return false end if
      if c == 224 and data[i + 1] < 160 then return false end if
      if c == 237 and data[i + 1] >= 160 then return false end if
      if c == 240 and data[i + 1] < 144 then return false end if
      if c == 244 and data[i + 1] >= 144 then return false end if
      j = 1
      while j <= count
        if data[i + j] < 128 or data[i + j] > 191 then return false end if
        j = j + 1
      end while
      i = i + count + 1
    end if
  end while
  return true
end function

function quote(value)
  if typeof(value) != "string" then return fail("expected string") end if
  source = bytes(value)
  if not validUtf8(source) then return fail("invalid UTF-8") end if
  output = bytes(len(source) * 6 + 2, 0)
  output[0] = 34
  n = 1
  hex = bytes("0123456789abcdef")
  for each c in source
    if c == 34 or c == 92 then
      output[n] = 92; output[n + 1] = c; n = n + 2
    else if c < 32 then
      output[n] = 92; output[n + 1] = 117; output[n + 2] = 48; output[n + 3] = 48
      output[n + 4] = hex[c >> 4]; output[n + 5] = hex[c & 15]; n = n + 6
    else
      output[n] = c; n = n + 1
    end if
  end for
  output[n] = 34
  return decode(slice(output, 0, n + 1))
end function

function whitespace(p)
  while p.pos < len(p.data)
    c = p.data[p.pos]
    if c != 32 and c != 9 and c != 10 and c != 13 then break end if
    p.pos = p.pos + 1
  end while
end function

function hex4(p)
  if p.pos + 4 > len(p.data) then return fail("short Unicode escape") end if
  n = 0
  i = 0
  while i < 4
    c = p.data[p.pos]; p.pos = p.pos + 1
    if c >= 48 and c <= 57 then c = c - 48
    else if c >= 65 and c <= 70 then c = c - 55
    else if c >= 97 and c <= 102 then c = c - 87
    else return fail("invalid Unicode escape") end if
    n = n * 16 + c; i = i + 1
  end while
  return n
end function

function readString(p)
  if p.pos >= len(p.data) or p.data[p.pos] != 34 then return fail("expected quoted string") end if
  p.pos = p.pos + 1
  // Allocate for this literal, not the entire remaining envelope for every key.
  ending = p.pos; escaped = false
  while ending < len(p.data)
    c = p.data[ending]
    if c == 34 and not escaped then break end if
    if c == 92 and not escaped then escaped = true else escaped = false end if
    ending = ending + 1
  end while
  if ending == len(p.data) then return fail("unterminated string") end if
  output = bytes(ending - p.pos, 0)
  n = 0
  while p.pos < len(p.data)
    c = p.data[p.pos]; p.pos = p.pos + 1
    if c == 34 then return decode(slice(output, 0, n)) end if
    if c < 32 then return fail("unescaped control character") end if
    if c == 92 then
      if p.pos >= len(p.data) then return fail("short escape") end if
      c = p.data[p.pos]; p.pos = p.pos + 1
      if c == 34 or c == 92 or c == 47 then
        output[n] = c; n = n + 1
      else if c == 98 then output[n] = 8; n = n + 1
      else if c == 102 then output[n] = 12; n = n + 1
      else if c == 110 then output[n] = 10; n = n + 1
      else if c == 114 then output[n] = 13; n = n + 1
      else if c == 116 then output[n] = 9; n = n + 1
      else if c == 117 then
        cp = hex4(p)
        if typeof(cp) == "error" then return cp end if
        if cp >= 55296 and cp <= 56319 then
          if p.pos + 2 > len(p.data) or p.data[p.pos] != 92 or p.data[p.pos + 1] != 117 then return fail("unpaired surrogate") end if
          p.pos = p.pos + 2
          low = hex4(p)
          if typeof(low) == "error" then return low end if
          if low < 56320 or low > 57343 then return fail("unpaired surrogate") end if
          cp = 65536 + (cp - 55296) * 1024 + low - 56320
        else if cp >= 56320 and cp <= 57343 then return fail("unpaired surrogate") end if
        if cp < 128 then output[n] = cp; n = n + 1
        else if cp < 2048 then
          output[n] = 192 | (cp >> 6); output[n + 1] = 128 | (cp & 63); n = n + 2
        else if cp < 65536 then
          output[n] = 224 | (cp >> 12); output[n + 1] = 128 | ((cp >> 6) & 63); output[n + 2] = 128 | (cp & 63); n = n + 3
        else
          output[n] = 240 | (cp >> 18); output[n + 1] = 128 | ((cp >> 12) & 63)
          output[n + 2] = 128 | ((cp >> 6) & 63); output[n + 3] = 128 | (cp & 63); n = n + 4
        end if
      else return fail("invalid escape") end if
    else
      output[n] = c; n = n + 1
    end if
  end while
  return fail("unterminated string")
end function

function literal(p, word, value)
  b = bytes(word)
  if p.pos + len(b) > len(p.data) then return fail("short literal") end if
  i = 0
  while i < len(b)
    if p.data[p.pos + i] != b[i] then return fail("invalid literal") end if
    i = i + 1
  end while
  p.pos = p.pos + len(b)
  return value
end function

function readNumber(p)
  beginning = p.pos
  negative = false
  if p.data[p.pos] == 45 then negative = true; p.pos = p.pos + 1 end if
  if p.pos >= len(p.data) then return fail("short number") end if
  start = p.pos
  n = 0; wide = false
  while p.pos < len(p.data) and p.data[p.pos] >= 48 and p.data[p.pos] <= 57
    if n > 900719925474099 then
      if not p.decimalTokens then return fail("number too large") end if
      wide = true
    end if
    if not wide then n = n * 10 + p.data[p.pos] - 48 end if
    p.pos = p.pos + 1
  end while
  if p.pos == start then return fail("expected number") end if
  if p.pos - start > 1 and p.data[start] == 48 then return fail("leading zero") end if
  decimal = false
  if p.pos < len(p.data) and p.data[p.pos] == 46 then
    decimal = true; p.pos = p.pos + 1; fraction = p.pos
    while p.pos < len(p.data) and p.data[p.pos] >= 48 and p.data[p.pos] <= 57
      p.pos = p.pos + 1
    end while
    if p.pos == fraction then return fail("missing fractional digits") end if
  end if
  if p.pos < len(p.data) and (p.data[p.pos] == 101 or p.data[p.pos] == 69) then
    decimal = true; p.pos = p.pos + 1
    if p.pos < len(p.data) and (p.data[p.pos] == 43 or p.data[p.pos] == 45) then p.pos = p.pos + 1 end if
    exponent = p.pos
    while p.pos < len(p.data) and p.data[p.pos] >= 48 and p.data[p.pos] <= 57
      p.pos = p.pos + 1
    end while
    if p.pos == exponent then return fail("missing exponent digits") end if
  end if
  if decimal or wide then
    if not p.decimalTokens then return fail("envelope numbers must be integers") end if
    return Decimal(decode(slice(p.data, beginning, p.pos - beginning)))
  end if
  if negative then return -n end if
  return n
end function

function readValue(p)
  whitespace(p)
  if p.pos >= len(p.data) then return fail("missing value") end if
  if p.depth >= 16 then return fail("nesting limit") end if
  c = p.data[p.pos]
  if c == 34 then return readString(p) end if
  if c == 110 then return literal(p, "null", void) end if
  if c == 116 then return literal(p, "true", true) end if
  if c == 102 then return literal(p, "false", false) end if
  if c == 45 or (c >= 48 and c <= 57) then return readNumber(p) end if
  if c != 123 and c != 91 then return fail("unexpected character") end if
  object = c == 123
  ending = 93
  if object then ending = 125 end if
  p.pos = p.pos + 1; p.depth = p.depth + 1
  keys = lists.List.new(); values = lists.List.new()
  whitespace(p)
  if p.pos < len(p.data) and p.data[p.pos] == ending then
    p.pos = p.pos + 1; p.depth = p.depth - 1
    if object then return Object(keys.toArray(), values.toArray()) end if
    return values.toArray()
  end if
  while p.pos < len(p.data)
    if values.len() >= p.collectionLimit then return fail("collection item limit") end if
    if object then
      whitespace(p)
      key = readString(p)
      if typeof(key) == "error" then return key end if
      keys.add(key); whitespace(p)
      if p.pos >= len(p.data) or p.data[p.pos] != 58 then return fail("missing colon") end if
      p.pos = p.pos + 1
    end if
    value = readValue(p)
    if typeof(value) == "error" then return value end if
    values.add(value); whitespace(p)
    if p.pos >= len(p.data) then return fail("unterminated collection") end if
    c = p.data[p.pos]; p.pos = p.pos + 1
    if c == ending then
      p.depth = p.depth - 1
      if object then
        original = keys.toArray()
        // Sort a copy: deterministic O(n log n) comparisons, even for hostile
        // keys, without changing the order used by catalog projection/get().
        ordered = array(len(original)); index = 0
        while index < len(original)
          ordered[index] = bytes(original[index])
          index = index + 1
        end while
        sorting.sortBy(ordered, keyBytesLess)
        index = 1
        while index < len(ordered)
          if ordered[index - 1] == ordered[index] then return fail("duplicate key") end if
          index = index + 1
        end while
        return Object(original, values.toArray())
      end if
      return values.toArray()
    end if
    if c != 44 then return fail("missing comma") end if
  end while
  return fail("unterminated collection")
end function

function parse(text, collectionLimit = 256, decimalTokens = false)
  if typeof(text) != "string" or len(text) > MAX_JSON then return fail("invalid input size") end if
  data = bytes(text)
  if not validUtf8(data) then return fail("invalid UTF-8") end if
  if collectionLimit < 1 or collectionLimit > 16384 then return fail("invalid collection limit") end if
  p = Parser(data, 0, 0, collectionLimit, decimalTokens)
  value = readValue(p)
  if typeof(value) == "error" then return value end if
  whitespace(p)
  if p.pos != len(data) then return fail("trailing input") end if
  return value
end function

function get(object, key)
  if not (object is Object) then return end if
  i = 0
  while i < len(object.keys)
    if object.keys[i] == key then return object.values[i] end if
    i = i + 1
  end while
end function
