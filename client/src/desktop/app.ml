// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Responsive native Windows shell. Networking runs only in an owned process;
// the window thread performs bounded pipe reads on WM_TIMER.
package desktop.app
import desktop.win32 as win
import desktop.worker as worker
import desktop.protocol as protocol
import desktop.autostart as autostart
import desktop.icons as icons
import bridge.storage as storage
import bridge.json as json
import bridge.transport as memory
import std.bytes as buffers
import std.ds.list as lists

const CLASS_NAME = "MiniCodeBridge.Desktop.v1"
const WINDOW_STYLE = 46792704
const EX_STYLE = 65536
const TRAY_MESSAGE = 32769
const SHOW_MESSAGE = 32770
const ID_START = 201
const ID_STOP = 202
const ID_CONFIG = 203
const ID_EXIT = 204
const ID_SAVE = 110
const ID_CLOSE = 111

struct Control
  handle
  x
  y
  width
  height
  heading
end struct

struct Desktop
  window = 0
  instance = 0
  mutex = 0
  config = ""
  executable = ""
  startup = ""
  dpi = 96
  font = 0
  headingFont = 0
  redIcon = 0
  greenIcon = 0
  largeRedIcon = 0
  largeGreenIcon = 0
  notify = bytes(976, 0)
  trayAdded = false
  taskbarMessage = 0
  exitMessage = 0
  controls = array(220, 0)
  layout = lists.List.new()
  child = void
  mode = ""
  busy = false
  desired = true
  online = false
  paired = false
  validConfig = false
  resultSeen = false
  resultOk = false
  resultMessage = ""
  connectionError = ""
  pendingAutostart = false
  configStarted = 0
  snapshotValue = void
  afterSnapshotMessage = ""
  status = "Nicht verbunden"
  initialized = false
  closing = false
end struct

uiState = void

function scaled(value)
  // DPI is integer; round rather than passing floating coordinates to FFI.
  return (value * uiState.dpi + 48) div 96
end function

function pixelSize(value)
  // Keep the result an integer for the Win32 extern ABI.
  return scaled(value)
end function

function control(className, label, style, exStyle, id, x, y, width, height, heading = false)
  handle = win.createWindow(exStyle, className, label, 1342177280 | style, pixelSize(x), pixelSize(y), pixelSize(width), pixelSize(height), uiState.window, id, uiState.instance, 0)
  if handle == 0 then return error(717, "Cannot create a native configuration control") end if
  if id > 0 then uiState.controls[id] = handle end if
  uiState.layout.add(Control(handle, x, y, width, height, heading))
  return handle
end function

function label(text, x, y, width, height = 24, heading = false)
  return control("STATIC", text, 0, 0, 0, x, y, width, height, heading)
end function

function edit(id, y, maximum, secret = false)
  style = 65536 | 128
  if secret then style = style | 32 end if
  handle = control("EDIT", "", style, 512, id, 230, y, 400, 28)
  win.sendMessage(handle, 197, maximum, 0)
  return handle
end function

function checked(id)
  return win.sendMessage(uiState.controls[id], 240, 0, 0) == 1
end function

function check(id, value)
  state = 0
  if value then state = 1 end if
  win.sendMessage(uiState.controls[id], 241, state, 0)
  return true
end function

function updateButtons()
  if not uiState.initialized then return true end if
  win.enableWindow(uiState.controls[ID_SAVE], not uiState.busy and uiState.validConfig)
  win.enableWindow(uiState.controls[ID_START], not uiState.busy and typeof(uiState.child) == "void")
  win.enableWindow(uiState.controls[ID_STOP], not uiState.busy and (uiState.desired or typeof(uiState.child) != "void"))
  for each id in [101, 102, 103, 104, 105, 106, 107, 108, 109, 115, 116, 117, 118]
    win.enableWindow(uiState.controls[id], not uiState.busy and uiState.validConfig)
  end for
  if not uiState.paired then win.enableWindow(uiState.controls[107], false) end if
  return true
end function

function notify(operation)
  if uiState.window == 0 or uiState.redIcon == 0 then return false end if
  data = uiState.notify
  buffers.fill(data, 0)
  buffers.writeU32LE(data, 0, 976); memory.put64(data, 8, uiState.window)
  buffers.writeU32LE(data, 16, 1); buffers.writeU32LE(data, 20, 135)
  buffers.writeU32LE(data, 24, TRAY_MESSAGE)
  icon = uiState.redIcon
  tip = "MiniCodeBridge – " + uiState.status
  if uiState.online then icon = uiState.greenIcon end if
  memory.put64(data, 32, icon)
  text = win.wide(tip)
  count = len(text)
  if count > 254 then count = 254 end if
  index = 0
  while index < count
    data[40 + index] = text[index]; index = index + 1
  end while
  ok = win.notifyIcon(operation, data)
  if operation == 0 then
    uiState.trayAdded = ok
    if ok then
      buffers.writeU32LE(data, 816, 4)
      win.notifyIcon(4, data)
    end if
  else if operation == 2 then uiState.trayAdded = false
  else if not ok then uiState.trayAdded = false end if
  return ok
end function

function setStatus(state, text)
  uiState.online = state == "connected"
  uiState.status = text
  if uiState.initialized then
    win.setText(uiState.controls[112], text)
    small = uiState.redIcon; large = uiState.largeRedIcon
    if uiState.online then small = uiState.greenIcon; large = uiState.largeGreenIcon end if
    win.sendMessage(uiState.window, 128, 0, small)
    win.sendMessage(uiState.window, 128, 1, large)
    win.sendMessage(uiState.controls[114], 368, large, 0)
  end if
  if uiState.trayAdded then notify(1) end if
  updateButtons()
  return true
end function

function showConfiguration()
  win.showWindow(uiState.window, 9)
  win.setForeground(uiState.window)
  win.setFocus(uiState.controls[101])
  return true
end function

function fail(message, connectionError = false)
  // Invalid form input must not turn a still-connected worker's lamp red.
  if connectionError then setStatus("error", "Fehler – Konfiguration prüfen") end if
  win.setText(uiState.controls[113], message)
  showConfiguration()
  return false
end function

function snapshot()
  // DPAPI and even a custom UNC path are read in the owned worker. A stalled
  // filesystem cannot block the window procedure or its cancellation timer.
  uiState.busy = true; uiState.mode = "snapshot"; uiState.validConfig = false
  uiState.snapshotValue = void; uiState.configStarted = win.tickCount()
  result = try(worker.start(uiState.executable, "desktop-snapshot", uiState.config, ""))
  if typeof(result) == "error" then
    uiState.busy = false; uiState.desired = false; return fail(result.message, true)
  end if
  uiState.child = result
  setStatus("disconnected", "Konfiguration wird gelesen")
  return true
end function

function finishSnapshot(code)
  uiState.busy = false
  if code != 0 or typeof(uiState.snapshotValue) == "void" then
    uiState.validConfig = false; uiState.desired = false
    return fail("Konfiguration nicht lesbar. Geschützte Datei wiederherstellen oder mit --config einen neuen absoluten Pfad starten. Start versucht das Lesen erneut.", true)
  end if
  object = uiState.snapshotValue; uiState.snapshotValue = void
  uiState.validConfig = true
  uiState.paired = json.get(object, "paired") == true
  for each entry in [[101, "server_url"], [102, "opencode_url"], [103, "device_name"], [104, "password_env"], [117, "codex_executable"], [118, "codex_socket"]]
    text = json.get(object, entry[1])
    if typeof(text) != "string" then text = "" end if
    win.setText(uiState.controls[entry[0]], text)
  end for
  win.setText(uiState.controls[105], ""); win.setText(uiState.controls[106], "")
  check(107, false); check(108, false)
  check(115, json.get(object, "opencode_enabled") != false)
  check(116, json.get(object, "codex_enabled") == true)
  if len(win.text(uiState.controls[117])) == 0 then win.setText(uiState.controls[117], "codex") end if
  check(109, autostart.enabled(uiState.startup))
  hint = "Passwort bleibt lokal. Eine gesetzte Umgebungsvariable hat Vorrang."
  if json.get(object, "password_saved") == true then hint = "Lokales Passwort ist geschützt gespeichert. Leer lassen = beibehalten." end if
  if not uiState.paired then hint = "Noch nicht gekoppelt. Portal, mindestens einen Dienst und Kopplungscode eintragen." end if
  if len(uiState.afterSnapshotMessage) > 0 then hint = uiState.afterSnapshotMessage; uiState.afterSnapshotMessage = "" end if
  win.setText(uiState.controls[113], hint)
  updateButtons()
  if uiState.desired then startConnection() else setStatus("disconnected", "Gestoppt") end if
  return true
end function

function stopConnection(requested)
  if typeof(uiState.child) != "void" then worker.close(uiState.child); uiState.child = void end if
  if requested then uiState.desired = false end if
  setStatus("disconnected", "Gestoppt")
  return true
end function

function startConnection()
  if uiState.busy or typeof(uiState.child) != "void" then return true end if
  uiState.desired = true
  if not uiState.validConfig then return snapshot() end if
  if not uiState.paired then
    setStatus("disconnected", "Konfiguration erforderlich")
    showConfiguration(); return true
  end if
  result = try(worker.start(uiState.executable, "connect", uiState.config, ""))
  if typeof(result) == "error" then uiState.desired = false; return fail(result.message, true) end if
  uiState.child = result
  uiState.mode = "connect"
  uiState.connectionError = ""
  // A new accepted attempt replaces the old failure hint. Failed launches
  // retain their actual error instead of appearing to have started.
  win.setText(uiState.controls[113], "Die gespeicherte Kopplung wird mit dem Portal verbunden.")
  setStatus("connecting", "Verbindung wird aufgebaut")
  return true
end function

function saveConfiguration()
  if uiState.busy or not uiState.validConfig then return true end if
  server = win.text(uiState.controls[101]); opencode = win.text(uiState.controls[102])
  name = win.text(uiState.controls[103]); environment = win.text(uiState.controls[104])
  password = win.text(uiState.controls[105]); code = win.text(uiState.controls[106])
  repair = checked(107); action = "keep"
  opencodeEnabled = checked(115); codexEnabled = checked(116)
  executable = win.text(uiState.controls[117]); socket = win.text(uiState.controls[118])
  if checked(108) then action = "clear" else if len(password) > 0 then action = "set" end if
  if checked(108) and len(password) > 0 then return fail("Passwort eingeben oder Löschen auswählen, nicht beides.") end if
  if len(server) == 0 or (opencodeEnabled and len(opencode) == 0) then return fail("Portal-URL und die URL des aktivierten OpenCode-Dienstes sind erforderlich.") end if
  if not opencodeEnabled and not codexEnabled then return fail("Mindestens OpenCode oder Codex aktivieren.") end if
  if codexEnabled and len(executable) == 0 then return fail("Codex-Programm oder absoluten Pfad zu codex.exe eintragen.") end if
  if (not uiState.paired or repair) and len(code) == 0 then return fail("Für eine neue Kopplung ist ein aktueller Portal-Kopplungscode erforderlich.") end if
  if uiState.paired and not repair and len(code) > 0 then return fail("Zum Ersetzen der vorhandenen Kopplung bitte „Neu koppeln“ auswählen.") end if
  replace = "false"
  if repair then replace = "true" end if
  oc = "false"; cx = "false"
  if opencodeEnabled then oc = "true" end if
  if codexEnabled then cx = "true" end if
  payload = "{\"server_url\":" + json.quote(server) + ",\"opencode_url\":" + json.quote(opencode) + ",\"device_name\":" + json.quote(name) + ",\"password_env\":" + json.quote(environment) + ",\"local_password\":" + json.quote(password) + ",\"password_action\":" + json.quote(action) + ",\"pairing_code\":" + json.quote(code) + ",\"repair\":" + replace + ",\"opencode_enabled\":" + oc + ",\"codex_enabled\":" + cx + ",\"codex_executable\":" + json.quote(executable) + ",\"codex_socket\":" + json.quote(socket) + "}\n"
  if len(payload) > 16384 then return fail("Die Konfiguration ist zu groß. Bitte Eingaben kürzen.") end if
  uiState.pendingAutostart = checked(109)
  // Keep the user's Start/Stop intent but stop before replacing configuration.
  stopConnection(false)
  uiState.busy = true; uiState.resultSeen = false; uiState.resultOk = false; uiState.resultMessage = ""
  uiState.mode = "config"
  result = try(worker.start(uiState.executable, "desktop-config", uiState.config, payload))
  // Secrets never become process command-line arguments or a desktop log.
  payload = ""; password = ""; code = ""
  win.setText(uiState.controls[105], ""); win.setText(uiState.controls[106], "")
  if typeof(result) == "error" then uiState.busy = false; uiState.desired = false; return fail(result.message, true) end if
  uiState.child = result
  uiState.configStarted = win.tickCount()
  setStatus("disconnected", "Konfiguration wird gespeichert")
  win.setText(uiState.controls[113], "Bitte warten. Die Konfiguration wird sicher gespeichert.")
  return true
end function

function finishConfiguration(code)
  uiState.busy = false
  if not uiState.resultSeen or not uiState.resultOk or code != 0 then
    uiState.desired = false
    message = "Konfiguration konnte nicht gespeichert werden. Verbindung bleibt gestoppt."
    if uiState.resultSeen and len(uiState.resultMessage) > 0 then message = uiState.resultMessage end if
    return fail(message, true)
  end if
  result = try(autostart.save(uiState.pendingAutostart, uiState.startup))
  if typeof(result) == "error" then
    uiState.afterSnapshotMessage = "Konfiguration gespeichert; Windows-Autostart konnte nicht aktualisiert werden."
    showConfiguration()
  else
    uiState.afterSnapshotMessage = "Konfiguration gespeichert. Die bestehende Kopplung bleibt bei normalen Änderungen erhalten."
  end if
  return snapshot()
end function

function tick()
  if uiState.closing then return true end if
  if not uiState.trayAdded then notify(0) end if
  if typeof(uiState.child) == "void" then return true end if
  if uiState.busy and win.tickCount() - uiState.configStarted > 60000 then
    stopConnection(true); uiState.busy = false
    if uiState.mode == "snapshot" then
      uiState.validConfig = false
      return fail("Zeitlimit beim Lesen der Konfiguration. Speicherort und Zugriffsrechte prüfen; Start versucht das Lesen erneut.", true)
    end if
    return fail("Zeitlimit beim Speichern oder Koppeln. Verbindung bleibt gestoppt. Vor erneutem Koppeln den Gerätestatus im Portal prüfen.", true)
  end if
  events = try(worker.poll(uiState.child))
  if typeof(events) == "error" then
    stopConnection(true); uiState.busy = false; return fail(events.message)
  end if
  for each event in events
    if event[0] == "state" and not uiState.busy then
      if event[1] == "connected" then
        uiState.connectionError = ""
        setStatus("connected", "Verbunden")
        win.setText(uiState.controls[113], "Die Verbindung wurde vom Portal bestätigt.")
      else if event[1] == "connecting" then
        uiState.connectionError = ""
        setStatus("connecting", "Verbindung wird aufgebaut")
        win.setText(uiState.controls[113], "Die gespeicherte Kopplung wird mit dem Portal verbunden.")
      else if event[1] == "disconnected" then
        setStatus("disconnected", "Getrennt – erneuter Verbindungsversuch")
        win.setText(uiState.controls[113], "Die Verbindung wurde unterbrochen. Der Connector versucht sie erneut aufzubauen.")
      else
        uiState.connectionError = event[2]
        if len(uiState.connectionError) == 0 then uiState.connectionError = "Die Verbindung zum Portal ist fehlgeschlagen." end if
        setStatus("error", "Verbindungsfehler")
        // Defer opening the window until the failed worker has been closed.
        win.setText(uiState.controls[113], uiState.connectionError)
      end if
    else if event[0] == "result" and uiState.mode == "config" then
      uiState.resultSeen = true; uiState.resultOk = event[1]; uiState.resultMessage = event[2]
    else if event[0] == "snapshot" and uiState.mode == "snapshot" then
      uiState.snapshotValue = event[1]
    end if
  end for
  if uiState.child.ended then
    code = uiState.child.code
    worker.close(uiState.child); uiState.child = void
    if uiState.mode == "snapshot" then finishSnapshot(code)
    else if uiState.mode == "config" then finishConfiguration(code)
    else
      uiState.desired = false
      if code != 0 or len(uiState.connectionError) > 0 then
        message = uiState.connectionError
        if len(message) == 0 then message = "Der Connector wurde mit Fehlercode " + code + " beendet. Start versucht die Verbindung erneut." end if
        fail(message, true)
      else
        setStatus("disconnected", "Verbindung beendet – Start zum Wiederverbinden")
      end if
    end if
  end if
  return true
end function

function menu()
  popup = win.createMenu()
  if popup == 0 then return false end if
  startFlags = 0; stopFlags = 0
  if uiState.busy or typeof(uiState.child) != "void" then startFlags = 1 end if
  if uiState.busy or (not uiState.desired and typeof(uiState.child) == "void") then stopFlags = 1 end if
  win.appendMenu(popup, 1, 0, uiState.status)
  win.appendMenu(popup, 2048, 0, "")
  win.appendMenu(popup, startFlags, ID_START, "Start")
  win.appendMenu(popup, stopFlags, ID_STOP, "Stop")
  win.appendMenu(popup, 0, ID_CONFIG, "Konfiguration")
  win.appendMenu(popup, 2048, 0, "")
  win.appendMenu(popup, 0, ID_EXIT, "Beenden")
  point = bytes(8, 0); win.cursorPosition(point)
  win.setForeground(uiState.window)
  selected = win.trackMenu(popup, 258, win.signed32(buffers.readU32LE(point, 0)), win.signed32(buffers.readU32LE(point, 4)), 0, uiState.window, 0)
  win.destroyMenu(popup)
  win.postMessage(uiState.window, 0, 0, 0)
  win.notifyIcon(3, uiState.notify)
  if selected > 0 then command(selected) end if
  return true
end function

function command(id)
  if id == ID_START then return startConnection() end if
  if id == ID_STOP and not uiState.busy then return stopConnection(true) end if
  if id == ID_CONFIG then return showConfiguration() end if
  if id == ID_SAVE then return saveConfiguration() end if
  if id == ID_CLOSE then win.showWindow(uiState.window, 0); return true end if
  if id == ID_EXIT then win.destroyWindow(uiState.window); return true end if
  return true
end function

function fontsAndIcons()
  font = win.createFont(-pixelSize(14), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")
  heading = win.createFont(-pixelSize(23), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, "Segoe UI")
  if font == 0 or heading == 0 then return error(717, "Cannot create native UI font") end if
  for each item in uiState.layout.toArray()
    selected = font
    if item.heading then selected = heading end if
    win.sendMessage(item.handle, 48, selected, 1)
    win.setPosition(item.handle, 0, pixelSize(item.x), pixelSize(item.y), pixelSize(item.width), pixelSize(item.height), 20)
  end for
  if uiState.font != 0 then win.deleteObject(uiState.font) end if
  if uiState.headingFont != 0 then win.deleteObject(uiState.headingFont) end if
  uiState.font = font; uiState.headingFont = heading
  size = win.metricForDpi(49, uiState.dpi)
  red = icons.create(uiState.instance, size, false); green = icons.create(uiState.instance, size, true)
  largeRed = icons.create(uiState.instance, pixelSize(32), false); largeGreen = icons.create(uiState.instance, pixelSize(32), true)
  old = [uiState.redIcon, uiState.greenIcon, uiState.largeRedIcon, uiState.largeGreenIcon]
  uiState.redIcon = red; uiState.greenIcon = green; uiState.largeRedIcon = largeRed; uiState.largeGreenIcon = largeGreen
  state = "disconnected"
  if uiState.online then state = "connected" end if
  setStatus(state, uiState.status)
  for each icon in old
    if icon != 0 then win.destroyIcon(icon) end if
  end for
  return true
end function

function cleanup()
  if uiState.closing then return true end if
  uiState.closing = true
  win.killTimer(uiState.window, 1)
  if uiState.trayAdded then notify(2) end if
  if typeof(uiState.child) != "void" then worker.close(uiState.child); uiState.child = void end if
  for each icon in [uiState.redIcon, uiState.greenIcon, uiState.largeRedIcon, uiState.largeGreenIcon]
    if icon != 0 then win.destroyIcon(icon) end if
  end for
  if uiState.font != 0 then win.deleteObject(uiState.font) end if
  if uiState.headingFont != 0 then win.deleteObject(uiState.headingFont) end if
  if uiState.mutex != 0 then win.closeHandle(uiState.mutex); uiState.mutex = 0 end if
  win.quit(0)
  return true
end function

function windowMessage(window, message, wparam, lparam)
  if typeof(uiState) == "void" then return win.defaultWindow(window, message, wparam, lparam) end if
  if message == 2 then cleanup(); return 0 end if
  if message == 17 then return 1 end if
  if message == 22 and wparam != 0 then win.destroyWindow(window); return 0 end if
  if message == 16 then win.showWindow(window, 0); return 0 end if
  if message == 5 and wparam == 1 then win.showWindow(window, 0); return 0 end if
  if not uiState.initialized then return win.defaultWindow(window, message, wparam, lparam) end if
  if message == uiState.exitMessage then win.destroyWindow(window); return 0 end if
  if message == uiState.taskbarMessage then uiState.trayAdded = false; notify(0); return 0 end if
  if message == SHOW_MESSAGE then showConfiguration(); return 0 end if
  if message == 273 then command(wparam & 65535); return 0 end if
  if message == 275 and wparam == 1 then tick(); return 0 end if
  if message == TRAY_MESSAGE then
    event = lparam & 65535
    if event == 123 or event == 517 then menu()
    else if event == 515 or event == 1024 or event == 1025 then showConfiguration() end if
    return 0
  end if
  if message == 736 then
    uiState.dpi = wparam & 65535
    rect = bytes(16, 0); memory.copyNative(rect, lparam, 16)
    left = win.signed32(buffers.readU32LE(rect, 0)); top = win.signed32(buffers.readU32LE(rect, 4))
    right = win.signed32(buffers.readU32LE(rect, 8)); bottom = win.signed32(buffers.readU32LE(rect, 12))
    fontsAndIcons()
    win.setPosition(window, 0, left, top, right - left, bottom - top, 20)
    return 0
  end if
  return win.defaultWindow(window, message, wparam, lparam)
end function

function windowProcedure(window, message, wparam, lparam)
  result = try(windowMessage(window, message, wparam, lparam))
  if typeof(result) == "error" then
    if typeof(uiState) != "void" and uiState.initialized and not uiState.closing then
      uiState.online = false
      if typeof(uiState.child) != "void" then worker.close(uiState.child); uiState.child = void end if
      uiState.busy = false; uiState.desired = false
      operation = "Oberfläche"
      if message == 273 then
        id = wparam & 65535
        if id == ID_SAVE then operation = "Speichern"
        else if id == ID_START then operation = "Start"
        else if id == ID_STOP then operation = "Stop" end if
      else if message == 275 then operation = "Status aktualisieren" end if
      code = "unbekannt"
      if typeof(result.code) == "int" then code = "" + result.code end if
      // Runtime messages can contain input values. Expose only a numeric code
      // and an operation chosen here, never the form or exception contents.
      fail("Desktop-Fehler (Code " + code + ", " + operation + "). Verbindung wurde gestoppt.", true)
    end if
    return 0
  end if
  return result
end function

function createControls()
  label("MiniCodeBridge", 24, 19, 400, 34, true)
  control("STATIC", "", 3, 0, 114, 24, 66, 32, 32)
  control("STATIC", "Nicht verbunden", 0, 0, 112, 68, 67, 400, 26)
  control("BUTTON", "Start", 65536, 0, ID_START, 474, 64, 74, 30)
  control("BUTTON", "Stop", 65536, 0, ID_STOP, 556, 64, 74, 30)
  label("Grün: Verbindung vom Portal bestätigt. Rot: nicht verbunden.", 24, 104, 606, 23)
  label("Portal (HTTPS)", 24, 138, 198); edit(101, 133, 2048)
  control("BUTTON", "OpenCode aktivieren", 65539, 0, 115, 24, 166, 198, 28); edit(102, 165, 2048)
  label("Gerätename (bei Kopplung)", 24, 202, 198); edit(103, 197, 128)
  label("Passwort-Umgebungsvariable", 24, 234, 204); edit(104, 229, 128)
  label("Lokales Passwort (optional)", 24, 266, 198); edit(105, 261, 2048, true)
  control("BUTTON", "Gespeichertes Passwort löschen", 65539, 0, 108, 230, 293, 400, 25)
  label("Kopplungscode", 24, 330, 198); edit(106, 325, 256, true)
  control("BUTTON", "Neu koppeln (ersetzt Geräteidentität)", 65539, 0, 107, 230, 357, 400, 25)
  control("BUTTON", "Codex / ChatGPT aktivieren", 65539, 0, 116, 24, 391, 606, 26)
  label("Codex-Programm / exe", 24, 428, 198); edit(117, 423, 2048)
  label("Codex-Socket (optional)", 24, 460, 198); edit(118, 455, 2048)
  control("BUTTON", "Bei Windows-Anmeldung starten", 65539, 0, 109, 24, 491, 606, 26)
  control("STATIC", "", 0, 0, 113, 24, 527, 606, 48)
  control("BUTTON", "Speichern", 65537, 0, ID_SAVE, 382, 585, 120, 34)
  control("BUTTON", "Schließen", 65536, 0, ID_CLOSE, 514, 585, 116, 34)
  label("Schließen oder Minimieren lässt die App im Infobereich weiterlaufen.", 24, 633, 606, 24)
  return true
end function

function run(args)
  global uiState
  uiState = Desktop()
  uiState.instance = win.moduleHandle(0)
  uiState.executable = win.executablePath()
  uiState.config = storage.defaultPath()
  if len(args) > 0 then
    if len(args) != 2 or args[0] != "--config" then return error(717, "Usage: minicodebridge.exe [--config FILE]") end if
    uiState.config = args[1]
    // Relative settings would change with the shortcut or logon directory.
    if not protocol.absoluteConfigPath(uiState.config) then return error(717, "Desktop --config must be an absolute Windows file path") end if
  end if
  uiState.startup = protocol.startupCommand(uiState.executable, uiState.config, storage.defaultPath())
  uiState.mutex = win.createMutex(0, false, "Global\\MiniCodeBridge.Desktop." + win.userSid())
  existing = win.lastError() == 183
  if uiState.mutex == 0 then return error(717, "Cannot reserve this user's desktop instance") end if
  if existing then
    window = win.findWindow(CLASS_NAME, 0)
    if window != 0 then win.postMessage(window, SHOW_MESSAGE, 0, 0) end if
    win.closeHandle(uiState.mutex); uiState.mutex = 0
    return 0
  end if
  win.setDpiContext(-4)
  uiState.dpi = win.dpiForSystem()
  uiState.taskbarMessage = win.registerMessage("TaskbarCreated")
  uiState.exitMessage = win.registerMessage("MiniCodeBridge.Desktop.Exit.v1")
  if uiState.taskbarMessage == 0 or uiState.exitMessage == 0 then return error(717, "Cannot register desktop shell messages") end if
  className = win.wide(CLASS_NAME)
  data = bytes(80, 0); buffers.writeU32LE(data, 0, 80)
  memory.put64(data, 8, nativeCallback(windowProcedure, "wndproc"))
  memory.put64(data, 24, uiState.instance); memory.put64(data, 40, win.loadCursor(0, 32512))
  memory.put64(data, 48, 16); memory.put64(data, 64, nativeBytesPtr(className))
  if win.registerClass(data) == 0 then return error(717, "Cannot register native configuration window") end if
  rect = bytes(16, 0); buffers.writeU32LE(rect, 8, pixelSize(654)); buffers.writeU32LE(rect, 12, pixelSize(672))
  win.adjustRect(rect, WINDOW_STYLE, false, EX_STYLE, uiState.dpi)
  width = win.signed32(buffers.readU32LE(rect, 8)) - win.signed32(buffers.readU32LE(rect, 0))
  height = win.signed32(buffers.readU32LE(rect, 12)) - win.signed32(buffers.readU32LE(rect, 4))
  uiState.window = win.createWindow(EX_STYLE, CLASS_NAME, "MiniCodeBridge – Konfiguration", WINDOW_STYLE, -2147483648, -2147483648, width, height, 0, 0, uiState.instance, 0)
  if uiState.window == 0 then return error(717, "Cannot create native configuration window") end if
  uiState.dpi = win.dpiForWindow(uiState.window)
  createControls()
  uiState.initialized = true
  fontsAndIcons()
  added = notify(0)
  if win.setTimer(uiState.window, 1, 200, 0) == 0 then return error(717, "Cannot start desktop status timer") end if
  snapshot()
  if not added then showConfiguration() end if
  message = bytes(48, 0)
  while true
    result = win.getMessage(message, 0, 0, 0)
    if result == 0 then break end if
    if result == -1 then cleanup(); return error(717, "Windows message loop failed") end if
    handled = false
    if win.isVisible(uiState.window) then
      if buffers.readU32LE(message, 8) == 256 and memory.get64(message, 16) == 27 then
        win.showWindow(uiState.window, 0); handled = true
      else
        handled = win.isDialogMessage(uiState.window, message)
      end if
    end if
    if not handled then win.translateMessage(message); win.dispatchMessage(message) end if
  end while
  return 0
end function

function entry(args)
  result = try(run(args))
  if typeof(result) == "error" then
    win.messageBox(0, result.message, "MiniCodeBridge", 16)
    if typeof(uiState) != "void" then cleanup() end if
    return 1
  end if
  return result
end function
