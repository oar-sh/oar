'use strict';

// `executor.mcp`: the MCP servers a pipeline step's session may use.
//
// - A list of at most 8 items; each is a server name, or a map
//   `{ server, tools? }` whose `tools` is an allow-list of 1 to 64 tool names.
// - A segment's list replaces the pipeline's (the executor layers merge key
//   by key); `mcp: []` is none. A step gets only the servers it names: its
//   session has every other registered server off, whatever the Tools
//   defaults say.
// - The file's own rules (executorMcpProblems) need nothing but the model.
//   The registry's (mcpRegistryFindings) need a reader of the relay's
//   servers: `lookup(name)` answers the server as the registry views it, or
//   null.
//
// No dependency but shared/mcp-wiring.mjs and no Node API, so the browser
// can load this file too.

import { MCP_WIRED_PROVIDERS } from './mcp-wiring.mjs';

export const EXECUTOR_MCP_LIMITS = Object.freeze({ servers: 8, tools: 64 });
export const EXECUTOR_MCP_SERVER_PATTERN = /^[a-z][a-z0-9_-]{1,23}$/;
export const EXECUTOR_MCP_TOOL_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
export const EXECUTOR_MCP_CODES = Object.freeze({
  invalid: 'mcp_invalid',
  unknown: 'mcp_unknown',
  notForPipelines: 'mcp_not_for_pipelines',
  notWired: 'mcp_not_wired',
  peer: 'mcp_peer',
  permanent: 'mcp_permanent',
  toolsUnlisted: 'mcp_tools_unlisted',
  unavailable: 'executor_mcp_unavailable',
});
// The problems the registry decides: checked again whenever a pipeline is read.
export const EXECUTOR_MCP_REGISTRY_PROBLEMS = Object.freeze([EXECUTOR_MCP_CODES.notForPipelines]);

const ITEM_KEYS = Object.freeze(['server', 'tools']);
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLocalRelay = (value) => ['this', 'self'].includes(String(value ?? '').trim().replace(/^@/, '').toLowerCase() || 'this');

/**
 * An `executor.mcp` value read: { ok: true, servers: [{ server, tools }] }
 * (tools null: every accepted tool), or { ok: false, error }. Absent is an
 * empty list.
 */
export function readExecutorMcp(value) {
  if (value === undefined || value === null) return { ok: true, servers: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'executor.mcp must be a list of MCP server names, or of maps { server, tools }' };
  if (value.length > EXECUTOR_MCP_LIMITS.servers) return { ok: false, error: `executor.mcp has more than ${EXECUTOR_MCP_LIMITS.servers} servers` };
  const servers = [];
  const seen = new Set();
  for (const [index, item] of value.entries()) {
    const at = `executor.mcp[${index}]`;
    let server = '';
    let tools = null;
    if (typeof item === 'string') {
      server = item.trim();
    } else if (isMap(item)) {
      const extra = Object.keys(item).find((key) => !ITEM_KEYS.includes(key));
      if (extra) return { ok: false, error: `${at}: unknown key ${JSON.stringify(extra)} (known: ${ITEM_KEYS.join(', ')})` };
      server = typeof item.server === 'string' ? item.server.trim() : '';
      if (item.tools !== undefined) {
        if (!Array.isArray(item.tools) || !item.tools.length || item.tools.length > EXECUTOR_MCP_LIMITS.tools) {
          return { ok: false, error: `${at}.tools must be a list of 1 to ${EXECUTOR_MCP_LIMITS.tools} tool names` };
        }
        const bad = item.tools.find((name) => typeof name !== 'string' || !EXECUTOR_MCP_TOOL_PATTERN.test(name));
        if (bad !== undefined) return { ok: false, error: `${at}.tools: ${JSON.stringify(bad)} is no tool name (letters, digits, _ . -, up to 64)` };
        if (new Set(item.tools).size !== item.tools.length) return { ok: false, error: `${at}.tools names a tool twice` };
        tools = [...item.tools];
      }
    } else {
      return { ok: false, error: `${at} must be a server name, or a map { server, tools }` };
    }
    if (!EXECUTOR_MCP_SERVER_PATTERN.test(server)) return { ok: false, error: `${at}: ${JSON.stringify(server)} is no MCP server name` };
    if (seen.has(server)) return { ok: false, error: `executor.mcp names the server ${server} twice` };
    seen.add(server);
    servers.push({ server, tools });
  }
  return { ok: true, servers };
}

/** The servers of an executor's `mcp` sorted, each with its tools sorted (none for a wrong shape): the settings hash's form. */
export function normalExecutorMcp(value) {
  const read = readExecutorMcp(value);
  if (!read.ok) return [];
  return read.servers
    .map(({ server, tools }) => ({ server, tools: tools ? [...tools].sort() : null }))
    .sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0));
}

/** Whether an executor names at least one MCP server (a wrong shape counts: it is refused elsewhere). */
export function executorUsesMcp(exec) {
  const value = exec?.mcp;
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
}

/**
 * The file's rules for an effective executor's `mcp` ([{ code, key, message }]):
 * its shape, a provider that is not wired, a paired relay, kind permanent.
 * An empty list asks for nothing.
 */
export function executorMcpProblems(exec) {
  if (!executorUsesMcp(exec)) return [];
  const read = readExecutorMcp(exec.mcp);
  const problem = (code, message) => [{ code, key: 'mcp', message }];
  if (!read.ok) return problem(EXECUTOR_MCP_CODES.invalid, read.error);
  if (exec.kind === 'permanent') {
    return problem(EXECUTOR_MCP_CODES.permanent, 'executor.mcp is not for kind permanent: that session keeps its own MCP servers');
  }
  if (!isLocalRelay(exec.relay)) return problem(EXECUTOR_MCP_CODES.peer, 'executor.mcp is not built for a step on a paired relay');
  const provider = typeof exec.provider === 'string' ? exec.provider.trim() : '';
  if (!MCP_WIRED_PROVIDERS.includes(provider)) {
    return problem(EXECUTOR_MCP_CODES.notWired, `executor.mcp: MCP servers do not reach sessions of ${provider || 'the default provider'} (they do: ${MCP_WIRED_PROVIDERS.join(', ')})`);
  }
  return [];
}

/**
 * The warning of a list item without an allow-list in a step that may call
 * nothing but step_result otherwise (tools false or decision), or [].
 */
export function executorMcpWarnings(exec) {
  if (!(exec?.tools === false || exec?.tools === 'decision')) return [];
  const read = readExecutorMcp(exec.mcp);
  if (!read.ok) return [];
  const open = read.servers.filter((item) => !item.tools).map((item) => item.server);
  if (!open.length) return [];
  return [{
    code: EXECUTOR_MCP_CODES.toolsUnlisted,
    key: 'mcp',
    message: `executor.mcp: ${open.join(', ')} ${open.length === 1 ? 'has' : 'have'} no tools: list, so a tools: ${exec.tools} step may call every tool the owner accepted there; name the tools it needs`,
  }];
}

/**
 * The registry's findings for an executor's `mcp`: { problems, warnings }
 * ([{ code, key, server, message }]). A server not in the registry is a
 * warning (it can be added later); one whose "Pipelines may use this
 * server" is off is a problem. `lookup` null: none.
 */
export function mcpRegistryFindings(exec, lookup) {
  const out = { problems: [], warnings: [] };
  if (typeof lookup !== 'function') return out;
  const read = readExecutorMcp(exec?.mcp);
  if (!read.ok) return out;
  for (const { server: name } of read.servers) {
    let server = null;
    try { server = lookup(name) || null; } catch { server = null; }
    if (!server) {
      out.warnings.push({ code: EXECUTOR_MCP_CODES.unknown, key: 'mcp', server: name, message: `executor.mcp: ${name} is no MCP server of this relay (yet); a step fails until it is added` });
    } else if (server.pipelines !== true) {
      out.problems.push({ code: EXECUTOR_MCP_CODES.notForPipelines, key: 'mcp', server: name, message: `executor.mcp: the MCP server ${name} is not for pipelines (Settings: "Pipelines may use this server" is off)` });
    }
  }
  return out;
}

/**
 * Why a named server cannot serve a step now, or null: the run-time check
 * over what the registry says (not there, its pipelines flag off) and
 * `unavailable(server)` (mcp-wiring's mcpUnavailableReason).
 */
export function stepMcpUnavailable(servers, { lookup, unavailable }) {
  for (const { server: name } of servers) {
    let server = null;
    try { server = lookup(name) || null; } catch { server = null; }
    if (!server) return { server: name, reason: 'unknown' };
    if (server.pipelines !== true) return { server: name, reason: 'not_for_pipelines' };
    const reason = unavailable(server);
    if (reason) return { server: name, reason };
  }
  return null;
}

/**
 * A step session's tool keys for MCP: `mcp.<name>: true` for each named
 * server, false for every other registered one (`registered`: names).
 */
export function stepMcpToolKeys(servers, registered) {
  const named = new Set(servers.map((item) => item.server));
  const out = {};
  for (const name of registered || []) if (typeof name === 'string' && name) out[`mcp.${name}`] = false;
  for (const name of named) out[`mcp.${name}`] = true;
  return out;
}

/** The session's allow-lists as conversations.mcp_tools_json stores them ({ <server>: { tools } }), or null. */
export function stepMcpAllowLists(servers) {
  const out = {};
  for (const { server, tools } of servers) if (tools?.length) out[server] = { tools: [...tools] };
  return Object.keys(out).length ? out : null;
}
