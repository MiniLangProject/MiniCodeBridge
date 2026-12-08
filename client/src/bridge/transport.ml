// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
package bridge.transport
import std.net as net
import std.tls as tls
import std.string as strings
import std.bytes as buffers
import std.ds.list as lists
import std.time as clock
import bridge.process_io as childio

const MAX_HEADERS = 65536
const MAX_BODY = 4194304

struct Url
  scheme
  host
  port
  authority
end struct

struct Stream
  socket
  secure
  pending
  deadline
  child = void
end struct

struct Response
  status
  headers
  body
end struct

function fail(message)
  return error(711, message)
end function

function uint(text, maximum)
  if typeof(text) != "string" or len(text) == 0 then return fail("missing integer") end if
  value = 0
  for each c in bytes(text)
    if c < 48 or c > 57 then return fail("invalid integer") end if
    value = value * 10 + c - 48
    if value > maximum then return fail("integer exceeds limit") end if
  end for
  return value
end function

function safeHeader(value)
  if typeof(value) != "string" then return false end if
  for each c in bytes(value)
    if c < 32 or c == 127 then return false end if
  end for
  return true
end function

function loopback(host)
  return host == "127.0.0.1" or host == "localhost"
end function

function parseUrl(text)
  if typeof(text) != "string" or len(text) > 2048 then return fail("invalid URL") end if
  at = strings.indexOf(text, "://", 0)
  if at < 0 then return fail("URL needs http:// or https://") end if
  scheme = strings.substr(text, 0, at)
  if scheme != "http" and scheme != "https" then return fail("URL scheme must be http or https") end if
  authority = strings.substr(text, at + 3, len(text) - at - 3)
  if strings.endsWith(authority, "/") then authority = strings.substr(authority, 0, len(authority) - 1) end if
  if len(authority) == 0 then return fail("URL host is missing") end if
  host = authority
  port = 443
  if scheme == "http" then port = 80 end if
  colon = strings.indexOf(authority, ":", 0)
  if colon >= 0 then
    host = strings.substr(authority, 0, colon)
    port = try(uint(strings.substr(authority, colon + 1, len(authority) - colon - 1), 65535))
    if typeof(port) == "error" or port == 0 then return fail("invalid URL port") end if
  end if
  if len(host) == 0 or len(host) > 253 then return fail("invalid URL host") end if
  for each c in bytes(host)
    if not ((c >= 65 and c <= 90) or (c >= 97 and c <= 122) or (c >= 48 and c <= 57) or c == 45 or c == 46) then
      return fail("URL must have an ASCII DNS name or IPv4 address and no credentials, path, query or fragment")
    end if
  end for
  return Url(scheme, strings.toLowerAscii(host), port, authority)
end function

function get64(data, at)
  value = 0
  i = 7
  while i >= 0
    value = (value << 8) | data[at + i]
    i = i - 1
  end while
  return value
end function

function put64(data, at, value)
  i = 0
  while i < 8
    data[at + i] = value & 255
    value = value >> 8; i = i + 1
  end while
end function

#if TARGET_OS == "windows"
extern function resolve(node as cstr, service as cstr, hints as bytes, result as bytes) from "ws2_32.dll" symbol "getaddrinfo" returns i32
extern function freeAddress(address as ptr) from "ws2_32.dll" symbol "freeaddrinfo" returns void
extern function copyNative(destination as bytes, source as ptr, count as u64) from "msvcrt.dll" symbol "memcpy" returns ptr
extern function nonblocking(socket as ptr, command as u32, mode as bytes) from "ws2_32.dll" symbol "ioctlsocket" returns i32
extern function selectSocket(count as i32, readSet as ptr, writeSet as bytes, errorSet as bytes, timeout as bytes) from "ws2_32.dll" symbol "select" returns i32
extern function socketError(socket as ptr, level as i32, option as i32, value as bytes, length as bytes) from "ws2_32.dll" symbol "getsockopt" returns i32
#else
extern function resolve(node as cstr, service as cstr, hints as bytes, result as bytes) from "libc.so.6" symbol "getaddrinfo" returns i32
extern function freeAddress(address as ptr) from "libc.so.6" symbol "freeaddrinfo" returns void
extern function copyNative(destination as bytes, source as ptr, count as u64) from "libc.so.6" symbol "memcpy" returns ptr
extern function flags(socket as i32, command as i32, value as i32) from "libc.so.6" symbol "fcntl" returns i32
extern function pollSocket(items as bytes, count as u64, milliseconds as i32) from "libc.so.6" symbol "poll" returns i32
extern function socketError(socket as i32, level as i32, option as i32, value as bytes, length as bytes) from "libc.so.6" symbol "getsockopt" returns i32
#endif

function connectAddress(address, milliseconds)
  socket = net.socket(2, 1, 6)
  if socket == -1 then return fail("cannot open TCP socket") end if
#if TARGET_OS == "windows"
  mode = bytes(4, 0); mode[0] = 1
  if nonblocking(socket, 0x8004667e, mode) != 0 then net.close(socket); return fail("cannot configure socket") end if
#else
  old = flags(socket, 3, 0)
  if old < 0 or flags(socket, 4, old | 2048) != 0 then net.close(socket); return fail("cannot configure socket") end if
#endif
  result = net.connect(socket, address, 16)
  if result != 0 then
#if TARGET_OS == "windows"
    writeSet = bytes(16, 0); writeSet[0] = 1; put64(writeSet, 8, socket)
    errorSet = slice(writeSet, 0, 16)
    timeout = bytes(8, 0)
    buffers.writeU32LE(timeout, 0, milliseconds div 1000)
    buffers.writeU32LE(timeout, 4, (milliseconds % 1000) * 1000)
    ready = selectSocket(0, 0, writeSet, errorSet, timeout)
    level = 65535; option = 0x1007
#else
    item = bytes(8, 0); buffers.writeU32LE(item, 0, socket); item[4] = 4
    ready = pollSocket(item, 1, milliseconds)
    level = 1; option = 4
#endif
    code = bytes(4, 0); length = bytes(4, 0); length[0] = 4
    if ready <= 0 or socketError(socket, level, option, code, length) != 0 or buffers.readU32LE(code, 0) != 0 then
      net.close(socket); return fail("TCP connect failed or timed out")
    end if
  end if
#if TARGET_OS == "windows"
  mode[0] = 0
  if nonblocking(socket, 0x8004667e, mode) != 0 then net.close(socket); return fail("cannot restore socket mode") end if
#else
  if flags(socket, 4, old) != 0 then net.close(socket); return fail("cannot restore socket mode") end if
#endif
  net.setReceiveTimeout(socket, 65000)
  net.setSendTimeout(socket, 15000)
  net.setKeepAlive(socket, true)
  net.setNoDelay(socket, true)
  return socket
end function

function connectTcp(host, port, budget = 0)
  if net.init() == false then return fail("network initialization failed") end if
  hints = bytes(48, 0)
  hints[4] = 2; hints[8] = 1; hints[12] = 6
  output = bytes(8, 0)
  lookup = host; milliseconds = 10000
  if loopback(host) then lookup = "127.0.0.1"; milliseconds = 3000 end if
  deadline = 0
  if budget > 0 then deadline = clock.ticks() + budget end if
  if resolve(lookup, str(port), hints, output) != 0 then return fail("DNS resolution failed") end if
  first = get64(output, 0); current = first
  result = try(fail("no reachable IPv4 address"))
  attempts = 0
  while current != 0 and attempts < 4
    entry = bytes(48, 0); copyNative(entry, current, 48)
#if TARGET_OS == "windows"
    addressPointer = get64(entry, 32)
#else
    addressPointer = get64(entry, 24)
#endif
    if buffers.readU32LE(entry, 4) == 2 and addressPointer != 0 then
      address = bytes(16, 0); copyNative(address, addressPointer, 16)
      if deadline > 0 then
        milliseconds = deadline - clock.ticks()
        if milliseconds <= 0 then break end if
      end if
      result = try(connectAddress(address, milliseconds))
      if typeof(result) != "error" then break end if
      attempts = attempts + 1
    end if
    current = get64(entry, 40)
  end while
  if first != 0 then freeAddress(first) end if
  return result
end function

function open(url, caFile, budget = 0)
  socket = try(connectTcp(url.host, url.port, budget))
  if typeof(socket) == "error" then return socket end if
  secure = void
  if url.scheme == "https" then
    net.setReceiveTimeout(socket, 10000)
    options = tls.clientOptions(url.host)
    options.minimumVersion = "1.2"
    if typeof(caFile) == "string" and len(caFile) > 0 then options.caFile = caFile end if
    secure = try(tls.connect(socket, options))
    if typeof(secure) == "error" then net.close(socket); return fail("TLS handshake or certificate verification failed") end if
  end if
  net.setReceiveTimeout(socket, 65000)
  return Stream(socket, secure, bytes(0), 0)
end function

function close(stream)
  if typeof(stream.child) != "void" then
    childio.close(stream.child); stream.child = void; stream.socket = -1; return
  end if
  if stream.socket == -1 then return end if
  if typeof(stream.secure) != "void" then tls.close(stream.secure) end if
  net.close(stream.socket); stream.socket = -1
end function

function budgetTimeout(socket, milliseconds, reading)
  if typeof(milliseconds) != "int" or milliseconds < 1 or milliseconds > 5000 then return fail("invalid socket time budget") end if
#if TARGET_OS == "windows"
  if reading then return net.setReceiveTimeout(socket, milliseconds) end if
  return net.setSendTimeout(socket, milliseconds)
#else
  // The pinned stdlib's Linux timeout writer divides milliseconds with '/'.
  // For a subsecond budget that produces a fraction, not an integer timeval.
  // Encode the native seconds/microseconds fields explicitly without rounding
  // up the deadline or changing the compiler/stdlib for installed users.
  value = bytes(16, 0)
  put64(value, 0, milliseconds div 1000)
  put64(value, 8, (milliseconds % 1000) * 1000)
  option = 21
  if reading then option = 20 end if
  if net.setsockopt(socket, 1, option, value, len(value)) != 0 then return fail("cannot configure socket time budget") end if
  return true
#endif
end function

function send(stream, data)
  if typeof(stream.child) != "void" then return childio.write(stream.child, data, stream.deadline) end if
  if stream.deadline > 0 then
    remaining = stream.deadline - clock.ticks()
    if remaining <= 0 then return fail("HTTP request deadline exceeded") end if
    if remaining > 5000 then remaining = 5000 end if
    budgetTimeout(stream.socket, remaining, false)
  end if
  if typeof(stream.secure) != "void" then return tls.sendAll(stream.secure, data) end if
  return net.tcpSendAll(stream.socket, data)
end function

function rawRead(stream, count)
  if typeof(stream.child) != "void" then return childio.read(stream.child, count, stream.deadline) end if
  if stream.deadline > 0 then
    remaining = stream.deadline - clock.ticks()
    if remaining <= 0 then return fail("HTTP request deadline exceeded") end if
    if remaining > 5000 then remaining = 5000 end if
    budgetTimeout(stream.socket, remaining, true)
  end if
  if typeof(stream.secure) != "void" then return tls.receive(stream.secure, count) end if
  return net.tcpRecv(stream.socket, count)
end function

function exact(stream, count)
  if count < 0 or count > 8388608 then return fail("read size exceeds limit") end if
  output = bytes(count, 0); at = 0
  if len(stream.pending) > 0 then
    take = len(stream.pending)
    if take > count then take = count end if
    copyBytes(output, 0, stream.pending, 0, take)
    stream.pending = slice(stream.pending, take, len(stream.pending) - take); at = take
  end if
  while at < count
    wanted = count - at
    if wanted > 16384 then wanted = 16384 end if
    chunk = try(rawRead(stream, wanted))
    if typeof(chunk) == "error" then return fail("socket read failed or timed out") end if
    if typeof(chunk) != "bytes" or len(chunk) == 0 then return fail("connection closed during response") end if
    copyBytes(output, at, chunk, 0, len(chunk)); at = at + len(chunk)
  end while
  return output
end function

function line(stream, limit)
  while true
    position = buffers.indexOf(stream.pending, bytes("\r\n"), 0)
    if position >= 0 then
      if position > limit then return fail("HTTP line exceeds limit") end if
      value = decode(slice(stream.pending, 0, position))
      stream.pending = slice(stream.pending, position + 2, len(stream.pending) - position - 2)
      return value
    end if
    if len(stream.pending) >= limit then return fail("HTTP line exceeds limit") end if
    chunk = try(rawRead(stream, 4096))
    if typeof(chunk) != "bytes" or len(chunk) == 0 then return fail("incomplete HTTP line") end if
    stream.pending = buffers.concat(stream.pending, chunk)
  end while
end function

function head(stream)
  first = try(line(stream, MAX_HEADERS))
  if typeof(first) == "error" then return first end if
  if not strings.startsWith(first, "HTTP/1.1 ") and not strings.startsWith(first, "HTTP/1.0 ") then return fail("invalid HTTP version") end if
  status = try(uint(strings.substr(first, 9, 3), 599))
  if typeof(status) == "error" or status < 100 then return fail("invalid HTTP status") end if
  headers = lists.List.new(); total = len(first)
  seenLength = false; seenEncoding = false; seenAccept = false
  while true
    value = try(line(stream, MAX_HEADERS))
    if typeof(value) == "error" then return value end if
    total = total + len(value) + 2
    if total > MAX_HEADERS then return fail("HTTP headers exceed limit") end if
    if len(value) == 0 then break end if
    colon = strings.indexOf(value, ":", 0)
    if colon <= 0 then return fail("invalid HTTP header") end if
    name = strings.toLowerAscii(strings.substr(value, 0, colon))
    content = strings.trim(strings.substr(value, colon + 1, len(value) - colon - 1))
    if not safeHeader(name) or not safeHeader(content) then return fail("invalid HTTP header characters") end if
    // These are the only singleton framing fields consumed below. Tracking
    // them directly avoids quadratic work for thousands of tiny headers.
    if name == "content-length" then
      if seenLength then return fail("duplicate framing header") end if
      seenLength = true
    else if name == "transfer-encoding" then
      if seenEncoding then return fail("duplicate framing header") end if
      seenEncoding = true
    else if name == "sec-websocket-accept" then
      if seenAccept then return fail("duplicate framing header") end if
      seenAccept = true
    end if
    headers.add([name, content])
  end while
  return Response(status, headers.toArray(), "")
end function

function header(response, name)
  for each item in response.headers
    if item[0] == name then return item[1] end if
  end for
  return ""
end function

function chunkSize(text)
  endAt = strings.indexOf(text, ";", 0)
  if endAt >= 0 then text = strings.substr(text, 0, endAt) end if
  if len(text) == 0 or len(text) > 8 then return fail("invalid HTTP chunk size") end if
  result = 0
  for each c in bytes(text)
    if c >= 48 and c <= 57 then c = c - 48
    else if c >= 65 and c <= 70 then c = c - 55
    else if c >= 97 and c <= 102 then c = c - 87
    else return fail("invalid HTTP chunk size") end if
    result = result * 16 + c
    if result > MAX_BODY then return fail("HTTP chunk exceeds limit") end if
  end for
  return result
end function

function body(stream, response)
  if response.status == 204 or response.status == 304 then return "" end if
  encoding = strings.toLowerAscii(header(response, "transfer-encoding"))
  lengthText = header(response, "content-length")
  if len(encoding) > 0 and len(lengthText) > 0 then return fail("ambiguous HTTP framing") end if
  if len(encoding) > 0 and encoding != "chunked" then return fail("unsupported HTTP transfer encoding") end if
  if encoding == "chunked" then
    output = bytes(MAX_BODY, 0); used = 0
    while true
      sizeText = try(line(stream, 1024))
      if typeof(sizeText) == "error" then return sizeText end if
      count = try(chunkSize(sizeText))
      if typeof(count) == "error" then return count end if
      if count == 0 then
        trailerSize = 0
        while true
          trailer = try(line(stream, MAX_HEADERS))
          if typeof(trailer) == "error" then return trailer end if
          trailerSize = trailerSize + len(trailer) + 2
          if trailerSize > MAX_HEADERS then return fail("HTTP trailers exceed limit") end if
          if len(trailer) == 0 then break end if
        end while
        return decode(slice(output, 0, used))
      end if
      if used + count > MAX_BODY then return fail("HTTP body exceeds limit") end if
      part = try(exact(stream, count))
      if typeof(part) == "error" then return part end if
      copyBytes(output, used, part, 0, count); used = used + count
      ending = try(exact(stream, 2))
      if ending != bytes("\r\n") then return fail("invalid HTTP chunk ending") end if
    end while
  end if
  if len(lengthText) > 0 then
    count = try(uint(lengthText, MAX_BODY))
    if typeof(count) == "error" then return count end if
    data = try(exact(stream, count))
    if typeof(data) == "error" then return data end if
    return decode(data)
  end if
  output = bytes(MAX_BODY, 0); used = len(stream.pending)
  if used > MAX_BODY then return fail("HTTP body exceeds limit") end if
  copyBytes(output, 0, stream.pending, 0, used); stream.pending = bytes(0)
  while true
    chunk = try(rawRead(stream, 16384))
    if typeof(chunk) != "bytes" then return fail("HTTP body read failed") end if
    if len(chunk) == 0 then return decode(slice(output, 0, used)) end if
    if used + len(chunk) > MAX_BODY then return fail("HTTP body exceeds limit") end if
    copyBytes(output, used, chunk, 0, len(chunk)); used = used + len(chunk)
  end while
end function

function request(url, method, path, data, authorization, caFile, budget = 0)
  if method != "GET" and method != "POST" and method != "PATCH" and method != "DELETE" then return fail("unsupported HTTP method") end if
  if not safeHeader(path) or not strings.startsWith(path, "/") or strings.startsWith(path, "//") then return fail("invalid request path") end if
  if not safeHeader(authorization) then return fail("invalid authorization header") end if
  if typeof(data) == "void" then data = "" end if
  if typeof(data) != "string" or len(data) > MAX_BODY then return fail("invalid HTTP request body") end if
  if typeof(budget) != "int" or budget < 0 or budget > 10000 then return fail("invalid HTTP time budget") end if
  deadline = clock.ticks() + budget
  stream = try(open(url, caFile, budget))
  if typeof(stream) == "error" then return stream end if
  // The synchronous relay must return to WebSocket Ping/Pong processing promptly.
  // An absolute I/O deadline prevents a peer from extending it with small reads.
  stream.deadline = clock.ticks() + 10000
  // Monitoring shares one small absolute connect+I/O budget. Ordinary relay
  // callers omit it and retain their existing connection and I/O deadlines.
  if budget > 0 then stream.deadline = deadline end if
  wire = method + " " + path + " HTTP/1.1\r\nHost: " + url.authority + "\r\nConnection: close\r\nAccept: application/json\r\nAccept-Encoding: identity\r\nUser-Agent: MiniCodeBridge/0.1.7\r\n"
  if len(authorization) > 0 then wire = wire + "Authorization: " + authorization + "\r\n" end if
  wire = wire + "Content-Type: application/json\r\nContent-Length: " + len(bytes(data)) + "\r\n\r\n" + data
  dataBytes = bytes(wire); at = 0
  while at < len(dataBytes)
    count = len(dataBytes) - at
    if count > 16384 then count = 16384 end if
    sent = try(send(stream, slice(dataBytes, at, count)))
    if typeof(sent) == "error" or sent != count then close(stream); return fail("HTTP send failed; request may have been accepted") end if
    at = at + count
  end while
  result = try(head(stream))
  if typeof(result) != "error" then
    result.body = try(body(stream, result))
    if typeof(result.body) == "error" then result = result.body end if
  end if
  close(stream)
  return result
end function
