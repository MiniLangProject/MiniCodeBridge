// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
package desktop.autostart
import desktop.win32 as win
import bridge.transport as memory
import std.bytes as buffers

const RUN_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Run"
// HKEY_CURRENT_USER is sign-extended on Win64.
const CURRENT_USER = -2147483647
const VALUE_NAME = "MiniCodeBridge"

function enabled(command)
  output = bytes(8, 0)
  if win.openRegistry(CURRENT_USER, RUN_KEY, 0, 1, output) != 0 then return false end if
  key = memory.get64(output, 0); kind = bytes(4, 0); size = bytes(4, 0); data = bytes(65536, 0)
  buffers.writeU32LE(size, 0, len(data))
  result = win.queryRegistry(key, VALUE_NAME, 0, kind, data, size)
  win.closeRegistry(key)
  if result != 0 or buffers.readU32LE(kind, 0) != 1 then return false end if
  length = buffers.readU32LE(size, 0)
  if length < 2 or length > len(data) or length % 2 != 0 or data[length - 1] != 0 or data[length - 2] != 0 then return false end if
  return buffers.decodeUtf16Z(data) == command
end function

function save(enableAtLogon, command)
  // An installed copy can share this value name with a portable copy. An
  // unchecked box must not remove another executable/configuration's entry.
  if not enableAtLogon and not enabled(command) then return true end if
  data = win.wide(command)
  if enableAtLogon and len(data) > 522 then return error(717, "Windows autostart commands are limited to 260 characters; use a shorter installation/configuration path") end if
  output = bytes(8, 0)
  if win.createRegistry(CURRENT_USER, RUN_KEY, 0, 0, 0, 2, 0, output, 0) != 0 then return error(717, "Windows autostart could not be updated") end if
  key = memory.get64(output, 0); result = 0
  if enableAtLogon then
    result = win.setRegistry(key, VALUE_NAME, 0, 1, data, len(data))
  else
    result = win.deleteRegistry(key, VALUE_NAME)
    if result == 2 then result = 0 end if
  end if
  win.closeRegistry(key)
  if result != 0 then return error(717, "Windows autostart could not be updated") end if
  return true
end function
