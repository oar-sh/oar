/**
 * The Claude family's side of the OAR MCP gateway: what a session of
 * claude, claude-api, deepseek or the bridge kinds (openai-api, gemini),
 * which all run in this worker, hands the CLI for the MCP servers it has on.
 *
 * - Each server is one `{ type: 'http', url, headers, timeout }` entry in
 *   `mcpServers`, beside OAR's own in-process servers (`relay`, and
 *   `oar_step` in a step session), whose names a registry server never has.
 * - The session's gateway token is in the entry's header. OAR never sets
 *   `mcpServersDelivery` (the SDK's default, initialize, keeps the header
 *   off the CLI's argv), and never puts the token in the env.
 * - A gateway server the session switches off before the respawn is
 *   refused in canUseTool (`guardGatewayServersOff`); the gateway refuses it
 *   too. Any other MCP server of the CLI, the host's own included, passes.
 * - A changed gateway, or a token near its expiry, is a respawn with
 *   resume (`sameMcpGateway` in claude-delivery-respawn.mjs).
 * - After the relay is back, the worker asks the CLI to reconnect the
 *   gateway's servers once (`reconnectGatewayServers`).
 */

import { gatewayServerEntries } from '../../shared/mcp-wiring.mjs';

// OAR's own servers in this worker; a gateway entry never takes their place.
export const CLAUDE_OWN_MCP_SERVERS = Object.freeze(['relay', 'oar_step']);

// The server is the part up to the first `__` after `mcp__` (a server name never holds `__`).
const TOOL_NAME_PATTERN = /^mcp__([a-z][a-z0-9_-]{1,23}?)__(.+)$/;

/** The server of a CLI tool name `mcp__<server>__<tool>`, or null. */
export function mcpToolServer(toolName) {
  const match = TOOL_NAME_PATTERN.exec(String(toolName || '').trim());
  return match ? match[1] : null;
}

/**
 * The `mcpServers` entries for the gateway (an object keyed by server name),
 * for `servers` the session has on ([{ name, timeoutMs }]).
 */
export function claudeGatewayMcpServers({ url, token, servers } = {}) {
  const out = {};
  for (const entry of gatewayServerEntries({ url, token, servers })) {
    if (CLAUDE_OWN_MCP_SERVERS.includes(entry.name)) continue;
    out[entry.name] = { type: 'http', url: entry.url, headers: { ...entry.headers }, timeout: entry.timeoutMs };
  }
  return out;
}

/**
 * The session's options with the gateway's entries added beside its own
 * servers. An own server keeps its entry; the delivery is left to the SDK.
 */
export function withGatewayMcpServers(options, gatewayServers) {
  const own = options?.mcpServers && typeof options.mcpServers === 'object' ? options.mcpServers : {};
  const added = Object.fromEntries(Object.entries(gatewayServers || {}).filter(([name]) => !Object.hasOwn(own, name)));
  const next = { ...options };
  delete next.mcpServersDelivery;
  if (!Object.keys(added).length) return next;
  return { ...next, mcpServers: { ...own, ...added } };
}

/**
 * canUseTool that refuses a call to one of the CLI's gateway servers (`names`,
 * as spawned) once the session's selection (`getLiveTools()`, read per call)
 * has it off: the respawn that drops its entry waits for the next turn. Any
 * other tool, a host's own MCP servers included, passes as before.
 */
export function guardGatewayServersOff(canUseTool, names, getLiveTools) {
  const spawned = new Set(names || []);
  if (!spawned.size || typeof getLiveTools !== 'function') return canUseTool;
  return async function canUseToolWithGatewayServers(toolName, input, options) {
    const server = mcpToolServer(toolName);
    if (server && spawned.has(server) && getLiveTools()?.[`mcp.${server}`] !== true) {
      return {
        behavior: 'deny',
        message: `The MCP server ${server} is off for this session; the owner can turn it on in the session's tools.`,
      };
    }
    if (typeof canUseTool === 'function') return canUseTool(toolName, input, options);
    return { behavior: 'allow', updatedInput: input };
  };
}

/**
 * After the relay link is back: ask the CLI to reconnect each gateway
 * server once. Answers the names whose reconnect failed (the next call
 * tries again; nothing is retried here).
 */
export async function reconnectGatewayServers(query, names) {
  const failed = [];
  if (typeof query?.reconnectMcpServer !== 'function') return [...(names || [])];
  for (const name of names || []) {
    try {
      await query.reconnectMcpServer(name);
    } catch {
      failed.push(name);
    }
  }
  return failed;
}

/**
 * After the relay is back: the running CLI process (`proc`, with the
 * gateway it was spawned with and its query) reconnects its gateway
 * servers once. Nothing without a process or gateway servers.
 */
export async function reconnectProcessGateway(proc, dbg = () => {}) {
  const names = (proc?.mcpGateway?.servers || []).map((server) => server.name);
  if (!proc?.turn || !names.length) return [];
  const failed = await reconnectGatewayServers(proc.turn, names);
  if (failed.length) dbg('mcp gateway reconnect failed', failed.join(','));
  return failed;
}
