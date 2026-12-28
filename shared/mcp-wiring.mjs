// Which providers' sessions reach third-party MCP servers through the OAR
// MCP gateway (server/services/mcp-gateway/). A provider is listed here by
// its own wiring slice, once its worker hands the gateway's entries to its
// CLI; until then the gateway refuses its sessions (enforcement step 4).
//
// The session toggle lives here too, free of the database: callers pass the
// registry's servers in. A session switches server `x` on with `mcp.x: true`
// in its tools map. Unlike a built-in key, an `mcp.*` key is off unless a
// layer sets it, so a server reaches new sessions only when the owner puts
// it in the Tools defaults. An agent's `mcp.*` key is never stored and then
// ignored: a name the registry does not have or a provider that is not wired
// is refused, and so is switching on a disabled server.

// The Claude family (MS5): one worker runs claude, claude-api, deepseek and the
// bridge kinds (openai-api, gemini) and hands the gateway's entries to its CLI.
// gemini-plan (MS11) and grok (MS13): the CLI starts one stdio shim per server (oar-mcp-bridge.mjs).
export const MCP_WIRED_PROVIDERS = Object.freeze(['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'grok']);
// The providers whose CLI starts those shims: their delivery carries a one-time code per server (bridge-handoff.mjs).
export const MCP_BRIDGE_PROVIDERS = Object.freeze(['gemini-plan', 'grok']);

// A session switches a server on with this key in its tools map (`mcp.<name>`).
export const MCP_TOOL_KEY_PREFIX = 'mcp.';

// The key's shape; the name part follows the registry's name rule.
export const MCP_TOOL_KEY_PATTERN = /^mcp\.[a-z][a-z0-9_-]{1,23}$/;

// Where no layer sets an `mcp.*` key, the server is off.
export const MCP_TOOL_KEY_DEFAULT = false;

export const MCP_AGENT_CODES = Object.freeze({
  unknown: 'MCP_UNKNOWN',
  disabled: 'MCP_DISABLED',
  notWired: 'MCP_NOT_WIRED',
  notSupportedThere: 'MCP_NOT_SUPPORTED_THERE',
  notServed: 'MCP_NOT_SERVED',
  pendingOwner: 'MCP_SERVER_PENDING_OWNER',
});

// The transports the OAR gateway serves. A stdio server runs as a child of
// the relay and a legacy sse server as one event stream per session, both
// behind the same gateway URL as an http one; any other transport is listed
// off and never handed to a CLI.
export const MCP_GATEWAY_TRANSPORTS = Object.freeze(['http', 'sse', 'stdio']);
export const isMcpGatewayTransport = (transport) => MCP_GATEWAY_TRANSPORTS.includes(transport);

// Why a server is not available to a session now (read_session `reason`).
export const MCP_UNAVAILABLE_REASONS = Object.freeze(['not_wired', 'disabled', 'pending_owner', 'not_served', 'secret_missing', 'tools_unaccepted', 'package_unchecked', 'down']);

// A server an agent pointed at an owner's secret waits for them (the registry view's ownerGate).
const waitsForOwner = (server) => server?.ownerGate?.pending === true;

// The registry view's tools states (pinning.mjs compareTools) in which no tool passes the gateway.
const NOTHING_ACCEPTED = Object.freeze(['none_seen', 'not_accepted']);

// The gateway answers before the CLI gives up on a call.
export const MCP_CLI_TIMEOUT_MARGIN_MS = 15_000;
const DEFAULT_SERVER_TIMEOUT_MS = 120_000;

/** The tools-map key of server `name`. */
export function mcpToolKey(name) {
  return `${MCP_TOOL_KEY_PREFIX}${name}`;
}

/** Whether `key` is an `mcp.<name>` key (by its shape only). */
export function isMcpToolKey(key) {
  return typeof key === 'string' && MCP_TOOL_KEY_PATTERN.test(key);
}

/** The server name of an `mcp.<name>` key, or null. */
export function mcpServerOfKey(key) {
  return isMcpToolKey(key) ? key.slice(MCP_TOOL_KEY_PREFIX.length) : null;
}

/** Whether `provider`'s sessions are wired to the gateway (`wired` for tests). */
export function isMcpWiredProvider(provider, wired = MCP_WIRED_PROVIDERS) {
  const type = String(provider ?? '').trim().toLowerCase();
  return !!type && wired.includes(type);
}

const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const byNameOrder = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The `mcp.*` entries of a tools map as [name, value] pairs, sorted by name. */
export function mcpToolEntries(tools) {
  if (!isMap(tools)) return [];
  return Object.entries(tools)
    .filter(([key]) => isMcpToolKey(key))
    .map(([key, value]) => [mcpServerOfKey(key), value])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The servers a tools map switches on (list_sessions `mcp`), sorted. */
export function mcpServersOn(tools) {
  return mcpToolEntries(tools).filter(([, value]) => value === true).map(([name]) => name);
}

/** The tools map without its `mcp.*` keys: the "show tools when a key is off" rule counts the other keys only. */
export function withoutMcpKeys(tools) {
  if (!isMap(tools)) return tools;
  return Object.fromEntries(Object.entries(tools).filter(([key]) => !isMcpToolKey(key)));
}

function serversByName(servers) {
  const map = new Map();
  for (const server of Array.isArray(servers) ? servers : []) {
    if (server && typeof server.name === 'string' && server.name) map.set(server.name, server);
  }
  return map;
}

/**
 * Why an agent's `mcp.*` keys are refused for a session of `provider`
 * (create_session, update_session), or null; nothing is stored on a refusal.
 * In this order: a name the registry does not have (400), a provider that is
 * not wired (409), a disabled server switched on (403), one that waits for
 * the owner switched on (403). Switching such a server off is fine.
 */
export function mcpAgentRefusal({ tools, provider, servers, wired = MCP_WIRED_PROVIDERS } = {}) {
  const entries = mcpToolEntries(tools);
  if (!entries.length) return null;
  const known = serversByName(servers);
  const unknown = entries.filter(([name]) => !known.has(name)).map(([name]) => name);
  if (unknown.length) {
    return {
      code: MCP_AGENT_CODES.unknown,
      status: 400,
      servers: unknown,
      message: `no MCP server named ${unknown.join(', ')} on this relay; relay_info lists its mcpServers`,
    };
  }
  if (!isMcpWiredProvider(provider, wired)) {
    return {
      code: MCP_AGENT_CODES.notWired,
      status: 409,
      servers: entries.map(([name]) => name),
      wired: [...wired],
      message: `MCP servers are not wired for ${String(provider || 'the default provider')} sessions yet; wired: ${wired.length ? wired.join(', ') : 'none'}`,
    };
  }
  const disabled = entries.filter(([name, value]) => value === true && !known.get(name).enabled).map(([name]) => name);
  if (disabled.length) {
    return {
      code: MCP_AGENT_CODES.disabled,
      status: 403,
      servers: disabled,
      message: `the MCP server ${disabled.join(', ')} is switched off on this relay; only the owner can switch it on`,
    };
  }
  const waiting = entries.filter(([name, value]) => value === true && waitsForOwner(known.get(name))).map(([name]) => name);
  if (waiting.length) {
    return {
      code: MCP_AGENT_CODES.pendingOwner,
      status: 403,
      servers: waiting,
      message: `the MCP server ${waiting.join(', ')} waits for the owner to accept it in Settings → MCP servers`,
    };
  }
  const notServed = entries.filter(([name, value]) => value === true && !isMcpGatewayTransport(known.get(name).transport)).map(([name]) => name);
  if (notServed.length) {
    return {
      code: MCP_AGENT_CODES.notServed,
      status: 409,
      servers: notServed,
      message: `the MCP server ${notServed.join(', ')} uses a transport the OAR gateway does not serve yet (it serves ${MCP_GATEWAY_TRANSPORTS.join(', ')})`,
    };
  }
  return null;
}

/**
 * The owner's own write of `mcp.*` keys is not held to the ceiling, but a
 * server is not switched on for an unwired provider, while disabled or when
 * the registry does not have it. Answers [{ name, reason }]; empty when fine.
 */
export function mcpOwnerRefusals({ tools, provider, servers, wired = MCP_WIRED_PROVIDERS } = {}) {
  const known = serversByName(servers);
  const out = [];
  for (const [name, value] of mcpToolEntries(tools)) {
    if (value !== true) continue;
    const server = known.get(name);
    if (!server) out.push({ name, reason: 'unknown' });
    else if (!isMcpWiredProvider(provider, wired)) out.push({ name, reason: 'not_wired' });
    else if (!server.enabled) out.push({ name, reason: 'disabled' });
    else if (waitsForOwner(server)) out.push({ name, reason: 'pending_owner' });
    else if (!isMcpGatewayTransport(server.transport)) out.push({ name, reason: 'not_served' });
  }
  return out;
}

/**
 * Why `server` (as the registry's routes answer it) cannot serve a session
 * of `provider` now, or null. `health` is the gateway's state for it.
 */
export function mcpUnavailableReason(server, { provider, wired = MCP_WIRED_PROVIDERS, health = null } = {}) {
  if (!isMcpWiredProvider(provider, wired)) return 'not_wired';
  if (!server?.enabled) return 'disabled';
  if (waitsForOwner(server)) return 'pending_owner';
  if (!isMcpGatewayTransport(server.transport)) return 'not_served';
  if (Array.isArray(server.secretsMissing) && server.secretsMissing.length) return 'secret_missing';
  // Pinning: nothing accepted yet (e.g. switched on before tools were pinned), so every tool stays hidden.
  if (server.tools && NOTHING_ACCEPTED.includes(server.tools.state)) return 'tools_unaccepted';
  if (server.package && server.package.state !== 'confirmed') return 'package_unchecked';
  if (health === 'down') return 'down';
  return null;
}

/** A server's allow-list in mcp_tools_json: { tools: [...] } (the gateway's form) or a bare list; [] for none. */
function allowListTools(entry) {
  const list = Array.isArray(entry) ? entry : isMap(entry) && Array.isArray(entry.tools) ? entry.tools : [];
  return list.filter((tool) => typeof tool === 'string' && tool);
}

/**
 * read_session's `mcp`: a row per enabled server, plus a disabled one the
 * session still has on. `allowLists` is the session's mcp_tools_json as
 * the gateway reads it ({ name: { tools: [tool, ...] } }; the bare list
 * { name: [tool, ...] } is read too), `healthOf(name)` the gateway's health state.
 */
export function mcpSessionView({ tools, provider, servers, allowLists = null, healthOf = () => null, wired = MCP_WIRED_PROVIDERS } = {}) {
  const on = new Set(mcpServersOn(tools));
  const lists = isMap(allowLists) ? allowLists : {};
  const rows = [];
  for (const server of [...serversByName(servers).values()].sort(byNameOrder)) {
    if (!server.enabled && !on.has(server.name)) continue;
    const reason = mcpUnavailableReason(server, { provider, wired, health: healthOf(server.name) });
    const row = { name: server.name, on: on.has(server.name), available: !reason };
    if (reason) row.reason = reason;
    const listed = allowListTools(lists[server.name]);
    if (listed.length) row.tools = listed;
    rows.push(row);
  }
  return rows;
}

/**
 * relay_info's `mcpServers`: each enabled server, which defaults switch it
 * on (the global map, and the providers whose own map does) and the wired
 * providers.
 */
export function relayInfoMcpServers({ servers, globalDefaults = null, providerDefaults = null, wired = MCP_WIRED_PROVIDERS } = {}) {
  const perProvider = isMap(providerDefaults) ? providerDefaults : {};
  return [...serversByName(servers).values()]
    .filter((server) => server.enabled)
    .sort(byNameOrder)
    .map((server) => {
      const key = mcpToolKey(server.name);
      return {
        name: server.name,
        title: server.title || null,
        transport: server.transport,
        defaultOn: {
          global: isMap(globalDefaults) && globalDefaults[key] === true,
          providers: Object.keys(perProvider).filter((provider) => isMap(perProvider[provider]) && perProvider[provider][key] === true).sort(),
        },
        wired: [...wired],
      };
    });
}

/** The `mcp.*` keys relay_info adds to toolKeys: one per enabled server. */
export function mcpToolKeys(servers) {
  return [...serversByName(servers).values()].filter((server) => server.enabled).map((server) => mcpToolKey(server.name)).sort();
}

/**
 * `mcp.*` keys meant for a session on a paired relay: an older OAR there
 * lists no `mcpServers` in relay_info, so they are refused before sending.
 */
export function mcpPeerRefusal(tools, peerInfo) {
  const names = mcpToolEntries(tools).map(([name]) => name);
  if (!names.length || Array.isArray(peerInfo?.mcpServers)) return null;
  return {
    code: MCP_AGENT_CODES.notSupportedThere,
    status: 409,
    servers: names,
    message: 'that relay runs an OAR without MCP servers; leave the mcp.* keys out',
  };
}

/**
 * The gateway's entries a worker hands its CLI, one per server: the server's
 * path on the loopback gateway, the session's token in a header (never on
 * argv or in the env), and a CLI timeout above the gateway's own.
 */
export function gatewayServerEntries({ url, token, servers } = {}) {
  if (typeof url !== 'string' || !url || typeof token !== 'string' || !token) return [];
  const base = url.replace(/\/+$/, '');
  return (Array.isArray(servers) ? servers : [])
    .filter((server) => server && typeof server.name === 'string' && server.name)
    .map((server) => ({
      name: server.name,
      url: `${base}/s/${encodeURIComponent(server.name)}`,
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: (Number.isFinite(server.timeoutMs) && server.timeoutMs > 0 ? server.timeoutMs : DEFAULT_SERVER_TIMEOUT_MS) + MCP_CLI_TIMEOUT_MARGIN_MS,
    }));
}
