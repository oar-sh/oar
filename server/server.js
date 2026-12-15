'use strict';

import path from 'path';
import { fileURLToPath } from 'url';
import { isExternallySupervised, isRelayRuntimeInvocation, runDirectRelaySupervisor } from './relay-self-restart.mjs';
import { RELAY_SUPERVISOR_LOG_FILE, installRelayConsoleLog, resolveRelayConsoleLogPath } from './services/relay-console-log.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const runtimeArgs = process.argv.slice(2);
const interactiveStdio = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;

// `--relay-runtime` marks the child this script spawned. `--supervised` means an
// outer supervisor owns restarts and needs to observe exit
// code 75 itself, so the runtime runs in this process instead of a grandchild.
if (isRelayRuntimeInvocation(runtimeArgs) || isExternallySupervised(runtimeArgs)) {
  await import('./server-runtime.mjs');
} else {
  // The supervisor's own lines go to relay-supervisor.log next to the
  // runtime's relay-console.log; the runtime's relayed output does not.
  const fileLog = installRelayConsoleLog({
    logPath: resolveRelayConsoleLogPath({ env: process.env, serverDir: path.dirname(scriptPath), fileName: RELAY_SUPERVISOR_LOG_FILE }),
  });
  await runDirectRelaySupervisor({
    scriptPath,
    args: runtimeArgs,
    cwd: process.cwd(),
    env: process.env,
    stdio: interactiveStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    logger: console,
    fileLog,
  });
}
