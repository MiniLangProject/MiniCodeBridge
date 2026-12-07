// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
package desktop.worker
import desktop.win32 as win
import desktop.protocol as protocol
import bridge.transport as memory
import std.bytes as buffers
import std.ds.list as lists

struct Child
  process
  output
  job
  pending
  ended
  code
end struct

function close(child)
  // Closing this non-inheritable Job kills only processes owned by this GUI.
  if child.job != 0 then win.closeHandle(child.job); child.job = 0 end if
  if child.output != 0 then win.closeHandle(child.output); child.output = 0 end if
  if child.process != 0 then win.closeHandle(child.process); child.process = 0 end if
  child.pending = bytes(0); child.ended = true
  return true
end function

function start(executable, command, config, payload)
  if len(payload) > 16384 then return error(717, "Configuration input exceeds limit") end if
  child = Child(0, 0, 0, bytes(0), false, 0)
  security = bytes(24, 0); buffers.writeU32LE(security, 0, 24); buffers.writeU32LE(security, 16, 1)
  readOut = bytes(8, 0); writeOut = bytes(8, 0)
  readIn = bytes(8, 0); writeIn = bytes(8, 0)
  if not win.createPipe(readOut, writeOut, security, 65536) then return error(717, "Cannot create worker output pipe") end if
  child.output = memory.get64(readOut, 0); outputWriter = memory.get64(writeOut, 0)
  if not win.createPipe(readIn, writeIn, security, 65536) then
    win.closeHandle(outputWriter); close(child); return error(717, "Cannot create worker input pipe")
  end if
  inputReader = memory.get64(readIn, 0); inputWriter = memory.get64(writeIn, 0)
  if not win.setHandleInformation(child.output, 1, 0) or not win.setHandleInformation(inputWriter, 1, 0) then
    win.closeHandle(outputWriter); win.closeHandle(inputReader); win.closeHandle(inputWriter); close(child)
    return error(717, "Cannot protect worker pipe handles")
  end if
  if len(payload) > 0 then
    // CreatePipe's requested size is advisory. Query the actual receiving
    // capacity of this fresh, empty pipe before any write. The parent is its
    // only writer, and the child stays suspended until the preload completes,
    // so a verified-capacity write cannot wait for the child to drain it.
    // https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-getnamedpipeinfo
    flags = bytes(4, 0); outgoing = bytes(4, 0); incoming = bytes(4, 0)
    known = win.pipeInformation(inputReader, flags, outgoing, incoming, 0)
    capacity = buffers.readU32LE(outgoing, 0)
    if (buffers.readU32LE(flags, 0) & 1) != 0 then capacity = buffers.readU32LE(incoming, 0) end if
    if not known or capacity < len(payload) then
      win.closeHandle(outputWriter); win.closeHandle(inputReader); win.closeHandle(inputWriter); close(child)
      return error(717, "Private configuration pipe has insufficient verified buffer capacity")
    end if
  end if
  child.job = win.createJob(0, 0)
  limits = bytes(144, 0); buffers.writeU32LE(limits, 16, 8192)
  if child.job == 0 or not win.setJobInformation(child.job, 9, limits, 144) then
    win.closeHandle(outputWriter); win.closeHandle(inputReader); win.closeHandle(inputWriter); close(child)
    return error(717, "Cannot create an owned worker job")
  end if
  startup = bytes(104, 0); information = bytes(24, 0)
  buffers.writeU32LE(startup, 0, 104); buffers.writeU32LE(startup, 60, 256)
  memory.put64(startup, 80, inputReader); memory.put64(startup, 88, outputWriter); memory.put64(startup, 96, outputWriter)
  commandLine = win.wide(protocol.workerCommand(executable, command, config))
  // Suspended creation closes the orphan race: assign the kill-on-close Job
  // before the child can connect or handle local operations. No shell is used.
  created = win.createProcess(executable, commandLine, 0, 0, true, 134217732, 0, 0, startup, information)
  win.closeHandle(outputWriter); win.closeHandle(inputReader)
  if not created then win.closeHandle(inputWriter); close(child); return error(717, "Cannot start native connector worker") end if
  child.process = memory.get64(information, 0); thread = memory.get64(information, 8)
  if not win.assignJob(child.job, child.process) then
    win.terminateProcess(child.process, 1); win.closeHandle(thread); win.closeHandle(inputWriter); close(child)
    return error(717, "Cannot attach native worker to the owned job")
  end if
  if len(payload) > 0 then
    data = bytes(payload); written = bytes(4, 0)
    ok = win.writeFile(inputWriter, data, len(data), written, 0)
    buffers.fill(data, 0)
    if not ok or buffers.readU32LE(written, 0) != len(payload) then
      win.closeHandle(thread); win.closeHandle(inputWriter); close(child); return error(717, "Cannot send private configuration to worker")
    end if
  end if
  win.closeHandle(inputWriter)
  resumed = win.resumeThread(thread); win.closeHandle(thread)
  if resumed == 4294967295 then close(child); return error(717, "Cannot resume native worker") end if
  return child
end function

function poll(child)
  events = lists.List.new()
  if child.ended or child.process == 0 then return events.toArray() end if
  available = bytes(4, 0); read = bytes(4, 0); rounds = 0
  while rounds < 8
    if not win.peekPipe(child.output, 0, 0, 0, available, 0) then break end if
    size = buffers.readU32LE(available, 0)
    if size == 0 then break end if
    if size > 4096 then size = 4096 end if
    data = bytes(size, 0)
    if not win.readFile(child.output, data, size, read, 0) then break end if
    count = buffers.readU32LE(read, 0)
    if count == 0 then break end if
    child.pending = child.pending + slice(data, 0, count)
    if len(child.pending) > protocol.MAX_PENDING then
      close(child); return error(717, "Worker output exceeded the bounded protocol buffer")
    end if
    beginning = 0; index = 0
    while index < len(child.pending)
      if child.pending[index] == 10 then
        length = index - beginning
        if length > 0 and child.pending[index - 1] == 13 then length = length - 1 end if
        if length <= protocol.MAX_LINE then
          line = try(decode(slice(child.pending, beginning, length)))
          if typeof(line) == "string" then
            event = protocol.event(line)
            if typeof(event) == "array" then events.add(event) end if
          end if
        end if
        beginning = index + 1
      end if
      index = index + 1
    end while
    child.pending = slice(child.pending, beginning, len(child.pending) - beginning)
    rounds = rounds + 1
  end while
  // Read output before observing termination, retaining a final result line.
  if win.waitFor(child.process, 0) == 0 then
    output = bytes(4, 0)
    if win.exitCode(child.process, output) then child.code = buffers.readU32LE(output, 0) else child.code = 1 end if
    child.ended = true
  end if
  return events.toArray()
end function
