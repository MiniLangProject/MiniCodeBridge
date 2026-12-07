// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Native host counters only. No process command lines or user file contents.
package bridge.monitor_metrics
import bridge.json as json
import bridge.policy as policy
import bridge.transport as http
import std.bytes as buffers
import std.string as strings
import std.ds.list as lists

const MAX_SAFE = 9007199254740991

struct CpuState
  total
  idle
  performance
end struct

struct PerformanceCounter
  query
  counter
end struct

struct Host
  cpu
  total
  available
  errors
end struct

struct Volume
  id
  path
  total
  available
end struct

function words(text)
  result = lists.List.new()
  for each item in strings.split(strings.replaceAll(text, "\t", " "), " ")
    if len(item) > 0 then result.add(item) end if
  end for
  return result.toArray()
end function

function number(text)
  result = try(http.uint(text, MAX_SAFE))
  if typeof(result) != "int" then return end if
  return result
end function

function checkedBytes(count, unit)
  if typeof(count) != "int" or typeof(unit) != "int" or count < 0 or unit < 1 then return end if
  if count > MAX_SAFE div unit then return end if
  return count * unit
end function

function cpuCounters(text)
  line = strings.split(text, "\n")[0]
  fields = words(line)
  if len(fields) < 5 or fields[0] != "cpu" then return end if
  total = 0; idle = 0; i = 1
  // guest and guest_nice are already included in user/nice. Sum only the
  // first eight Linux counters; iowait is non-busy time, not CPU execution.
  while i < len(fields) and i <= 8
    value = number(fields[i])
    if typeof(value) != "int" or value > MAX_SAFE - total then return end if
    total = total + value
    if i == 4 or i == 5 then idle = idle + value end if
    i = i + 1
  end while
  if total <= 0 or idle > total then return end if
  return [total, idle]
end function

function cpuPercent(previous, current)
  if typeof(current) != "array" or len(current) != 2 then return end if
  if previous.total < 0 or current[0] <= previous.total or current[1] < previous.idle then return end if
  elapsed = current[0] - previous.total
  idle = current[1] - previous.idle
  if idle > elapsed then return end if
  return ((elapsed - idle) * 100) div elapsed
end function

function memoryCounters(text)
  total = void; available = void
  for each line in strings.split(text, "\n")
    fields = words(line)
    if len(fields) == 3 and fields[2] == "kB" then
      if fields[0] == "MemTotal:" then total = checkedBytes(number(fields[1]), 1024) end if
      if fields[0] == "MemAvailable:" then available = checkedBytes(number(fields[1]), 1024) end if
    end if
  end for
  if typeof(total) == "int" and total <= 0 then total = void end if
  if typeof(total) == "int" and typeof(available) == "int" and available > total then available = void end if
  return [total, available]
end function

#if TARGET_OS == "windows"
extern function systemTimes(idle as bytes, kernel as bytes, user as bytes) from "kernel32.dll" symbol "GetSystemTimes" returns bool
extern function memoryStatus(data as bytes) from "kernel32.dll" symbol "GlobalMemoryStatusEx" returns bool
extern function processorGroups() from "kernel32.dll" symbol "GetActiveProcessorGroupCount" returns u32
extern function openPerformanceQuery(source as ptr, user as u64, query as bytes) from "pdh.dll" symbol "PdhOpenQueryW" returns u32
extern function addPerformanceCounter(query as ptr, path as wstr, user as u64, counter as bytes) from "pdh.dll" symbol "PdhAddEnglishCounterW" returns u32
extern function collectPerformanceQuery(query as ptr) from "pdh.dll" symbol "PdhCollectQueryData" returns u32
extern function formatPerformanceCounter(counter as ptr, format as u32, kind as ptr, output as bytes) from "pdh.dll" symbol "PdhGetFormattedCounterValue" returns u32
extern function closePerformanceQuery(query as ptr) from "pdh.dll" symbol "PdhCloseQuery" returns u32
extern function volumePath(path as wstr, output as bytes, count as u32) from "kernel32.dll" symbol "GetVolumePathNameW" returns bool
extern function volumeName(path as wstr, output as bytes, count as u32) from "kernel32.dll" symbol "GetVolumeNameForVolumeMountPointW" returns bool
extern function driveType(path as wstr) from "kernel32.dll" symbol "GetDriveTypeW" returns u32
extern function diskSpace(path as wstr, available as bytes, total as bytes, free as bytes) from "kernel32.dll" symbol "GetDiskFreeSpaceExW" returns bool

function closeCpu(previous)
  if previous.performance is PerformanceCounter then closePerformanceQuery(previous.performance.query) end if
  previous.performance = void; previous.total = -1; previous.idle = -1
end function

function groupCpu(previous)
  // GetSystemTimes reports one group on >64-CPU hosts. Changing thread group
  // affinity would permanently narrow Windows 11's default all-group scope.
  // PDH's Processor Information(_Total) counter covers the complete machine
  // without changing scheduling, and English names work on localized Windows.
  if not (previous.performance is PerformanceCounter) then
    query = bytes(8, 0)
    if openPerformanceQuery(0, 0, query) != 0 then return error(718, "cpu_scope_unsupported") end if
    handle = http.get64(query, 0); counter = bytes(8, 0)
    if handle == 0 then return error(718, "cpu_scope_unsupported") end if
    if addPerformanceCounter(handle, "\\Processor Information(_Total)\\% Processor Time", 0, counter) != 0 then
      closePerformanceQuery(handle); return error(718, "cpu_scope_unsupported")
    end if
    previous.performance = PerformanceCounter(handle, http.get64(counter, 0))
    previous.total = -1; previous.idle = -1
    if previous.performance.counter == 0 or collectPerformanceQuery(handle) != 0 then
      closeCpu(previous); return error(718, "cpu_unavailable")
    end if
    // A rate counter needs two collections. The next monitor supplies the
    // second observation; there is no local timer, thread or blocking sleep.
    return
  end if
  if collectPerformanceQuery(previous.performance.query) != 0 then closeCpu(previous); return error(718, "cpu_unavailable") end if
  value = bytes(16, 0)
  // PDH_FMT_LONG=0x100; x64 PDH_FMT_COUNTERVALUE has CStatus at0 and its
  // eight-byte-aligned union at8. VALID_DATA and NEW_DATA are 0 and1.
  if formatPerformanceCounter(previous.performance.counter, 256, 0, value) != 0 or buffers.readU32LE(value, 0) > 1 then
    closeCpu(previous); return error(718, "cpu_unavailable")
  end if
  percent = buffers.readU32LE(value, 8)
  if percent > 100 then closeCpu(previous); return error(718, "cpu_unavailable") end if
  return percent
end function

function readCpu(previous)
  // The compiler exposes 32-bit scalar returns; the WinAPI result is WORD.
  groups = processorGroups() & 65535
  if groups < 1 or groups > 64 then return error(718, "cpu_scope_unsupported") end if
  if groups > 1 then return groupCpu(previous) end if
  if previous.performance is PerformanceCounter then closeCpu(previous) end if
  idle = bytes(8, 0); kernel = bytes(8, 0); user = bytes(8, 0)
  if not systemTimes(idle, kernel, user) then return error(718, "cpu_unavailable") end if
  // Internal FILETIME counters can exceed JSON's safe-integer bound. Convert
  // 100ns units to milliseconds before aggregation. Kernel includes idle.
  total = http.get64(kernel, 0) div 10000 + http.get64(user, 0) div 10000
  idleTotal = http.get64(idle, 0) div 10000
  if total <= 0 or total > MAX_SAFE or idleTotal < 0 or idleTotal > total then return error(718, "cpu_unavailable") end if
  return [total, idleTotal]
end function

function readMemory()
  data = bytes(64, 0); buffers.writeU32LE(data, 0, 64)
  if not memoryStatus(data) then return error(718, "memory_unavailable") end if
  total = http.get64(data, 8); available = http.get64(data, 16)
  if total <= 0 or total > MAX_SAFE or available < 0 or available > total then return error(718, "memory_unavailable") end if
  return [total, available]
end function

function readVolume(directory, mounts = "")
  if not policy.boundedText(directory, 4096) or len(directory) < 3 or directory[1] != ":" then return error(718, "volume_scope_unsupported") end if
  if directory[2] != "\\" and directory[2] != "/" then return error(718, "volume_scope_unsupported") end if
  // Remote drives/UNC paths can block indefinitely in a filesystem driver.
  // Only fixed/removable local volumes are measured synchronously.
  kind = driveType(strings.substr(directory, 0, 3))
  if kind != 2 and kind != 3 then return error(718, "volume_scope_unsupported") end if
  root = bytes(8192, 0)
  if not volumePath(directory, root, 4096) then return error(718, "volumes_unavailable") end if
  path = buffers.decodeUtf16Z(root)
  if not policy.boundedText(path, 4096) then return error(718, "volumes_unavailable") end if
  kind = driveType(path)
  if kind != 2 and kind != 3 then return error(718, "volume_scope_unsupported") end if
  identity = bytes(512, 0)
  if not volumeName(path, identity, 256) then return error(718, "volumes_unavailable") end if
  id = buffers.decodeUtf16Z(identity)
  if not policy.boundedText(id, 256) then return error(718, "volumes_unavailable") end if
  available = bytes(8, 0); total = bytes(8, 0); free = bytes(8, 0)
  if not diskSpace(path, available, total, free) then return error(718, "volumes_unavailable") end if
  totalBytes = http.get64(total, 0); availableBytes = http.get64(available, 0)
  if totalBytes <= 0 or totalBytes > MAX_SAFE or availableBytes < 0 or availableBytes > totalBytes then return error(718, "volumes_unavailable") end if
  return Volume(id, path, totalBytes, availableBytes)
end function

function mountTable()
  return ""
end function
#else
extern function openKernel(path as cstr, flags as int, mode as u32) from "libc.so.6" symbol "open" returns i32
extern function readKernel(file as int, output as ptr, count as u64) from "libc.so.6" symbol "read" returns i64
extern function closeKernel(file as int) from "libc.so.6" symbol "close" returns i32
extern function canonicalPath(path as cstr, output as bytes) from "libc.so.6" symbol "realpath" returns ptr
extern function filesystemStats(path as cstr, output as bytes) from "libc.so.6" symbol "statvfs" returns i32

function kernelText(path, limit, firstLine = false)
  file = openKernel(path, 524288, 0)
  if file < 0 then return error(718, "host_counter_unavailable") end if
  data = bytes(limit + 1, 0); used = 0; valid = true
  while used <= limit
    count = readKernel(file, nativeBytesPtr(data) + used, len(data) - used)
    if count < 0 then valid = false; break end if
    if count == 0 then break end if
    used = used + count
    if firstLine then break end if
  end while
  closeKernel(file)
  if not valid or (not firstLine and used > limit) then return error(718, "host_counter_unavailable") end if
  text = decode(slice(data, 0, used))
  if firstLine then
    at = strings.indexOf(text, "\n", 0)
    if at < 0 then return error(718, "host_counter_unavailable") end if
    text = strings.substr(text, 0, at)
  end if
  return text
end function

function closeCpu(previous)
  previous.total = -1; previous.idle = -1; previous.performance = void
end function

function readCpu(previous)
  text = kernelText("/proc/stat", 4096, true)
  result = cpuCounters(text)
  if typeof(result) != "array" then return error(718, "cpu_unavailable") end if
  return result
end function

function readMemory()
  return memoryCounters(kernelText("/proc/meminfo", 65536))
end function

function mountTable()
  return kernelText("/proc/self/mountinfo", 524288)
end function

function mountPath(text)
  output = ""; i = 0
  while i < len(text)
    if text[i] == "\\" then
      if i + 3 >= len(text) then return end if
      digits = strings.substr(text, i + 1, 3)
      if digits == "040" then output = output + " "
      else if digits == "134" then output = output + "\\"
      else return end if
      i = i + 4
    else
      output = output + text[i]; i = i + 1
    end if
  end while
  if not policy.boundedText(output, 4096) or not strings.startsWith(output, "/") then return end if
  return output
end function

function findMount(directory, mounts)
  best = void; length = -1
  for each line in strings.split(mounts, "\n")
    fields = words(line)
    if len(fields) >= 10 then
      path = mountPath(fields[4]); separator = 6
      while separator < len(fields) and fields[separator] != "-"
        separator = separator + 1
      end while
      if typeof(path) == "string" and separator + 1 < len(fields) then
        matches = directory == path or path == "/" or strings.startsWith(directory, path + "/")
        if matches and len(path) > length and policy.boundedText(fields[2], 256) then
          best = [fields[2], path, fields[separator + 1]]; length = len(path)
        end if
      end if
    end if
  end for
  return best
end function

function localFilesystem(kind)
  // Filesystems with a userspace/network server may block outside the HTTP
  // time budget. Unknown filesystem drivers stay explicitly unavailable.
  return kind == "ext2" or kind == "ext3" or kind == "ext4" or kind == "xfs" or kind == "btrfs" or kind == "tmpfs" or kind == "overlay" or kind == "zfs" or kind == "vfat" or kind == "exfat" or kind == "ntfs3" or kind == "f2fs" or kind == "ramfs"
end function

function readVolume(directory, mounts = "")
  if not policy.boundedText(directory, 4096) or not strings.startsWith(directory, "/") then return error(718, "volume_scope_unsupported") end if
  first = findMount(directory, mounts)
  if typeof(first) != "array" then return error(718, "volumes_unavailable") end if
  if not localFilesystem(first[2]) then return error(718, "volume_scope_unsupported") end if
  canonical = bytes(4096, 0)
  if canonicalPath(directory, canonical) == 0 then return error(718, "volumes_unavailable") end if
  endAt = 0
  while endAt < len(canonical) and canonical[endAt] != 0
    endAt = endAt + 1
  end while
  if endAt == len(canonical) then return error(718, "volumes_unavailable") end if
  path = decode(slice(canonical, 0, endAt))
  mount = findMount(path, mounts)
  if typeof(mount) != "array" then return error(718, "volumes_unavailable") end if
  if not localFilesystem(mount[2]) then return error(718, "volume_scope_unsupported") end if
  // Linux x86-64 glibc struct statvfs: bsize, frsize, blocks, bfree, bavail.
  data = bytes(112, 0)
  if filesystemStats(path, data) != 0 then return error(718, "volumes_unavailable") end if
  unit = http.get64(data, 8)
  if unit == 0 then unit = http.get64(data, 0) end if
  total = checkedBytes(http.get64(data, 16), unit)
  available = checkedBytes(http.get64(data, 32), unit)
  if typeof(total) != "int" or typeof(available) != "int" or total <= 0 or available > total then return error(718, "volumes_unavailable") end if
  return Volume(mount[0], mount[1], total, available)
end function
#endif

function host(previous)
  errors = lists.List.new(); percent = void
  current = try(readCpu(previous))
  if typeof(current) == "int" then percent = current
  else if typeof(current) == "void" then errors.add("cpu_warming_up")
  else if typeof(current) == "array" then
    percent = cpuPercent(previous, current)
    if typeof(percent) != "int" then
      if previous.total < 0 then errors.add("cpu_warming_up") else errors.add("cpu_unavailable") end if
    end if
    previous.total = current[0]; previous.idle = current[1]
  else
    code = "cpu_unavailable"
    if typeof(current) == "error" and current.message == "cpu_scope_unsupported" then code = current.message end if
    errors.add(code); previous.total = -1; previous.idle = -1
  end if
  memory = try(readMemory())
  if typeof(memory) != "array" then memory = [void, void] end if
  if typeof(memory[0]) != "int" or typeof(memory[1]) != "int" then errors.add("memory_unavailable") end if
  return Host(percent, memory[0], memory[1], errors.toArray())
end function
