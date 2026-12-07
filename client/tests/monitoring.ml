// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
import bridge.monitor_metrics as metrics
import bridge.monitoring as monitoring
import bridge.json as json
import std.time as clock
import std.test as test

function main(args)
  test.assertEqual(len("🌍"), 4, "native string limits count UTF-8 bytes")
  test.assertEqual(metrics.cpuCounters("cpu 100 20 30 40 10 5 6 7 1000 2000\n"), [218, 50], "guest ticks are not counted twice")
  test.assertEqual(metrics.cpuPercent(metrics.CpuState(100, 30, void), [200, 50]), 80, "CPU uses interval busy ratio")
  test.assertEqual(typeof(metrics.cpuPercent(metrics.CpuState(-1, -1, void), [200, 50])), "void", "initial CPU has no invented interval")
  test.assertEqual(typeof(metrics.cpuPercent(metrics.CpuState(200, 50, void), [100, 20])), "void", "counter reset is unavailable")
  test.assertEqual(typeof(metrics.cpuPercent(metrics.CpuState(100, 50, void), [100, 50])), "void", "zero interval is unavailable")
  test.assertEqual(metrics.memoryCounters("MemTotal: 1000 kB\nMemFree: 10 kB\nMemAvailable: 700 kB\n"), [1024000, 716800], "available RAM includes reclaimable space")
  test.assertEqual(typeof(metrics.memoryCounters("MemTotal: 1000 kB\nMemFree: 10 kB\n")[1]), "void", "MemFree does not substitute for MemAvailable")
  test.assertEqual(typeof(metrics.checkedBytes(9007199254740991, 4096)), "void", "filesystem byte multiplication is bounded")
  test.assertEqual(monitoring.validRequest(json.parse("{\"type\":\"monitor\",\"id\":\"nonce_1\",\"schema\":1}")), true, "bounded monitor command")
  test.assertEqual(monitoring.validRequest(json.parse("{\"type\":\"monitor\",\"id\":\"nonce_1\",\"schema\":true}")), false, "boolean is not a schema version")
  test.assertEqual(monitoring.validRequest(json.parse("{\"type\":\"monitor\",\"id\":\"nonce_1\",\"schema\":1,\"directory\":\"/private\"}")), false, "portal cannot select a local monitoring path")
  test.assertEqual(monitoring.encoded("C:\\Work Files\\Grüße"), "C%3A%5CWork%20Files%5CGr%C3%BC%C3%9Fe", "directory query retains UTF-8 and Windows paths")
  state = metrics.CpuState(-1, -1, void)
  first = metrics.host(state)
  test.assertEqual(typeof(first.cpu), "void", "first actual CPU sample is unknown")
  test.assertEqual(first.total > 0, true, "actual physical RAM total")
  test.assertEqual(first.available >= 0 and first.available <= first.total, true, "actual available RAM")
  // Tests may wait for an interval; production collection never sleeps.
  clock.sleep(50)
  second = metrics.host(state)
  test.assertEqual(typeof(second.cpu), "int", "actual second CPU interval")
  test.assertEqual(second.cpu >= 0 and second.cpu <= 100, true, "actual CPU range")
  metrics.closeCpu(state)
  test.assertEqual(typeof(state.performance), "void", "native counter state releases on disconnect")
#if TARGET_OS == "linux"
  test.assertEqual(metrics.mountPath("/work\\040tree"), "/work tree", "mountinfo escaped spaces")
  volume = metrics.readVolume("/", metrics.mountTable())
  test.assertEqual(volume.total > 0, true, "actual root filesystem capacity")
  test.assertEqual(volume.available >= 0 and volume.available <= volume.total, true, "actual filesystem available bytes")
  fakeMounts = "1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 0:2 / /remote rw - nfs server:/remote rw\n"
  rejected = try(metrics.readVolume("/remote/project", fakeMounts))
  test.assertEqual(typeof(rejected), "error", "network filesystem does not block native worker")
  test.assertEqual(rejected.message, "volume_scope_unsupported", "unsupported disk scope is explicit")
#endif
  print "Native monitoring protocol and actual host metric checks passed."
  return 0
end function
