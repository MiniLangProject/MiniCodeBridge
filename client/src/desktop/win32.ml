// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Explicit Win64 layouts; Windows 10 version 1703 or newer (per-monitor DPI v2).
package desktop.win32
import std.bytes as buffers
import bridge.transport as memory

extern function moduleHandle(name as ptr) from "kernel32.dll" symbol "GetModuleHandleW" returns ptr
extern function moduleFileName(module as ptr, name as bytes, count as u32) from "kernel32.dll" symbol "GetModuleFileNameW" returns u32
extern function lastError() from "kernel32.dll" symbol "GetLastError" returns u32
extern function tickCount() from "kernel32.dll" symbol "GetTickCount64" returns u64
extern function closeHandle(handle as ptr) from "kernel32.dll" symbol "CloseHandle" returns bool
extern function currentProcess() from "kernel32.dll" symbol "GetCurrentProcess" returns ptr
extern function freeLocal(pointer as ptr) from "kernel32.dll" symbol "LocalFree" returns ptr
extern function createMutex(attributes as ptr, owned as bool, name as wstr) from "kernel32.dll" symbol "CreateMutexW" returns ptr
extern function wideLength(value as ptr) from "kernel32.dll" symbol "lstrlenW" returns i32
extern function toWide(codePage as u32, flags as u32, text as cstr, count as i32, output as bytes, capacity as i32) from "kernel32.dll" symbol "MultiByteToWideChar" returns i32
extern function openToken(process as ptr, access as u32, output as bytes) from "advapi32.dll" symbol "OpenProcessToken" returns bool
extern function tokenInformation(token as ptr, kind as u32, output as bytes, capacity as u32, needed as bytes) from "advapi32.dll" symbol "GetTokenInformation" returns bool
extern function sidToString(sid as ptr, output as bytes) from "advapi32.dll" symbol "ConvertSidToStringSidW" returns bool

extern function registerClass(data as bytes) from "user32.dll" symbol "RegisterClassExW" returns u32
extern function createWindow(exStyle as u32, className as wstr, title as wstr, style as u32, x as i32, y as i32, width as i32, height as i32, parent as ptr, menu as ptr, instance as ptr, parameter as ptr) from "user32.dll" symbol "CreateWindowExW" returns ptr
extern function defaultWindow(window as ptr, message as u32, wparam as ptr, lparam as ptr) from "user32.dll" symbol "DefWindowProcW" returns ptr
extern function destroyWindow(window as ptr) from "user32.dll" symbol "DestroyWindow" returns bool
extern function showWindow(window as ptr, command as i32) from "user32.dll" symbol "ShowWindow" returns bool
extern function setForeground(window as ptr) from "user32.dll" symbol "SetForegroundWindow" returns bool
extern function setFocus(window as ptr) from "user32.dll" symbol "SetFocus" returns ptr
extern function isVisible(window as ptr) from "user32.dll" symbol "IsWindowVisible" returns bool
extern function enableWindow(window as ptr, enabled as bool) from "user32.dll" symbol "EnableWindow" returns bool
extern function setText(window as ptr, value as wstr) from "user32.dll" symbol "SetWindowTextW" returns bool
extern function getText(window as ptr, output as bytes, count as i32) from "user32.dll" symbol "GetWindowTextW" returns i32
extern function getTextLength(window as ptr) from "user32.dll" symbol "GetWindowTextLengthW" returns i32
extern function sendMessage(window as ptr, message as u32, wparam as ptr, lparam as ptr) from "user32.dll" symbol "SendMessageW" returns ptr
extern function postMessage(window as ptr, message as u32, wparam as ptr, lparam as ptr) from "user32.dll" symbol "PostMessageW" returns bool
extern function getMessage(message as bytes, window as ptr, minimum as u32, maximum as u32) from "user32.dll" symbol "GetMessageW" returns i32
extern function translateMessage(message as bytes) from "user32.dll" symbol "TranslateMessage" returns bool
extern function dispatchMessage(message as bytes) from "user32.dll" symbol "DispatchMessageW" returns ptr
extern function isDialogMessage(window as ptr, message as bytes) from "user32.dll" symbol "IsDialogMessageW" returns bool
extern function quit(code as i32) from "user32.dll" symbol "PostQuitMessage" returns void
extern function findWindow(className as wstr, title as ptr) from "user32.dll" symbol "FindWindowW" returns ptr
extern function registerMessage(name as wstr) from "user32.dll" symbol "RegisterWindowMessageW" returns u32
extern function setTimer(window as ptr, id as ptr, interval as u32, callback as ptr) from "user32.dll" symbol "SetTimer" returns ptr
extern function killTimer(window as ptr, id as ptr) from "user32.dll" symbol "KillTimer" returns bool
extern function loadCursor(instance as ptr, name as ptr) from "user32.dll" symbol "LoadCursorW" returns ptr
extern function messageBox(window as ptr, text as wstr, title as wstr, kind as u32) from "user32.dll" symbol "MessageBoxW" returns i32
extern function setPosition(window as ptr, after as ptr, x as i32, y as i32, width as i32, height as i32, flags as u32) from "user32.dll" symbol "SetWindowPos" returns bool
extern function adjustRect(rect as bytes, style as u32, menu as bool, exStyle as u32, dpi as u32) from "user32.dll" symbol "AdjustWindowRectExForDpi" returns bool
extern function setDpiContext(context as ptr) from "user32.dll" symbol "SetProcessDpiAwarenessContext" returns bool
extern function dpiForSystem() from "user32.dll" symbol "GetDpiForSystem" returns u32
extern function dpiForWindow(window as ptr) from "user32.dll" symbol "GetDpiForWindow" returns u32
extern function metricForDpi(index as i32, dpi as u32) from "user32.dll" symbol "GetSystemMetricsForDpi" returns i32
extern function createMenu() from "user32.dll" symbol "CreatePopupMenu" returns ptr
extern function appendMenu(menu as ptr, flags as u32, id as ptr, label as wstr) from "user32.dll" symbol "AppendMenuW" returns bool
extern function trackMenu(menu as ptr, flags as u32, x as i32, y as i32, reserved as i32, owner as ptr, rect as ptr) from "user32.dll" symbol "TrackPopupMenu" returns u32
extern function destroyMenu(menu as ptr) from "user32.dll" symbol "DestroyMenu" returns bool
extern function cursorPosition(point as bytes) from "user32.dll" symbol "GetCursorPos" returns bool
extern function notifyIcon(operation as u32, data as bytes) from "shell32.dll" symbol "Shell_NotifyIconW" returns bool
extern function createIcon(instance as ptr, width as i32, height as i32, planes as u32, bits as u32, mask as bytes, pixels as bytes) from "user32.dll" symbol "CreateIcon" returns ptr
extern function destroyIcon(icon as ptr) from "user32.dll" symbol "DestroyIcon" returns bool
extern function createFont(height as i32, width as i32, escapement as i32, orientation as i32, weight as i32, italic as u32, underline as u32, strikeout as u32, charset as u32, outPrecision as u32, clipPrecision as u32, quality as u32, pitch as u32, family as wstr) from "gdi32.dll" symbol "CreateFontW" returns ptr
extern function deleteObject(object as ptr) from "gdi32.dll" symbol "DeleteObject" returns bool

extern function createPipe(read as bytes, write as bytes, security as bytes, size as u32) from "kernel32.dll" symbol "CreatePipe" returns bool
extern function pipeInformation(pipe as ptr, flags as bytes, outgoing as bytes, incoming as bytes, instances as ptr) from "kernel32.dll" symbol "GetNamedPipeInfo" returns bool
extern function setHandleInformation(handle as ptr, mask as u32, flags as u32) from "kernel32.dll" symbol "SetHandleInformation" returns bool
extern function createProcess(application as wstr, command as bytes, processSecurity as ptr, threadSecurity as ptr, inherit as bool, flags as u32, environment as ptr, directory as ptr, startup as bytes, information as bytes) from "kernel32.dll" symbol "CreateProcessW" returns bool
extern function createJob(attributes as ptr, name as ptr) from "kernel32.dll" symbol "CreateJobObjectW" returns ptr
extern function setJobInformation(job as ptr, kind as i32, information as bytes, length as u32) from "kernel32.dll" symbol "SetInformationJobObject" returns bool
extern function assignJob(job as ptr, process as ptr) from "kernel32.dll" symbol "AssignProcessToJobObject" returns bool
extern function terminateProcess(process as ptr, code as u32) from "kernel32.dll" symbol "TerminateProcess" returns bool
extern function resumeThread(thread as ptr) from "kernel32.dll" symbol "ResumeThread" returns u32
extern function peekPipe(pipe as ptr, buffer as ptr, size as u32, read as ptr, available as bytes, remaining as ptr) from "kernel32.dll" symbol "PeekNamedPipe" returns bool
extern function readFile(file as ptr, data as bytes, size as u32, read as bytes, overlapped as ptr) from "kernel32.dll" symbol "ReadFile" returns bool
extern function writeFile(file as ptr, data as bytes, size as u32, written as bytes, overlapped as ptr) from "kernel32.dll" symbol "WriteFile" returns bool
extern function waitFor(handle as ptr, milliseconds as u32) from "kernel32.dll" symbol "WaitForSingleObject" returns u32
extern function exitCode(process as ptr, output as bytes) from "kernel32.dll" symbol "GetExitCodeProcess" returns bool

extern function openRegistry(key as ptr, path as wstr, options as u32, access as u32, output as bytes) from "advapi32.dll" symbol "RegOpenKeyExW" returns i32
extern function createRegistry(key as ptr, path as wstr, reserved as u32, className as ptr, options as u32, access as u32, security as ptr, output as bytes, disposition as ptr) from "advapi32.dll" symbol "RegCreateKeyExW" returns i32
extern function queryRegistry(key as ptr, name as wstr, reserved as ptr, kind as bytes, data as bytes, size as bytes) from "advapi32.dll" symbol "RegQueryValueExW" returns i32
extern function setRegistry(key as ptr, name as wstr, reserved as u32, kind as u32, data as bytes, size as u32) from "advapi32.dll" symbol "RegSetValueExW" returns i32
extern function deleteRegistry(key as ptr, name as wstr) from "advapi32.dll" symbol "RegDeleteValueW" returns i32
extern function closeRegistry(key as ptr) from "advapi32.dll" symbol "RegCloseKey" returns i32

function wide(text)
  count = toWide(65001, 8, text, len(bytes(text)), void, 0)
  if count == 0 and len(text) > 0 then return error(717, "Cannot encode Windows text") end if
  result = bytes((count + 1) * 2, 0)
  if count > 0 and toWide(65001, 8, text, len(bytes(text)), result, count) != count then return error(717, "Cannot encode Windows text") end if
  return result
end function

function signed32(value)
  if value >= 2147483648 then return value - 4294967296 end if
  return value
end function

function text(window)
  count = getTextLength(window)
  if count < 0 or count > 4096 then return error(717, "Text field is too long") end if
  // MiniLang 1.3.20's inline decode16Z calls WideCharToMultiByte with a zero
  // input length for empty fields. Windows rejects that call, returning void
  // instead of "". Optional password/code fields must remain valid strings.
  if count == 0 then return "" end if
  data = bytes((count + 1) * 2, 0)
  copied = getText(window, data, count + 1)
  if copied < 0 or copied > count then return error(717, "Cannot read native text field") end if
  if copied == 0 then return "" end if
  value = buffers.decodeUtf16Z(data)
  if typeof(value) != "string" then return error(717, "Cannot decode native text field") end if
  return value
end function

function executablePath()
  data = bytes(65536, 0)
  length = moduleFileName(0, data, 32768)
  if length == 0 or length >= 32768 then return error(717, "Cannot locate application executable") end if
  return buffers.decodeUtf16Z(data)
end function

function userSid()
  output = bytes(8, 0)
  if not openToken(currentProcess(), 8, output) then return error(717, "Cannot identify current Windows user") end if
  token = memory.get64(output, 0); needed = bytes(4, 0)
  data = bytes(1024, 0)
  ok = tokenInformation(token, 1, data, 1024, needed)
  closeHandle(token)
  if not ok or not sidToString(memory.get64(data, 0), output) then return error(717, "Cannot identify current Windows user") end if
  pointer = memory.get64(output, 0); length = wideLength(pointer)
  if length < 1 or length > 256 then freeLocal(pointer); return error(717, "Invalid Windows user identity") end if
  result = bytes((length + 1) * 2, 0)
  memory.copyNative(result, pointer, len(result)); freeLocal(pointer)
  return buffers.decodeUtf16Z(result)
end function
