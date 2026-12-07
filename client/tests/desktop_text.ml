// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Windows executes real hidden EDIT controls. The Linux runner supplies only
// GetWindowTextLengthW/GetWindowTextW fixtures for the same production wrapper.
import desktop.win32 as win
import bridge.json as json

failures = 0
checks = 0

function expect(condition, name)
  global failures, checks
  checks = checks + 1
  if not condition then failures = failures + 1; print "FAIL: " + name end if
  return true
end function

function emptyField(window, name)
  value = try(win.text(window))
  expect(typeof(value) == "string" and value == "", name + " is an empty string")
  encoded = try(json.quote(value))
  expect(typeof(encoded) == "string" and encoded == "\"\"", name + " can be submitted as JSON")
  return true
end function

function main(args)
#if TARGET_OS == "windows"
  window = win.createWindow(0, "EDIT", "", 0, 0, 0, 300, 30, 0, 0, win.moduleHandle(0), 0)
  if window == 0 then print "Cannot create text-control fixture"; return 1 end if
  emptyField(window, "initially empty field")
  for each value in ["NilsPC1", "https://bridge.example.test", "OPENCODE_PASSWORD", "Büro 配置 🌍"]
    win.setText(window, value)
    result = try(win.text(window))
    expect(typeof(result) == "string" and result == value, "native Unicode field round trip")
  end for
  win.setText(window, "")
  emptyField(window, "cleared field")
  win.destroyWindow(window)
#else
  emptyField(1, "empty optional password")
  emptyField(2, "field cleared between length and read")
  for each window in [3, 4, 5, 6]
    result = try(win.text(window))
    expect(typeof(result) == "error" and result.code == 717, "invalid text boundary returns a controlled error")
  end for
#endif
  print "Desktop text: " + checks + " checks; " + failures + " failures."
  if failures > 0 then return 1 end if
  return 0
end function
