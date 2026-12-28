'use strict';

// The gateway's client side for a stdio MCP server (plan §7.3): one child
// process per (conversation, server), started at the first request, in the
// session's folder or the server's fixed one. It speaks newline-delimited
// JSON-RPC on stdin and stdout; what it writes on stderr goes to the server's
// ring log, without a relay secret's value.
//
// The child's environment is PATH, HOME and LANG (on Windows also what a
// program needs to start there), then the server's own variables: literals
// and secrets. Nothing else of the relay's environment reaches it.
//
// A child that ends by itself is started again at the next request, after
// 1 s, 5 s and 30 s; a fourth end in a row leaves it down until the server
// is edited or tested. A secret set again restarts the child once nothing
// is in flight. close() ends the child and every process it started.
//
// The session has the shape of createUpstreamHttpSession's: request(),
// protocolVersion(), close().

import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';

import { MCP_CLIENT_INFO, MCP_PROTOCOL_VERSIONS, McpUpstreamError, quoteServerText } from './upstream-http.mjs';

export const MCP_STDIO_RESTART_DELAYS_MS = Object.freeze([1_000, 5_000, 30_000]);
export const MCP_STDIO_LOG_LINES = 200;
const LOG_LINE_MAX = 2_000;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// What a program needs to start on Windows, besides PATH, HOME and LANG.
const WINDOWS_BASE = ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PROGRAMDATA'];

/**
 * The child's environment: the base names from `base` (the relay's own),
 * then the server's variables (`env`: name → {value} | {secret}), the
 * secrets from `values` (name → value). A secret not in `values` is left out.
 */
export function stdioChildEnv({ env = null, values = new Map(), base = process.env, platform = process.platform } = {}) {
  const out = {};
  const names = ['PATH', 'HOME', 'LANG', ...(platform === 'win32' ? WINDOWS_BASE : [])];
  const lookup = new Map(Object.keys(base || {}).map((key) => [key.toUpperCase(), key]));
  for (const name of names) {
    const key = platform === 'win32' ? lookup.get(name) : name;
    if (key && typeof base[key] === 'string') out[key] = base[key];
  }
  if (isMap(env)) {
    for (const [name, entry] of Object.entries(env)) {
      if (isMap(entry) && typeof entry.secret === 'string') {
        if (values.has(entry.secret)) out[name] = String(values.get(entry.secret));
      } else if (isMap(entry) && typeof entry.value === 'string') {
        out[name] = entry.value;
      }
    }
  }
  return out;
}

// On Windows a program runs as itself without a shell: an .exe or .com, a
// node script (run with this Node), or an npm shim (.cmd) of a node script,
// which runs as that script. Any other .cmd or .bat would need cmd.exe,
// which reads the args as its own syntax: refused.
const WINDOWS_NODE_SCRIPT = /\.(?:js|mjs|cjs)$/i;
const WINDOWS_PROGRAM = /\.(?:exe|com)$/i;
const WINDOWS_BATCH = /\.(?:cmd|bat)$/i;
const SHIM_MAX_BYTES = 16 * 1024;
// npm's cmd-shim: `"%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*`.
const NPM_SHIM_TARGET = /"%_prog%"\s+"%dp0%\\([^"%\r\n]+)"\s+%\*/;

/**
 * How `command` + `args` start on `platform` without a shell:
 * { command, args } or { refusal }. Elsewhere than Windows they start as given.
 * `readFile(path)` gives a shim's text, `isFile(path)` whether its script is there.
 */
export function stdioLaunchOf({ command, args = [], platform = process.platform, execPath = process.execPath, readFile, isFile } = {}) {
  if (platform !== 'win32') return { command, args };
  const file = String(command || '');
  if (WINDOWS_PROGRAM.test(file)) return { command: file, args };
  if (WINDOWS_NODE_SCRIPT.test(file)) return { command: execPath, args: [file, ...args] };
  if (WINDOWS_BATCH.test(file)) {
    let text = '';
    try { text = String(readFile(file)).slice(0, SHIM_MAX_BYTES); } catch {}
    const target = NPM_SHIM_TARGET.exec(text)?.[1];
    if (target && WINDOWS_NODE_SCRIPT.test(target)) {
      const script = path.win32.resolve(path.win32.dirname(file), target);
      let there = false;
      try { there = !!isFile(script); } catch {}
      if (there) return { command: execPath, args: [script, ...args] };
    }
    return { refusal: `${path.win32.basename(file)} needs cmd.exe to run, which OAR does not use for MCP servers: give the .exe or the node script it starts.` };
  }
  return { refusal: `${path.win32.basename(file)} is not a program Windows starts without a shell: give an .exe, a .com or a node script.` };
}

const quotePs = (text) => `'${String(text).replace(/'/g, "''")}'`;

/**
 * Ends `child` and every process it started, also once `child` itself has
 * exited. POSIX: the child leads its own process group, so the group is
 * signalled by its pid whatever the leader's state. Windows: a running child
 * goes with taskkill /T; once it has exited, the processes it started (parent
 * pid = its pid, started after it, while no process holds that pid again) are
 * ended with their trees.
 */
export function stdioKillTree(child, {
  platform = process.platform,
  processKill = (pid, signal) => process.kill(pid, signal),
  spawnImpl = nodeSpawn,
} = {}) {
  if (!child) return;
  const pid = Number.isSafeInteger(child.pid) && child.pid > 0 ? child.pid : null;
  const running = child.exitCode === null && child.signalCode === null;
  const killLeader = () => { if (running) { try { child.kill('SIGKILL'); } catch {} } };
  if (!pid) { killLeader(); return; }
  if (platform !== 'win32') {
    try { processKill(-pid, 'SIGKILL'); } catch { killLeader(); }
    return;
  }
  try {
    let killer;
    if (running) {
      killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      const since = new Date(Number(child.oarStartedAt) || 0).toISOString();
      const script = [
        `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { exit 0 }`,
        `$since = [datetime]::Parse(${quotePs(since)}).ToUniversalTime()`,
        `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | Where-Object { $_.CreationDate.ToUniversalTime() -ge $since } | ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F | Out-Null }`,
      ].join('; ');
      killer = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' });
    }
    killer?.on?.('error', killLeader);
  } catch {
    killLeader();
  }
}

/** A ring of the last `max` lines a server wrote on stderr, each passed through `scrub`. */
export function createStderrLog({ max = MCP_STDIO_LOG_LINES, scrub = (text) => text, now = () => Date.now() } = {}) {
  const lines = [];
  let partial = '';
  // An unfinished line is held up to this many characters, so a secret across the shown
  // cut is still whole when it is scrubbed; past it the line is logged once and the rest
  // of it dropped (never logged as a new line that may start inside a secret).
  const holdMax = LOG_LINE_MAX * 4;
  let dropping = false;
  function push(line) {
    // Scrubbed whole, then cut: a secret across the cut is never left half in the log.
    const clean = scrub(line);
    const text = clean.length > LOG_LINE_MAX ? `${clean.slice(0, LOG_LINE_MAX)}…` : clean;
    lines.push({ at: new Date(now()).toISOString(), text });
    if (lines.length > max) lines.splice(0, lines.length - max);
  }
  return {
    write(chunk) {
      partial += String(chunk);
      const parts = partial.split(/\r?\n/);
      partial = parts.pop();
      if (dropping && parts.length) { parts.shift(); dropping = false; }
      for (const line of parts) if (line) push(line);
      if (dropping) partial = '';
      else if (partial.length > holdMax) { push(partial); partial = ''; dropping = true; }
    },
    note(text) { push(`[oar] ${text}`); },
    lines: () => lines.map((line) => ({ ...line })),
  };
}

/**
 * @param {object} options
 * @param {string} options.command      absolute path of the program
 * @param {string[]} [options.args]
 * @param {string} options.cwd
 * @param {Function} options.env        () => the child's environment (stdioChildEnv), read at each start
 * @param {Function} [options.envKey]   () => a text that changes when a secret in it is set again
 * @param {number} options.timeoutMs    per request
 * @param {number} options.readCap      bytes of one line read at most
 * @param {object} [options.log]        createStderrLog()
 * @param {Function} [options.onServerRequest]
 * @param {Function} [options.spawnImpl]
 * @param {Function} [options.killImpl] (child) => void; ends the child's tree
 * @param {Function} [options.sleep]    ms => Promise
 */
export function createUpstreamStdioSession({
  command,
  args = [],
  cwd,
  env,
  envKey = () => '',
  timeoutMs,
  readCap,
  log = createStderrLog(),
  onServerRequest = () => {},
  spawnImpl = nodeSpawn,
  killImpl = null,
  sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); }),
  now = () => Date.now(),
  platform = process.platform,
} = {}) {
  const endTree = killImpl || ((target) => stdioKillTree(target, { platform }));
  let child = null;
  let startedKey = null;
  let protocolVersion = null;
  let initializing = null;
  let nextId = 1;
  let closed = false;
  let crashes = 0;
  let endedAt = 0;
  let inFlight = 0;
  const pending = new Map();

  function failPending(error) {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  }

  function stopChild(reason) {
    const running = child;
    child = null;
    protocolVersion = null;
    initializing = null;
    if (running) {
      running.oarStopped = true;
      try { endTree(running); } catch {}
    }
    if (reason) failPending(reason);
  }

  function send(message) {
    if (!child?.stdin?.writable) throw new McpUpstreamError('down', 'the server process is not running');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function refuseServerRequest(message) {
    onServerRequest(String(message.method || ''));
    try { send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'OAR does not offer this to MCP servers.' } }); } catch {}
  }

  function onLine(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch {
      log.note(`not JSON on stdout: ${quoteServerText(line, 120)}`);
      return;
    }
    if (!isMap(message)) return;
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) refuseServerRequest(message);
      return;
    }
    const entry = pending.get(message.id);
    if (!entry || (message.result === undefined && message.error === undefined)) return;
    pending.delete(message.id);
    entry.resolve({ message, bytes: Buffer.byteLength(line, 'utf8') });
  }

  function start() {
    if (closed) throw new McpUpstreamError('aborted', 'the session was closed');
    const key = envKey();
    let spawned;
    try {
      spawned = spawnImpl(command, args, {
        cwd,
        env: env(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // Its own process group on POSIX, so close() ends what it started too.
        detached: platform !== 'win32',
        shell: false,
      });
    } catch (error) {
      throw new McpUpstreamError('down', `could not start the server (${quoteServerText(error?.code || error?.name || 'error', 60)})`);
    }
    spawned.oarStartedAt = Date.now();
    child = spawned;
    startedKey = key;
    let buffer = '';
    let size = 0;
    spawned.stdout.setEncoding?.('utf8');
    spawned.stdout.on('data', (chunk) => {
      if (child !== spawned) return;
      const text = String(chunk);
      const cut = text.lastIndexOf('\n');
      if (cut === -1) {
        buffer += text;
        size += Buffer.byteLength(text, 'utf8');
      } else {
        const lines = (buffer + text.slice(0, cut)).split('\n');
        buffer = text.slice(cut + 1);
        size = Buffer.byteLength(buffer, 'utf8');
        for (const line of lines) {
          if (Buffer.byteLength(line, 'utf8') > readCap) {
            log.note(`a line over ${readCap} bytes: the process is ended`);
            stopChild(new McpUpstreamError('too_large', `the answer was over ${readCap} bytes`));
            return;
          }
          onLine(line.replace(/\r$/, ''));
        }
      }
      if (size > readCap) {
        log.note(`a line over ${readCap} bytes: the process is ended`);
        stopChild(new McpUpstreamError('too_large', `the answer was over ${readCap} bytes`));
      }
    });
    spawned.stderr?.setEncoding?.('utf8');
    spawned.stderr?.on('data', (chunk) => log.write(chunk));
    spawned.stdin?.on?.('error', () => {});
    const ended = (what) => {
      if (spawned.oarEnded) return;
      spawned.oarEnded = true;
      if (child === spawned) {
        child = null;
        protocolVersion = null;
        initializing = null;
      }
      if (spawned.oarStopped) return;
      // It ended by itself: what it started may still run, with the server's env.
      try { endTree(spawned); } catch {}
      crashes += 1;
      endedAt = now();
      log.note(`the process ended (${what})`);
      failPending(new McpUpstreamError('down', `the server process ended (${what})`));
    };
    spawned.on('error', (error) => ended(quoteServerText(error?.code || error?.name || 'error', 60)));
    spawned.on('exit', (code, signal) => ended(signal ? `signal ${signal}` : `exit code ${code}`));
  }

  /** A child that ended by itself: wait out its delay, or stay down after the last one. */
  async function restartGate(signal) {
    if (child || crashes === 0) return;
    const delay = MCP_STDIO_RESTART_DELAYS_MS[crashes - 1];
    if (delay === undefined) {
      throw new McpUpstreamError('down', `the server process ended ${crashes} times in a row; it stays down until the server is edited or tested`);
    }
    const left = endedAt + delay - now();
    if (left <= 0) return;
    if (left > timeoutMs) throw new McpUpstreamError('down', `the server process ended; it starts again in ${Math.ceil(left / 1000)} s`);
    await new Promise((resolve, reject) => {
      const stop = () => reject(new McpUpstreamError('aborted', 'the call was stopped'));
      if (signal?.aborted) return stop();
      signal?.addEventListener?.('abort', stop, { once: true });
      sleep(left).then(() => { signal?.removeEventListener?.('abort', stop); resolve(); });
    });
  }

  function exchange(message, { signal = null } = {}) {
    return new Promise((resolve, reject) => {
      const id = message.id;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new McpUpstreamError('timeout', `timed out after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      timer.unref?.();
      const stop = () => {
        pending.delete(id);
        clearTimeout(timer);
        try { send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'stopped' } }); } catch {}
        reject(new McpUpstreamError('aborted', 'the call was stopped'));
      };
      if (signal?.aborted) return stop();
      signal?.addEventListener?.('abort', stop, { once: true });
      const done = (fn) => (value) => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', stop);
        fn(value);
      };
      pending.set(id, { resolve: done(resolve), reject: done(reject) });
      try { send(message); } catch (error) {
        pending.delete(id);
        done(reject)(error);
      }
    });
  }

  async function initialize(signal) {
    await restartGate(signal);
    if (!child) start();
    const { message } = await exchange({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: MCP_CLIENT_INFO },
    }, { signal });
    if (message.error) throw new McpUpstreamError('protocol', `initialize failed: ${quoteServerText(message.error.message || 'error')}`);
    const chosen = message.result?.protocolVersion;
    if (!MCP_PROTOCOL_VERSIONS.includes(chosen)) throw new McpUpstreamError('protocol', `the server speaks MCP ${quoteServerText(chosen || 'unknown', 40)}, which OAR does not`);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    protocolVersion = chosen;
    return message.result;
  }

  // A secret set again: the child starts again with it, once nothing is in flight.
  function freshen() {
    if (child && inFlight === 0 && envKey() !== startedKey) {
      log.note('a secret it uses was set again: the process is started again');
      stopChild(null);
    }
  }

  function ready(signal) {
    if (closed) return Promise.reject(new McpUpstreamError('aborted', 'the session was closed'));
    if (child && protocolVersion) return Promise.resolve();
    initializing ??= initialize(signal).finally(() => { initializing = null; });
    return initializing;
  }

  return {
    async request(method, params = {}, { signal = null } = {}) {
      freshen();
      inFlight += 1;
      try {
        await ready(signal);
        const answer = await exchange({ jsonrpc: '2.0', id: nextId++, method, params }, { signal });
        crashes = 0;
        if (answer.message.error) {
          throw new McpUpstreamError('rpc', quoteServerText(answer.message.error.message || 'the server answered an error'), { code: answer.message.error.code });
        }
        return { result: answer.message.result, bytes: answer.bytes };
      } finally {
        inFlight -= 1;
      }
    },

    protocolVersion: () => protocolVersion,
    sessionId: () => null,
    /** Whether a child runs now (tests, Settings). */
    running: () => !!child,
    pid: () => child?.pid ?? null,

    /** Ends the child and every process it started. */
    close() {
      if (closed) return;
      closed = true;
      stopChild(new McpUpstreamError('aborted', 'the session was closed'));
    },
  };
}
