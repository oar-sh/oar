'use strict';

/**
 * The dispatcher's shaping of create_session and update_session settings:
 * which settings a call names, the summary of what changed, and a session's
 * tool selection (`tools`) on the way out to the target relay and back.
 *
 * The target relay decides a session's tools (its defaults, its ceiling); a
 * paired relay whose relay_info lists no `toolKeys` runs an older OAR, which
 * would refuse the argument, so the call goes on without it and says so.
 */

import { REMOTE_RELAY_SESSION_SETTINGS } from '../../shared/remote-relay-contract.mjs';
import { TOOL_ABOVE_DEFAULT_CODE, TOOLS_INVALID_CODE, toolsSetByEntry } from '../../shared/session-tools.mjs';
import { MCP_AGENT_CODES, mcpPeerRefusal, mcpServersOn, withoutMcpKeys } from '../../shared/mcp-wiring.mjs';
import { clipLine, isPlainObject, toText } from './remote-relay-info.mjs';
import { DispatchFailure, isRemoteRelayError } from './remote-relay-replies.mjs';

/** The settings of a call (`args` without relay and session), as the target's route takes them. */
export function requestedSettings(args) {
  const settings = {};
  for (const key of REMOTE_RELAY_SESSION_SETTINGS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) settings[key] = args[key];
  }
  return settings;
}

/**
 * The changed settings for the summary line. Names only, but the image
 * defaults (an object) with what they were set to:
 * `image {size 1536x1024, quality low}`.
 */
export function changedText(changed, settings) {
  return changed.map((key) => {
    if (key !== 'image' || !isPlainObject(settings?.image)) return key;
    const parts = Object.entries(settings.image)
      .filter(([, value]) => toText(value))
      .map(([name, value]) => `${name} ${clipLine(value, 40)}`);
    return parts.length ? `image {${parts.join(', ')}}` : key;
  }).join(', ');
}

/** A target's tool map as the agent reads it: its boolean entries only. */
function toolsMap(value) {
  if (!isPlainObject(value)) return null;
  return Object.fromEntries(Object.entries(value).filter(([key, flag]) => typeof flag === 'boolean' && toText(key)).slice(0, 50));
}

/**
 * list_sessions / read_session: `tools` when one is off there, with
 * `toolsSetBy`, the agent's session that set it last.
 */
export function sessionToolsField(row) {
  const all = toolsMap(row?.tools);
  // MCP servers: list_sessions names the ones on; read_session (row.mcp, the
  // target's rows) every server the session could use. They never count for
  // "a key is off".
  const mcp = Array.isArray(row?.mcp) && row.mcp.length
    ? row.mcp.filter(isPlainObject).slice(0, 50).map((entry) => ({
      name: toText(entry.name),
      on: entry.on === true,
      available: entry.available === true,
      ...(toText(entry.reason) ? { reason: toText(entry.reason) } : {}),
      ...(Array.isArray(entry.tools) ? { tools: entry.tools.map(toText).filter(Boolean).slice(0, 64) } : {}),
    }))
    : (all ? mcpServersOn(all) : []);
  const mcpField = mcp.length ? { mcp } : {};
  const tools = all ? withoutMcpKeys(all) : null;
  const setBy = isPlainObject(row?.toolsSetBy) ? toolsSetByEntry(row.toolsSetBy) : null;
  if (!tools || !Object.values(tools).includes(false)) return { ...mcpField, ...(mcp.length && setBy ? { mcpSetBy: setBy } : {}) };
  return { tools, ...(setBy ? { toolsSetBy: setBy } : {}), ...mcpField };
}

/** create_session's answer: the map the target resolved, and the keys its provider cannot switch. */
export function createToolsFields(args, bootstrap, where) {
  if (args?.tools === undefined) return {};
  const tools = toolsMap(bootstrap?.tools);
  const ignored = Array.isArray(bootstrap?.toolsIgnored) ? bootstrap.toolsIgnored.map(toText).filter(Boolean).slice(0, 20) : [];
  if (!tools) return { toolsWarning: `${where} did not confirm the tool selection; the session has that relay's default tools.` };
  return { tools, ...(ignored.length ? { toolsIgnored: ignored } : {}) };
}

/** update_session's answer: the keys the session's provider cannot switch. */
export function updateToolsFields(answer) {
  const ignored = Array.isArray(answer?.toolsIgnored) ? answer.toolsIgnored.map(toText).filter(Boolean).slice(0, 20) : [];
  return ignored.length ? { toolsIgnored: ignored } : {};
}

/** A bootstrap the target refused for its tools (above its defaults, not a selection), as the agent reads it; else null. */
export function toolsRefusalFailure(error) {
  if (!isRemoteRelayError(error) || !isPlainObject(error.remoteBody)) return null;
  const body = error.remoteBody;
  const code = toText(body.code);
  if (code === TOOL_ABOVE_DEFAULT_CODE) {
    return new DispatchFailure(403, code, toText(body.error) || 'A tool above the target relay\'s defaults was refused. No session was created.', {
      ...(Array.isArray(body.tools) ? { tools: body.tools.map(toText).filter(Boolean).slice(0, 20) } : {}),
      ...(toolsMap(body.toolsDefault) ? { toolsDefault: toolsMap(body.toolsDefault) } : {}),
    });
  }
  if (code === TOOLS_INVALID_CODE) return new DispatchFailure(400, code, toText(body.error) || 'tools is not a tool selection. No session was created.');
  if (Object.values(MCP_AGENT_CODES).includes(code)) {
    const status = code === MCP_AGENT_CODES.unknown ? 400 : code === MCP_AGENT_CODES.disabled ? 403 : 409;
    return new DispatchFailure(status, code, toText(body.error) || 'An MCP server was refused. No session was created.', {
      ...(Array.isArray(body.servers) ? { servers: body.servers.map(toText).filter(Boolean).slice(0, 20) } : {}),
      ...(Array.isArray(body.wired) ? { wired: body.wired.map(toText).filter(Boolean).slice(0, 20) } : {}),
    });
  }
  return null;
}

/**
 * Before a create_session or update_session with `tools` goes to a paired
 * relay: one whose status lists no `toolKeys` runs an older OAR, so `tools`
 * is taken out of `args` and the answer carries `toolsWarning`. An
 * update_session left with nothing to change answers at once (`early`).
 * A status that cannot be read leaves the call as it is (the call itself
 * then reports the relay).
 */
export async function settleTargetTools({ local, action, args, relay, readStatus }) {
  if (local || (action !== 'create_session' && action !== 'update_session') || args?.tools === undefined) return { warning: '' };
  let status;
  try {
    status = await readStatus();
  } catch {
    return { warning: '' };
  }
  // An older OAR there has no MCP servers: its `mcp.*` keys are refused here.
  const mcpRefusal = args.tools === 'default' ? null : mcpPeerRefusal(args.tools, status);
  if (mcpRefusal) throw new DispatchFailure(mcpRefusal.status, mcpRefusal.code, `${mcpRefusal.message}. Nothing was sent.`, { servers: mcpRefusal.servers });
  if (Array.isArray(status?.toolKeys)) return { warning: '' };
  delete args.tools;
  const warning = `Relay "${relay.name}" runs an older OAR; tools were not set${action === 'create_session' ? ': the session has that relay\'s own tools' : ''}.`;
  if (action === 'update_session' && !Object.keys(requestedSettings(args)).length) {
    return {
      warning,
      early: { ok: true, relay: relay.name, summary: `update_session → ${relay.name} session ${clipLine(args.session, 40)}: nothing changed (tools: target too old)`, session: args.session, changed: [], toolsWarning: warning, note: warning },
    };
  }
  return { warning };
}
