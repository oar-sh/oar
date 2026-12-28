'use strict';

// What a worker's delivery carries for the MCP servers its session has on
// (plan §9): the gateway's loopback address, the session's gateway token
// and, per server, its name, call timeout and allow-list (a step's, plan
// §3.6; none: every accepted tool). The worker hands these to its
// CLI as MCP entries; the token goes into the entry's header, never into an
// environment or on a command line. Nothing here is a secret of a server:
// the upstream credential stays in the relay, the gateway adds it.
//
// A session whose CLI starts the agy/Grok bridge (MCP_BRIDGE_PROVIDERS) also
// gets a one-time code per server (`handoff`), which its worker writes to a
// private file just before it starts the CLI; the bridge swaps it at the
// gateway for its own token (bridge-handoff.mjs). Such a code is good for one
// claim within 60 s; one a running CLI does not need simply lapses.
//
// None (null) when the session's provider is not wired, no server is on,
// the gateway does not listen, or the token cannot be made. A worker that
// gets null builds its CLI without gateway entries.

import { MCP_BRIDGE_PROVIDERS, isMcpGatewayTransport, isMcpWiredProvider, mcpServersOn } from '../../../shared/mcp-wiring.mjs';
import { readSessionTools } from '../../../shared/session-tools.mjs';

/**
 * A server's allow-list in the session's mcp_tools_json ({ <server>: { tools } }),
 * sorted, or null (every accepted tool). The gateway holds a call to it too.
 */
function allowListOf(mcpToolsJson, name) {
  let parsed = null;
  try { parsed = typeof mcpToolsJson === 'string' && mcpToolsJson ? JSON.parse(mcpToolsJson) : null; } catch { return null; }
  const tools = parsed && typeof parsed === 'object' ? parsed[name]?.tools : null;
  if (!Array.isArray(tools)) return null;
  const names = tools.filter((tool) => typeof tool === 'string' && tool);
  return names.length ? [...new Set(names)].sort() : null;
}

/**
 * @param {object} options
 * @param {Function} options.gateway     () => the gateway (gateway.mjs) or null
 * @param {Function} options.registry    () => the MCP server registry or null
 * @param {Function} options.mintToken   conversationId => oarg1_ token (throws without a key)
 * @param {string[]} [options.wired]     the wired providers (tests)
 */
export function createMcpSessionDelivery({ gateway, registry, mintToken, wired } = {}) {
  return function mcpDeliveryFor({ conversationId, providerType, toolsJson, mcpToolsJson = null } = {}) {
    const id = String(conversationId || '').trim();
    const provider = String(providerType || 'github').trim().toLowerCase() || 'github';
    if (!id || !(wired ? isMcpWiredProvider(provider, wired) : isMcpWiredProvider(provider))) return null;
    const on = new Set(mcpServersOn(readSessionTools(toolsJson)));
    if (!on.size) return null;
    const gw = typeof gateway === 'function' ? gateway() : null;
    const port = Number(gw?.port?.() || 0);
    if (!port) return null;
    let servers = [];
    try {
      servers = (registry?.()?.list() || [])
        // Only what the gateway serves reaches the CLI (no sse yet), not waiting for the owner.
        .filter((server) => server.enabled && server.ownerGate?.pending !== true && isMcpGatewayTransport(server.transport) && on.has(server.name))
        .map((server) => {
          const tools = allowListOf(mcpToolsJson, server.name);
          return { name: server.name, timeoutMs: Number(server.timeoutMs) || undefined, ...(tools ? { tools } : {}) };
        });
    } catch {
      return null;
    }
    if (!servers.length) return null;
    let token = '';
    try {
      token = String(mintToken(id) || '');
    } catch {
      return null;
    }
    if (!token) return null;
    if (MCP_BRIDGE_PROVIDERS.includes(provider)) {
      servers = servers.map((server) => {
        let handoff = '';
        try { handoff = String(gw.issueBridgeCode?.(id, server.name) || ''); } catch {}
        return handoff ? { ...server, handoff } : server;
      });
    }
    return { url: `http://127.0.0.1:${port}`, token, servers };
  };
}
