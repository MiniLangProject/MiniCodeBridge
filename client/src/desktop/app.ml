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
import bridge.agent as agent
import bridge.policy as policy
import std.bytes as buffers
import std.ds.list as lists
import std.string as strings

const CLASS_NAME = "MiniCodeBridge.Desktop.v1"
const WINDOW_STYLE = 113901568
const EX_STYLE = 65536
const TRAY_MESSAGE = 32769
const SHOW_MESSAGE = 32770
const ID_START = 201
const ID_STOP = 202
const ID_CONFIG = 203
const ID_EXIT = 204
const ID_SAVE = 110
const ID_CLOSE = 111
const ID_TABS = 120
const ID_OPENCODE_ADVANCED = 121
const ID_CODEX_ADVANCED = 122
const ID_PASSWORD_HINT = 123
const TCM_INSERTITEMW = 4926
const TCM_GETCURSEL = 4875
const TCM_SETCURSEL = 4876

extern function initializeCommonControls(data as bytes) from "comctl32.dll" symbol "InitCommonControlsEx" returns bool
extern function focusedWindow() from "user32.dll" symbol "GetFocus" returns ptr

struct Control
  handle
  x
  y
  width
  height
  heading
  page = -1
  detail = 0
  id = 0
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
  afterSnapshotFocus = 0
  page = 0
  buildingPage = -1
  opencodeAdvanced = false
  codexAdvanced = false
  passwordSaved = false
  settingsLoaded = false
  savedServer = ""
  errorField = 0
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

function control(className, label, style, exStyle, id, x, y, width, height, heading = false, detail = 0)
  handle = win.createWindow(exStyle, className, label, 1342177280 | style, pixelSize(x), pixelSize(y), pixelSize(width), pixelSize(height), uiState.window, id, uiState.instance, 0)
  if handle == 0 then return error(717, "Cannot create a native configuration control") end if
  if id > 0 then uiState.controls[id] = handle end if
  uiState.layout.add(Control(handle, x, y, width, height, heading, uiState.buildingPage, detail, id))
  return handle
end function

function label(text, x, y, width, height = 24, heading = false, detail = 0)
  return control("STATIC", text, 0, 0, 0, x, y, width, height, heading, detail)
end function

function edit(id, y, maximum, secret = false, detail = 0)
  style = 65536 | 128
  if secret then style = style | 32 end if
  handle = control("EDIT", "", style, 512, id, 36, y, 632, 28, false, detail)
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

function refreshSections()
  if not uiState.initialized then return true end if
  focused = focusedWindow(); moveFocus = false
  editable = not uiState.busy and uiState.validConfig
  for each item in uiState.layout.toArray()
    if item.page >= 0 then
      visible = item.page == uiState.page
      if item.detail == 1 then visible = visible and uiState.opencodeAdvanced end if
      if item.detail == 2 then visible = visible and uiState.codexAdvanced end if
      if item.detail == 3 then visible = visible and (not uiState.paired or checked(107)) end if
      if item.detail == 4 then visible = visible and uiState.paired end if
      if item.detail == 5 then visible = visible and not uiState.paired end if
      enabled = editable
      if item.page == 1 and item.id != 115 and item.id != ID_OPENCODE_ADVANCED and not checked(115) then enabled = false end if
      if item.page == 2 and item.id != 116 and item.id != ID_CODEX_ADVANCED and not checked(116) then enabled = false end if
      if item.id == 108 and not uiState.passwordSaved then enabled = false end if
      // An invalid preserved field can still be corrected while its service
      // stays disabled. Revealing it never enables a service or re-pairs.
      if item.id > 0 and item.id == uiState.errorField then enabled = editable end if
      if item.handle == focused and (not visible or not enabled) then moveFocus = true end if
      win.enableWindow(item.handle, enabled)
      show = 0
      if visible then show = 8 end if
      win.showWindow(item.handle, show)
    end if
  end for
  opencodeText = "Erweitert ▸"; codexText = "Erweitert ▸"
  if uiState.opencodeAdvanced then opencodeText = "Erweitert ▾" end if
  if uiState.codexAdvanced then codexText = "Erweitert ▾" end if
  win.setText(uiState.controls[ID_OPENCODE_ADVANCED], opencodeText)
  win.setText(uiState.controls[ID_CODEX_ADVANCED], codexText)
  if moveFocus then win.setFocus(uiState.controls[ID_TABS]) end if
  return true
end function

function selectPage(page)
  if page < 0 or page > 2 then return false end if
  uiState.page = page
  win.sendMessage(uiState.controls[ID_TABS], TCM_SETCURSEL, page, 0)
  return refreshSections()
end function

function revealField(id)
  if id == 104 then uiState.opencodeAdvanced = true end if
  if id == 118 then uiState.codexAdvanced = true end if
  // Re-pairing remains an explicit choice. A hidden pairing-code field must
  // not silently enable replacement of the existing identity.
  if id == 106 and uiState.paired and not checked(107) then id = 107 end if
  page = 0
  if id == 102 or id == 104 or id == 105 or id == 108 or id == 115 then page = 1 end if
  if id == 116 or id == 117 or id == 118 then page = 2 end if
  uiState.errorField = id
  selectPage(page)
  return id
end function

function updateButtons()
  if not uiState.initialized then return true end if
  canSave = not uiState.busy and uiState.validConfig
  canStart = not uiState.busy and typeof(uiState.child) == "void"
  canStop = not uiState.busy and (uiState.desired or typeof(uiState.child) != "void")
  focused = focusedWindow()
  win.enableWindow(uiState.controls[ID_SAVE], canSave)
  win.enableWindow(uiState.controls[ID_START], canStart)
  win.enableWindow(uiState.controls[ID_STOP], canStop)
  if (focused == uiState.controls[ID_SAVE] and not canSave) or (focused == uiState.controls[ID_START] and not canStart) or (focused == uiState.controls[ID_STOP] and not canStop) then win.setFocus(uiState.controls[ID_TABS]) end if
  refreshSections()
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

function showConfiguration(focus = 0)
  win.showWindow(uiState.window, 9)
  win.setForeground(uiState.window)
  if focus > 0 then win.setFocus(uiState.controls[focus])
  else win.setFocus(uiState.controls[ID_TABS]) end if
  return true
end function

function fail(message, connectionError = false, field = 0)
  // Invalid form input must not turn a still-connected worker's lamp red.
  if connectionError then setStatus("error", "Fehler – Konfiguration prüfen") end if
  win.setText(uiState.controls[113], message)
  if field > 0 then field = revealField(field) end if
  showConfiguration(field)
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
  uiState.passwordSaved = json.get(object, "password_saved") == true
  uiState.savedServer = json.get(object, "server_url")
  uiState.errorField = 0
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
  if not uiState.settingsLoaded then
    uiState.opencodeAdvanced = win.text(uiState.controls[104]) != "OPENCODE_PASSWORD"
    uiState.codexAdvanced = len(win.text(uiState.controls[118])) > 0
    uiState.settingsLoaded = true
  end if
  passwordHint = "Kein Passwort gespeichert."
  if uiState.passwordSaved then passwordHint = "Leer lassen, um das gespeicherte Passwort beizubehalten." end if
  win.setText(uiState.controls[ID_PASSWORD_HINT], passwordHint)
  hint = ""
  if len(uiState.afterSnapshotMessage) > 0 then hint = uiState.afterSnapshotMessage; uiState.afterSnapshotMessage = "" end if
  win.setText(uiState.controls[113], hint)
  updateButtons()
  if uiState.afterSnapshotFocus > 0 then
    field = revealField(uiState.afterSnapshotFocus); uiState.afterSnapshotFocus = 0
    showConfiguration(field)
  end if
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
    selectPage(0); showConfiguration(101); return true
  end if
  result = try(worker.start(uiState.executable, "connect", uiState.config, ""))
  if typeof(result) == "error" then uiState.desired = false; return fail(result.message, true) end if
  uiState.child = result
  uiState.mode = "connect"
  uiState.connectionError = ""
  // The header carries normal connection progress. Keep a save result in the
  // lower feedback area when this reconnect follows a successful save.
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
  if checked(108) and len(password) > 0 then return fail("Passwort eingeben oder Löschen auswählen, nicht beides.", false, 105) end if
  portal = try(memory.parseUrl(server))
  if typeof(portal) == "error" then return fail("Eine gültige Portal-URL mit HTTPS eingeben.", false, 101) end if
  if portal.scheme != "https" and not memory.loopback(portal.host) then return fail("Die Portal-Verbindung benötigt HTTPS.", false, 101) end if
  if len(bytes(name)) == 0 or len(bytes(name)) > 128 or not memory.safeHeader(name) then return fail("Einen Rechnernamen mit höchstens 128 UTF-8-Bytes ohne Steuerzeichen eingeben.", false, 103) end if
  if opencodeEnabled then
    endpoint = try(agent.opencodeUrl(opencode))
    if typeof(endpoint) == "error" then return fail("OpenCode benötigt eine lokale HTTP-URL, z. B. http://127.0.0.1:4096.", false, 102) end if
  end if
  if not policy.identifier(environment) then return fail("Einen gültigen Namen für die Passwort-Umgebungsvariable eingeben.", false, 104) end if
  if len(bytes(password)) > 4096 then return fail("Das lokale Passwort darf höchstens 4096 UTF-8-Bytes enthalten.", false, 105) end if
  if not opencodeEnabled and not codexEnabled then return fail("Mindestens OpenCode oder Codex aktivieren.", false, 115) end if
  if not agent.validLocalText(executable, 4096) then return fail("Codex-Programm oder absoluten Pfad zu codex.exe eintragen.", false, 117) end if
  if executable != "codex" and executable != "codex.exe" and not strings.startsWith(executable, "/") and not protocol.absoluteConfigPath(executable) then return fail("Für Codex einen absoluten Programmpfad oder codex verwenden.", false, 117) end if
  if not agent.validLocalText(socket, 4096, true) then return fail("Einen gültigen Codex-Socket-Pfad eingeben oder das Feld leer lassen.", false, 118) end if
  if uiState.paired and not repair then
    saved = try(memory.parseUrl(uiState.savedServer))
    if typeof(saved) != "error" and (portal.scheme != saved.scheme or portal.host != saved.host or portal.port != saved.port) then return fail("Für einen anderen Portal-Server zuerst „Gerät neu koppeln“ auswählen.", false, 107) end if
  end if
  if (not uiState.paired or repair) and len(code) == 0 then return fail("Den aktuellen Kopplungscode aus dem Portal eingeben.", false, 106) end if
  if len(bytes(code)) > 256 then return fail("Der Kopplungscode darf höchstens 256 UTF-8-Bytes enthalten.", false, 106) end if
  if uiState.paired and not repair and len(code) > 0 then return fail("Zum Ersetzen der vorhandenen Kopplung bitte „Gerät neu koppeln“ auswählen.", false, 107) end if
  replace = "false"
  if repair then replace = "true" end if
  oc = "false"; cx = "false"
  if opencodeEnabled then oc = "true" end if
  if codexEnabled then cx = "true" end if
  payload = "{\"server_url\":" + json.quote(server) + ",\"opencode_url\":" + json.quote(opencode) + ",\"device_name\":" + json.quote(name) + ",\"password_env\":" + json.quote(environment) + ",\"local_password\":" + json.quote(password) + ",\"password_action\":" + json.quote(action) + ",\"pairing_code\":" + json.quote(code) + ",\"repair\":" + replace + ",\"opencode_enabled\":" + oc + ",\"codex_enabled\":" + cx + ",\"codex_executable\":" + json.quote(executable) + ",\"codex_socket\":" + json.quote(socket) + "}\n"
  if len(payload) > 16384 then return fail("Die Konfiguration ist zu groß. Bitte Pfade und Eingaben kürzen.", false, 117) end if
  uiState.errorField = 0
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
    field = 0
    lower = strings.toLowerAscii(message)
    if strings.indexOf(lower, "pairing", 0) >= 0 or strings.indexOf(lower, "one-use code", 0) >= 0 then field = 106
    else if strings.indexOf(lower, "password environment", 0) >= 0 then field = 104
    else if strings.indexOf(lower, "opencode", 0) >= 0 then field = 102
    else if strings.indexOf(lower, "codex", 0) >= 0 then field = 117
    else if strings.indexOf(lower, "portal", 0) >= 0 or strings.indexOf(lower, "https", 0) >= 0 or strings.indexOf(lower, "tls", 0) >= 0 then field = 101 end if
    return fail(message, true, field)
  end if
  result = try(autostart.save(uiState.pendingAutostart, uiState.startup))
  if typeof(result) == "error" then
    uiState.afterSnapshotMessage = "Konfiguration gespeichert; Windows-Autostart konnte nicht aktualisiert werden."
    uiState.afterSnapshotFocus = 109
  else
    uiState.afterSnapshotMessage = "Einstellungen gespeichert."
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
        if len(uiState.connectionError) > 0 then win.setText(uiState.controls[113], "") end if
        uiState.connectionError = ""
        setStatus("connected", "Verbunden")
      else if event[1] == "connecting" then
        if len(uiState.connectionError) > 0 then win.setText(uiState.controls[113], "") end if
        uiState.connectionError = ""
        setStatus("connecting", "Verbindung wird aufgebaut")
      else if event[1] == "disconnected" then
        setStatus("disconnected", "Verbindung wird neu aufgebaut")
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
        setStatus("disconnected", "Gestoppt")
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
  if id == ID_START then win.setText(uiState.controls[113], ""); return startConnection() end if
  if id == ID_STOP and not uiState.busy then return stopConnection(true) end if
  if id == ID_CONFIG then return showConfiguration() end if
  if id == ID_SAVE then return saveConfiguration() end if
  if id == ID_CLOSE then win.showWindow(uiState.window, 0); return true end if
  if id == ID_EXIT then win.destroyWindow(uiState.window); return true end if
  if id == ID_OPENCODE_ADVANCED then
    uiState.opencodeAdvanced = not uiState.opencodeAdvanced
    return refreshSections()
  end if
  if id == ID_CODEX_ADVANCED then
    uiState.codexAdvanced = not uiState.codexAdvanced
    return refreshSections()
  end if
  if id == 107 then
    if not checked(107) then win.setText(uiState.controls[106], "") end if
    refreshSections()
    if checked(107) then win.setFocus(uiState.controls[106]) end if
    return true
  end if
  if id == 115 or id == 116 then return refreshSections() end if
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
  if message == 78 and lparam != 0 then
    header = bytes(24, 0); memory.copyNative(header, lparam, 24)
    // NMHDR.code is a 32-bit UINT even in the Win64 layout. TCN_SELCHANGE
    // keeps focus on the tabs so repeated arrow-key navigation still works.
    if memory.get64(header, 0) == uiState.controls[ID_TABS] and buffers.readU32LE(header, 16) == 4294966745 then
      selectPage(win.sendMessage(uiState.controls[ID_TABS], TCM_GETCURSEL, 0, 0)); return 0
    end if
  end if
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
  control("STATIC", "", 3, 0, 114, 24, 20, 32, 32)
  control("STATIC", "Nicht verbunden", 0, 0, 112, 68, 24, 426, 26)
  control("BUTTON", "Start", 65536, 0, ID_START, 512, 21, 76, 30)
  control("BUTTON", "Stop", 65536, 0, ID_STOP, 600, 21, 80, 30)
  // A native tab strip and sibling page controls share the dialog's normal
  // tab order. The strip does not overlap or paint behind the form controls.
  tabs = control("SysTabControl32", "", 67174400, 0, ID_TABS, 24, 74, 656, 36)
  index = 0
  for each title in ["Verbindung", "OpenCode", "Codex"]
    value = win.wide(title); item = bytes(40, 0)
    buffers.writeU32LE(item, 0, 1); memory.put64(item, 16, nativeBytesPtr(value))
    if win.sendMessage(tabs, TCM_INSERTITEMW, index, nativeBytesPtr(item)) == -1 then return error(717, "Cannot create native settings tab") end if
    index = index + 1
  end for
  win.sendMessage(tabs, TCM_SETCURSEL, 0, 0)

  uiState.buildingPage = 0
  label("Portal (HTTPS)", 36, 126, 632, 20); edit(101, 150, 2048)
  label("Rechnername bei Kopplung", 36, 190, 632, 20); edit(103, 214, 128)
  control("BUTTON", "Gerät neu koppeln (ersetzt die gespeicherte Kopplung)", 65539, 0, 107, 36, 258, 632, 24, false, 4)
  label("Kopplungscode im Portal unter „Rechner hinzufügen“ erzeugen.", 36, 258, 632, 22, false, 5)
  label("Einmaliger Kopplungscode", 36, 292, 632, 20, false, 3); edit(106, 316, 256, true, 3)
  control("BUTTON", "Bei Windows-Anmeldung starten", 65539, 0, 109, 36, 370, 632, 26)

  uiState.buildingPage = 1
  control("BUTTON", "OpenCode aktivieren", 65539, 0, 115, 36, 124, 632, 26)
  label("Lokaler OpenCode-Endpunkt", 36, 164, 632, 20); edit(102, 188, 2048)
  label("Lokales Passwort (optional)", 36, 228, 632, 20); edit(105, 252, 2048, true)
  control("STATIC", "", 0, 0, ID_PASSWORD_HINT, 36, 286, 632, 20)
  control("BUTTON", "Gespeichertes Passwort löschen", 65539, 0, 108, 36, 314, 454, 26)
  control("BUTTON", "Erweitert ▸", 65536, 0, ID_OPENCODE_ADVANCED, 508, 312, 160, 28)
  label("Passwort-Umgebungsvariable", 36, 358, 632, 20, false, 1); edit(104, 382, 128, false, 1)

  uiState.buildingPage = 2
  control("BUTTON", "Codex / ChatGPT aktivieren", 65539, 0, 116, 36, 124, 632, 26)
  label("Codex-Programm (codex.exe)", 36, 164, 632, 20); edit(117, 188, 4096)
  label("Native codex.exe der vorhandenen Installation oder codex aus PATH.", 36, 224, 632, 22)
  control("BUTTON", "Erweitert ▸", 65536, 0, ID_CODEX_ADVANCED, 508, 264, 160, 28)
  label("Codex-Socket (optional)", 36, 314, 632, 20, false, 2); edit(118, 338, 4096, false, 2)
  label("Leer lassen für den Standard-Socket des laufenden Codex.", 36, 374, 632, 22, false, 2)

  uiState.buildingPage = -1
  control("STATIC", "", 16, 0, 0, 24, 426, 656, 1)
  control("STATIC", "", 0, 0, 113, 24, 440, 656, 40)
  control("BUTTON", "Speichern", 65537, 0, ID_SAVE, 444, 494, 112, 34)
  control("BUTTON", "Schließen", 65536, 0, ID_CLOSE, 568, 494, 112, 34)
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
  common = bytes(8, 0); buffers.writeU32LE(common, 0, 8); buffers.writeU32LE(common, 4, 8)
  if not initializeCommonControls(common) then return error(717, "Cannot initialize native settings tabs") end if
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
  rect = bytes(16, 0); buffers.writeU32LE(rect, 8, pixelSize(704)); buffers.writeU32LE(rect, 12, pixelSize(548))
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
