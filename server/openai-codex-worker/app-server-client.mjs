/**
 * The Codex app-server's JSON-RPC over stdio (`codex app-server --listen
 * stdio://`): one JSON object per line, JSON-RPC 2.0 without the `jsonrpc`
 * field.
 *
 * - createAppServerClient: requests with ids answered in any order,
 *   notifications, and the server's own requests (approvals, user input),
 *   each answered exactly once: by the handler's result, or with an error
 *   when the handler throws or there is none. The end of Codex's output
 *   rejects every open request.
 * - startCodexAppServer: spawns exactly the host's verified launch
 *   (codexLaunchSpawn), logs stderr only scrubbed and by whole lines, runs
 *   `initialize` (experimental API on), checks the version Codex reports
 *   against the allow-list entry the binary was verified with, then sends
 *   `initialized`. A refusal kills Codex and rejects with the host's code.
 */
import { spawn } from 'node:child_process';

import { OPENAI_CODEX_CLIENT_INFO, OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';
import { checkCodexVersion, classifyCodexSpawnError } from '../openai-codex/codex-binary.mjs';
import { codexLaunchSpawn } from '../openai-codex/codex-launch.mjs';

// Codex sends whole thread items on one line (a command's aggregated output).
export const CODEX_RPC_LINE_MAX = 64 * 1024 * 1024;
export const CODEX_RPC_TIMEOUT_MS = 60_000;
export const CODEX_INIT_TIMEOUT_MS = 30_000;
// After a close's end of stdin, then after the SIGTERM, Codex gets this long.
export const CODEX_KILL_GRACE_MS = 3_000;
export const STDERR_LINE_MAX = 16_384;

export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INTERNAL_ERROR = -32603;

export class CodexRpcError extends Error {
  constructor(message, { code = null, data = null, method = '', closed = false } = {}) {
    super(message);
    this.name = 'CodexRpcError';
    this.code = code;
    this.data = data;
    this.method = method;
    this.closed = closed;
  }
}

export class CodexHostError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'CodexHostError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {object} opts
 * @param {import('node:stream').Readable} opts.readable Codex's stdout
 * @param {import('node:stream').Writable} opts.writable Codex's stdin
 * @param {(method: string, params: object) => void} [opts.onNotification]
 * @param {(method: string, params: object, meta: {id}) => any} [opts.onRequest] the server's requests; its (awaited) value is the result
 */
export function createAppServerClient({
  readable,
  writable,
  onNotification = () => {},
  onRequest = null,
  timeoutMs = CODEX_RPC_TIMEOUT_MS,
  lineMax = CODEX_RPC_LINE_MAX,
  // false: the owner closes the client (startCodexAppServer at the process's
  // exit, so the error names the exit code).
  closeOnEnd = true,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  dbg = () => {},
} = {}) {
  const pending = new Map();
  let nextId = 1;
  let closedError = null;
  let buffer = '';
  let dropping = false;

  function write(message) {
    if (closedError) return false;
    try {
      writable.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (error) {
      dbg('codex rpc write failed', error?.message || String(error));
      return false;
    }
  }

  function settle(id, fn) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeoutImpl(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    fn(entry);
  }

  async function answer(id, method, params) {
    let response;
    try {
      if (typeof onRequest !== 'function') throw new CodexRpcError(`no handler for ${method}`, { code: RPC_METHOD_NOT_FOUND });
      const result = await onRequest(method, params, { id });
      response = { id, result: result === undefined ? null : result };
    } catch (error) {
      const code = Number.isInteger(error?.code) ? error.code : RPC_INTERNAL_ERROR;
      response = { id, error: { code, message: String(error?.message || 'refused') } };
    }
    write(response);
  }

  function handle(message) {
    if (!isObject(message)) return;
    const hasId = Object.hasOwn(message, 'id') && message.id !== null;
    const method = typeof message.method === 'string' ? message.method : '';
    if (method && hasId) {
      void answer(message.id, method, isObject(message.params) ? message.params : {});
      return;
    }
    if (method) {
      try { onNotification(method, isObject(message.params) ? message.params : {}); } catch (error) {
        dbg('codex notification handler failed', method, error?.message || String(error));
      }
      return;
    }
    if (!hasId) return;
    settle(message.id, (entry) => {
      if (Object.hasOwn(message, 'error') && message.error) {
        const error = message.error;
        entry.reject(new CodexRpcError(String(error.message || `${entry.method} failed`), { code: error.code ?? null, data: error.data ?? null, method: entry.method }));
      } else {
        entry.resolve(message.result ?? null);
      }
    });
  }

  function onLine(line) {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      dbg('codex rpc: a line that is not JSON was dropped', `${text.length} chars`);
      return;
    }
    handle(message);
  }

  function onData(chunk) {
    buffer += String(chunk);
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (dropping) dropping = false;
      else onLine(line);
      index = buffer.indexOf('\n');
    }
    if (buffer.length > lineMax) {
      dbg('codex rpc: an overlong line was dropped', `${buffer.length}+ chars`);
      buffer = '';
      dropping = true;
    }
  }

  function close(reason = 'Codex closed its output') {
    if (closedError) return;
    closedError = reason instanceof Error ? reason : new CodexRpcError(String(reason), { closed: true });
    if (!(closedError instanceof CodexRpcError)) closedError.closed = true;
    for (const id of [...pending.keys()]) settle(id, (entry) => entry.reject(closedError));
  }

  readable.setEncoding?.('utf8');
  readable.on('data', onData);
  if (closeOnEnd) {
    readable.on('end', () => close());
    readable.on('close', () => close());
  }
  readable.on('error', (error) => close(new CodexRpcError(`Codex output failed: ${error?.message || error}`, { closed: true })));
  writable.on?.('error', (error) => dbg('codex stdin error', error?.message || String(error)));

  function request(method, params = {}, { timeoutMs: ms = timeoutMs, signal = null } = {}) {
    if (closedError) return Promise.reject(closedError);
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const entry = { method, resolve, reject, timer: null, signal, onAbort: null };
      pending.set(id, entry);
      if (ms > 0) {
        entry.timer = setTimeoutImpl(() => settle(id, (e) => e.reject(new CodexRpcError(`${method} timed out after ${ms} ms`, { method, code: 'timeout' }))), ms);
        entry.timer?.unref?.();
      }
      if (signal) {
        if (signal.aborted) {
          settle(id, (e) => e.reject(new CodexRpcError(`${method} aborted`, { method, code: 'aborted' })));
          return;
        }
        entry.onAbort = () => settle(id, (e) => e.reject(new CodexRpcError(`${method} aborted`, { method, code: 'aborted' })));
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      if (!write({ id, method, params })) {
        settle(id, (e) => e.reject(closedError || new CodexRpcError(`${method} could not be sent`, { method, closed: true })));
      }
    });
  }

  function notify(method, params) {
    return write(params === undefined ? { method } : { method, params });
  }

  return {
    request,
    notify,
    close,
    get closed() { return Boolean(closedError); },
    pendingCount: () => pending.size,
  };
}

/** A line-wise stderr logger: whole lines only, scrubbed, an overlong one cut at whitespace. */
export function createStderrLines(logLine, { scrub = (text) => text, max = STDERR_LINE_MAX } = {}) {
  let tail = '';
  let dropping = false;
  const emit = (line) => {
    const clean = scrub(line).trim();
    if (clean) logLine(clean.slice(0, 400));
  };
  return {
    push(chunk) {
      tail += String(chunk || '');
      const lines = tail.split(/\r?\n/);
      tail = lines.pop() || '';
      for (const line of lines) {
        if (dropping) { dropping = false; continue; }
        emit(line);
      }
      if (tail.length > max) {
        const window = scrub(tail).slice(0, max);
        const cut = window.search(/\s\S*$/);
        emit(cut > 0 ? `${scrub(window.slice(0, cut))} [cut]` : '[cut]');
        tail = '';
        dropping = true;
      }
    },
    flush() {
      if (tail && !dropping) emit(tail);
      tail = '';
      dropping = false;
    },
  };
}

/**
 * Starts one app-server for a verified launch (resolveCodexLaunch's result).
 * Resolves to a handle once Codex is initialized and its version checked.
 */
export async function startCodexAppServer({
  launch,
  cwd = process.cwd(),
  spawnImpl = spawn,
  onNotification = () => {},
  onRequest = null,
  onExit = () => {},
  scrub = (text) => text,
  clientInfo = OPENAI_CODEX_CLIENT_INFO,
  initTimeoutMs = CODEX_INIT_TIMEOUT_MS,
  killGraceMs = CODEX_KILL_GRACE_MS,
  platform = process.platform,
  signal = null,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  dbg = () => {},
} = {}) {
  if (!launch?.ok) throw new CodexHostError(launch?.code || OPENAI_CODEX_CODES.sdkMissing, launch?.message || 'Codex is not ready');
  const start = codexLaunchSpawn(launch, spawnImpl);
  let child;
  try {
    // POSIX: its own process group, so a kill reaches what Codex started in it.
    child = start(launch.command, launch.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: platform !== 'win32' });
  } catch (error) {
    const refused = classifyCodexSpawnError(error);
    throw new CodexHostError(refused.code, refused.message, { cause: error });
  }
  let exitInfo = null;
  let resolveExited;
  const whenExited = new Promise((resolve) => { resolveExited = resolve; });
  const stderr = createStderrLines((line) => dbg('codex stderr', line), { scrub });
  child.stderr?.on('data', (chunk) => stderr.push(chunk));

  const client = createAppServerClient({
    readable: child.stdout,
    writable: child.stdin,
    onNotification,
    onRequest,
    closeOnEnd: false,
    setTimeoutImpl,
    clearTimeoutImpl,
    dbg,
  });

  let spawnFailure = null;
  child.on('error', (error) => {
    if (!exitInfo && !child.pid) spawnFailure = error;
    dbg('codex process error', error?.code || error?.message || String(error));
    client.close(new CodexRpcError(`Codex could not run (${error?.code || error?.message || 'error'})`, { closed: true }));
  });
  child.on('exit', (code, sig) => {
    exitInfo = { code, signal: sig };
    stderr.flush();
    client.close(new CodexRpcError(`Codex stopped (${sig ? `signal ${sig}` : `exit ${code}`})`, { closed: true, data: exitInfo }));
    try { onExit(exitInfo); } catch {}
    resolveExited(exitInfo);
  });

  function signalTree(name) {
    if (exitInfo || !child.pid) return;
    try {
      if (platform !== 'win32') process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      try { child.kill(name); } catch {}
    }
  }

  async function waitExit(ms) {
    if (exitInfo) return true;
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeoutImpl(() => resolve(false), ms); timer?.unref?.(); });
    const done = await Promise.race([whenExited.then(() => true), timedOut]);
    clearTimeoutImpl(timer);
    return done;
  }

  /** SIGTERM to Codex's process group, SIGKILL after the grace. */
  async function kill() {
    if (exitInfo) return exitInfo;
    signalTree('SIGTERM');
    if (!(await waitExit(killGraceMs))) signalTree('SIGKILL');
    await waitExit(killGraceMs);
    return exitInfo;
  }

  /** The end of stdin first (Codex exits on it), then kill. */
  async function close() {
    if (exitInfo) return exitInfo;
    try { child.stdin?.end(); } catch {}
    if (await waitExit(killGraceMs)) return exitInfo;
    return kill();
  }

  const onAbort = () => { void kill(); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
  let init;
  try {
    if (signal?.aborted) throw new CodexHostError('openai-codex.aborted', 'Codex start was stopped');
    init = await client.request('initialize', {
      clientInfo,
      capabilities: { experimentalApi: true },
    }, { timeoutMs: initTimeoutMs, signal });
    const version = checkCodexVersion(init, launch.entry);
    if (!version.ok) throw new CodexHostError(version.code, version.message, { found: version.found ?? null });
    client.notify('initialized');
  } catch (error) {
    await kill();
    if (spawnFailure) {
      const refused = classifyCodexSpawnError(spawnFailure);
      throw new CodexHostError(refused.code, refused.message, { cause: spawnFailure });
    }
    if (signal?.aborted) throw new CodexHostError('openai-codex.aborted', 'Codex start was stopped');
    throw error;
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }

  return {
    child,
    client,
    init,
    request: client.request,
    notify: client.notify,
    kill,
    close,
    whenExited,
    get exited() { return Boolean(exitInfo); },
    get exitInfo() { return exitInfo; },
    get pid() { return child.pid; },
  };
}
