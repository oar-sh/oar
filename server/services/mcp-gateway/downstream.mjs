'use strict';

// The gateway's MCP server side: what a session's CLI talks to, one
// endpoint per registered server (`POST /s/<name>`, listener.mjs), JSON
// answers only. The listener has checked the request and the token; this
// module gets the conversation id the token names.
//
// Every request is checked in order (plan §7.2), each time, against what
// the database says now:
//   1. the conversation exists and is neither deleted nor archived;
//   2. the server exists, is enabled, does not wait for the owner
//      (mcp-server-owner-gate.mjs), serves HTTP, SSE or stdio, has a
//      confirmed package if it has one, and every secret it names is set;
//   3. the session's tools map has `mcp.<name>` true;
//   4. the session's provider is wired to the gateway (shared/mcp-wiring.mjs);
//   5. for tools/call: the tool is one the server lists (and not hidden),
//      accepted by the owner as it is now (pinning.mjs: a new or changed
//      tool stays hidden; nothing accepted, nothing passes), and in the session's
//      allow-list (`mcp_tools_json`) when it has one for this server.
// A failure of 2-5 on tools/call is a tool result with isError and a plain
// sentence (some CLIs mark a whole server failed after a transport error);
// on tools/list it is an empty list. A failure of 1 is an HTTP 403.
//
// One upstream session per (conversation, server), made at first use,
// dropped when the server is edited, after 10 idle minutes and at close().
// For a stdio server the session is a child process (upstream-stdio.mjs) in
// the session's folder or the server's fixed one; what it writes on stderr
// goes to the server's log (logs()). For a legacy SSE server it is one
// event stream (upstream-sse.mjs), closed with the session.
// Each finished tools/call writes one log line and one audit entry: server,
// tool, session, duration, outcome, bytes; never arguments or results.

import { MCP_SERVERS_TABLE, MCP_TOOLS_COLUMN, hasMcpServers, hasMcpToolsColumn } from '../../migrations/0082-mcp-servers.mjs';
import { mcpServerSecretNames } from '../mcp-server-secret-refs.mjs';
import { MCP_PACKAGE_ERRORS, MCP_PACKAGE_STATES } from '../mcp-package-spec.mjs';
import { isMcpServerName } from '../mcp-server-registry.mjs';
import { redactSecretValues } from '../relay-secret-service.mjs';
import { parseStoredTools } from '../../../shared/session-tools.mjs';
import { MCP_WIRED_PROVIDERS, isMcpGatewayTransport, isMcpWiredProvider, mcpToolKey } from '../../../shared/mcp-wiring.mjs';
import { acceptedToolNames, compareTools, storedFingerprints, toolFingerprints, toolsDigest } from './pinning.mjs';
import { fenceText, fenceToolResult, formatBytes, gatewayToolError, sanitizeTools } from './fence.mjs';
import { createMcpHealth } from './health.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

import { createUpstreamHttpSession, MCP_PROTOCOL_VERSIONS, McpUpstreamError, quoteServerText } from './upstream-http.mjs';
import { createStderrLog, createUpstreamStdioSession, stdioChildEnv, stdioLaunchOf } from './upstream-stdio.mjs';
import { createUpstreamSseSession } from './upstream-sse.mjs';
import { createGatewaySecrets, upstreamHeaders } from './secrets.mjs';
import { MCP_SERVER_PENDING_OWNER, mcpServerOwnerGate, pendingOwnerRefusal } from '../mcp-server-owner-gate.mjs';

export const MCP_GATEWAY_IDLE_MS = 10 * 60_000;
export const MCP_READ_CAP_MAX = 8 * 1024 * 1024;
const LIST_PAGES_MAX = 10;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

// How much of an upstream body is read: 4 × the result cap, at least 64 KiB
// (room for the JSON around a small cap), at most 8 MiB.
export const readCapOf = (server) => Math.min(MCP_READ_CAP_MAX, Math.max(server.maxResultBytes * 4, 64 * 1024));

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function parse(text, fallback = null) {
  if (typeof text !== 'string' || !text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function rpcResult(id, result) {
  return { status: 200, body: { jsonrpc: '2.0', id, result } };
}

function rpcError(id, code, message, status = 200) {
  return { status, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
}

/** The session's allow-list for `serverName`, or null (none: every accepted tool). */
function allowList(mcpToolsJson, serverName) {
  const entry = parse(mcpToolsJson)?.[serverName];
  if (!isMap(entry) || !Array.isArray(entry.tools)) return null;
  return new Set(entry.tools.filter((name) => typeof name === 'string'));
}

function fromRow(row) {
  return {
    name: row.name,
    transport: row.transport,
    url: row.url || null,
    // Where it is, for the owner gate (mcp-server-owner-gate.mjs).
    command: row.command || null,
    args: parse(row.args_json, []),
    cwdMode: row.cwd_mode || 'session',
    cwd: row.cwd || null,
    auth: parse(row.auth_json),
    headers: parse(row.headers_json),
    env: parse(row.env_json),
    enabled: row.enabled === 1,
    timeoutMs: row.timeout_ms,
    maxResultBytes: row.max_result_bytes,
    package: parse(row.package_json),
    toolsSeen: parse(row.tools_seen_json),
    toolsAccepted: parse(row.tools_accepted_json),
    agentPlaced: row.agent_placed === 1,
    ownerAcceptedHash: row.owner_accepted_hash || null,
    updatedAt: row.updated_at,
  };
}

/**
 * @param {object} options
 * @param {object} options.db
 * @param {Function} [options.fetchImpl]
 * @param {string[]} [options.wired]   the wired providers (MCP_WIRED_PROVIDERS; tests give others)
 * @param {Function} [options.packageBin]  package record => absolute path of its bin, or null (mcp-package-store binPath)
 * @param {object} [options.stdio]   { spawnImpl, killImpl, sleep, execPath, testCwd, platform } for stdio servers
 */
export function createMcpGatewayCore({
  db,
  fetchImpl = globalThis.fetch,
  wired = MCP_WIRED_PROVIDERS,
  health = createMcpHealth(),
  secrets = createGatewaySecrets({ db }),
  now = () => Date.now(),
  idleMs = MCP_GATEWAY_IDLE_MS,
  logger = console,
  packageBin = () => null,
  stdio = {},
} = {}) {
  const sessions = new Map();
  const logs = new Map();
  const refusedAsks = new Set();
  let sql = null;

  function statements() {
    if (sql) return sql;
    if (!db || !hasMcpServers(db)) return null;
    const allowColumn = hasMcpToolsColumn(db) ? `c.${MCP_TOOLS_COLUMN}` : 'NULL';
    const columns = new Set(db.prepare('PRAGMA table_info(conversations)').all().map((column) => column.name));
    const folder = ['runtime_workspace_root_path', 'configured_workspace_root_path'].filter((name) => columns.has(name)).map((name) => `c.${name}`);
    const folderColumn = folder.length ? `COALESCE(${[...folder, 'NULL'].join(', ')})` : 'NULL';
    sql = {
      server: db.prepare(`SELECT * FROM ${MCP_SERVERS_TABLE} WHERE name = ?`),
      // Not updated_at: what a server lists does not end its sessions.
      seen: db.prepare(`UPDATE ${MCP_SERVERS_TABLE} SET tools_seen_json = ? WHERE name = ?`),
      conversation: db.prepare(`SELECT c.id AS id, c.status AS status, c.archived AS archived, c.tools_json AS tools_json,
        ${allowColumn} AS mcp_tools_json, ${folderColumn} AS folder, rs.provider_type AS provider_type
        FROM conversations c LEFT JOIN runtime_sessions rs ON rs.conversation_id = c.id WHERE c.id = ?`),
    };
    return sql;
  }

  // Read at every connect: a server waits for the owner, or the gate cannot be read (fail closed).
  function pendingOwner(server) {
    try { return mcpServerOwnerGate(db, server).pending; } catch { return true; }
  }

  // Every text a server sends back, and every error about it, loses every relay secret's value.
  const scrub = (value) => redactSecretValues(value, secrets.all());

  function readConversation(conversationId) {
    const row = statements()?.conversation.get(String(conversationId || ''));
    if (!row || row.status === 'deleted' || row.archived === 1) return null;
    return row;
  }

  function logOf(serverName) {
    let log = logs.get(serverName);
    if (!log) {
      log = createStderrLog({ scrub, now });
      logs.set(serverName, log);
    }
    return log;
  }

  /** How a stdio server starts: { command, args, cwd } or { refusal }. `folder`: the session's. */
  function launchOf(server, folder) {
    let command = server.command;
    let args = Array.isArray(server.args) ? server.args : [];
    if (server.package) {
      const bin = packageBin(server.package);
      if (!bin) return { refusal: `MCP server ${server.name}'s package ${server.package.name}@${server.package.version} is not installed on this relay; install it in Settings → MCP servers.` };
      // Installed is not confirmed: nothing of it runs, and no secret goes to it, before the person confirms it.
      if (server.package.state !== MCP_PACKAGE_STATES.confirmed) {
        return {
          refusal: `MCP server ${server.name}'s package ${server.package.name}@${server.package.version} is not confirmed yet; look at it and confirm it in Settings → MCP servers before it runs.`,
          code: MCP_PACKAGE_ERRORS.notConfirmed,
        };
      }
      command = stdio.execPath || process.execPath;
      args = [bin, ...args];
    }
    if (!command) return { refusal: `MCP server ${server.name} has no command.` };
    if (!server.package) {
      // Windows: no shell; an npm shim runs as its node script, any other batch file is refused.
      const started = stdioLaunchOf({
        command, args, platform: stdio.platform || process.platform, execPath: stdio.execPath || process.execPath,
        readFile: (file) => fs.readFileSync(file, 'utf8'), isFile: (file) => fs.statSync(file).isFile(),
      });
      if (started.refusal) return { refusal: `MCP server ${server.name}: ${started.refusal}` };
      ({ command, args } = started);
    }
    const cwd = server.cwdMode === 'fixed' ? server.cwd : folder;
    if (!cwd) return { refusal: `This session has no folder for MCP server ${server.name}; give the server a fixed folder in Settings → MCP servers.` };
    return { command, args, cwd };
  }

  /** Steps 2-4: { server, values } or { refusal, state? }. */
  function access(conversation, serverName) {
    const row = statements()?.server.get(serverName);
    if (!row) return { refusal: `MCP server ${serverName} is not on this relay.` };
    const server = fromRow(row);
    if (!server.enabled) return { refusal: `MCP server ${serverName} is switched off in Settings → MCP servers.` };
    if (pendingOwner(server)) return { refusal: pendingOwnerRefusal(serverName) };
    if (!isMcpGatewayTransport(server.transport)) return { refusal: `MCP server ${serverName} uses ${server.transport}, which the OAR gateway does not serve yet.` };
    if (server.package && server.package.state !== 'confirmed') {
      return { refusal: `MCP server ${serverName}'s package is not confirmed; confirm it in Settings → MCP servers.` };
    }
    const names = mcpServerSecretNames(server);
    const { values, missing } = secrets.values(names);
    if (missing.length) {
      health.fail(serverName, 'secret_missing', `secret ${missing[0]} is not set`);
      return { refusal: `MCP server ${serverName} needs the secret ${missing[0]}, which is not set on this relay.` };
    }
    if (parseStoredTools(conversation.tools_json)[mcpToolKey(serverName)] !== true) {
      return { refusal: `MCP server ${serverName} is switched off for this session.` };
    }
    if (!isMcpWiredProvider(conversation.provider_type || 'github', wired)) {
      return { refusal: `This session's provider cannot use MCP servers yet.` };
    }
    if (server.transport === 'stdio') {
      const launch = launchOf(server, conversation.folder);
      if (launch.refusal) return { refusal: launch.refusal };
      return { server, values, names, launch };
    }
    return { server, values, names };
  }

  // Changes when a secret the server's env names is set again (a hash; no value kept here).
  function envKeyOf(server, values) {
    const hash = crypto.createHash('sha256');
    for (const name of mcpServerSecretNames({ env: server.env })) hash.update(`${name}\u0000${values.get(name) ?? ''}\u0000`);
    return hash.digest('hex');
  }

  /** A session to the server: HTTP, legacy SSE, or a stdio child started at its first request. */
  function openUpstream(server, holder, launch) {
    if (server.transport === 'stdio') {
      return createUpstreamStdioSession({
        command: launch.command,
        args: launch.args,
        cwd: launch.cwd,
        env: () => stdioChildEnv({ env: server.env, values: holder.values }),
        envKey: () => envKeyOf(server, holder.values),
        timeoutMs: server.timeoutMs,
        readCap: readCapOf(server),
        log: logOf(server.name),
        onServerRequest: (method) => noteServerRequest(server.name, method),
        ...(stdio.spawnImpl ? { spawnImpl: stdio.spawnImpl } : {}),
        ...(stdio.killImpl ? { killImpl: stdio.killImpl } : {}),
        ...(stdio.sleep ? { sleep: stdio.sleep } : {}),
        now,
      });
    }
    const create = server.transport === 'sse' ? createUpstreamSseSession : createUpstreamHttpSession;
    return create({
      url: server.url,
      headers: () => upstreamHeaders(server, holder.values),
      timeoutMs: server.timeoutMs,
      readCap: readCapOf(server),
      fetchImpl,
      onServerRequest: (method) => noteServerRequest(server.name, method),
    });
  }

  function upstreamFor(conversationId, server, values, launch) {
    const key = `${conversationId}\u0000${server.name}`;
    let found = sessions.get(key);
    if (found && found.stamp !== server.updatedAt) {
      found.session.close();
      sessions.delete(key);
      found = null;
    }
    if (!found) {
      const holder = { values };
      found = { stamp: server.updatedAt, holder, tools: null, usedAt: now(), session: openUpstream(server, holder, launch) };
      sessions.set(key, found);
    }
    // The values read for this request (a secret set again applies now).
    found.holder.values = values;
    found.usedAt = now();
    return found;
  }

  function noteServerRequest(serverName, method) {
    const key = `${serverName}\u0000${method}`;
    if (refusedAsks.has(key)) return;
    refusedAsks.add(key);
    logger.warn?.(`[mcp-gateway] server ${serverName} asked for ${quoteServerText(method, 60) || 'a request'}, which OAR does not offer; answered -32601`);
  }

  /** An upstream failure as health and as the sentence the agent reads. */
  function failure(server, error, names, tool = '-') {
    const kind = error instanceof McpUpstreamError ? error.kind : 'down';
    const message = scrub(String(error?.message || 'error'));
    const name = server.name;
    const seconds = Math.round(server.timeoutMs / 1000);
    switch (kind) {
      case 'auth':
        health.fail(name, 'auth', message);
        return { outcome: 'auth', result: gatewayToolError(`MCP server ${name}: credential refused${server.auth?.secret ? ` (secret ${server.auth.secret})` : names.length ? ` (secret ${names[0]})` : ''}; check Settings → MCP servers.`) };
      case 'rate_limited':
        health.fail(name, 'rate_limited', message);
        return { outcome: 'rate_limited', result: gatewayToolError(`MCP server ${name} asks to slow down${Number.isFinite(error.retryAfter) ? `; try again in ${error.retryAfter} s` : '; try again later'}.`) };
      case 'refused':
        health.fail(name, 'refused', message);
        return { outcome: 'refused', result: { content: [{ type: 'text', text: `MCP server ${name} refused the call. Its message:` }, { type: 'text', text: fenceText(name, tool, message) }], isError: true } };
      case 'timeout':
        health.fail(name, 'timeout', message);
        return { outcome: 'timeout', result: gatewayToolError(`MCP server ${name} timed out after ${seconds} s.`) };
      case 'too_large':
        return { outcome: 'too_large', result: gatewayToolError(`MCP server ${name} answered more than ${formatBytes(readCapOf(server))}; ask for less, e.g. a smaller page.`) };
      case 'aborted':
        return { outcome: 'aborted', result: gatewayToolError(`The call to MCP server ${name} was stopped.`) };
      case 'rpc':
        return { outcome: 'error', result: { content: [{ type: 'text', text: `MCP server ${name} answered an error:` }, { type: 'text', text: fenceText(name, tool, message) }], isError: true } };
      default: {
        // A server's own words (an initialize error) reach the agent fenced only, like 'refused' and 'rpc'.
        const said = typeof error?.serverText === 'string' && error.serverText ? scrub(error.serverText) : '';
        health.fail(name, 'down', said ? `${message}: ${said}` : message);
        if (!said) return { outcome: 'down', result: gatewayToolError(`MCP server ${name} is not reachable: ${message}.`) };
        return { outcome: 'down', result: { content: [{ type: 'text', text: `MCP server ${name} is not reachable: ${message}. Its message:` }, { type: 'text', text: fenceText(name, tool, said) }], isError: true } };
      }
    }
  }

  async function listUpstream(entry, signal) {
    const all = [];
    let cursor;
    for (let page = 0; page < LIST_PAGES_MAX; page += 1) {
      const { result } = await entry.session.request('tools/list', cursor ? { cursor } : {}, { signal });
      if (Array.isArray(result?.tools)) all.push(...result.tools);
      cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!cursor) break;
    }
    return all;
  }

  /**
   * Keeps the list a server gave as its tools seen (for Settings and the
   * accept), when it differs from the one stored. A failed write leaves the
   * old one: pinning reads the accepted set, never this.
   */
  function noteSeen(server, tools) {
    const fingerprints = toolFingerprints(tools);
    const stored = storedFingerprints(server.toolsSeen);
    // A set stored before OAR kept the whole schema is written again, so Settings can show all of it.
    if (stored && toolsDigest(stored) === toolsDigest(fingerprints) && stored.every((entry) => 'fullSchema' in entry)) return;
    try { statements()?.seen.run(JSON.stringify(fingerprints), server.name); } catch {}
  }

  /** The tools the session may see: listed (not hidden), accepted as they are now, in its allow-list. */
  function visible(server, conversation, tools) {
    const accepted = acceptedToolNames(tools, server.toolsAccepted);
    const allowed = allowList(conversation.mcp_tools_json, server.name);
    return tools.filter((tool) => accepted.has(tool.name) && (!allowed || allowed.has(tool.name)));
  }

  async function toolsFor(entry, server, signal) {
    if (entry.tools) return entry.tools;
    const started = now();
    const { tools } = sanitizeTools(server.name, scrub(await listUpstream(entry, signal)));
    health.ok(server.name, { latencyMs: now() - started });
    noteSeen(server, tools);
    entry.tools = tools;
    return tools;
  }

  async function toolsList(conversation, serverName, signal) {
    const granted = access(conversation, serverName);
    if (granted.refusal) return { tools: [] };
    const { server, values, names, launch } = granted;
    if (health.breakerOpenFor(serverName)) return { tools: [] };
    const entry = upstreamFor(conversation.id, server, values, launch);
    // A list asks the server again, so a new session sees the server's tools as they are now.
    entry.tools = null;
    try {
      const tools = await toolsFor(entry, server, signal);
      secrets.touch(names);
      return { tools: visible(server, conversation, tools) };
    } catch (error) {
      failure(server, error, names);
      return { tools: [] };
    }
  }

  function audit(serverName, { tool, conversationId, started, outcome, bytes }) {
    const durationMs = Math.max(0, now() - started);
    health.record(serverName, { tool, conversationId, durationMs, outcome, bytes });
    logger.info?.(`[mcp-gateway] call server=${serverName} tool=${tool} session=${conversationId} ms=${durationMs} outcome=${outcome} bytes=${bytes}`);
  }

  async function toolsCall(conversation, serverName, params, signal) {
    const started = now();
    const toolName = typeof params?.name === 'string' && TOOL_NAME_PATTERN.test(params.name) ? params.name : '';
    const logTool = toolName || '(invalid)';
    const done = (outcome, result, bytes = 0) => {
      audit(serverName, { tool: logTool, conversationId: conversation.id, started, outcome, bytes });
      return result;
    };
    const granted = access(conversation, serverName);
    if (granted.refusal) return done('refused_by_oar', gatewayToolError(granted.refusal));
    const { server, values, names, launch } = granted;
    if (!toolName) return done('refused_by_oar', gatewayToolError(`MCP server ${serverName} has no tool by that name.`));
    const openFor = health.breakerOpenFor(serverName);
    if (openFor) return done('breaker', gatewayToolError(`MCP server ${serverName} failed several times in a row; the gateway tries it again in ${Math.ceil(openFor / 1000)} s.`));
    const entry = upstreamFor(conversation.id, server, values, launch);
    try {
      const tools = await toolsFor(entry, server, signal);
      if (!tools.some((tool) => tool.name === toolName)) {
        return done('refused_by_oar', gatewayToolError(`MCP server ${serverName} has no tool ${toolName} that OAR passes on.`));
      }
      if (!acceptedToolNames(tools, server.toolsAccepted).has(toolName)) {
        return done('refused_by_oar', gatewayToolError(`Tool ${toolName} of MCP server ${serverName} is new or changed since the owner accepted its tools; it stays hidden until they accept it in Settings → MCP servers.`));
      }
      if (!visible(server, conversation, tools).some((tool) => tool.name === toolName)) {
        return done('refused_by_oar', gatewayToolError(`Tool ${toolName} of MCP server ${serverName} is not allowed for this session.`));
      }
      const args = isMap(params.arguments) ? params.arguments : {};
      const { result, bytes } = await entry.session.request('tools/call', { name: toolName, arguments: args }, { signal });
      secrets.touch(names);
      health.ok(serverName, { latencyMs: now() - started });
      const fenced = fenceToolResult({ server: serverName, tool: toolName, result, maxBytes: server.maxResultBytes, secrets: secrets.all() });
      return done(fenced.isError ? 'tool_error' : 'ok', fenced, bytes);
    } catch (error) {
      const { outcome, result } = failure(server, error, names, toolName);
      return done(outcome, result);
    }
  }

  function sweep() {
    const at = now();
    for (const [key, entry] of sessions) {
      if (at - entry.usedAt < idleMs) continue;
      entry.session.close();
      sessions.delete(key);
    }
  }
  const sweeper = setInterval(sweep, Math.min(idleMs, 60_000));
  sweeper.unref?.();

  return {
    health,

    /**
     * One JSON-RPC message from a session's CLI for server `serverName`:
     * { status, body } (body null: 202, nothing to answer).
     */
    async handle({ conversationId, serverName, message, signal = null }) {
      if (!isMap(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        return Array.isArray(message)
          ? rpcError(null, -32600, 'Batches are not taken; send one message per request.', 400)
          : rpcError(isMap(message) ? message.id : null, -32600, 'Not a JSON-RPC 2.0 request.', 400);
      }
      const { id, method } = message;
      const isRequest = id !== undefined && id !== null;
      if (!isRequest) return { status: 202, body: null };
      if (!isMcpServerName(serverName)) return rpcError(id, -32602, 'No such MCP server.', 404);
      const conversation = readConversation(conversationId);
      if (!conversation) return rpcError(id, -32001, 'This session cannot use the OAR MCP gateway.', 403);
      switch (method) {
        case 'initialize': {
          const asked = message.params?.protocolVersion;
          return rpcResult(id, {
            protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: `oar-gateway-${serverName}`, version: '1' },
          });
        }
        case 'ping':
          return rpcResult(id, {});
        case 'tools/list':
          return rpcResult(id, await toolsList(conversation, serverName, signal));
        case 'tools/call':
          return rpcResult(id, await toolsCall(conversation, serverName, message.params, signal));
        default:
          return rpcError(id, -32601, `The OAR gateway does not serve ${quoteServerText(method, 40)}.`);
      }
    },

    /**
     * The Test button: initialize and tools/list with a session of its own,
     * whatever the server's enabled flag and no session's toggle. No
     * tools/call. { ok, latencyMs, protocolVersion, tools, hidden, pinning, toolsHash, error }.
     * A server that waits for the owner is not asked: { ok: false, code: MCP_SERVER_PENDING_OWNER }.
     */
    async test(serverName, { signal = null } = {}) {
      const row = statements()?.server.get(serverName);
      if (!row) return null;
      const server = fromRow(row);
      if (pendingOwner(server)) {
        return { ok: false, code: MCP_SERVER_PENDING_OWNER, latencyMs: null, protocolVersion: null, tools: [], hidden: [], error: pendingOwnerRefusal(serverName) };
      }
      if (!isMcpGatewayTransport(server.transport)) {
        return { ok: false, latencyMs: null, protocolVersion: null, tools: [], hidden: [], error: `The OAR gateway does not serve ${server.transport} servers yet.` };
      }
      // No session's folder here: the server's fixed one, else the relay user's home.
      const launch = server.transport === 'stdio' ? launchOf(server, stdio.testCwd || os.homedir()) : null;
      if (launch?.refusal) return { ok: false, latencyMs: null, protocolVersion: null, tools: [], hidden: [], error: launch.refusal, ...(launch.code ? { code: launch.code } : {}) };
      const names = mcpServerSecretNames(server);
      const { values, missing } = secrets.values(names);
      if (missing.length) {
        health.fail(serverName, 'secret_missing', `secret ${missing[0]} is not set`);
        return { ok: false, latencyMs: null, protocolVersion: null, tools: [], hidden: [], error: `The secret ${missing[0]} is not set on this relay.` };
      }
      const started = now();
      const session = openUpstream(server, { values }, launch);
      // What a stdio server wrote on stderr meanwhile: its last lines, for a failed Test.
      const since = new Date(started).toISOString();
      const stderrSince = () => (server.transport === 'stdio'
        ? { stderr: logOf(serverName).lines().filter((line) => line.at >= since).slice(-20).map((line) => line.text) }
        : {});
      try {
        const listed = await listUpstream({ session }, signal);
        const { tools, hidden } = sanitizeTools(serverName, scrub(listed));
        const latencyMs = now() - started;
        secrets.touch(names);
        health.ok(serverName, { latencyMs });
        noteSeen(server, tools);
        const accepted = acceptedToolNames(tools, server.toolsAccepted);
        const pinning = compareTools(toolFingerprints(tools), server.toolsAccepted);
        return {
          ok: true,
          latencyMs,
          protocolVersion: session.protocolVersion(),
          tools: tools.map(({ name, title, description }) => ({ name, ...(title ? { title } : {}), ...(description ? { description } : {}), accepted: accepted.has(name) })),
          hidden,
          pinning,
          // The set this Test saw: what an accept sends back (accept-tools { toolsHash }).
          toolsHash: pinning.digest,
          error: null,
        };
      } catch (error) {
        const { result } = failure(server, error, names);
        // Settings shows the server's own words quoted, not fenced.
        const words = ['refused', 'rpc'].includes(error?.kind) ? error.message : error?.serverText;
        const said = words ? ` "${quoteServerText(scrub(String(words)))}"` : '';
        return { ok: false, latencyMs: now() - started, protocolVersion: session.protocolVersion(), tools: [], hidden: [], error: `${result.content[0].text}${said}`, ...stderrSince() };
      } finally {
        session.close();
      }
    },

    /** A server edited or deleted: its upstream sessions end and its health starts again. */
    dropServer(serverName) {
      for (const [key, entry] of sessions) {
        if (!key.endsWith(`\u0000${serverName}`)) continue;
        entry.session.close();
        sessions.delete(key);
      }
      health.forget(serverName);
    },

    /** A session archived or gone: its upstream sessions end. */
    dropConversation(conversationId) {
      const prefix = `${conversationId}\u0000`;
      for (const [key, entry] of sessions) {
        if (!key.startsWith(prefix)) continue;
        entry.session.close();
        sessions.delete(key);
      }
    },

    /** The last lines a stdio server wrote on stderr (scrubbed), oldest first. */
    logs: (serverName) => logs.get(serverName)?.lines() ?? [],


    /**
     * Whether the agy/Grok bridge of (conversation, server) may claim or
     * renew its token: null when the session is there and not archived, the
     * server enabled and on in the session's tools; else the reason.
     */
    bridgeRefusal(conversationId, serverName) {
      const conversation = readConversation(conversationId);
      if (!conversation) return 'This session cannot use the OAR MCP gateway.';
      const row = isMcpServerName(serverName) ? statements()?.server.get(serverName) : null;
      if (!row) return `MCP server ${serverName} is not on this relay.`;
      if (row.enabled !== 1) return `MCP server ${serverName} is switched off in Settings → MCP servers.`;
      if (pendingOwner(fromRow(row))) return pendingOwnerRefusal(serverName);
      if (parseStoredTools(conversation.tools_json)[mcpToolKey(serverName)] !== true) return `MCP server ${serverName} is switched off for this session.`;
      if (!isMcpWiredProvider(conversation.provider_type || 'github', wired)) return 'This session\'s provider cannot use MCP servers yet.';
      return null;
    },

    /** Whether server `serverName` is there, enabled and not waiting for the owner. */
    serverOn(serverName) {
      const row = statements()?.server.get(serverName);
      return row?.enabled === 1 && !pendingOwner(fromRow(row));
    },

    /** How many upstream sessions are open (Settings, tests). */
    openSessions: () => sessions.size,

    close() {
      clearInterval(sweeper);
      for (const entry of sessions.values()) entry.session.close();
      sessions.clear();
    },
  };
}
