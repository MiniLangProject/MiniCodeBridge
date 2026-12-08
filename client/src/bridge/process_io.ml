// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Owned, no-shell byte transport to `codex app-server proxy`. The proxy only
// attaches to an existing daemon; closing it never stops that daemon.
package bridge.process_io
import std.bytes as buffers
import std.time as clock
import std.crypto as crypto
import std.encoding.hex as hex
import desktop.protocol as quoting
import std.process as process
import std.string as strings

struct Child
  process = 0
  input = -1
  output = -1
  job = 0
end struct

function get64(data, at)
  value = 0; index = 7
  while index >= 0
    value = (value << 8) | data[at + index]; index = index - 1
  end while
  return value
end function

function put64(data, at, value)
  index = 0
  while index < 8
    data[at + index] = value & 255; value = value >> 8; index = index + 1
  end while
end function

function fail(message)
  return error(718, message)
end function

#if TARGET_OS == "windows"
extern function namedPipe(name as wstr, access as u32, mode as u32, instances as u32, outputSize as u32, inputSize as u32, timeout as u32, security as ptr) from "kernel32.dll" symbol "CreateNamedPipeW" returns ptr
extern function openFile(name as wstr, access as u32, share as u32, security as bytes, creation as u32, flags as u32, template as ptr) from "kernel32.dll" symbol "CreateFileW" returns ptr
extern function connectPipe(handle as ptr, overlapped as bytes) from "kernel32.dll" symbol "ConnectNamedPipe" returns bool
extern function readPipe(handle as ptr, output as bytes, count as u32, actual as bytes, overlapped as bytes) from "kernel32.dll" symbol "ReadFile" returns bool
extern function writePipe(handle as ptr, data as bytes, count as u32, actual as bytes, overlapped as bytes) from "kernel32.dll" symbol "WriteFile" returns bool
extern function peekPipe(handle as ptr, output as ptr, count as u32, actual as ptr, available as bytes, left as ptr) from "kernel32.dll" symbol "PeekNamedPipe" returns bool
extern function createEvent(security as ptr, manual as bool, initial as bool, name as ptr) from "kernel32.dll" symbol "CreateEventW" returns ptr
extern function waitFor(handle as ptr, milliseconds as u32) from "kernel32.dll" symbol "WaitForSingleObject" returns u32
extern function lastError() from "kernel32.dll" symbol "GetLastError" returns u32
extern function cancelIo(handle as ptr, overlapped as bytes) from "kernel32.dll" symbol "CancelIoEx" returns bool
extern function overlappedResult(handle as ptr, overlapped as bytes, actual as bytes, wait as bool) from "kernel32.dll" symbol "GetOverlappedResult" returns bool
extern function closeHandle(handle as ptr) from "kernel32.dll" symbol "CloseHandle" returns bool
extern function createJob(security as ptr, name as ptr) from "kernel32.dll" symbol "CreateJobObjectW" returns ptr
extern function setJob(job as ptr, kind as i32, data as bytes, size as u32) from "kernel32.dll" symbol "SetInformationJobObject" returns bool
extern function assignJob(job as ptr, child as ptr) from "kernel32.dll" symbol "AssignProcessToJobObject" returns bool
extern function terminate(child as ptr, code as u32) from "kernel32.dll" symbol "TerminateProcess" returns bool
extern function resume(thread as ptr) from "kernel32.dll" symbol "ResumeThread" returns u32
extern function createProcess(executable as wstr, command as bytes, processSecurity as ptr, threadSecurity as ptr, inherit as bool, flags as u32, environment as ptr, directory as ptr, startup as bytes, information as bytes) from "kernel32.dll" symbol "CreateProcessW" returns bool
extern function initializeAttributes(attributes as ptr, count as u32, flags as u32, size as bytes) from "kernel32.dll" symbol "InitializeProcThreadAttributeList" returns bool
extern function updateAttribute(attributes as ptr, flags as u32, attribute as u64, value as bytes, size as u64, previous as ptr, returned as ptr) from "kernel32.dll" symbol "UpdateProcThreadAttribute" returns bool
extern function deleteAttributes(attributes as ptr) from "kernel32.dll" symbol "DeleteProcThreadAttributeList" returns void
extern function toWide(codepage as u32, flags as u32, text as cstr, count as i32, output as bytes, capacity as i32) from "kernel32.dll" symbol "MultiByteToWideChar" returns i32
extern function fromWide(codepage as u32, flags as u32, text as bytes, count as i32, output as bytes, capacity as i32, replacement as ptr, used as ptr) from "kernel32.dll" symbol "WideCharToMultiByte" returns i32
extern function searchPath(path as wstr, file as wstr, extension as wstr, capacity as u32, output as bytes, filename as ptr) from "kernel32.dll" symbol "SearchPathW" returns u32

function wide(text)
  count = toWide(65001, 8, text, len(bytes(text)), void, 0)
  if count <= 0 then return fail("Cannot encode Codex command") end if
  output = bytes((count + 1) * 2, 0)
  if toWide(65001, 8, text, len(bytes(text)), output, count) != count then return fail("Cannot encode Codex command") end if
  return output
end function

function pipePair(reading)
  security = bytes(24, 0); buffers.writeU32LE(security, 0, 24); buffers.writeU32LE(security, 16, 1)
  name = "\\\\.\\pipe\\MiniCodeBridge.Codex." + hex.encode(crypto.secureRandom(16))
  access = 1074266114; clientAccess = 2147483648
  if reading then access = 1074266113; clientAccess = 1073741824 end if
  // FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE. Only the child end
  // is inheritable; the process attribute list limits inheritance to stdio.
  parent = namedPipe(name, access, 8, 1, 65536, 65536, 0, 0)
  if parent == -1 or parent == 0 then return fail("Cannot create Codex transport pipe") end if
  child = openFile(name, clientAccess, 0, security, 3, 0, 0)
  if child == -1 or child == 0 then closeHandle(parent); return fail("Cannot open Codex transport pipe") end if
  overlap = bytes(32, 0)
  if not connectPipe(parent, overlap) and lastError() != 535 then
    closeHandle(parent); closeHandle(child); return fail("Cannot connect Codex transport pipe")
  end if
  return [parent, child]
end function

function startWindows(executable, socket)
  if executable == "codex" or executable == "codex.exe" then
    configured = process.environment("PATH"); selected = ""
    if typeof(configured) == "string" then
      for each directory in strings.split(configured, ";")
        directory = strings.trim(directory)
        if len(directory) >= 2 and strings.startsWith(directory, "\"") and strings.endsWith(directory, "\"") then directory = strings.substr(directory, 1, len(directory) - 2) end if
        if quoting.absoluteConfigPath(directory + "\\codex.exe") then
          if len(selected) > 0 then selected = selected + ";" end if
          selected = selected + directory
        end if
      end for
    end if
    if len(selected) == 0 then return fail("Codex executable not found; configure the native codex.exe path") end if
    resolved = bytes(65536, 0)
    // Search only explicit absolute PATH directories, never the application's
    // current directory or Windows' implicit executable search locations.
    length = searchPath(selected, "codex.exe", ".exe", 32768, resolved, 0)
    if length <= 0 or length >= 32768 then return fail("Codex executable not found; configure the native codex.exe path") end if
    count = fromWide(65001, 128, resolved, length, void, 0, 0, 0)
    if count <= 0 then return fail("Cannot decode Codex executable path") end if
    encoded = bytes(count, 0)
    if fromWide(65001, 128, resolved, length, encoded, count, 0, 0) != count then return fail("Cannot decode Codex executable path") end if
    executable = decode(encoded)
  end if
  result = Child()
  pairOut = pipePair(true)
  result.output = pairOut[0]
  pairIn = try(pipePair(false))
  if typeof(pairIn) == "error" then closeHandle(pairOut[1]); close(result); return pairIn end if
  result.input = pairIn[0]
  security = bytes(24, 0); buffers.writeU32LE(security, 0, 24); buffers.writeU32LE(security, 16, 1)
  nullFile = openFile("NUL", 1073741824, 3, security, 3, 128, 0)
  if nullFile == -1 or nullFile == 0 then
    closeHandle(pairOut[1]); closeHandle(pairIn[1]); close(result); return fail("Cannot configure Codex diagnostics")
  end if
  result.job = createJob(0, 0)
  limits = bytes(144, 0); buffers.writeU32LE(limits, 16, 8192)
  if result.job == 0 or not setJob(result.job, 9, limits, 144) then
    closeHandle(pairOut[1]); closeHandle(pairIn[1]); closeHandle(nullFile); close(result); return fail("Cannot create Codex proxy job")
  end if
  size = bytes(8, 0)
  initializeAttributes(0, 1, 0, size)
  required = get64(size, 0)
  if required < 1 or required > 65536 then
    closeHandle(pairOut[1]); closeHandle(pairIn[1]); closeHandle(nullFile); close(result); return fail("Cannot size Codex process attributes")
  end if
  attributes = bytes(required, 0); handles = bytes(24, 0)
  put64(handles, 0, pairIn[1]); put64(handles, 8, pairOut[1]); put64(handles, 16, nullFile)
  initialized = initializeAttributes(nativeBytesPtr(attributes), 1, 0, size)
  installed = false
  if initialized then installed = updateAttribute(nativeBytesPtr(attributes), 0, 131074, handles, 24, 0, 0) end if
  if not installed then
    if initialized then deleteAttributes(nativeBytesPtr(attributes)) end if
    closeHandle(pairOut[1]); closeHandle(pairIn[1]); closeHandle(nullFile); close(result); return fail("Cannot restrict Codex inherited handles")
  end if
  startup = bytes(112, 0); information = bytes(24, 0)
  buffers.writeU32LE(startup, 0, 112); buffers.writeU32LE(startup, 60, 256)
  put64(startup, 80, pairIn[1]); put64(startup, 88, pairOut[1]); put64(startup, 96, nullFile); put64(startup, 104, nativeBytesPtr(attributes))
  command = quoting.quoteArgument(executable) + " app-server proxy"
  if len(socket) > 0 then command = command + " --sock " + quoting.quoteArgument(socket) end if
  commandLine = wide(command)
  created = createProcess(executable, commandLine, 0, 0, true, 134742020, 0, 0, startup, information)
  deleteAttributes(nativeBytesPtr(attributes))
  closeHandle(pairOut[1]); closeHandle(pairIn[1]); closeHandle(nullFile)
  if not created then close(result); return fail("Cannot start Codex proxy; check executable") end if
  result.process = get64(information, 0); thread = get64(information, 8)
  if not assignJob(result.job, result.process) then
    terminate(result.process, 1); closeHandle(thread); close(result); return fail("Cannot own Codex proxy process")
  end if
  started = resume(thread); closeHandle(thread)
  if started == 4294967295 then close(result); return fail("Cannot resume Codex proxy process") end if
  return result
end function

function transfer(child, data, reading, deadline)
  handle = child.input
  if reading then handle = child.output end if
  event = createEvent(0, true, false, 0)
  if event == 0 then return fail("Cannot allocate Codex I/O event") end if
  overlap = bytes(32, 0); put64(overlap, 24, event)
  actual = bytes(4, 0)
  ok = false
  if reading then ok = readPipe(handle, data, len(data), actual, overlap)
  else ok = writePipe(handle, data, len(data), actual, overlap) end if
  if not ok and lastError() != 997 then closeHandle(event); return fail("Codex proxy pipe closed") end if
  if not ok then
    remaining = deadline - clock.ticks()
    if remaining < 0 then remaining = 0 end if
    waited = waitFor(event, remaining)
    if waited != 0 then
      cancelIo(handle, overlap)
      // The cancelled OVERLAPPED operation must be completed before its
      // buffers/event are released. Local anonymous-style pipe I/O cancels.
      overlappedResult(handle, overlap, actual, true)
      closeHandle(event); return fail("Codex proxy I/O timed out")
    end if
    if not overlappedResult(handle, overlap, actual, false) then closeHandle(event); return fail("Codex proxy I/O failed") end if
  end if
  closeHandle(event)
  return buffers.readU32LE(actual, 0)
end function
#else
extern function pipeFiles(output as bytes, flags as i32) from "libc.so.6" symbol "pipe2" returns i32
extern function forkProcess() from "libc.so.6" symbol "fork" returns i32
extern function duplicate(input as i32, output as i32) from "libc.so.6" symbol "dup2" returns i32
extern function execute(file as cstr, arguments as bytes) from "libc.so.6" symbol "execv" returns i32
extern function accessible(file as cstr, mode as i32) from "libc.so.6" symbol "access" returns i32
extern function processGroup(pid as i32, group as i32) from "libc.so.6" symbol "setpgid" returns i32
extern function exitChild(code as i32) from "libc.so.6" symbol "_exit" returns void
extern function openFile(path as cstr, flags as i32, mode as u32) from "libc.so.6" symbol "open" returns i32
extern function closeFile(file as i32) from "libc.so.6" symbol "close" returns i32
extern function readFile(file as i32, data as bytes, count as u64) from "libc.so.6" symbol "read" returns i64
extern function writeFile(file as i32, data as ptr, count as u64) from "libc.so.6" symbol "write" returns i64
extern function flags(file as i32, command as i32, value as i32) from "libc.so.6" symbol "fcntl" returns i32
extern function pollFiles(data as bytes, count as u64, milliseconds as i32) from "libc.so.6" symbol "poll" returns i32
extern function signal(number as i32, handler as ptr) from "libc.so.6" symbol "signal" returns ptr
extern function kill(child as i32, signal as i32) from "libc.so.6" symbol "kill" returns i32
extern function waitPid(child as i32, status as bytes, flags as i32) from "libc.so.6" symbol "waitpid" returns i32
extern function systemCall(number as i64, first as u64, second as u64, third as u64) from "libc.so.6" symbol "syscall" returns i64

function startLinux(executable, socket)
  if executable == "codex" or executable == "codex.exe" then
    configured = process.environment("PATH"); resolved = ""
    if typeof(configured) == "string" then
      for each directory in strings.split(configured, ":")
        if strings.startsWith(directory, "/") then
          candidate = directory + "/" + executable
          if accessible(candidate, 1) == 0 then resolved = candidate; break end if
        end if
      end for
    end if
    if len(resolved) == 0 then return fail("Codex executable not found; configure its absolute path") end if
    executable = resolved
  end if
  result = Child()
  inPipe = bytes(8, 0); outPipe = bytes(8, 0)
  if pipeFiles(inPipe, 524288) != 0 then return fail("Cannot create Codex input pipe") end if
  if pipeFiles(outPipe, 524288) != 0 then
    closeFile(buffers.readU32LE(inPipe, 0)); closeFile(buffers.readU32LE(inPipe, 4)); return fail("Cannot create Codex output pipe")
  end if
  inputRead = buffers.readU32LE(inPipe, 0); result.input = buffers.readU32LE(inPipe, 4)
  result.output = buffers.readU32LE(outPipe, 0); outputWrite = buffers.readU32LE(outPipe, 4)
  nullFile = openFile("/dev/null", 524289, 0)
  if nullFile < 0 then closeFile(inputRead); closeFile(outputWrite); close(result); return fail("Cannot configure Codex diagnostics") end if
  values = [bytes(executable) + bytes(1, 0), bytes("app-server") + bytes(1, 0), bytes("proxy") + bytes(1, 0), bytes("--sock") + bytes(1, 0), bytes(socket) + bytes(1, 0)]
  count = 3
  if len(socket) > 0 then count = 5 end if
  arguments = bytes((count + 1) * 8, 0); index = 0
  while index < count
    put64(arguments, index * 8, nativeBytesPtr(values[index])); index = index + 1
  end while
  // A closed child pipe returns EPIPE instead of terminating the connector.
  signal(13, 1)
  pid = forkProcess()
  if pid == 0 then
    if processGroup(0, 0) != 0 then exitChild(126) end if
    if duplicate(inputRead, 0) < 0 or duplicate(outputWrite, 1) < 0 or duplicate(nullFile, 2) < 0 then exitChild(126) end if
    // Linux x64 close_range: do not inherit the portal connection, secrets
    // files or other unrelated descriptors into the executable.
    if systemCall(436, 3, 4294967295, 0) != 0 then exitChild(126) end if
    execute(executable, arguments)
    exitChild(127)
  end if
  closeFile(inputRead); closeFile(outputWrite); closeFile(nullFile)
  if pid < 0 then close(result); return fail("Cannot start Codex proxy") end if
  result.process = pid
  processGroup(pid, pid)
  if flags(result.input, 4, 2048) != 0 or flags(result.output, 4, 2048) != 0 then close(result); return fail("Cannot bound Codex pipe I/O") end if
  return result
end function

function readyFile(file, writing, milliseconds)
  item = bytes(8, 0); buffers.writeU32LE(item, 0, file)
  item[4] = 1
  if writing then item[4] = 4 end if
  result = pollFiles(item, 1, milliseconds)
  if result < 0 then return fail("Codex pipe polling failed") end if
  return result > 0
end function
#endif

function start(executable, socket)
#if TARGET_OS == "windows"
  return startWindows(executable, socket)
#else
  return startLinux(executable, socket)
#endif
end function

function close(child)
#if TARGET_OS == "windows"
  if child.input != -1 and child.input != 0 then closeHandle(child.input) end if
  if child.output != -1 and child.output != 0 then closeHandle(child.output) end if
  if child.job != 0 then closeHandle(child.job); child.job = 0 end if
  if child.process != 0 then closeHandle(child.process) end if
#else
  if child.input >= 0 then closeFile(child.input) end if
  if child.output >= 0 then closeFile(child.output) end if
  if child.process > 0 then
    status = bytes(4, 0)
    // Also own wrapper descendants (for example the npm Codex launcher),
    // while leaving the already running daemon's separate process untouched.
    kill(0 - child.process, 9)
    if waitPid(child.process, status, 1) == 0 then
      kill(child.process, 9); waitPid(child.process, status, 0)
    end if
  end if
#endif
  child.input = -1; child.output = -1; child.process = 0
  return true
end function

function ready(child)
  if child.process == 0 then return false end if
#if TARGET_OS == "windows"
  available = bytes(4, 0)
  if not peekPipe(child.output, 0, 0, 0, available, 0) then return fail("Codex proxy pipe closed") end if
  return buffers.readU32LE(available, 0) > 0
#else
  return readyFile(child.output, false, 0)
#endif
end function

function read(child, count, deadline)
  if deadline <= 0 then deadline = clock.ticks() + 10000 end if
  if deadline <= clock.ticks() then return fail("Codex read deadline exceeded") end if
  output = bytes(count, 0)
#if TARGET_OS == "windows"
  actual = transfer(child, output, true, deadline)
#else
  if not readyFile(child.output, false, deadline - clock.ticks()) then return fail("Codex read deadline exceeded") end if
  actual = readFile(child.output, output, count)
#endif
  if actual <= 0 or actual > count then return fail("Codex proxy pipe closed") end if
  return slice(output, 0, actual)
end function

function write(child, data, deadline)
  if deadline <= 0 then deadline = clock.ticks() + 10000 end if
  at = 0
  while at < len(data)
    remaining = deadline - clock.ticks()
    if remaining <= 0 then return fail("Codex write deadline exceeded") end if
    count = len(data) - at
    if count > 16384 then count = 16384 end if
#if TARGET_OS == "windows"
    actual = transfer(child, slice(data, at, count), false, deadline)
#else
    if not readyFile(child.input, true, remaining) then return fail("Codex write deadline exceeded") end if
    actual = writeFile(child.input, nativeBytesPtr(data) + at, count)
#endif
    if actual <= 0 or actual > count then return fail("Codex proxy pipe closed") end if
    at = at + actual
  end while
  return at
end function
