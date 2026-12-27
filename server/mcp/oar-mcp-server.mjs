#!/usr/bin/env node
// OAR's own stdio MCP server. It gives the agents OAR launches without an
// in-process tool surface — Grok (ACP `mcpServers`) — the relay's real tools:
// `relay_tool` and `preview`, bound to the one conversation it was started
// for, so the relay's mention gate and approval apply exactly as they do for
// the Claude, Cursor and Copilot SDK workers.
//
// Hand-written on purpose (no MCP SDK dependency): JSON-RPC 2.0 as
// newline-delimited JSON on stdin/stdout. stdout carries protocol frames ONLY;
// every diagnostic goes to stderr.
//
//   node server/mcp/oar-mcp-server.mjs --conversation-id <id> [--tools relay_tool,preview]
//
// `--tools` names the tools it lists (the session's tool selection); without
// it, both.
//
// The relay is found the way the session workers find it: the config at
// COPILOT_WEB_RELAY_CONFIG (else server/config.json) supplies the token and
// port, COPILOT_WEB_RELAY_SERVER_URL overrides the address.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { createApiClient } from '../../shared/worker-runtime/api-client.mjs';
import { loadAgentToken, loadStepToken, resolveRelayServerUrl } from '../../shared/worker-runtime/config-loader.mjs';
import {
  PREVIEW_TOOL_DESCRIPTION,
  PREVIEW_TOOL_INPUT_SCHEMA,
  PREVIEW_TOOL_NAME,
  executePreviewTool,
} from '../../shared/preview-tool-core.mjs';
import {
  REMOTE_RELAY_CALL_FAILED,
  REMOTE_RELAY_TOOL_CALL_TIMEOUT_MS,
  REMOTE_RELAY_TOOL_NAME,
  canonicalRemoteRelayToolCallName,
  cloneRemoteRelayToolInputSchema,
  executeRemoteRelayTool,
  formatRemoteRelayToolResult,
  remoteRelayToolDescription,
} from '../../shared/remote-relay-tool-core.mjs';
import { REMOTE_RELAY_NOTIFY_ENV, remoteRelayNotifyOffered } from '../../shared/remote-relay-notify.mjs';

const MODULE_PATH = fileURLToPath(import.meta.url);

/** The server name hosts register it under (`oar`), and its `serverInfo.name`. */
export const OAR_MCP_SERVER_NAME = 'oar';
export const OAR_MCP_SERVER_SCRIPT_PATH = MODULE_PATH;

export const OAR_MCP_DEFAULT_PROTOCOL_VERSION = '2025-06-18';
// Everything this server speaks is the tools subset every revision shares, so
// a client's requested revision is echoed back when it is one of these.
export const OAR_MCP_SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

// A host may start MCP servers with a trimmed environment, so the variables
// that locate the relay travel explicitly with the launch. None is a secret:
// the token stays in the config file the path points at. The notify switch
// (OAR_TELEGRAM_NOTIFY=1, shared/remote-relay-notify.mjs) travels the same
// way, so relay_tool lists notify exactly when the session's worker offers it.
export const OAR_MCP_RELAY_ENV_KEYS = Object.freeze([
  'COPILOT_WEB_RELAY_CONFIG',
  'COPILOT_WEB_RELAY_SERVER_URL',
  'COPILOT_WEB_RELAY_ROOT',
  'COPILOT_WEB_RELAY_SERVER_DIR',
]);

// How long a host should let one tool call run (for hosts that take a
// per-server timeout, like the Copilot CLI whose default is 180 s).
export const OAR_MCP_TOOL_TIMEOUT_MS = REMOTE_RELAY_TOOL_CALL_TIMEOUT_MS;

// The host kind a launch may name (OAR_MCP_CALLER_KIND), and the most
// seconds one relay_tool call may wait for each. agy (the gemini-plan
// provider) ends an MCP call after 180 s and takes no per-server timeout over
// ACP, so its calls wait at most 150 s (wait_seconds; a browser op's
// timeout_ms likewise) and a longer wait is the "running → call wait again"
// path. A kind only lowers these; without one (Grok, Copilot) nothing changes.
// A launch with such a kind also carries the data folder (where the relay's
// secrets file is), as such a host may start its MCP servers with a stripped
// environment.
export const OAR_MCP_CALLER_KIND_ENV = 'OAR_MCP_CALLER_KIND';
export const OAR_MCP_WAIT_CAPS = Object.freeze({ 'gemini-plan': 150 });

// A step_result-only session (a pipeline step with `tools: decision` or
// `tools: false`) whose host runs this server out of process (agy): the
// launch says so with OAR_MCP_STEP_ONLY=1. The server then calls the relay
// with the conversation's step token alone (made from the secrets file, never
// an agent token, never one from the environment), lists relay_tool alone,
// and answers every action but step_result to this relay itself, without a
// call. The relay holds the step token to step_result as well.
export const OAR_MCP_STEP_ONLY_ENV = 'OAR_MCP_STEP_ONLY';
export const OAR_MCP_STEP_ONLY_REFUSED = 'step_only';

/** relay_tool arguments a step-only server sends on, or null when it refuses them. */
export function stepOnlyRelayArgs(args) {
  if (toText(args?.action) !== 'step_result') return null;
  if (!['', 'this', 'self'].includes(toText(args?.relay).toLowerCase())) return null;
  return { ...args, relay: 'this' };
}

/** The wait cap in seconds for a caller kind, or null for none. */
export function oarMcpWaitCap(kind) {
  const key = toText(kind).toLowerCase();
  return Object.hasOwn(OAR_MCP_WAIT_CAPS, key) ? OAR_MCP_WAIT_CAPS[key] : null;
}

/**
 * relay_tool's arguments with wait_seconds lowered to `cap` seconds and a
 * browser op's timeout_ms to `cap` × 1000 (never raised; absent stays absent,
 * the defaults are below the cap).
 */
export function capRelayToolWait(args, cap) {
  if (cap === null || cap === undefined || !(Number(cap) >= 0) || !args || typeof args !== 'object') return args;
  const limits = [['wait_seconds', Number(cap)], ['timeout_ms', Number(cap) * 1000]];
  let next = args;
  for (const [field, limit] of limits) {
    if (args[field] === undefined) continue;
    const wanted = Number(args[field]);
    if (Number.isFinite(wanted) && wanted <= limit) continue;
    next = { ...next, [field]: limit };
  }
  return next;
}

// The code a call gets when the server could not make its credential.
export const OAR_MCP_TOOLS_UNAVAILABLE = 'RELAY_TOOLS_UNAVAILABLE';

function waitCapSentence(cap) {
  return `On this host one call waits at most ${cap} seconds (wait_seconds above ${cap} is lowered to ${cap}, a browser `
    + `timeout_ms above ${cap * 1000} to ${cap * 1000}): when the answer is status "running", call wait again with its message_id.`;
}

// Progress heartbeats for a long call, sent only when the client asked for
// progress. Hosts that reset their timeout on progress keep waiting.
const DEFAULT_PROGRESS_INTERVAL_MS = 25_000;

// After the host closes stdin: how long a call still waiting on the relay may
// keep the process up before it is cut off.
const SHUTDOWN_GRACE_MS = 2_000;

const JSON_RPC = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
});

function toText(value) {
  return String(value ?? '').trim();
}

/**
 * The operator's kill switch: `OAR_MCP_SERVER=0|false|off|no` keeps this
 * server out of every session OAR launches (Grok falls back to its preview
 * instruction block).
 */
export function isOarMcpServerDisabled(env = {}) {
  return /^(0|false|off|no)$/i.test(String(env?.OAR_MCP_SERVER || '').trim());
}

/** `--conversation-id <id>` or `--conversation-id=<id>`; '' when absent. */
export function parseConversationIdArg(argv = []) {
  const args = Array.isArray(argv) ? argv.map((arg) => String(arg ?? '')) : [];
  const index = args.indexOf('--conversation-id');
  if (index !== -1) return toText(args[index + 1]);
  const inline = args.find((arg) => arg.startsWith('--conversation-id='));
  return inline ? toText(inline.slice('--conversation-id='.length)) : '';
}

/** The tools `--tools a,b` (or `--tools=a,b`) names, in the server's order; null when absent (all). */
export function parseToolsArg(argv = []) {
  const args = Array.isArray(argv) ? argv.map((arg) => String(arg ?? '')) : [];
  const index = args.indexOf('--tools');
  const inline = args.find((arg) => arg.startsWith('--tools='));
  if (index === -1 && inline === undefined) return null;
  const named = (index !== -1 ? toText(args[index + 1]) : inline.slice('--tools='.length)).split(',').map(toText);
  return OAR_MCP_TOOL_NAMES.filter((name) => named.includes(name));
}

/** A launch that lists only `tools` (an array of tool names): `--tools` appended. */
export function withOarMcpTools(launch, tools) {
  return { ...launch, args: [...(launch?.args || []), '--tools', tools.map(toText).join(',')] };
}

/**
 * How to start this server for one conversation: `{ command, args, env }`,
 * the neutral shape the Grok ACP wiring and the Copilot extension-engine
 * config are built from. `env` holds only the relay-locating variables that
 * are set in `env`, and the notify switch when it is on there.
 */
export function buildOarMcpServerLaunch({
  nodePath = process.execPath,
  conversationId = '',
  env = process.env,
  scriptPath = MODULE_PATH,
  // A host kind with a wait cap (OAR_MCP_WAIT_CAPS); others add nothing.
  callerKind = '',
  // A step_result-only session's server (OAR_MCP_STEP_ONLY_ENV).
  stepOnly = false,
} = {}) {
  const id = toText(conversationId);
  if (!id) throw new Error('oar-mcp-server: a conversation id is required');
  const command = toText(nodePath);
  if (!command) throw new Error('oar-mcp-server: a node executable is required');
  const launchEnv = {};
  for (const key of OAR_MCP_RELAY_ENV_KEYS) {
    const value = toText(env?.[key]);
    if (value) launchEnv[key] = value;
  }
  if (remoteRelayNotifyOffered(env)) launchEnv[REMOTE_RELAY_NOTIFY_ENV] = '1';
  if (oarMcpWaitCap(callerKind) !== null) {
    launchEnv[OAR_MCP_CALLER_KIND_ENV] = toText(callerKind).toLowerCase();
    const dataDir = toText(env?.COPILOT_WEB_RELAY_DATA_DIR);
    if (dataDir) launchEnv.COPILOT_WEB_RELAY_DATA_DIR = dataDir;
  }
  if (stepOnly === true) {
    // The step token is made from the secrets file in the data folder.
    const dataDir = toText(env?.COPILOT_WEB_RELAY_DATA_DIR);
    if (dataDir) launchEnv.COPILOT_WEB_RELAY_DATA_DIR = dataDir;
    launchEnv[OAR_MCP_STEP_ONLY_ENV] = '1';
  }
  return { command, args: [toText(scriptPath), '--conversation-id', id], env: launchEnv };
}

function readPackageVersion() {
  try {
    const packagePath = path.resolve(path.dirname(MODULE_PATH), '..', '..', 'package.json');
    return toText(JSON.parse(fs.readFileSync(packagePath, 'utf8'))?.version) || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** The tools this server can list, in its order. */
export const OAR_MCP_TOOL_NAMES = Object.freeze([REMOTE_RELAY_TOOL_NAME, PREVIEW_TOOL_NAME]);

function relayToolDefinition(notify, waitCap) {
  const description = remoteRelayToolDescription({ notify });
  const inputSchema = cloneRemoteRelayToolInputSchema({ notify });
  if (waitCap === null) return { name: REMOTE_RELAY_TOOL_NAME, description, inputSchema };
  const wait = inputSchema.properties?.wait_seconds;
  if (wait) {
    if (!(Number(wait.maximum) <= waitCap)) wait.maximum = waitCap;
    wait.description = `${wait.description} ${waitCapSentence(waitCap)}`;
  }
  const timeout = inputSchema.properties?.timeout_ms;
  if (timeout && !(Number(timeout.maximum) <= waitCap * 1000)) timeout.maximum = waitCap * 1000;
  return { name: REMOTE_RELAY_TOOL_NAME, description: `${description} ${waitCapSentence(waitCap)}`, inputSchema };
}

function toolDefinitions(names = null, notify = false, waitCap = null) {
  return [
    relayToolDefinition(notify, waitCap),
    {
      name: PREVIEW_TOOL_NAME,
      description: PREVIEW_TOOL_DESCRIPTION,
      inputSchema: JSON.parse(JSON.stringify(PREVIEW_TOOL_INPUT_SCHEMA)),
    },
  ].filter((tool) => !Array.isArray(names) || names.includes(tool.name));
}

function requestKey(id) {
  return `${typeof id}:${String(id)}`;
}

/**
 * The protocol core, transport-free: feed it parsed JSON-RPC messages
 * (`handleMessage`) or raw lines (`handleLine`) and it answers through `send`.
 * It lists `relay_tool` and `preview`, or the ones `tools` names (the
 * session's tool selection); a tool it does not list is an unknown tool. The
 * relay refuses per call what its pairings and settings do not allow.
 * `notify`: whether relay_tool lists the notify action (the worker's switch).
 */
export function createOarMcpServer({
  api,
  conversationId = '',
  version = '0.0.0',
  send = () => {},
  log = () => {},
  progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
  tools = null,
  notify = remoteRelayNotifyOffered(),
  // The most seconds a relay_tool call may wait (oarMcpWaitCap), or null.
  waitCapSeconds = null,
  // Why the tools cannot run (no credential could be made), or '': every
  // call then answers that as an error, and nothing reaches the relay.
  unavailable = '',
  // A step_result-only session's server: relay_tool alone, step_result alone.
  stepOnly = false,
} = {}) {
  const conversation = toText(conversationId);
  const waitCap = waitCapSeconds !== null && waitCapSeconds !== undefined && Number(waitCapSeconds) >= 0
    ? Number(waitCapSeconds)
    : null;
  const inflight = new Map();

  function reply(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  function fail(id, code, message, data) {
    return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
  }

  async function listTools() {
    return toolDefinitions(stepOnly === true ? [REMOTE_RELAY_TOOL_NAME] : tools, notify === true, waitCap);
  }

  async function runTool(name, args, signal) {
    if (name === REMOTE_RELAY_TOOL_NAME) {
      const allowed = stepOnly === true ? stepOnlyRelayArgs(args) : args;
      if (!allowed) {
        return formatRemoteRelayToolResult({ ok: false, code: OAR_MCP_STEP_ONLY_REFUSED, error: 'This session may call relay_tool with action step_result to this relay, and nothing else.' });
      }
      const result = await executeRemoteRelayTool(waitCap === null ? allowed : capRelayToolWait(allowed, waitCap), { api, conversationId: conversation, signal });
      return formatRemoteRelayToolResult(result);
    }
    const result = await executePreviewTool(args, { api, conversationId: conversation });
    return JSON.stringify(result);
  }

  function startProgress(progressToken) {
    if (progressToken === undefined || progressToken === null || !(Number(progressIntervalMs) > 0)) return () => {};
    let progress = 0;
    const timer = setInterval(() => {
      progress += 1;
      send({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken, progress, message: 'Still waiting for the relay…' },
      });
    }, progressIntervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async function callTool(id, params) {
    // `remote_relay`, the tool's name up to 0.9.17, still dispatches, but is
    // never listed: a second definition would only
    // cost context. The hosts in use (Grok, the Copilot CLI) call only what
    // tools/list gave them, so for them the old name is gone; a client that
    // kept it still works.
    const name = canonicalRemoteRelayToolCallName(params?.name);
    const tools = await listTools();
    if (!tools.some((tool) => tool.name === name)) {
      return fail(id, JSON_RPC.invalidParams, `Unknown tool: ${toText(params?.name) || '(none)'}`);
    }
    if (toText(unavailable)) {
      return reply(id, {
        content: [{ type: 'text', text: formatRemoteRelayToolResult({ ok: false, code: OAR_MCP_TOOLS_UNAVAILABLE, error: toText(unavailable) }) }],
        isError: true,
      });
    }
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {};
    const entry = { cancelled: false, controller: new AbortController() };
    const key = requestKey(id);
    inflight.set(key, entry);
    const stopProgress = startProgress(params?._meta?.progressToken);
    try {
      const text = await runTool(name, args, entry.controller.signal);
      return entry.cancelled ? null : reply(id, { content: [{ type: 'text', text }] });
    } catch (error) {
      // The cores never throw by contract; this is the belt to their braces,
      // and still an answer the model can read rather than a protocol error.
      const message = error?.message || String(error);
      log(`tool ${name} failed: ${message}`);
      if (entry.cancelled) return null;
      return reply(id, {
        content: [{ type: 'text', text: formatRemoteRelayToolResult({ ok: false, code: REMOTE_RELAY_CALL_FAILED, error: message }) }],
        isError: true,
      });
    } finally {
      stopProgress();
      inflight.delete(key);
    }
  }

  async function handleRequest(message) {
    const { id, method, params } = message;
    switch (method) {
      case 'initialize': {
        const requested = toText(params?.protocolVersion);
        const protocolVersion = OAR_MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : OAR_MCP_DEFAULT_PROTOCOL_VERSION;
        return reply(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: OAR_MCP_SERVER_NAME, version },
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: await listTools() });
      case 'tools/call':
        return callTool(id, params);
      default:
        return fail(id, JSON_RPC.methodNotFound, `Method not found: ${method}`);
    }
  }

  // A cancelled call gets no answer (the spec's rule), and its relay request is
  // aborted: the relay then withdraws an open approval card and stops waiting
  // on the remote instead of working for nobody.
  function cancel(entry) {
    entry.cancelled = true;
    entry.controller.abort();
  }

  function handleNotification(message) {
    if (message.method === 'notifications/cancelled') {
      const entry = inflight.get(requestKey(message.params?.requestId));
      if (entry) cancel(entry);
    }
    // notifications/initialized and everything else need no answer.
  }

  /** Cancels every call still running (the host went away); returns how many. */
  function cancelAll() {
    let count = 0;
    for (const entry of inflight.values()) {
      if (entry.cancelled) continue;
      cancel(entry);
      count += 1;
    }
    return count;
  }

  /** One parsed message → its response, or null when none is due. */
  async function handleMessage(message) {
    if (Array.isArray(message)) {
      // Batches (2025-03-26): answer what needs answering, as one array.
      if (message.length === 0) return fail(null, JSON_RPC.invalidRequest, 'Empty batch');
      const responses = (await Promise.all(message.map((entry) => handleMessage(entry)))).filter(Boolean);
      return responses.length ? responses : null;
    }
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return fail(message?.id, JSON_RPC.invalidRequest, 'Invalid Request');
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (typeof message.method !== 'string') {
      // A response to a request this server never sends: nothing to do.
      if (hasId && ('result' in message || 'error' in message)) return null;
      return fail(message.id, JSON_RPC.invalidRequest, 'Invalid Request');
    }
    if (!hasId) {
      handleNotification(message);
      return null;
    }
    try {
      return await handleRequest(message);
    } catch (error) {
      log(`${message.method} failed: ${error?.message || error}`);
      return fail(message.id, JSON_RPC.internalError, error?.message || 'Internal error');
    }
  }

  /** One raw stdin line; answers are sent as they are ready (ids correlate). */
  async function handleLine(line) {
    const text = String(line ?? '').trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      send(fail(null, JSON_RPC.parseError, 'Parse error'));
      return;
    }
    const response = await handleMessage(message);
    if (response) send(response);
  }

  return { handleLine, handleMessage, listTools, cancelAll };
}

/**
 * The stdio process: parse the arguments, reach the relay like a worker does,
 * then serve until stdin closes. Returns the server, or null after a startup failure.
 */
export async function runOarMcpServer({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  createApiClientImpl = createApiClient,
  exit = (code) => process.exit(code),
} = {}) {
  const log = (message) => {
    try {
      stderr.write(`[oar-mcp ${new Date().toISOString()}] ${message}\n`);
    } catch {
      // stderr gone: nothing else to tell.
    }
  };
  const conversationId = parseConversationIdArg(argv);
  if (!conversationId) {
    log('missing --conversation-id <id>; this server serves exactly one conversation');
    exit(2);
    return null;
  }

  let api;
  const callerKind = toText(env?.[OAR_MCP_CALLER_KIND_ENV]).toLowerCase();
  const stepOnly = toText(env?.[OAR_MCP_STEP_ONLY_ENV]) === '1';
  let unavailable = '';
  try {
    const configPath = toText(env?.COPILOT_WEB_RELAY_CONFIG)
      || path.resolve(path.dirname(MODULE_PATH), '..', 'config.json');
    const serverUrl = resolveRelayServerUrl({ configPath, env });
    // OAR_AGENT_TOKEN when the CLI passed its environment on, else derived
    // for this server's conversation; never the owner token. A step-only
    // server: the step token alone (OAR_MCP_STEP_ONLY_ENV).
    const token = stepOnly
      ? loadStepToken({ env, configPath, conversationId })
      : loadAgentToken({ env, configPath, conversationId });
    // A host with a caller kind (agy) starts this server with a stripped
    // environment: without the data folder there is no secrets file and no
    // token. Its tools then fail visibly instead of calling without one.
    if (!token && (stepOnly || oarMcpWaitCap(callerKind) !== null)) {
      unavailable = 'relay tools unavailable: no data dir (the relay\'s secrets file was not found, so this server has no credential)';
      log(unavailable);
    }
    api = createApiClientImpl({
      serverUrl,
      token,
      // The conversation this server is bound to, named the way the workers
      // name theirs. No pid headers: this process is not a session worker and
      // must never be taken for one.
      getHeaders: () => ({
        'X-Relay-Session-Id': conversationId,
        'X-Relay-Conversation-Id': conversationId,
      }),
    });
  } catch (error) {
    log(`cannot reach the relay: ${error?.message || error}`);
    exit(1);
    return null;
  }

  let closed = false;
  const send = (message) => {
    if (closed) return;
    try {
      stdout.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      log(`stdout write failed: ${error?.message || error}`);
    }
  };
  const server = createOarMcpServer({
    api,
    conversationId,
    tools: parseToolsArg(argv),
    notify: remoteRelayNotifyOffered(env),
    waitCapSeconds: oarMcpWaitCap(env?.[OAR_MCP_CALLER_KIND_ENV]),
    unavailable,
    stepOnly,
    version: readPackageVersion(),
    send,
    log,
  });

  log(`serving conversation ${conversationId.slice(0, 8)}`);
  const lines = readline.createInterface({ input: stdin, crlfDelay: Infinity });
  // The host ends the session by closing stdin (or by vanishing: EPIPE). The
  // process then leaves through the event loop rather than process.exit():
  // on Windows an exit in the instant a fetch settles trips a libuv assertion
  // (src\win\async.c, `!(handle->flags & UV_HANDLE_CLOSING)`) and dies with
  // 0xC0000409. Calls still waiting on the relay are cancelled (nobody is
  // left to read their answer, and the relay should stop working for them),
  // which empties the loop; the grace timer is the backstop.
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    closed = true;
    const cancelled = server.cancelAll();
    if (cancelled) log(`host hung up: cancelled ${cancelled} call(s) still waiting on the relay`);
    lines.close();
    const timer = setTimeout(() => exit(0), SHUTDOWN_GRACE_MS);
    timer.unref?.();
  };
  stdout.on?.('error', (error) => {
    log(`stdout closed: ${error?.message || error}`);
    shutdown();
  });
  lines.on('line', (line) => {
    server.handleLine(line).catch((error) => log(`message handling failed: ${error?.message || error}`));
  });
  lines.on('close', shutdown);
  return server;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const normalize = (value) => {
      const resolved = fs.realpathSync(path.resolve(value));
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(entry) === normalize(MODULE_PATH);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runOarMcpServer().catch((error) => {
    process.stderr.write(`oar-mcp-server fatal: ${error?.stack || error?.message || error}\n`);
    process.exit(1);
  });
}
