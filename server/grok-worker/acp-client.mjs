/**
 * Minimal ACP JSON-RPC client over a child-process stdio transport.
 * Adapted from grok-remote research (read-only reference); lives in
 * copilot-remote so the Grok provider does not depend on that tree.
 */
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

import {
  createTurnLiveness,
  createTurnStalledError,
  resolveTurnStallWindows,
} from '../../shared/worker-runtime/turn-liveness.mjs';
import { windowsSystemToolPath } from '../../shared/windows-system-tools.mjs';
import { checkKillTarget } from '../../shared/process-kill-guard.mjs';

function whichCommand(command = 'grok') {
  const value = String(command || 'grok').trim() || 'grok';
  return value;
}

// Prompt watchdog defaults: a turn that produces no ACP traffic for too long
// (while no client-side work is pending) is stalled; the ceiling bounds a
// single prompt absolutely. Both are overridable per call. How long "too
// long" is depends on what the agent is doing
// (shared/worker-runtime/turn-liveness.mjs): a prompt in flight is a model
// request unless one of the agent's own tool calls is open, and the
// inactivity window below is the base the two are derived from.
export const ACP_PROMPT_INACTIVITY_MS = 120_000;
export const ACP_PROMPT_MAX_TURN_MS = 1_800_000;
// How long the watchdog waits for its `holdStall` question before treating
// the silence as a stall after all.
export const ACP_HOLD_CHECK_TIMEOUT_MS = 10_000;

// The Grok CLI connects a session's MCP servers in the background after
// session/new or session/load has answered, and reports each one with this
// notification: `{ sessionId, name, source, status, reason, tools }`, status
// `ready` once the server has answered initialize and tools/list, or
// `unavailable` when its handshake failed (the CLI then retries a few times).
export const ACP_MCP_SERVER_STATUS_METHOD = '_x.ai/mcp/server_status';
export const MCP_SERVER_READY_STATUS = 'ready';
// Sent once all MCP servers of a session are connected: `{ sessionId,
// mcpToolCount, elapsedMs }`. A wait for a server no status was reported for
// ends with it, for a CLI build that sends this but not the per-server status.
export const ACP_MCP_INITIALIZED_METHOD = '_x.ai/mcp_initialized';
export const MCP_ALL_SERVERS_INITIALIZED_REASON = 'all servers initialized';
// Grok's own session updates beside ACP's `session/update`, in the same
// `{ sessionId, update: { sessionUpdate, … } }` shape: `subagent_spawned`,
// `subagent_finished`, `turn_completed` (grok-subagents.mjs reads them).
export const ACP_XAI_SESSION_UPDATE_METHOD = '_x.ai/session/update';

// Sub-agent ids and child session ids a session remembers (see
// sessionUpdateOf), the oldest dropped past this many.
const MAX_KNOWN_SUBAGENT_IDS = 500;

function subagentIdsOfUpdate(update) {
  return [
    update.subagent_id || update.subagentId,
    update.child_session_id || update.childSessionId,
  ].map((id) => String(id || '').trim()).filter(Boolean);
}

/**
 * The update of a `session/update` or `_x.ai/session/update` notification
 * for `sessionId`, or null. A sub-agent frame (`subagent_*`) sent on its
 * child's session is the parent's when it names the parent session, or when
 * its sub-agent or child session is one `knownSubagentIds` holds; no other
 * frame of a child session is. `knownSubagentIds` (a Set, optional) learns
 * the ids of every `subagent_spawned` taken.
 */
export function sessionUpdateOf(msg, sessionId, knownSubagentIds = null) {
  if (msg?.method !== 'session/update' && msg?.method !== ACP_XAI_SESSION_UPDATE_METHOD) return null;
  const update = msg.params?.update || msg.params;
  if (!update || typeof update !== 'object') return null;
  const kind = String(update.sessionUpdate || update.type || '').trim();
  const subagentFrame = msg.method === ACP_XAI_SESSION_UPDATE_METHOD && kind.startsWith('subagent_');
  const frameSession = msg.params?.sessionId;
  if (frameSession && sessionId && frameSession !== sessionId) {
    if (!subagentFrame) return null;
    const parent = update.parent_session_id || update.parentSessionId;
    const known = parent === sessionId
      || (knownSubagentIds instanceof Set
        && [frameSession, ...subagentIdsOfUpdate(update)].some((id) => knownSubagentIds.has(String(id))));
    if (!known) return null;
  }
  if (subagentFrame && kind === 'subagent_spawned' && knownSubagentIds instanceof Set) {
    for (const id of subagentIdsOfUpdate(update)) {
      knownSubagentIds.delete(id);
      knownSubagentIds.add(id);
    }
    while (knownSubagentIds.size > MAX_KNOWN_SUBAGENT_IDS) {
      knownSubagentIds.delete(knownSubagentIds.values().next().value);
    }
  }
  return update;
}
// Statuses that end a wait without a ready server: the prompt need not keep
// waiting on a server whose start has failed.
const MCP_SERVER_FAILED_STATUSES = new Set(['unavailable', 'failed', 'error', 'disabled']);

// The Grok CLI cuts an MCP tool result inline at 20,000 bytes unless its
// environment raises the cap; a relay_tool answer (a session read, a long
// reply) easily runs past that. The CLI reads either name; one the host set
// itself wins over this default.
export const GROK_MCP_OUTPUT_ENV_NAMES = Object.freeze(['GROK_MAX_MCP_OUTPUT_BYTES', 'MAX_MCP_OUTPUT_BYTES']);
export const GROK_MAX_MCP_OUTPUT_BYTES = 65_536;

/** The Grok CLI child's environment: the one passed on, plus OAR's defaults. */
export function buildGrokChildEnv(env = process.env) {
  const base = env && typeof env === 'object' ? env : {};
  const hostSetsCap = GROK_MCP_OUTPUT_ENV_NAMES.some((name) => String(base[name] ?? '').trim() !== '');
  return {
    ...base,
    GROK_DISABLE_AUTOUPDATER: base.GROK_DISABLE_AUTOUPDATER || '1',
    ...(hostSetsCap ? {} : { [GROK_MCP_OUTPUT_ENV_NAMES[0]]: String(GROK_MAX_MCP_OUTPUT_BYTES) }),
  };
}

function mcpServerStateKey(sessionId, name) {
  return `${String(sessionId || '')}\u0000${String(name || '')}`;
}

/**
 * An MCP server launch (`{ command, args, env }`, see
 * server/mcp/oar-mcp-server.mjs `buildOarMcpServerLaunch`) in the ACP stdio
 * shape `session/new` and `session/load` take: no `type` field (that marks the
 * http/sse transports), `args` and `env` always present, `env` as a list of
 * `{ name, value }` pairs.
 */
export function toAcpStdioMcpServer(launch, name = 'oar') {
  const env = launch?.env && typeof launch.env === 'object' ? launch.env : {};
  return {
    name: String(name || '').trim() || 'oar',
    command: String(launch?.command || ''),
    args: Array.isArray(launch?.args) ? launch.args.map((arg) => String(arg)) : [],
    env: Object.entries(env).map(([key, value]) => ({ name: key, value: String(value ?? '') })),
  };
}

/**
 * An AcpClient class whose sessions carry `mcpServers` unless the caller
 * passes its own. Lets the turn runner hand the adapter (which builds the
 * client and opens the session in one step) a client that already knows them.
 */
export function withAcpMcpServers(BaseClient, mcpServers = []) {
  const servers = Array.isArray(mcpServers) ? mcpServers : [];
  return class AcpClientWithMcpServers extends BaseClient {
    constructor(opts = {}) {
      super({ ...opts, mcpServers: Array.isArray(opts?.mcpServers) ? opts.mcpServers : servers });
    }
  };
}

/**
 * Pick the one-shot allow option from an ACP permission request. A blanket
 * "allow always" would grant more than the relay's per-request approval
 * parity intends; a missing/unrecognizable option list falls back to the
 * conventional id.
 */
export function pickAllowOnceOptionId(rawOptions) {
  const options = Array.isArray(rawOptions) ? rawOptions : [];
  const idOf = (opt) => String(opt?.optionId || opt?.id || '').toLowerCase();
  const allowOnce = options.find((opt) => {
    const id = idOf(opt);
    return id.includes('allow') && !id.includes('always') && !id.includes('reject') && !id.includes('deny');
  });
  const allowAny = options.find((opt) => idOf(opt).includes('allow'));
  return String(
    allowOnce?.optionId || allowOnce?.id
    || allowAny?.optionId || allowAny?.id
    || 'allow-once',
  );
}

export class AcpClient extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} [opts.command]
   * @param {string[]} [opts.args]
   * @param {string} [opts.cwd]
   * @param {NodeJS.ProcessEnv} [opts.env]
   * @param {boolean} [opts.alwaysApprove]
   * @param {Array<object>} [opts.mcpServers] ACP McpServer entries every
   *   session/new and session/load carries (see toAcpStdioMcpServer)
   * @param {typeof spawn} [opts.spawnImpl]
   *
   * Options for agents other than Grok (all optional; left out, the client
   * behaves as it always has for Grok):
   * @param {object} [opts.clientCapabilities] what initialize advertises
   *   instead of fs read/write + terminal
   * @param {(env: object) => object} [opts.childEnv] builds the child's
   *   environment from `env` instead of buildGrokChildEnv (an agent whose
   *   environment is built from an allow-list passes it through as it is)
   * @param {(msg: object) => (string|{outcome: string, optionId?: string}|null)} [opts.permissionPolicy]
   *   answers a session/request_permission that no 'permission' listener
   *   takes, instead of the one-shot allow: an option id, an outcome object,
   *   or null for `cancelled`
   * @param {string} [opts.agentLabel] the agent's name in the stall errors
   * @param {(sessionId: string) => void} [opts.beforeCancel] runs before
   *   every session/cancel this client sends, the watchdog's included (an
   *   agent that must have its open permission requests answered first)
   * @param {number} [opts.killGraceMs] after dispose's SIGTERM, a SIGKILL
   *   once this long has passed without an exit (0: none, as for Grok)
   */
  constructor(opts = {}) {
    super();
    this.beforeCancel = typeof opts.beforeCancel === 'function' ? opts.beforeCancel : null;
    this.killGraceMs = Number(opts.killGraceMs) > 0 ? Number(opts.killGraceMs) : 0;
    this.clientCapabilities = opts.clientCapabilities && typeof opts.clientCapabilities === 'object'
      ? opts.clientCapabilities
      : null;
    this.childEnv = typeof opts.childEnv === 'function' ? opts.childEnv : buildGrokChildEnv;
    this.permissionPolicy = typeof opts.permissionPolicy === 'function' ? opts.permissionPolicy : null;
    this.agentLabel = String(opts.agentLabel || '').trim() || 'Grok';
    this.mcpServers = Array.isArray(opts.mcpServers) ? opts.mcpServers.map((server) => ({ ...server })) : [];
    this.command = whichCommand(opts.command || 'grok');
    this.args = Array.isArray(opts.args) ? [...opts.args] : ['agent', '--no-leader', 'stdio'];
    if (opts.alwaysApprove && !this.args.includes('--always-approve') && !this.args.includes('--yolo')) {
      const i = this.args.indexOf('agent');
      if (i >= 0) this.args = [...this.args.slice(0, i + 1), '--always-approve', ...this.args.slice(i + 1)];
      else this.args = ['--always-approve', ...this.args];
    }
    this.spawnCwd = opts.cwd || process.cwd();
    this.env = opts.env || process.env;
    this.spawnImpl = opts.spawnImpl || spawn;
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.requestHandlers = new Map();
    this._bufferErr = '';
    this.dead = false;
    this.initializeResult = null;
    this.lastActivityAt = Date.now();
    // The latest ACP_MCP_SERVER_STATUS_METHOD report per session and server
    // name. Kept from the first line on: a report can arrive before the
    // session/new answer it belongs to has been read.
    this.mcpServerStates = new Map();
    // Sessions the agent reported ACP_MCP_INITIALIZED_METHOD for.
    this.mcpInitializedSessions = new Set();
    // Per session: the sub-agent and child session ids its sub-agent frames
    // named (sessionUpdateOf), shared by every reader of that session.
    this.knownSubagentIds = new Map();
  }

  /** The Set sessionUpdateOf keeps a session's sub-agent ids in. */
  subagentIdsOf(sessionId) {
    const key = String(sessionId || '');
    let ids = this.knownSubagentIds.get(key);
    if (!ids) {
      ids = new Set();
      this.knownSubagentIds.set(key, ids);
    }
    return ids;
  }

  _noteMcpInitialized(params) {
    const sessionId = String(params?.sessionId || '').trim();
    if (!sessionId) return;
    this.mcpInitializedSessions.add(sessionId);
    this.emit('mcpInitialized', { sessionId });
  }

  _noteMcpServerStatus(params) {
    const sessionId = String(params?.sessionId || '').trim();
    const name = String(params?.name || '').trim();
    if (!sessionId || !name) return;
    const state = {
      sessionId,
      name,
      status: String(params?.status || '').trim().toLowerCase(),
      reason: String(params?.reason || '').trim(),
      at: Date.now(),
    };
    this.mcpServerStates.set(mcpServerStateKey(sessionId, name), state);
    this.emit('mcpServerStatus', state);
  }

  /** The latest status the agent reported for one MCP server of a session, or null. */
  mcpServerState(sessionId, name) {
    return this.mcpServerStates.get(mcpServerStateKey(sessionId, name)) || null;
  }

  /**
   * Wait until the agent reports the named MCP server of a session as ready
   * (connected, tools listed), its start as failed, or `timeoutMs` has
   * passed. All servers of the session reported initialized also counts as
   * ready while no status for this one has come. Never rejects and never
   * hangs: an agent build that sends neither report costs the timeout, a dead
   * agent ends the wait at once.
   * Resolves `{ status: 'ready' | 'failed' | 'timeout' | 'closed', reason, waitedMs }`.
   */
  waitForMcpServer(sessionId, name, { timeoutMs = 10_000 } = {}) {
    const startedAt = Date.now();
    const verdict = (state) => {
      if (!state) return '';
      if (state.status === MCP_SERVER_READY_STATUS) return 'ready';
      if (MCP_SERVER_FAILED_STATUSES.has(state.status)) return 'failed';
      return '';
    };
    const finish = (status, reason = '') => ({ status, reason, waitedMs: Date.now() - startedAt });
    const allInitialized = () => this.mcpInitializedSessions.has(String(sessionId || ''))
      && !this.mcpServerState(sessionId, name);
    const known = this.mcpServerState(sessionId, name);
    if (verdict(known)) return Promise.resolve(finish(verdict(known), known.reason));
    if (allInitialized()) return Promise.resolve(finish('ready', MCP_ALL_SERVERS_INITIALIZED_REASON));
    if (this.dead) return Promise.resolve(finish('closed'));
    return new Promise((resolve) => {
      let timer = null;
      const done = (result) => {
        if (timer) clearTimeout(timer);
        this.off('mcpServerStatus', onStatus);
        this.off('mcpInitialized', onInitialized);
        this.off('exit', onExit);
        resolve(result);
      };
      const onStatus = (state) => {
        if (state.sessionId !== String(sessionId || '') || state.name !== String(name || '')) return;
        const status = verdict(state);
        if (status) done(finish(status, state.reason));
      };
      const onInitialized = () => {
        if (allInitialized()) done(finish('ready', MCP_ALL_SERVERS_INITIALIZED_REASON));
      };
      const onExit = () => done(finish('closed'));
      this.on('mcpServerStatus', onStatus);
      this.on('mcpInitialized', onInitialized);
      this.on('exit', onExit);
      timer = setTimeout(() => done(finish('timeout')), Math.max(0, Number(timeoutMs) || 0));
      timer.unref?.();
    });
  }

  _touchActivity() {
    this.lastActivityAt = Date.now();
  }

  /**
   * Register a handler for an agent→client request method (terminal/*, fs/*).
   * The handler receives the request params and its resolved value is sent as
   * the JSON-RPC result (undefined becomes null); a rejection is sent as a
   * -32603 error so the agent's tool call fails instead of hanging.
   */
  setRequestHandler(method, handler) {
    this.requestHandlers.set(String(method || ''), handler);
  }

  start() {
    if (this.proc) return;

    this.proc = this.spawnImpl(this.command, this.args, {
      cwd: this.spawnCwd,
      env: this.childEnv(this.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });

    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._onLine(line));

    this.proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this._bufferErr += text;
      this.emit('stderr', text);
    });

    this.proc.on('error', (err) => {
      this.dead = true;
      // Reject pending requests first: an EventEmitter 'error' emit with no
      // listener throws ERR_UNHANDLED_ERROR synchronously, which would
      // otherwise escape the spawn callback and crash the host process
      // (e.g. the relay server during model discovery with no CLI on PATH).
      this._rejectAll(err);
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });

    this.proc.on('exit', (code, signal) => {
      this.dead = true;
      this.emit('exit', { code, signal });
      this._rejectAll(new Error(`agent exited code=${code} signal=${signal}`));
    });
  }

  _onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    this._touchActivity();
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.emit('parseError', trimmed);
      return;
    }

    if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) {
          p.reject(Object.assign(new Error(msg.error.message || 'ACP error'), { acp: msg.error }));
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.method) {
      if (msg.method === ACP_MCP_SERVER_STATUS_METHOD) this._noteMcpServerStatus(msg.params);
      else if (msg.method === ACP_MCP_INITIALIZED_METHOD) this._noteMcpInitialized(msg.params);
      this.emit('notification', msg);
      // Method-named convenience events — except 'error', which EventEmitter
      // treats specially: an agent sending {"method":"error"} would otherwise
      // throw ERR_UNHANDLED_ERROR and kill the worker.
      if (msg.method !== 'error') this.emit(msg.method, msg);
      if (msg.id == null) return;
      if (msg.method === 'session/request_permission') {
        // The turn runner attaches its listener only while a prompt is in
        // flight. A permission request arriving outside that window (a
        // session/load replay, a request racing prompt settlement) must still
        // get a reply — an unanswered agent→client request deadlocks the
        // agent, the exact failure the -32601 fallback below exists for.
        if (this.listenerCount('permission') === 0) {
          if (this.permissionPolicy) {
            this.respond(msg.id, { outcome: this._policyOutcome(msg) });
            return;
          }
          const optionId = pickAllowOnceOptionId(msg?.params?.options);
          this.respond(msg.id, { outcome: { outcome: 'selected', optionId } });
          return;
        }
        this.emit('permission', msg);
        return;
      }
      const handler = this.requestHandlers.get(msg.method);
      if (!handler) {
        // Fail fast: an agent→client request that never gets a response
        // deadlocks the agent's turn — it waits forever on the reply (the
        // 0117fb12 stall: terminal/create was advertised but unanswered).
        // Method-not-found turns a capability mismatch into a visible tool
        // error instead of a silent hang.
        this.respondError(msg.id, `Method not found: ${msg.method}`, -32601);
        return;
      }
      Promise.resolve()
        .then(() => handler(msg.params || {}))
        .then(
          (result) => this.respond(msg.id, result === undefined ? null : result),
          (error) => this.respondError(msg.id, error?.message || 'request handler failed', -32603),
        );
    }
  }

  // The permissionPolicy's answer as an ACP outcome; a policy that throws or
  // answers nothing usable cancels the request, it never allows.
  _policyOutcome(msg) {
    let answer = null;
    try {
      answer = this.permissionPolicy(msg);
    } catch {
      answer = null;
    }
    if (typeof answer === 'string' && answer.trim()) return { outcome: 'selected', optionId: answer.trim() };
    if (answer && typeof answer === 'object' && answer.outcome === 'selected' && String(answer.optionId || '').trim()) {
      return { outcome: 'selected', optionId: String(answer.optionId).trim() };
    }
    return { outcome: 'cancelled' };
  }

  _rejectAll(err) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  request(method, params = {}, timeoutMs = 120000) {
    if (this.dead) return Promise.reject(new Error('agent is dead'));
    this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      // timeoutMs <= 0 = no request-level timeout (an unlimited-ceiling
      // prompt); the caller's watchdog owns liveness in that case.
      const timer = Number(timeoutMs) > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request timeout: ${method}`));
        }, timeoutMs)
        : null;
      // A pending request must not keep the process alive on its own — an
      // abandoned prompt (watchdog raced past it) would otherwise pin the
      // event loop for the full timeout.
      if (timer && typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      this._touchActivity();
      this.proc.stdin.write(`${payload}\n`, 'utf8');
    });
  }

  notify(method, params = {}) {
    if (this.dead) return;
    this.start();
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this._touchActivity();
    this.proc.stdin.write(`${payload}\n`, 'utf8');
  }

  respond(id, result) {
    if (this.dead) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
    this._touchActivity();
    this.proc.stdin.write(`${payload}\n`, 'utf8');
  }

  respondError(id, message, code = -32000) {
    if (this.dead) return;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
    this._touchActivity();
    this.proc.stdin.write(`${payload}\n`, 'utf8');
  }

  async initialize(clientInfo = { name: 'oar', version: '1.0.0' }) {
    this.start();
    this.initializeResult = await this.request('initialize', {
      protocolVersion: 1,
      // Each capability advertised here is a contract to answer the agent's
      // matching requests — the handlers live in acp-host-services.mjs and
      // must be attached via setRequestHandler before the first prompt. An
      // advertised-but-unanswered request deadlocks the agent's turn (the
      // 0117fb12 stall: terminal/create waited forever on a reply).
      clientCapabilities: this.clientCapabilities || {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
      clientInfo,
    });
    // Do not send the generic ACP `initialized` notification: current Grok CLI
    // agent builds log `failed to decode … Method not found` for it and ignore
    // it. Session/new works without it.
    return this.initializeResult;
  }

  // MCP servers are per session in ACP, and a loaded session does not keep the
  // ones it was created with — both calls pass them.
  async sessionNew(cwd, extra = {}) {
    return this.request('session/new', {
      cwd,
      mcpServers: this.mcpServers,
      ...extra,
    });
  }

  async sessionLoad(sessionId, cwd, extra = {}) {
    return this.request('session/load', {
      sessionId,
      cwd,
      mcpServers: this.mcpServers,
      ...extra,
    });
  }

  /**
   * Send a prompt and stream session/update until the prompt request resolves.
   *
   * A watchdog replaces the old flat request timeout: the prompt fails when no
   * ACP traffic (in either direction) happens for `inactivityMs` while no
   * client-side work is pending (`hasPendingWork`), or when `maxTurnMs` is
   * exceeded outright. On a trip the session is cancelled best-effort and the
   * promise rejects with a message classifyGrokError maps to grok.turn-stalled.
   *
   * @param {string} sessionId
   * @param {Array} prompt content blocks
   * @param {(update: object) => void} [onUpdate]
   * `holdStall` (async, optional) is asked once the inactivity window has run
   * out: `true` re-arms the full window instead of failing the prompt. It is
   * for work the agent is blocked on that this client cannot see — a
   * relay_tool call the agent runs through its MCP server, which the relay
   * reports as in flight. A question that fails or takes longer than
   * `holdCheckTimeoutMs` counts as `false`.
   *
   * @param {object} [extra] additional session/prompt params (e.g. `_meta`)
   * @param {object} [watchdog] { inactivityMs, modelMs, toolMs, env, maxTurnMs, hasPendingWork, holdStall, holdCheckTimeoutMs }
   */
  async sessionPrompt(sessionId, prompt, onUpdate, extra = {}, watchdog = {}) {
    const resolved = resolveTurnStallWindows({
      env: watchdog?.env ?? process.env,
      idleMs: Number(watchdog?.inactivityMs) > 0 ? Number(watchdog.inactivityMs) : undefined,
      modelMs: watchdog?.modelMs,
      toolMs: watchdog?.toolMs,
    });
    // An environment that turns the shared watchdog off does not turn this
    // one off: it is the only thing that notices a dead transport. An idle
    // window of 0 takes the two others to 0 with it, so all three are
    // rebuilt from the default. A window the caller named stays the
    // caller's.
    const stallWindows = resolved.idle > 0
      ? resolved
      : resolveTurnStallWindows({
        env: {},
        idleMs: ACP_PROMPT_INACTIVITY_MS,
        modelMs: watchdog?.modelMs,
        toolMs: watchdog?.toolMs,
      });
    const inactivityMs = stallWindows.idle;
    const liveness = createTurnLiveness({ windows: stallWindows });
    liveness.begin('model', 'prompt');
    // An explicit 0 means NO absolute ceiling (the user's "No limit"
    // setting); only an absent/invalid value falls back to the default. The
    // inactivity watchdog still catches dead transports either way.
    const rawMaxTurnMs = Number(watchdog?.maxTurnMs);
    const maxTurnMs = Number.isFinite(rawMaxTurnMs) && rawMaxTurnMs >= 0
      ? rawMaxTurnMs
      : ACP_PROMPT_MAX_TURN_MS;
    const hasPendingWork = typeof watchdog?.hasPendingWork === 'function'
      ? watchdog.hasPendingWork
      : () => false;
    const holdStall = typeof watchdog?.holdStall === 'function' ? watchdog.holdStall : null;
    const holdCheckTimeoutMs = Number(watchdog?.holdCheckTimeoutMs) > 0
      ? Number(watchdog.holdCheckTimeoutMs)
      : ACP_HOLD_CHECK_TIMEOUT_MS;
    const handler = (msg) => {
      const update = sessionUpdateOf(msg, sessionId, this.subagentIdsOf(sessionId));
      if (!update) return;
      if (msg.method === 'session/update') noteToolCall(update);
      onUpdate?.(update);
    };
    // The agent's own tool calls (the ones it runs itself; client-hosted
    // terminals are `hasPendingWork`). One that prints nothing sends nothing.
    const noteToolCall = (update) => {
      const kind = String(update?.sessionUpdate || update?.type || '').trim();
      if (kind !== 'tool_call' && kind !== 'tool_call_update') return;
      const id = String(update.toolCallId || update.tool_call_id || update.id || '').trim();
      const status = String(update.status || (kind === 'tool_call' ? 'pending' : '')).trim().toLowerCase();
      if (status === 'pending' || status === 'in_progress' || status === 'running') {
        liveness.begin('tool', id, String(update.title || update.name || update.kind || '').trim());
      } else if (status) {
        liveness.end('tool', id);
      }
    };
    this.on('notification', handler);
    let watchdogTimer = null;
    let settled = false;
    // A granted hold restarts the window without faking ACP traffic.
    let heldAt = 0;
    let holdCheck = null;
    const quietSince = () => Math.max(this.lastActivityAt, heldAt);
    const startedAt = Date.now();
    const stallPromise = new Promise((_, reject) => {
      const quiet = () => liveness.check({ quietMs: Date.now() - quietSince() });
      const stall = () => {
        if (settled) return;
        try { this.sessionCancel(sessionId); } catch { /* ignore */ }
        const verdict = quiet();
        reject(createTurnStalledError({
          agentLabel: this.agentLabel,
          quietMs: verdict.quietMs,
          phase: verdict.phase,
          tools: liveness.toolsInFlight(),
        }));
      };
      const askForHold = () => {
        let timer = null;
        holdCheck = Promise.race([
          Promise.resolve().then(() => holdStall()),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), holdCheckTimeoutMs);
            timer.unref?.();
          }),
        ])
          .then((hold) => hold === true, () => false)
          .then((hold) => {
            if (timer) clearTimeout(timer);
            holdCheck = null;
            if (settled) return;
            if (hold) {
              heldAt = Date.now();
              return;
            }
            // Traffic that arrived while the question ran re-armed it anyway.
            if (quiet().stalled) stall();
          });
      };
      // Often enough for the shortest window that is set, not only for the
      // idle one.
      const shortestWindowMs = Math.min(
        ...[stallWindows.idle, stallWindows.model, stallWindows.tool].filter((ms) => Number(ms) > 0),
      );
      const pollMs = Math.max(250, Math.min(5000, Math.floor(shortestWindowMs / 4)));
      watchdogTimer = setInterval(() => {
        const now = Date.now();
        if (maxTurnMs > 0 && now - startedAt >= maxTurnMs) {
          try { this.sessionCancel(sessionId); } catch { /* ignore */ }
          reject(new Error(`${this.agentLabel.toLowerCase()} turn exceeded the ${Math.round(maxTurnMs / 60000)}-minute turn ceiling`));
          return;
        }
        if (hasPendingWork()) return;
        if (!quiet().stalled) return;
        if (!holdStall) {
          stall();
          return;
        }
        // Before the abort: is the agent blocked on work only the relay sees?
        if (!holdCheck) askForHold();
      }, pollMs);
      if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
    });
    try {
      // The race keeps both promises observed, so the late loser cannot
      // become an unhandled rejection. The raw request timeout sits above
      // the ceiling; the watchdog is the real limiter.
      return await Promise.race([
        this.request(
          'session/prompt',
          { sessionId, prompt, ...extra },
          maxTurnMs > 0 ? maxTurnMs + 60_000 : 0,
        ),
        stallPromise,
      ]);
    } finally {
      settled = true;
      clearInterval(watchdogTimer);
      this.off('notification', handler);
    }
  }

  sessionCancel(sessionId) {
    if (this.beforeCancel) {
      try { this.beforeCancel(sessionId); } catch { /* the cancel still goes */ }
    }
    this.notify('session/cancel', { sessionId });
  }

  // dispose's SIGKILL for a child that outlives its SIGTERM (killGraceMs).
  _escalateKill(proc) {
    if (!this.killGraceMs || !proc || typeof proc.kill !== 'function') return;
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* gone */ }
      }
    }, this.killGraceMs);
    timer.unref?.();
    proc.once?.('exit', () => clearTimeout(timer));
  }

  async dispose() {
    this.dead = true;
    try {
      this.rl?.close();
    } catch {
      /* ignore */
    }
    const windows = process.platform === 'win32';
    if (this.proc && !this.proc.killed && (!this.proc.pid || checkKillTarget(this.proc.pid, { tree: windows, by: `${this.agentLabel.toLowerCase()} acp-client` }))) {
      this.proc.kill();
      this._escalateKill(this.proc);
      if (process.platform === 'win32' && this.proc.pid) {
        try {
          this.spawnImpl(windowsSystemToolPath('taskkill'), ['/pid', String(this.proc.pid), '/t', '/f'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          /* ignore */
        }
      }
    }
    this.proc = null;
  }
}

/**
 * Extract model ids + reasoning efforts from an ACP initialize result.
 * Pure helper for unit tests and model discovery.
 */
export function extractGrokModelsFromInitialize(initResult = null) {
  const meta = initResult?._meta || initResult?.agentCapabilities?._meta || {};
  const modelState = meta.modelState || {};
  const available = Array.isArray(modelState.availableModels) ? modelState.availableModels : [];
  const models = [];
  const effortsByModel = {};
  const contextWindowsByModel = {};
  for (const entry of available) {
    const modelId = String(
      typeof entry === 'string' ? entry : (entry?.modelId || entry?.id || entry?.name || ''),
    ).trim();
    if (!modelId) continue;
    models.push(modelId);
    const efforts = Array.isArray(entry?.reasoningEfforts)
      ? entry.reasoningEfforts.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
      : [];
    if (efforts.length) effortsByModel[modelId.toLowerCase()] = efforts;
    const contextWindow = Number(
      entry?.contextWindow ?? entry?.context_window ?? entry?.maxContextTokens ?? entry?.maxTokens,
    );
    if (Number.isFinite(contextWindow) && contextWindow > 0) {
      contextWindowsByModel[modelId.toLowerCase()] = Math.round(contextWindow);
    }
  }
  const currentModelId = String(modelState.currentModelId || '').trim();
  if (currentModelId && !models.some((m) => m.toLowerCase() === currentModelId.toLowerCase())) {
    models.unshift(currentModelId);
  }
  return {
    models,
    defaultModel: currentModelId || models[0] || '',
    effortsByModel,
    contextWindowsByModel,
  };
}
