// Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
// Console entry point; the Windows tray uses the same native connector module.
import bridge.agent as agent

function main(args)
  return agent.entry(args)
end function
