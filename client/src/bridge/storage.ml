// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Linux secrets: owner-only directory and atomically replaced 0600 regular file.
// Windows secrets: DPAPI user encryption; encrypted bytes only reach disk.
package bridge.storage
import bridge.transport as http
import std.fs as fs
import std.string as strings
import std.process as process
import std.crypto as crypto
import std.encoding.base64 as base64
import std.encoding.hex as hex
import std.bytes as buffers

#if TARGET_OS == "windows"
extern function makeDirectory(path as wstr, attributes as ptr) from "kernel32.dll" symbol "CreateDirectoryW" returns bool
extern function protect(input as bytes, description as wstr, entropy as ptr, reserved as ptr, prompt as ptr, flags as u32, output as bytes) from "crypt32.dll" symbol "CryptProtectData" returns bool
extern function unprotect(input as bytes, description as ptr, entropy as ptr, reserved as ptr, prompt as ptr, flags as u32, output as bytes) from "crypt32.dll" symbol "CryptUnprotectData" returns bool
extern function releaseMemory(pointer as ptr) from "kernel32.dll" symbol "LocalFree" returns ptr
extern function atomicMove(source as wstr, destination as wstr, flags as u32) from "kernel32.dll" symbol "MoveFileExW" returns bool
extern function openCredential(path as wstr, access as u32, sharing as u32, security as ptr, creation as u32, flags as u32, template as ptr) from "kernel32.dll" symbol "CreateFileW" returns ptr
extern function credentialSize(file as ptr, output as bytes) from "kernel32.dll" symbol "GetFileSizeEx" returns bool
extern function readCredential(file as ptr, output as ptr, count as u32, actual as bytes, overlapped as ptr) from "kernel32.dll" symbol "ReadFile" returns bool
extern function closeCredential(file as ptr) from "kernel32.dll" symbol "CloseHandle" returns bool
#else
extern function makeDirectory(path as cstr, mode as u32) from "libc.so.6" symbol "mkdir" returns i32
extern function openFile(path as cstr, flags as i32, mode as u32) from "libc.so.6" symbol "open" returns i32
extern function closeFile(file as i32) from "libc.so.6" symbol "close" returns i32
extern function writeFile(file as i32, data as ptr, count as u64) from "libc.so.6" symbol "write" returns i64
extern function readFile(file as i32, data as ptr, count as u64) from "libc.so.6" symbol "read" returns i64
extern function syncFile(file as i32) from "libc.so.6" symbol "fsync" returns i32
extern function fileStat(file as i32, output as bytes) from "libc.so.6" symbol "fstat" returns i32
extern function userId() from "libc.so.6" symbol "geteuid" returns u32
extern function atomicMove(source as cstr, destination as cstr) from "libc.so.6" symbol "rename" returns i32
#endif

function defaultPath()
#if TARGET_OS == "windows"
  base = process.environment("LOCALAPPDATA")
  if typeof(base) != "string" or len(base) == 0 then return error(715, "LOCALAPPDATA is missing; pass --config") end if
  return base + "\\MiniCodeBridge\\agent.json"
#else
  base = process.environment("XDG_CONFIG_HOME")
  if typeof(base) != "string" or len(base) == 0 then
    base = process.environment("HOME")
    if typeof(base) != "string" or len(base) == 0 then return error(715, "HOME is missing; pass --config") end if
    base = base + "/.config"
  end if
  return base + "/minicodebridge/agent.json"
#endif
end function

function parentDirectories(path)
  i = 0
  while i < len(path)
    if path[i] == "/" or path[i] == "\\" then
      prefix = strings.substr(path, 0, i)
      if len(prefix) > 0 and not strings.endsWith(prefix, ":") and not fs.isDir(prefix) then
#if TARGET_OS == "windows"
        makeDirectory(prefix, 0)
#else
        makeDirectory(prefix, 448)
#endif
        if not fs.isDir(prefix) then return error(715, "cannot create configuration directory") end if
      end if
    end if
    i = i + 1
  end while
  return true
end function

#if TARGET_OS == "windows"
function protectBytes(data, decrypting)
  input = bytes(16, 0); output = bytes(16, 0)
  buffers.writeU32LE(input, 0, len(data)); http.put64(input, 8, nativeBytesPtr(data))
  ok = false
  if decrypting then
    ok = unprotect(input, 0, 0, 0, 0, 1, output)
  else
    ok = protect(input, "MiniCodeBridge agent credentials", 0, 0, 0, 1, output)
  end if
  if not ok then return error(715, "Windows DPAPI could not protect/unprotect this user's credentials") end if
  size = buffers.readU32LE(output, 0); pointer = http.get64(output, 8)
  if size > 65536 or pointer == 0 then
    if pointer != 0 then releaseMemory(pointer) end if
    return error(715, "invalid Windows credential blob")
  end if
  result = bytes(size, 0)
  http.copyNative(result, pointer, size); releaseMemory(pointer)
  return result
end function
#endif

function save(path, text)
  if len(text) > 65536 then return error(715, "configuration exceeds limit") end if
  parentDirectories(path)
  suffix = hex.encode(crypto.secureRandom(8))
  temporary = path + ".tmp-" + suffix
  data = bytes(text)
#if TARGET_OS == "windows"
  encrypted = protectBytes(data, false)
  fs.writeAllText(temporary, "MCB-DPAPI-1\n" + base64.toBase64(encrypted))
  if not atomicMove(temporary, path, 9) then
    fs.delete(temporary); return error(715, "cannot install encrypted configuration")
  end if
#else
  file = openFile(temporary, 131265, 384)
  if file < 0 then return error(715, "cannot create protected configuration") end if
  at = 0; ok = true
  while at < len(data)
    written = writeFile(file, nativeBytesPtr(data) + at, len(data) - at)
    if written <= 0 then ok = false; break end if
    at = at + written
  end while
  if syncFile(file) != 0 then ok = false end if
  closeFile(file)
  if not ok or atomicMove(temporary, path) != 0 then
    fs.delete(temporary); return error(715, "cannot install protected configuration")
  end if
  // A durable file followed by rename is not enough: persist the directory
  // entry too, so a crash cannot silently discard the new pairing identity.
  parent = "."; index = len(path) - 1
  while index >= 0
    if path[index] == "/" then
      if index == 0 then parent = "/" else parent = strings.substr(path, 0, index) end if
      break
    end if
    index = index - 1
  end while
  directory = openFile(parent, 589824, 0)
  if directory < 0 then return error(715, "cannot open configuration directory for synchronization") end if
  synced = syncFile(directory)
  closeFile(directory)
  if synced != 0 then return error(715, "cannot synchronize configuration directory") end if
#endif
  return true
end function

function load(path)
#if TARGET_OS == "windows"
  // Inspect and read through one handle, with the size bound before allocation.
  // FILE_SHARE_READ excludes concurrent writes/replacement while loading.
  file = openCredential(path, 2147483648, 1, 0, 3, 128, 0)
  if file == -1 or file == 0 then return error(715, "cannot open protected configuration") end if
  sizeBytes = bytes(8, 0)
  if not credentialSize(file, sizeBytes) then closeCredential(file); return error(715, "cannot inspect protected configuration") end if
  size = http.get64(sizeBytes, 0)
  if size < 12 or size > 100000 then closeCredential(file); return error(715, "invalid protected configuration size") end if
  raw = bytes(size, 0); at = 0; actual = bytes(4, 0)
  while at < size
    if not readCredential(file, nativeBytesPtr(raw) + at, size - at, actual, 0) then closeCredential(file); return error(715, "cannot read protected configuration") end if
    count = buffers.readU32LE(actual, 0)
    if count <= 0 or count > size - at then closeCredential(file); return error(715, "incomplete protected configuration") end if
    at = at + count
  end while
  closeCredential(file)
  text = decode(raw)
  if not strings.startsWith(text, "MCB-DPAPI-1\n") then return error(715, "expected DPAPI-protected configuration") end if
  data = base64.fromBase64(strings.substr(text, 12, len(text) - 12))
  if typeof(data) != "bytes" then return error(715, "invalid encrypted configuration") end if
  return decode(protectBytes(data, true))
#else
  file = openFile(path, 131072, 0)
  if file < 0 then return error(715, "cannot open configuration; run pair first") end if
  info = bytes(144, 0)
  if fileStat(file, info) != 0 then closeFile(file); return error(715, "cannot inspect configuration permissions") end if
  mode = buffers.readU32LE(info, 24); owner = buffers.readU32LE(info, 28)
  size = http.get64(info, 48)
  if (mode & 61440) != 32768 or (mode & 63) != 0 or owner != userId() then
    closeFile(file); return error(715, "configuration must be a regular file owned by you with mode 600")
  end if
  if size < 1 or size > 65536 then closeFile(file); return error(715, "invalid configuration size") end if
  data = bytes(size, 0); at = 0
  while at < size
    count = readFile(file, nativeBytesPtr(data) + at, size - at)
    if count <= 0 then closeFile(file); return error(715, "cannot read complete configuration") end if
    at = at + count
  end while
  closeFile(file)
  return decode(data)
#endif
end function
