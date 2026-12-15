import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { RELAY_RESTART_EXIT_CODE, RELAY_STOP_EXIT_CODE } from './relay-exit-codes.mjs';
import { relayDataDirOf, relayRuntimeNodeFlags, relayRuntimeNodeFlagsOrNone } from './relay-heap-guard.mjs';
import { detectRelayHosting } from './services/relay-restart-picture.mjs';

// Role selection travels on argv, never in the environment. The runtime's env is
// inherited by tmux worker sessions and by the workers it launches, and the
// removed Copilot CLI extension spawned the next server from that same env — so an
// env-based role flag silently decided the role of unrelated future servers.
export const RELAY_RUNTIME_FLAG = '--relay-runtime';
export const RELAY_SUPERVISED_FLAG = '--supervised';
// The Windows launcher's loop starts the supervisor with it: the supervisor
// then backs off before a start that follows an unclean end soon after the
// one before (the loop itself cannot keep time). Never passed to the runtime.
export const RELAY_LAUNCHER_LOOP_FLAG = '--launcher-loop';
export const RELAY_SUPERVISOR_STATE_FILE = 'relay-supervisor-state.json';
// The waits before the 1st, 2nd, ... start in a row that follows an unclean
// end; the last one repeats. It never gives up, as the Linux unit does not.
export const LAUNCHER_BACKOFF_STEPS_MS = Object.freeze([10_000, 30_000, 60_000, 120_000, 300_000]);
// A start this long after the one before (or in another boot) waits for nothing.
const LAUNCHER_STREAK_WINDOW_MS = 10 * 60 * 1000;

/**
 * The arguments without `--token <value>` (or `--token=<value>`). The runtime
 * takes a command-line token on its first start only (owner-secret-store.mjs,
 * the move into relay-secrets.json); every later start must not carry it, so
 * a relaunch after a restart or a crash runs without it.
 */
export function withoutTokenArg(args = []) {
  const out = [];
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    if (arg === '--token') { i += 1; continue; }
    if (arg.startsWith('--token=')) continue;
    out.push(list[i]);
  }
  return out;
}

function hasFlag(argv, flag) {
  return Array.isArray(argv) && argv.includes(flag);
}

/** True for the child this supervisor spawned: run the runtime in-process. */
export function isRelayRuntimeInvocation(argv = process.argv.slice(2)) {
  return hasFlag(argv, RELAY_RUNTIME_FLAG);
}

/** The arguments without RELAY_LAUNCHER_LOOP_FLAG: the runtime never sees it. */
export function withoutLauncherLoopArg(args = []) {
  return (Array.isArray(args) ? args : []).filter((arg) => String(arg) !== RELAY_LAUNCHER_LOOP_FLAG);
}

/**
 * The launcher loop's backoff, kept in `<data dir>/relay-supervisor-state.json`
 * as `{ startedAt, streak, clean }`. `begin()` reads the last start and
 * writes this one: `{ streak, waitMs }`, the streak grown when the last start
 * was in this boot, less than 10 minutes ago, and did not end cleanly, else
 * 0 with no wait. `end(clean)` marks how this start ended; a clean end (0,
 * 78, a stop) resets the streak. A file that cannot be read or written
 * counts as no earlier start: never a reason not to start.
 */
export function createLauncherBackoff({ statePath, fsImpl = fs, now = Date.now, bootTime = () => Date.now() - os.uptime() * 1000 } = {}) {
  let current = null;
  const write = (state) => {
    try {
      fsImpl.mkdirSync(path.dirname(statePath), { recursive: true });
      fsImpl.writeFileSync(statePath, `${JSON.stringify(state)}\n`);
    } catch {}
  };
  return {
    begin() {
      let last = null;
      try { last = JSON.parse(fsImpl.readFileSync(statePath, 'utf8')); } catch {}
      const at = now();
      const lastAt = Number(last?.startedAt);
      const soon = Number.isFinite(lastAt) && lastAt >= bootTime() && at - lastAt >= 0 && at - lastAt < LAUNCHER_STREAK_WINDOW_MS;
      const streak = soon && last?.clean !== true ? Math.max(0, Number(last?.streak) || 0) + 1 : 0;
      current = { startedAt: at, streak, clean: false };
      write(current);
      const waitMs = streak > 0 ? LAUNCHER_BACKOFF_STEPS_MS[Math.min(streak, LAUNCHER_BACKOFF_STEPS_MS.length) - 1] : 0;
      return { streak, waitMs };
    },
    end(clean) {
      if (!current || !clean) return;
      current = { ...current, streak: 0, clean: true };
      write(current);
    },
  };
}

/** True when an outer supervisor owns restarts and wants the runtime here. */
export function isExternallySupervised(argv = process.argv.slice(2)) {
  return hasFlag(argv, RELAY_SUPERVISED_FLAG);
}

export function spawnRelayRuntime({
  env = process.env,
  cwd = process.cwd(),
  scriptPath,
  args = [],
  execArgv = process.execArgv,
  spawnImpl = spawn,
  stdio = ['ignore', 'pipe', 'pipe'],
  detached = false,
  windowsHide = true,
  logger = console,
  // The heap limit and heap snapshot flags (relay-heap-guard.mjs).
  nodeFlags = relayRuntimeNodeFlags,
} = {}) {
  const { flags } = relayRuntimeNodeFlagsOrNone(nodeFlags, { env, execArgv, serverDir: path.dirname(String(scriptPath || '')), logger });
  const child = spawnImpl(process.execPath, [...flags, ...execArgv, scriptPath, RELAY_RUNTIME_FLAG, ...args], {
    cwd,
    env,
    detached,
    stdio,
    windowsHide,
  });
  logger?.log?.(`[supervisor] launched runtime pid=${child.pid || 'none'} script=${path.basename(String(scriptPath || ''))}`);
  return child;
}

function stopChildProcess(child, { signal = 'SIGTERM', killAfterMs = 1200 } = {}) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    return;
  }
  setTimeout(() => {
    if (!child || child.exitCode !== null) return;
    try { child.kill('SIGKILL'); } catch {}
  }, killAfterMs);
}

function waitForChildExit(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once?.('error', (error) => finish({ code: null, signal: null, error }));
    child.once?.('exit', (code, signal) => finish({ code, signal, error: null }));
  });
}

// How long a runtime ran, for the exit line: `42.0s`, `12m05s`, `3h07m`, `2d04h`.
export function formatUptime(ms) {
  const total = Math.max(0, Number(ms) || 0);
  if (total < 60_000) return `${(total / 1000).toFixed(1)}s`;
  const minutes = Math.floor(total / 60_000);
  const two = (value) => String(value).padStart(2, '0');
  if (minutes < 60) return `${minutes}m${two(Math.floor((total % 60_000) / 1000))}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${two(minutes % 60)}m`;
  return `${Math.floor(hours / 24)}d${two(hours % 24)}h`;
}

// A systemctl --user call of the handover: its result, never a throw.
function runSystemctl(spawnSyncImpl, args) {
  try {
    return spawnSyncImpl('systemctl', ['--user', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }) || { status: null };
  } catch (error) {
    return { status: null, error };
  }
}

function systemctlFailure(result) {
  if (result.error) return result.error.message || String(result.error);
  const said = String(result.stderr || '').trim().split('\n')[0];
  return `status ${result.status ?? 'none'}${said ? `: ${said}` : ''}`;
}

/**
 * The runtime asked for a restart (exit 75). Under a user service whose main
 * process this supervisor is, systemd restarts the whole service, so the new
 * supervisor and runtime run the code on disk with fresh Node flags: true
 * once systemd's stop (SIGTERM) has come. False, with one log line, wherever
 * that cannot be done (not the unit's main process: a relay started inside a
 * worker of the service), systemctl fails, or no stop comes within
 * `handoverWaitMs`; the caller relaunches the runtime itself then.
 */
async function handRestartToSystemd({ hosting, spawnSyncImpl, pid, handoverWaitMs, shutdownRequested, isShuttingDown, delay, logger }) {
  if (!hosting?.systemd || !hosting.userManager || !hosting.unit) return false;
  const { unit } = hosting;
  const main = runSystemctl(spawnSyncImpl, ['show', '-p', 'MainPID', '--value', unit]);
  const mainPid = Number(String(main.stdout ?? '').trim());
  if (main.status !== 0 || mainPid !== pid) {
    const whose = main.status === 0 ? `its main process is ${mainPid || 'none'}` : `its main process could not be read (${systemctlFailure(main)})`;
    logger?.log?.(`[relay] restart: not handed to systemd, ${unit} is not this supervisor's (pid ${pid}; ${whose}).`);
    return false;
  }
  // Clears a failed state and the restart backoff; restart's answer alone decides.
  runSystemctl(spawnSyncImpl, ['reset-failed', unit]);
  // A stop that came in meanwhile wins: a queued restart could replace its job.
  // The calls above block; a signal that arrived during them waits on the
  // signal pipe, which only the loop's poll phase reads. This runs from the
  // runtime's 'exit' callback, itself in a poll phase, so one setImmediate
  // would run in the check phase right after it, before the pipe is read;
  // the second runs after the next poll phase has delivered the signal.
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  if (isShuttingDown()) {
    logger?.log?.(`[relay] restart: a stop came in; not restarting ${unit}.`);
    return true;
  }
  const restart = runSystemctl(spawnSyncImpl, ['restart', '--no-block', unit]);
  if (restart.status !== 0) {
    logger?.log?.(`[relay] restart: systemctl --user restart --no-block ${unit} failed (${systemctlFailure(restart)}).`);
    return false;
  }
  logger?.log?.(`[relay] restart handed to systemd: ${unit} restarts with the code on disk.`);
  const stopped = await Promise.race([shutdownRequested.then(() => true), Promise.resolve(delay(handoverWaitMs)).then(isShuttingDown)]);
  if (!stopped) logger?.log?.(`[relay] restart: systemd did not stop ${unit} within ${Math.round(handoverWaitMs / 1000)} s.`);
  return stopped;
}

export async function runDirectRelaySupervisor({
  scriptPath,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  execArgv = process.execArgv,
  spawnImpl = spawn,
  stdio = ['ignore', 'pipe', 'pipe'],
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  exitImpl = (code) => process.exit(code),
  logger = console,
  installSignalHandlers = true,
  signals = process,
  nodeFlags = relayRuntimeNodeFlags,
  restartDelayMs = 500,
  maxCrashRestarts = 3,
  // A runtime that ran this long before it crashed starts the count afresh:
  // crashes days apart are not a crash loop.
  crashCountResetMs = 10 * 60 * 1000,
  now = Date.now,
  // How this process is run (detectRelayHosting); read at the first restart
  // request when not given.
  hosting = null,
  spawnSyncImpl = spawnSync,
  pid = process.pid,
  // How long a restart handed to systemd waits for its SIGTERM.
  handoverWaitMs = 30_000,
  // The streams the runtime's output is relayed to.
  stdout = process.stdout,
  stderr = process.stderr,
  // The supervisor's file log (installRelayConsoleLog), for what must not go
  // to a stream that failed.
  fileLog = null,
  // Under the Windows launcher's loop (RELAY_LAUNCHER_LOOP_FLAG in `args`):
  // its backoff (createLauncherBackoff), by default in the data folder.
  launcherBackoff = null,
} = {}) {
  const launcherLoop = Array.isArray(args) && args.some((arg) => String(arg) === RELAY_LAUNCHER_LOOP_FLAG);
  args = withoutLauncherLoopArg(args);
  const backoff = launcherLoop
    ? launcherBackoff || createLauncherBackoff({ statePath: path.join(relayDataDirOf({ env, serverDir: path.dirname(String(scriptPath || '')) }), RELAY_SUPERVISOR_STATE_FILE) })
    : null;
  let runtimeProc = null;
  let shuttingDown = false;
  let shutdownExitCode = 0;
  let shutdownSignal = null;
  let shutdownArrived;
  const shutdownRequested = new Promise((resolve) => { shutdownArrived = resolve; });

  const requestShutdown = (signal = 'SIGTERM', exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownExitCode = exitCode;
    shutdownSignal = signal;
    stopChildProcess(runtimeProc, { signal });
    shutdownArrived();
  };

  const handleSigInt = () => requestShutdown('SIGINT', 0);
  const handleSigTerm = () => requestShutdown('SIGTERM', 0);

  // Every way out says why before it goes; the 'exit' line catches any other.
  let exitSaid = false;
  const exitWith = (code, reason) => {
    exitSaid = true;
    logger?.log?.(`[supervisor] supervisor exiting code=${code} reason=${reason}`);
    // A stop, a stop on purpose and a signal end cleanly: the next start does not wait.
    backoff?.end(code === 0 || code === RELAY_STOP_EXIT_CODE);
    return exitImpl(code);
  };
  const exitBySignal = () => exitWith(shutdownExitCode, `signal signal=${shutdownSignal || 'SIGTERM'}`);
  const handleExit = (code) => {
    if (!exitSaid) logger?.error?.(`[supervisor] supervisor exiting code=${code} reason=unexpected`);
  };

  // A stream that fails (EPIPE: whoever read it went away) would end this
  // process as an unhandled 'error'. It is said once, in the file, and the
  // runtime's output is no longer relayed to it; the supervisor goes on.
  const broken = new Set();
  const streamErrorHandlers = [];
  for (const [name, stream] of [['stdout', stdout], ['stderr', stderr]]) {
    if (typeof stream?.on !== 'function') continue;
    const onError = (error) => {
      if (broken.has(name)) return;
      broken.add(name);
      const line = `[supervisor] ${name} failed (${error?.code || error?.message || error}); the runtime's output is no longer relayed to it.`;
      // Without the file, the other stream says it.
      if (fileLog?.write) fileLog.write('error', line);
      else if (name === 'stdout') logger?.error?.(line);
      else logger?.log?.(line);
    };
    stream.on('error', onError);
    streamErrorHandlers.push([stream, onError]);
  }
  const relay = (name, stream) => (chunk) => {
    if (broken.has(name)) return;
    try { stream.write(chunk); } catch {}
  };

  if (installSignalHandlers) {
    signals.on('SIGINT', handleSigInt);
    signals.on('SIGTERM', handleSigTerm);
    signals.on('exit', handleExit);
  }

  // `--token` goes to the first runtime only (see withoutTokenArg).
  const relaunchArgs = withoutTokenArg(args);
  let launches = 0;

  try {
    if (backoff) {
      const { streak, waitMs } = backoff.begin();
      if (waitMs > 0) {
        logger?.log?.(`[supervisor] the relay ended uncleanly ${streak} time${streak === 1 ? '' : 's'} in a row within 10 min; waiting ${Math.round(waitMs / 1000)} s before it starts again`);
        await Promise.race([shutdownRequested, Promise.resolve(delay(waitMs))]);
      }
    }
    let crashCount = 0;
    while (true) {
      // A Ctrl-C reaches the runtime (same process group) before this
      // supervisor's handler can run: the runtime's signal exit looks like a
      // crash, and the shutdown arrives during the delay. Never relaunch then.
      if (shuttingDown) {
        return await exitBySignal();
      }
      const startedAt = now();
      runtimeProc = spawnRelayRuntime({
        env,
        cwd,
        scriptPath,
        args: launches === 0 ? args : relaunchArgs,
        execArgv,
        spawnImpl,
        stdio,
        detached: false,
        logger,
        nodeFlags,
      });
      launches += 1;
      // Read on after a stream failed: a pipe nobody empties stops the runtime.
      if (runtimeProc.stdout?.on) {
        runtimeProc.stdout.on('data', relay('stdout', stdout));
      }
      if (runtimeProc.stderr?.on) {
        runtimeProc.stderr.on('data', relay('stderr', stderr));
      }

      const result = await waitForChildExit(runtimeProc);
      runtimeProc = null;

      if (result.error) {
        logger?.error?.(`[supervisor] runtime launch failed: ${result.error?.message || result.error}`);
        if (shuttingDown) return await exitBySignal();
        return await exitWith(1, 'launch-failed');
      }
      // Every exit, a clean one too: with the runtime's own exit line (or its
      // absence) this tells a stop from a kill.
      logger?.log?.(`[supervisor] runtime exited code=${result.code ?? 'none'} signal=${result.signal ?? 'none'} after=${formatUptime(now() - startedAt)}`);

      if (shuttingDown) {
        return await exitBySignal();
      }

      // A runtime killed by a signal (an out-of-memory abort is SIGABRT, the
      // kernel's OOM killer SIGKILL) exits with code null: a crash. Number(null)
      // is 0, which once ended the supervisor as if the runtime stopped cleanly.
      const exitCode = result.code !== null && result.code !== undefined && Number.isInteger(Number(result.code))
        ? Number(result.code)
        : null;
      const signal = exitCode === null ? (result.signal || null) : null;
      if (exitCode === RELAY_RESTART_EXIT_CODE) {
        crashCount = 0;
        const handedOver = await handRestartToSystemd({
          hosting: hosting || detectRelayHosting({ env }),
          spawnSyncImpl,
          pid,
          handoverWaitMs,
          shutdownRequested,
          isShuttingDown: () => shuttingDown,
          delay,
          logger,
        });
        // systemd's stop: this supervisor ends, systemd starts the next one.
        if (handedOver || shuttingDown) return await exitBySignal();
        logger?.log?.(`[relay] runtime requested restart; relaunching ${path.basename(String(scriptPath || ''))}...`);
        await delay(restartDelayMs);
        continue;
      }

      if (exitCode === 0) {
        return await exitWith(0, 'stop');
      }

      // Stopped on purpose, with its reason already said: not a crash.
      if (exitCode === RELAY_STOP_EXIT_CODE) {
        return await exitWith(RELAY_STOP_EXIT_CODE, 'stopped-on-purpose');
      }

      if (now() - startedAt >= crashCountResetMs) crashCount = 0;
      const attempt = crashCount + 1;
      const how = signal ? `signal ${signal}` : `exit code ${exitCode ?? 'null'}`;
      logger?.error?.(`[relay] runtime crashed with ${how} (crash ${attempt}/${maxCrashRestarts}).`);
      if (attempt >= maxCrashRestarts) {
        logger?.error?.('[relay] crash limit reached; supervisor stopping.');
        return await exitWith(1, 'crash-limit');
      }
      crashCount = attempt;
      await delay(restartDelayMs);
    }

  } finally {
    if (installSignalHandlers) {
      signals.off('SIGINT', handleSigInt);
      signals.off('SIGTERM', handleSigTerm);
      signals.off('exit', handleExit);
    }
    for (const [stream, onError] of streamErrorHandlers) stream.off?.('error', onError);
  }
}
