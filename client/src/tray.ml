// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Build with --target windows-x64 --subsystem windows. The desktop process
// spawns this same native binary as a console-free connector worker.
import desktop.app as shell
import bridge.agent as agent

function main(args)
  if len(args) > 0 and args[0] == "--desktop-worker" then
    workerArgs = array(len(args) - 1); index = 1
    while index < len(args)
      workerArgs[index - 1] = args[index]; index = index + 1
    end while
    return agent.entry(workerArgs)
  end if
  return shell.entry(args)
end function
