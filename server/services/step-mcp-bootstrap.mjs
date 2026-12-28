'use strict';

/**
 * A pipeline step's MCP servers at its session's bootstrap (executor `mcp`,
 * plan §3.6). Only a call the relay makes to itself (its pipelines) may send
 * `stepMcp`; from anyone else the field is ignored. The session gets exactly
 * the servers named: `mcp.<name>` true for each, false for every other
 * registered server (a server the defaults turn on included), and its
 * allow-lists in conversations.mcp_tools_json. The internal principal is not
 * held to the agents' ceiling: the pipeline's save checks stand for it.
 *
 * A session held to step_result (a tools policy: tools false or decision)
 * that names no servers gets none either: every registered server off, a
 * default-on one included. That is a maintainer with tools false or decision.
 */

import { principalOf } from './relay-principal.mjs';
import { normalExecutorMcp, readExecutorMcp, stepMcpAllowLists, stepMcpToolKeys } from '../../shared/pipeline-mcp.mjs';
import { isMcpWiredProvider } from '../../shared/mcp-wiring.mjs';
import { MCP_SERVERS_TABLE, MCP_TOOLS_COLUMN, hasMcpServers, hasMcpToolsColumn } from '../migrations/0082-mcp-servers.mjs';

const refusal = (status, error, code) => ({ refusal: { status, body: { ok: false, error: `${error} No conversation was created.`, code } } });

/**
 * { servers: null } when the bootstrap carries no step list (or not from the
 * relay itself), { servers, keys, allowLists } for one, or { refusal }.
 * `tools` is the map the session would store (null: no tools column);
 * `toolsPolicy` the policy the bootstrap fixes ('' none, 'none', 'decision').
 */
export function bootstrapStepMcp(db, req, body, { providerType, tools, toolsPolicy = '' } = {}) {
  if (principalOf(req)?.kind !== 'internal') return { servers: null };
  const registered = () => (hasMcpServers(db) ? db.prepare(`SELECT name FROM ${MCP_SERVERS_TABLE}`).all().map((row) => row.name) : []);
  const asked = body?.stepMcp;
  if (asked === undefined || asked === null) {
    if (!toolsPolicy) return { servers: null };
    return { servers: [], keys: stepMcpToolKeys([], registered()), allowLists: null };
  }
  const read = readExecutorMcp(asked);
  if (!read.ok) return refusal(400, `stepMcp: ${read.error}.`, 'step_mcp_invalid');
  const servers = normalExecutorMcp(asked);
  if (servers.length) {
    if (!isMcpWiredProvider(providerType)) return refusal(400, `MCP servers are not wired to ${providerType || 'the default provider'}.`, 'step_mcp_not_wired');
    if (!tools || !hasMcpToolsColumn(db)) return refusal(503, 'This relay cannot hold a session to its MCP servers yet.', 'step_mcp_unavailable');
  }
  return { servers, keys: stepMcpToolKeys(servers, registered()), allowLists: stepMcpAllowLists(servers) };
}

/** The session's map with the step's MCP keys over it (null stays null: nothing to write). */
export function withStepMcpKeys(tools, stepMcp) {
  if (!tools || !stepMcp?.servers) return tools;
  return { ...tools, ...stepMcp.keys };
}

/** Writes the step's allow-lists (inside the bootstrap's transaction). */
export function writeStepMcpAllowLists(db, conversationId, stepMcp) {
  if (!stepMcp?.allowLists || !hasMcpToolsColumn(db)) return;
  db.prepare(`UPDATE conversations SET ${MCP_TOOLS_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(stepMcp.allowLists), conversationId);
}
