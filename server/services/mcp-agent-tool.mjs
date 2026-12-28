'use strict';

/**
 * relay_tool's MCP family (REMOTE_RELAY_MCP_ACTIONS): this relay's agents
 * list, add, edit, delete, test and accept the tools of the relay's MCP
 * servers, with the owner's Settings switches (mcp-agent-access.mjs):
 *
 * - every action is refused with MCP_AGENTS_OFF while "Agents may manage MCP
 *   servers" is off;
 * - a local (stdio) server, or an edit of a stdio server's program, is
 *   refused with MCP_STDIO_OWNER_ONLY while "Agents may add local servers"
 *   is off;
 * - only this relay's own agents: a call addressed to a paired relay, or
 *   coming from one, is refused with MCP_PEER_REFUSED; a pipeline step's
 *   token is refused too;
 * - writes (and a test, which notes the tools it saw) need a session's own
 *   agent token for its own conversation;
 * - every write leaves exactly one Inbox notice (mcp-agent-changes.mjs), in
 *   the same transaction as the change, and one more when it makes the
 *   server wait for the owner;
 * - a server an agent added or pointed elsewhere that names an owner's
 *   secret waits for the owner (mcp-server-owner-gate.mjs): no connection,
 *   its test included, until they accept it in Settings (MCP_SERVER_PENDING_OWNER);
 * - a test of a server that names any secret leaves a notice too, before
 *   anything is asked.
 *
 * The registry does the checking, as for the owner's routes; it keeps secret
 * names only, so nothing here can answer or note a value.
 *
 * set_secret stores a value in the relay's secret store (write-only: no
 * action reads one back), from `value` or from `value_file`, a file inside
 * the calling session's working folder (a plain file, not a link, opened
 * once and checked to be the same file before and after the read), which is
 * deleted once the value is stored (that file only). The store decides what an agent
 * may replace or delete (SECRET_OWNER_MADE). The answer is the name, what
 * happened and who made it.
 */

import fs from 'node:fs';
import path from 'node:path';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_LOCAL_ALIAS } from '../../shared/remote-relay-contract.mjs';
import { REMOTE_RELAY_MCP_ACTIONS, REMOTE_RELAY_MCP_WRITE_ACTIONS } from '../../shared/remote-relay-mcp-args.mjs';
import { McpServerError } from './mcp-server-registry.mjs';
import { mcpServerSecretNames, mcpServersUsingSecret } from './mcp-server-secret-refs.mjs';
import { MCP_SERVER_PENDING_OWNER, pendingOwnerRefusal } from './mcp-server-owner-gate.mjs';
import { SECRET_ERRORS, SECRET_LIMITS, SecretError } from './relay-secret-service.mjs';
import { serverDiff, serverUpdateAction, toolsDiff } from './mcp-agent-changes.mjs';
import { principalOf } from './relay-principal.mjs';
import { failure } from './remote-relay-replies.mjs';

export const MCP_AGENT_ERRORS = Object.freeze({
  off: 'MCP_AGENTS_OFF',
  stdioOwnerOnly: 'MCP_STDIO_OWNER_ONLY',
  peerRefused: 'MCP_PEER_REFUSED',
  conflict: 'MCP_CONFLICT',
  readOnlyCaller: 'MCP_READ_ONLY_CALLER',
});

// The fields that point a stdio server at a program.
const STDIO_PROGRAM_FIELDS = Object.freeze(['command', 'args', 'env', 'cwd', 'cwdMode']);
const PEER_REFUSAL = 'MCP servers are managed by the relay\'s own agents: ask on the relay that keeps them. Nothing was read or changed.';

// value_file is opened once, read-only, without blocking on a pipe and
// without following a last link (the flags the platform has).
const VALUE_FILE_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

class Refusal extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** A server's version for update_mcp_server's `version`: when it was last saved, in ms. */
export function mcpServerVersion(server) {
  const at = Date.parse(text(server?.updatedAt));
  return Number.isFinite(at) ? at : null;
}

/**
 * Whether a create or an edit touches a local program: transport stdio
 * (new, or kept with a program field sent).
 */
export function touchesStdio(before, config) {
  if (config.transport === 'stdio' && before?.transport !== 'stdio') return true;
  const transport = config.transport ?? before?.transport;
  return transport === 'stdio' && STDIO_PROGRAM_FIELDS.some((field) => Object.hasOwn(config, field));
}

/**
 * @param {object} options
 * @param {object} options.db   better-sqlite3 database (one transaction per change and its notice)
 * @param {Function} options.registry   () => the MCP server registry (mcp-server-registry.mjs), or null
 * @param {Function} options.access     () => mcp-agent-access.mjs service, or null
 * @param {Function} options.changes    () => mcp-agent-changes.mjs store, or null
 * @param {Function} [options.gateway]  () => the running MCP gateway, or null
 * @param {Function} [options.testGateway]  () => a gateway that does not listen (closed after a test), or null
 * @param {Function} [options.hasConversation]  id => the conversation is still on this relay
 * @param {Function} [options.selfName]  () => this relay's name (relay may name it instead of "this")
 * @param {Function} [options.secrets]  () => the relay's secret store (relay-secret-service.mjs), or null
 * @param {Function} [options.cwdOf]    conversationId => the session's working folder, or ''
 * @param {object} [options.fileSystem]  node:fs or a stand-in (tests)
 */
export function createMcpAgentTool({
  db = null,
  registry = () => null,
  access = () => null,
  changes = () => null,
  gateway = () => null,
  testGateway = () => null,
  hasConversation = () => true,
  selfName = () => '',
  secrets = () => null,
  cwdOf = (id) => {
    try {
      const row = db?.prepare('SELECT runtime_workspace_root_path AS runtime, configured_workspace_root_path AS configured FROM conversations WHERE id = ?').get(id);
      return text(row?.runtime) || text(row?.configured);
    } catch {
      return '';
    }
  },
  logger = console,
  fileSystem = fs,
} = {}) {
  const handles = (action) => REMOTE_RELAY_MCP_ACTIONS.includes(action);

  function store() {
    const service = registry();
    if (!service) throw new Refusal(503, 'MCP_REGISTRY_UNAVAILABLE', 'MCP servers are not available on this relay. Nothing was changed.');
    return service;
  }

  function notices() {
    const service = changes();
    // No notice, no change: the owner sees every agent change.
    if (!service?.available?.()) throw new Refusal(503, 'MCP_REGISTRY_UNAVAILABLE', 'The Inbox notices for agent changes are not available on this relay (migration 0086), so no agent may change MCP servers. Nothing was changed.');
    return service;
  }

  function switches() {
    try {
      const read = access()?.read?.();
      return { manage: read?.manage === true, stdio: read?.manage === true && read?.stdio === true };
    } catch {
      return { manage: false, stdio: false };
    }
  }

  // This relay's agents only; never a paired relay or a pipeline step.
  function needOwnAgent(call, action, args) {
    const relay = text(args?.relay).replace(/^@/, '').toLowerCase();
    let own = '';
    try { own = text(selfName()).toLowerCase(); } catch {}
    const principal = principalOf(call.req);
    if ((relay && relay !== REMOTE_RELAY_LOCAL_ALIAS && relay !== own) || principal?.kind === 'peer') {
      throw new Refusal(403, MCP_AGENT_ERRORS.peerRefused, PEER_REFUSAL);
    }
    if (principal?.kind === 'step') {
      throw new Refusal(403, MCP_AGENT_ERRORS.readOnlyCaller, 'A pipeline step does not manage MCP servers. Nothing was read or changed.');
    }
    if (!switches().manage) {
      throw new Refusal(403, MCP_AGENT_ERRORS.off, 'Agents may not manage MCP servers on this relay: its owner switches that on in Settings → MCP servers ("Agents may manage MCP servers"). Nothing was read or changed.');
    }
    if (!REMOTE_RELAY_MCP_WRITE_ACTIONS.includes(action)) return;
    const session = principal?.kind === 'agent' && principal.agentKind === AGENT_TOKEN_KINDS.session;
    const bound = session ? text(principal.conversationId) : '';
    if (!bound || bound !== call.conversationId) {
      throw new Refusal(403, MCP_AGENT_ERRORS.readOnlyCaller, 'Only a session\'s own agent token changes or tests MCP servers through relay_tool; other callers may list them. Nothing was changed.');
    }
    let here = true;
    try { here = hasConversation(bound) !== false; } catch {}
    if (!here) throw new Refusal(403, MCP_AGENT_ERRORS.readOnlyCaller, 'The calling session is no longer on this relay. Nothing was changed.');
  }

  function actorOf(call) {
    let title = null;
    try { title = text(db?.prepare('SELECT title FROM conversations WHERE id = ?').get(call.conversationId)?.title) || null; } catch {}
    return { conversationId: call.conversationId, title, relay: REMOTE_RELAY_LOCAL_ALIAS };
  }

  // The change and its notice together, or neither (and the notice that it now waits for the owner).
  function withNotice(call, change) {
    const notes = notices();
    const actor = actorOf(call);
    let answer;
    const run = () => {
      const { result, notice, waits = null } = change();
      notes.record({ ...notice, actor });
      for (const wait of [waits].flat()) if (wait) notes.record({ ...wait, actor });
      answer = result;
    };
    if (db && typeof db.transaction === 'function') db.transaction(run)(); else run();
    return answer;
  }

  const dropped = (name) => { try { gateway()?.dropServer?.(name); } catch {} };

  const listView = (server) => {
    let health = null;
    try { health = gateway()?.health?.(server.name) ?? null; } catch {}
    return { ...server, version: mcpServerVersion(server), health };
  };

  // The secret names as list_mcp_servers shows them; null without the store.
  function secretList() {
    let service = null;
    try { service = secrets(); } catch {}
    if (!service) return null;
    try {
      return service.listNames().map((secret) => ({
        name: secret.name,
        madeBy: secret.madeBy,
        agentsMayReplace: secret.agentsMayReplace === true,
        setAt: secret.updatedAt,
        usedBy: db ? mcpServersUsingSecret(db, secret.name) : [],
        lastUsedAt: secret.lastUsedAt,
      }));
    } catch {
      return null;
    }
  }

  function listServers() {
    const { manage, stdio } = switches();
    return { servers: store().list().map(listView), agentAccess: { manage, stdio }, secrets: secretList() };
  }

  const fileRefused = (status, message) => new SecretError(SECRET_ERRORS.fileRefused, `${message} Nothing was stored.`, status);

  const outside = (root, real) => {
    const inside = path.relative(root, real);
    return !inside || inside.startsWith('..') || path.isAbsolute(inside);
  };
  const tooBig = () => fileRefused(400, `value_file holds more than ${SECRET_LIMITS.valueMax} characters.`);
  const swapped = () => fileRefused(403, 'value_file changed while it was read.');

  // Where `file` is now: a plain file (no link, pipe or device) inside the
  // session's working folder, as { root, real, stat }. On every platform the
  // path itself is lstat'ed: win32 has no O_NOFOLLOW, and a link is refused.
  function locateValueFile(root, file) {
    const given = path.resolve(file);
    let link;
    let real;
    try {
      link = fileSystem.lstatSync(given);
      real = fileSystem.realpathSync(given);
    } catch {
      throw fileRefused(400, 'value_file was not found.');
    }
    if (outside(root, real)) throw fileRefused(403, 'value_file must be inside the session\'s working folder (links resolved).');
    if (link.isSymbolicLink()) throw fileRefused(403, 'value_file is a link: write the value to a plain file.');
    const stat = fileSystem.lstatSync(real);
    if (!stat.isFile()) throw fileRefused(400, 'value_file is not a file.');
    return { given, real, stat };
  }

  // The value in `file` and the file it came from (its path and id). One
  // open, never blocking (O_NONBLOCK), never through a last link
  // (O_NOFOLLOW where the platform has it); the open file must be the one
  // located, and the path must still resolve to it inside the folder after
  // the read.
  function readValueFile(call, file) {
    const cwd = text(cwdOf(call.conversationId));
    if (!cwd) throw fileRefused(403, 'value_file needs a session with a working folder on this relay.');
    let root;
    try { root = fileSystem.realpathSync(cwd); } catch { throw fileRefused(403, 'The session\'s working folder is not on this relay.'); }
    const found = locateValueFile(root, file);
    const max = SECRET_LIMITS.valueMax * 4;
    let fd;
    try {
      fd = fileSystem.openSync(found.real, VALUE_FILE_OPEN_FLAGS);
    } catch {
      throw swapped();
    }
    let bytes;
    let opened;
    try {
      opened = fileSystem.fstatSync(fd);
      if (!opened.isFile()) throw fileRefused(400, 'value_file is not a file.');
      if (!sameFile(opened, found.stat)) throw swapped();
      if (opened.size > max) throw tooBig();
      const buffer = Buffer.alloc(max + 1);
      let length = 0;
      for (;;) {
        const read = fileSystem.readSync(fd, buffer, length, buffer.length - length, null);
        if (!read) break;
        length += read;
        if (length >= buffer.length) break;
      }
      if (length > max) throw tooBig();
      bytes = buffer.subarray(0, length);
    } finally {
      try { fileSystem.closeSync(fd); } catch {}
    }
    let again;
    try { again = locateValueFile(root, file); } catch { throw swapped(); }
    if (again.real !== found.real || !sameFile(again.stat, opened)) throw swapped();
    const value = bytes.toString('utf8').replace(/\r?\n$/, '');
    return { value, root, file, real: found.real, id: opened };
  }

  // Deletes the file the value came from: only that file (same id), only
  // inside the folder, never through a link. Anything else stays.
  function removeValueFile(read) {
    if (!read.real) return;
    try {
      const now = locateValueFile(read.root, read.file);
      if (now.real !== read.real || !sameFile(now.stat, read.id)) return;
      fileSystem.unlinkSync(now.real);
    } catch {}
  }

  // The owner gate of each server that names `secret`; none without the registry.
  function gatesUsing(secret) {
    let servers = [];
    try { servers = store().list(); } catch { return new Map(); }
    return new Map(servers.filter((server) => server.secrets?.includes(secret)).map((server) => [server.name, server.ownerGate]));
  }

  function setSecret(call, args) {
    const service = secrets();
    if (!service) throw new SecretError(SECRET_ERRORS.unavailable, 'The secret store is not available on this relay. Nothing was stored.', 503);
    const name = args.name;
    const actor = actorOf(call);
    if (args.delete) {
      const before = service.get(name);
      withNotice(call, () => {
        service.remove(name, { actor });
        return { result: true, notice: { kind: 'secret', subject: name, action: 'delete' } };
      });
      return { name, action: 'delete', madeBy: before?.madeBy ?? null };
    }
    const read = args.value_file ? readValueFile(call, args.value_file) : { value: args.value };
    const options = { actor, ...(args.description !== undefined ? { description: args.description } : {}) };
    let waiting = [];
    const { created, secret } = withNotice(call, () => {
      const before = gatesUsing(name);
      const stored = service.set(name, read.value, options);
      // A new value of a secret an agent can write makes the servers that
      // hand it on wait for the owner (mcp-server-owner-gate.mjs).
      waiting = [...gatesUsing(name)].filter(([server, gate]) => gate.pending && before.get(server)?.pending !== true);
      const waits = waiting.map(([server, gate]) => ({ kind: 'server', subject: server, action: 'pending', diff: { ownerSecrets: gate.ownerSecrets } }));
      return { result: stored, notice: { kind: 'secret', subject: name, action: stored.created ? 'store' : 'replace' }, waits };
    });
    for (const [server] of waiting) dropped(server);
    removeValueFile(read);
    return { name, action: created ? 'create' : 'replace', madeBy: secret.madeBy };
  }

  function updateServer(call, args) {
    const name = text(args.server);
    const config = isMap(args.config) ? args.config : {};
    const registryNow = store();
    let before = null;
    if (!args.create) before = registryNow.get(name);
    if (before && args.version !== undefined && args.version !== mcpServerVersion(before)) {
      throw new Refusal(409, MCP_AGENT_ERRORS.conflict, `MCP server ${name} changed since you read it (version ${mcpServerVersion(before)}): read it again with list_mcp_servers. Nothing was changed.`, { version: mcpServerVersion(before) });
    }
    if (args.delete) {
      withNotice(call, () => {
        registryNow.remove(name);
        return { result: true, notice: { kind: 'server', subject: name, action: 'delete', diff: serverDiff(before, null) } };
      });
      dropped(name);
      return { deleted: name };
    }
    if (touchesStdio(before, config) && !switches().stdio) {
      throw new Refusal(403, MCP_AGENT_ERRORS.stdioOwnerOnly, 'Local (stdio) MCP servers are added and pointed at a program by this relay\'s owner, unless they switch on "Agents may add local servers" in Settings → MCP servers. Nothing was changed.');
    }
    // It starts waiting for the owner now: one notice of its own, naming their secrets.
    const waits = (after) => (before?.ownerGate?.pending !== true && after.ownerGate?.pending === true
      ? { kind: 'server', subject: name, action: 'pending', diff: { ownerSecrets: after.ownerGate.ownerSecrets } }
      : null);
    const server = withNotice(call, () => {
      if (!before) {
        const created = registryNow.create({ ...config, name }, { agent: true });
        return { result: created, notice: { kind: 'server', subject: name, action: 'create', diff: serverDiff(null, created) }, waits: waits(created) };
      }
      const updated = registryNow.update(name, config, { agent: true });
      const diff = serverDiff(before, updated);
      return { result: updated, notice: { kind: 'server', subject: name, action: serverUpdateAction(diff), diff }, waits: waits(updated) };
    });
    if (before) dropped(name);
    return { server: listView(server) };
  }

  async function testServer(call, args) {
    const name = text(args.server);
    const server = store().get(name);
    const secretsNamed = mcpServerSecretNames(server);
    // A test that sends a secret is noted first, whatever it finds.
    if (secretsNamed.length) {
      withNotice(call, () => ({ result: true, notice: { kind: 'server', subject: name, action: 'test', diff: { secrets: secretsNamed } } }));
    }
    if (server.ownerGate?.pending === true) throw new Refusal(409, MCP_SERVER_PENDING_OWNER, pendingOwnerRefusal(name));
    const running = gateway();
    const service = running ?? testGateway();
    if (!service) throw new Refusal(503, 'MCP_REGISTRY_UNAVAILABLE', 'The MCP gateway is not running on this relay.');
    try {
      const test = await service.test(name);
      if (!test) throw new Refusal(404, 'MCP_SERVER_NOT_FOUND', `No MCP server ${name} on this relay.`);
      if (test.code === MCP_SERVER_PENDING_OWNER) throw new Refusal(409, MCP_SERVER_PENDING_OWNER, test.error || pendingOwnerRefusal(name));
      return {
        server: name,
        ok: test.ok === true,
        latencyMs: test.latencyMs ?? null,
        tools: Array.isArray(test.tools) ? test.tools : [],
        error: test.error || null,
        toolsHash: store().get(name).tools?.digest || null,
      };
    } finally {
      if (!running) {
        try { await service.close(); } catch {}
      }
    }
  }

  function acceptTools(call, args) {
    const name = text(args.server);
    const registryNow = store();
    const before = registryNow.get(name);
    const server = withNotice(call, () => {
      const accepted = registryNow.acceptTools(name, args.tools_hash);
      return { result: accepted, notice: { kind: 'tools', subject: name, action: 'accept', diff: toolsDiff(before.tools) } };
    });
    return { server: listView(server) };
  }

  async function act(call, action, args) {
    needOwnAgent(call, action, args);
    if (action === 'list_mcp_servers') return listServers();
    if (action === 'update_mcp_server') return updateServer(call, args);
    if (action === 'test_mcp_server') return testServer(call, args);
    if (action === 'accept_mcp_tools') return acceptTools(call, args);
    if (action === 'set_secret') return setSecret(call, args);
    throw new Refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `action must be one of: ${REMOTE_RELAY_MCP_ACTIONS.join(', ')}.`);
  }

  async function run({ conversationId, action, args = {}, req = null, signal = null } = {}) {
    const call = { conversationId: text(conversationId), req, signal };
    try {
      const answer = await act(call, action, isMap(args) ? args : {});
      return { status: 200, body: { ok: true, relay: REMOTE_RELAY_LOCAL_ALIAS, ...answer } };
    } catch (error) {
      if (error instanceof Refusal) return failure(error.status, error.code, error.message, error.extra);
      if (error instanceof McpServerError) return failure(error.status, error.code, error.message, error.details ? { details: error.details } : {});
      if (error instanceof SecretError) return failure(error.status, error.code, error.message, error.details ? { details: error.details } : {});
      try { logger?.warn?.(`[mcp-agents] ${action} failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
      return failure(500, REMOTE_RELAY_ERROR_CODES.internal, 'The MCP change failed on this relay; see its server log. Nothing was changed.');
    }
  }

  return { handles, run };
}
