// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// RFC 6455 client, bounded messages, mandatory masking and handshake validation.
package bridge.websocket
import bridge.transport as http
import bridge.json as json
import std.bytes as buffers
import std.string as strings
import std.crypto as crypto
import std.encoding.base64 as base64
import std.net as net
import std.time as clock
import bridge.process_io as childio

const MAX_MESSAGE = 8388608
const MAX_FRAGMENTS = 4096
const FRAME_DEADLINE_MS = 15000

#if TARGET_OS == "windows"
extern function openAlgorithm(output as bytes, name as wstr, implementation as ptr, flags as u32) from "bcrypt.dll" symbol "BCryptOpenAlgorithmProvider" returns i32
extern function hash(provider as ptr, key as ptr, keySize as u32, input as bytes, inputSize as u32, output as bytes, outputSize as u32) from "bcrypt.dll" symbol "BCryptHash" returns i32
extern function closeAlgorithm(provider as ptr, flags as u32) from "bcrypt.dll" symbol "BCryptCloseAlgorithmProvider" returns i32
#else
extern function sha1(input as bytes, length as u64, output as bytes) from "libcrypto.so.3" symbol "SHA1" returns ptr
#endif

function expectedAccept(key)
  input = bytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
  output = bytes(20, 0)
#if TARGET_OS == "windows"
  holder = bytes(8, 0)
  if openAlgorithm(holder, "SHA1", 0, 0) != 0 then return error(712, "WebSocket handshake hash unavailable") end if
  provider = http.get64(holder, 0)
  result = hash(provider, 0, 0, input, len(input), output, 20)
  closeAlgorithm(provider, 0)
  if result != 0 then return error(712, "WebSocket handshake hash failed") end if
#else
  if sha1(input, len(input), output) == 0 then return error(712, "WebSocket handshake hash failed") end if
#endif
  return base64.toBase64(output)
end function

function hasToken(header, expected)
  for each token in strings.split(header, ",")
    if strings.toLowerAscii(strings.trim(token)) == expected then return true end if
  end for
  return false
end function

function connect(url, token, caFile)
  if not http.safeHeader(token) or len(token) < 16 then return error(712, "invalid device token") end if
  random = try(crypto.secureRandom(16))
  if typeof(random) == "error" then return random end if
  key = base64.toBase64(random)
  expected = try(expectedAccept(key))
  if typeof(expected) == "error" then return expected end if
  stream = try(http.open(url, caFile))
  if typeof(stream) == "error" then return stream end if
  request = "GET /api/agent/connect HTTP/1.1\r\nHost: " + url.authority + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer " + token + "\r\nUser-Agent: MiniCodeBridge/0.1.7\r\n\r\n"
  sent = try(http.send(stream, bytes(request)))
  if typeof(sent) == "error" or sent != len(bytes(request)) then http.close(stream); return error(712, "WebSocket upgrade send failed") end if
  response = try(http.head(stream))
  if typeof(response) == "error" then http.close(stream); return response end if
  if response.status == 401 or response.status == 403 then http.close(stream); return error(714, "device authentication rejected; pair again") end if
  if response.status != 101 then http.close(stream); return error(712, "server refused WebSocket upgrade (HTTP " + response.status + ")") end if
  if strings.toLowerAscii(http.header(response, "upgrade")) != "websocket" or not hasToken(http.header(response, "connection"), "upgrade") then
    http.close(stream); return error(712, "invalid WebSocket upgrade response")
  end if
  if http.header(response, "sec-websocket-accept") != expected then http.close(stream); return error(712, "invalid WebSocket accept proof") end if
  if len(http.header(response, "sec-websocket-extensions")) > 0 or len(http.header(response, "sec-websocket-protocol")) > 0 then
    http.close(stream); return error(712, "unexpected WebSocket extension or subprotocol")
  end if
  return stream
end function

// Codex's proxy forwards the control socket byte stream. It requires the same
// HTTP Upgrade and RFC 6455 client masking as a socket, not JSONL on stdin.
function connectProxy(executable, socket)
  child = try(childio.start(executable, socket))
  if typeof(child) == "error" then return child end if
  stream = http.Stream(0, void, bytes(0), clock.ticks() + 10000)
  stream.child = child
  key = base64.toBase64(crypto.secureRandom(16))
  expected = try(expectedAccept(key))
  if typeof(expected) == "error" then http.close(stream); return expected end if
  request = "GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\nUser-Agent: MiniCodeBridge/0.1.7\r\n\r\n"
  sent = try(http.send(stream, bytes(request)))
  if typeof(sent) == "error" or sent != len(bytes(request)) then http.close(stream); return error(718, "Codex proxy upgrade failed") end if
  response = try(http.head(stream))
  if typeof(response) == "error" then http.close(stream); return error(718, "Codex daemon is unavailable or proxy is incompatible") end if
  if response.status != 101 or strings.toLowerAscii(http.header(response, "upgrade")) != "websocket" or not hasToken(http.header(response, "connection"), "upgrade") or http.header(response, "sec-websocket-accept") != expected or len(http.header(response, "sec-websocket-extensions")) > 0 or len(http.header(response, "sec-websocket-protocol")) > 0 then
    http.close(stream); return error(718, "Codex proxy WebSocket verification failed")
  end if
  stream.deadline = 0
  return stream
end function

function sendFrame(stream, opcode, payload)
  if typeof(payload) != "bytes" or len(payload) > MAX_MESSAGE then return error(712, "WebSocket payload exceeds limit") end if
  count = len(payload)
  if opcode >= 8 and count > 125 then return error(712, "WebSocket control frame exceeds limit") end if
  headerSize = 2
  if count >= 126 then headerSize = 4 end if
  if count >= 65536 then headerSize = 10 end if
  mask = try(crypto.secureRandom(4))
  if typeof(mask) == "error" then return mask end if
  frame = bytes(headerSize + 4 + count, 0)
  frame[0] = 128 | opcode
  if headerSize == 2 then frame[1] = 128 | count
  else if headerSize == 4 then
    frame[1] = 254; frame[2] = count >> 8; frame[3] = count & 255
  else
    frame[1] = 255
    frame[6] = (count >> 24) & 255; frame[7] = (count >> 16) & 255
    frame[8] = (count >> 8) & 255; frame[9] = count & 255
  end if
  copyBytes(frame, headerSize, mask, 0, 4)
  i = 0
  while i < count
    frame[headerSize + 4 + i] = payload[i] ^ mask[i % 4]
    i = i + 1
  end while
  result = try(http.send(stream, frame))
  if typeof(result) == "error" or result != len(frame) then return error(712, "WebSocket write failed") end if
  return true
end function

function sendText(stream, text)
  if typeof(text) != "string" then return error(712, "WebSocket text must be a string") end if
  return sendFrame(stream, 1, bytes(text))
end function

function receiveMessage(stream, idleControl = false)
  fragments = bytes(0); fragmented = false; used = 0; frameCount = 0
  messageDeadline = stream.deadline
  while true
    stream.deadline = messageDeadline
    if messageDeadline == 0 and typeof(stream.child) == "void" then
      net.setReceiveTimeout(stream.socket, 65000)
      net.setSendTimeout(stream.socket, 15000)
    end if
    first = try(http.exact(stream, 1))
    if typeof(first) == "error" then return first end if
    // Idle connections may wait for a server ping. Once a frame starts, a
    // trickle of bytes must not extend its lifetime indefinitely. The first
    // data frame's deadline also covers every later fragment/control frame.
    if stream.deadline == 0 then stream.deadline = clock.ticks() + FRAME_DEADLINE_MS end if
    second = try(http.exact(stream, 1))
    if typeof(second) == "error" then return second end if
    header = bytes([first[0], second[0]])
    finished = (header[0] & 128) != 0
    opcode = header[0] & 15
    if (header[0] & 112) != 0 or (header[1] & 128) != 0 then return error(712, "invalid WebSocket frame flags") end if
    count = header[1] & 127
    if count == 126 then
      extended = try(http.exact(stream, 2))
      if typeof(extended) == "error" then return extended end if
      count = extended[0] * 256 + extended[1]
      if count < 126 then return error(712, "noncanonical WebSocket length") end if
    else if count == 127 then
      extended = try(http.exact(stream, 8))
      if typeof(extended) == "error" then return extended end if
      count = 0
      for each part in extended
        count = count * 256 + part
        if count > MAX_MESSAGE then return error(712, "WebSocket message exceeds limit") end if
      end for
      if count < 65536 then return error(712, "noncanonical WebSocket length") end if
    end if
    if count > MAX_MESSAGE then return error(712, "WebSocket message exceeds limit") end if
    if opcode >= 8 and (not finished or count > 125) then return error(712, "invalid WebSocket control frame") end if
    if opcode != 0 and opcode != 1 and opcode != 8 and opcode != 9 and opcode != 10 then return error(712, "unsupported WebSocket data opcode") end if
    if opcode == 0 or opcode == 1 then
      if opcode == 0 and not fragmented then return error(712, "unexpected continuation frame") end if
      if opcode == 1 and fragmented then return error(712, "interleaved WebSocket messages") end if
      if used + count > MAX_MESSAGE then return error(712, "WebSocket message exceeds limit") end if
      frameCount = frameCount + 1
      if frameCount > MAX_FRAGMENTS then return error(712, "WebSocket fragment count exceeds limit") end if
      if messageDeadline == 0 then messageDeadline = stream.deadline end if
    end if
    payload = try(http.exact(stream, count))
    if typeof(payload) == "error" then return payload end if
    if opcode == 9 then
      sent = try(sendFrame(stream, 10, payload))
      if typeof(sent) == "error" then return sent end if
    else if opcode == 10 then
      // Pong frames do not change the message assembly state.
    else if opcode == 8 then
      if count == 1 then return error(712, "invalid WebSocket close frame") end if
      if count >= 2 then
        code = payload[0] * 256 + payload[1]
        if code < 1000 or code >= 5000 or code == 1004 or code == 1005 or code == 1006 or (code >= 1015 and code < 3000) then return error(712, "invalid WebSocket close code") end if
        if not json.validUtf8(slice(payload, 2, count - 2)) then return error(712, "invalid WebSocket close reason") end if
      end if
      sendFrame(stream, 8, payload)
      if count >= 2 and payload[0] * 256 + payload[1] == 1008 then return error(714, "device connection revoked or rejected") end if
      return error(712, "server closed the connection")
    else
      if opcode == 1 and finished then
        if not json.validUtf8(payload) then return error(712, "invalid WebSocket UTF-8") end if
        return decode(payload)
      end if
      if used + count > len(fragments) then
        capacity = len(fragments)
        if capacity == 0 then capacity = 4096 end if
        while capacity < used + count
          capacity = capacity * 2
        end while
        if capacity > MAX_MESSAGE then capacity = MAX_MESSAGE end if
        grown = bytes(capacity, 0)
        copyBytes(grown, 0, fragments, 0, used)
        fragments = grown
      end if
      copyBytes(fragments, used, payload, 0, count); used = used + count
      if finished then
        complete = slice(fragments, 0, used)
        if not json.validUtf8(complete) then return error(712, "invalid WebSocket UTF-8") end if
        return decode(complete)
      end if
      fragmented = true
    end if
    // Notification draining must not wait for a text message after a complete
    // standalone Ping/Pong. RPC waits keep the blocking behavior. A control
    // frame inside fragmented data never abandons the unfinished message.
    if idleControl and not fragmented and (opcode == 9 or opcode == 10) then return void end if
  end while
end function

function receiveText(stream, idleControl = false)
  priorDeadline = stream.deadline
  result = try(receiveMessage(stream, idleControl))
  stream.deadline = priorDeadline
  // rawRead/send shorten per-call timeouts while a frame is in progress.
  // Restore normal idle keepalive behavior before the next message.
  if priorDeadline == 0 and typeof(stream.child) == "void" then
    net.setReceiveTimeout(stream.socket, 65000)
    net.setSendTimeout(stream.socket, 15000)
  end if
  return result
end function
