// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Host-native checks for the desktop IPC boundary, independent of Win32.
import desktop.protocol as ipc

failures = 0
checks = 0

function expect(condition, name)
  global failures, checks
  checks = checks + 1
  if not condition then failures = failures + 1; print "FAIL: " + name end if
  return true
end function

function main(args)
  for each path in ["C:\\Users\\me\\agent.json", "D:/Settings/agent.json", "\\\\server\\share\\agent.json"]
    expect(ipc.absoluteConfigPath(path), "absolute Windows file path")
  end for
  for each path in ["agent.json", "C:agent.json", "\\agent.json", "1:\\agent.json", "\\\\server", "\\\\server\\", "\\\\server\\share", "\\\\?\\C:\\agent.json", "\\\\.\\pipe\\agent"]
    expect(not ipc.absoluteConfigPath(path), "relative/incomplete/device path rejected")
  end for
  expect(ipc.quoteArgument("") == "\"\"", "empty command argument")
  expect(ipc.quoteArgument("C:\\Program Files\\MiniCodeBridge\\minicodebridge.exe") == "\"C:\\Program Files\\MiniCodeBridge\\minicodebridge.exe\"", "executable path with spaces")
  expect(ipc.quoteArgument("C:\\Users\\Jörg\\配置\\agent.json") == "\"C:\\Users\\Jörg\\配置\\agent.json\"", "Unicode configuration path remains UTF-8")
  expect(ipc.quoteArgument("C:\\path\\") == "\"C:\\path\\\\\"", "terminal slash is escaped before closing quote")
  expect(ipc.quoteArgument("a\"b") == "\"a\\\"b\"", "embedded quote")
  expect(ipc.quoteArgument("a\\\"b") == "\"a\\\\\\\"b\"", "slashes before embedded quote")
  expect(ipc.quoteArgument("a\\\\b") == "\"a\\\\b\"", "ordinary backslashes stay literal")
  command = ipc.workerCommand("C:\\App Folder\\mcb.exe", "connect", "C:\\User Folder\\agent.json")
  expect(command == "\"C:\\App Folder\\mcb.exe\" --desktop-worker connect --status-events --config \"C:\\User Folder\\agent.json\"", "worker argv is explicit and shell-free")
  expect(ipc.startupCommand("C:\\Apps\\mcb.exe", "C:\\cfg.json", "C:\\cfg.json") == "\"C:\\Apps\\mcb.exe\"", "default logon command matches installer")
  expect(ipc.startupCommand("C:\\Apps\\mcb.exe", "C:\\other.json", "C:\\cfg.json") == "\"C:\\Apps\\mcb.exe\" --config \"C:\\other.json\"", "custom config retained at logon")
  for each state in ["connected", "connecting", "disconnected", "error"]
    event = ipc.event("MCB_STATE {\"state\":\"" + state + "\"}")
    expect(typeof(event) == "array" and event[0] == "state" and event[1] == state and event[2] == "", "explicit state without optional message accepted: " + state)
  end for
  failed = ipc.event("MCB_STATE {\"state\":\"error\",\"message\":\"WebSocket upgrade rejected (HTTP 401)\"}")
  expect(failed[0] == "state" and failed[1] == "error" and failed[2] == "WebSocket upgrade rejected (HTTP 401)", "terminal connection reason retained")
  projected = ipc.event("MCB_STATE {\"state\":\"error\",\"message\":\"Connection rejected\",\"device_token\":\"never-send\",\"local_password\":\"private\"}")
  expect(len(projected) == 3 and projected[2] == "Connection rejected", "state event does not retain unrelated credentials")
  for each invalid in ["null", "false", "401", "[]", "{}"]
    expect(typeof(ipc.event("MCB_STATE {\"state\":\"error\",\"message\":" + invalid + "}")) == "void", "present state message must be a string")
  end for
  bounded = ""
  while len(bounded) < 1024
    bounded = bounded + "x"
  end while
  expect(ipc.event("MCB_STATE {\"state\":\"error\",\"message\":\"" + bounded + "\"}")[2] == bounded, "state message at bound accepted")
  expect(typeof(ipc.event("MCB_STATE {\"state\":\"error\",\"message\":\"" + bounded + "x\"}")) == "void", "state message above bound rejected")
  for each line in ["Connected. Relaying allowed requests.", "MCB_STATE {\"state\":\"online\"}", "MCB_STATE {\"state\":true}", "MCB_STATE {\"state\":\"connected\",\"state\":\"disconnected\"}", "MCB_STATE {\"state\":\"connected\"}trailing", "MCB_STATE []", "MCB_RESULT {\"ok\":1,\"message\":\"yes\"}", "MCB_RESULT {\"ok\":true}", "MCB_RESULT {\"ok\":false,\"message\":false}", "MCB_STATE {\"state\":"]
    expect(typeof(ipc.event(line)) == "void", "untrusted/invalid event ignored")
  end for
  accepted = ipc.event("MCB_RESULT {\"ok\":true,\"message\":\"Saved\"}")
  expect(accepted[0] == "result" and accepted[1] == true and accepted[2] == "Saved", "successful configuration result")
  rejected = ipc.event("MCB_RESULT {\"ok\":false,\"message\":\"Pairing rejected\"}")
  expect(rejected[0] == "result" and rejected[1] == false, "failed configuration result stays failed")
  snapshot = "{\"paired\":true,\"server_url\":\"https://portal.example\",\"opencode_url\":\"http://127.0.0.1:4096\",\"device_name\":\"Büro\",\"password_env\":\"OPENCODE_PASSWORD\",\"password_saved\":true}"
  expect(ipc.event("MCB_SNAPSHOT " + snapshot)[0] == "snapshot", "sanitized snapshot received asynchronously")
  expect(typeof(ipc.event(snapshot)) == "void", "unprefixed JSON cannot populate desktop settings")
  for each line in ["MCB_SNAPSHOT {}", "MCB_SNAPSHOT []", "MCB_SNAPSHOT {\"paired\":true,\"server_url\":\"https://portal.example\",\"opencode_url\":\"http://127.0.0.1:4096\",\"device_name\":\"Büro\",\"password_env\":\"OPENCODE_PASSWORD\",\"password_saved\":\"yes\"}", "MCB_SNAPSHOT {\"paired\":true,\"server_url\":\"https://portal.example\",\"opencode_url\":\"http://127.0.0.1:4096\",\"device_name\":\"Büro\",\"password_env\":\"OPENCODE_PASSWORD\",\"password_saved\":true,\"device_token\":\"never-send\"}"]
    expect(typeof(ipc.event(line)) == "void", "malformed or overbroad snapshot rejected")
  end for
  long = ""
  while len(long) < 5000
    long = long + "x"
  end while
  expect(typeof(ipc.event("MCB_STATE {\"state\":\"connected\",\"message\":\"" + long + "\"}")) == "void", "IPC line bound")
  expect(typeof(ipc.event("MCB_RESULT {\"ok\":true,\"message\":\"" + long + "\"}")) == "void", "configuration message bound")
  print "Desktop protocol: " + checks + " checks; " + failures + " failures."
  if failures > 0 then return 1 end if
  return 0
end function
