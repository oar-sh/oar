/**
 * The session's tool selection as the Claude worker applies it (Claude,
 * Claude API and DeepSeek share this worker). The map itself comes from the
 * relay (shared/session-tools.mjs): OAR_SESSION_TOOLS at launch and
 * `sessionTools` on every delivery.
 *
 * - OAR's tools that are off are left out of the `relay` MCP server; with
 *   both off there is no such server.
 * - The built-in categories that are off go into `disallowedTools`, so the
 *   model never sees them, and canUseTool refuses them as well, in case a
 *   settings file allows one again.
 * - The CLI takes all of this at spawn only: a delivery whose map differs
 *   from the one the running CLI was built with respawns an idle CLI with
 *   `resume` before its turn (claude-session-process.mjs, adaptProcess).
 *
 * A null map applies nothing: every tool on, as before the selection.
 * A tools-policy session (claude-decision-tools.mjs) ignores the selection.
 */

import {
  OAR_TOOL_KEYS,
  SESSION_TOOLS_ENV,
  builtinToolNamesOff,
  readSessionTools,
  sameToolsMap,
} from '../../shared/session-tools.mjs';

/** The worker's map at launch; unset reads as every tool on. */
export function sessionToolsFromEnv(env = process.env) {
  return readSessionTools(String(env?.[SESSION_TOOLS_ENV] || ''));
}

/**
 * The map after a delivery: absent `sessionTools` (an older relay) keeps
 * the last known one; null reads as every tool on.
 */
export function resolveDeliveredSessionTools(current, settings) {
  if (!settings || typeof settings !== 'object' || !Object.hasOwn(settings, 'sessionTools')) return current;
  return readSessionTools(settings.sessionTools ?? '');
}

/**
 * The session's MCP gateway after a delivery ({ url, token, servers } or
 * null, server/services/mcp-gateway/session-delivery.mjs): absent (an older
 * relay) keeps the last known one; anything that is not that shape is none.
 */
export function resolveDeliveredMcpGateway(current, settings) {
  if (!settings || typeof settings !== 'object' || !Object.hasOwn(settings, 'mcpGateway')) return current;
  const value = settings.mcpGateway;
  if (!value || typeof value !== 'object' || typeof value.url !== 'string' || typeof value.token !== 'string' || !Array.isArray(value.servers)) return null;
  return { url: value.url, token: value.token, servers: value.servers.filter((server) => server && typeof server.name === 'string') };
}

/** Whether two maps give the CLI the same tools, its MCP servers included (null = every tool on). */
export function sameSessionTools(a, b) {
  return sameToolsMap(a, b);
}

/**
 * What a map means for one CLI: which of OAR's tools its `relay` server
 * carries, the built-in names it is spawned without, and every tool name
 * canUseTool refuses (those built-ins and the `relay` tools left out).
 */
export function claudeToolSelection(tools, { serverName = 'relay' } = {}) {
  const oarTools = OAR_TOOL_KEYS.filter((key) => tools?.[key] !== false);
  const disallowedTools = tools ? builtinToolNamesOff('claude', tools) : [];
  const refused = new Set([
    ...disallowedTools,
    ...OAR_TOOL_KEYS.filter((key) => !oarTools.includes(key)).map((key) => `mcp__${serverName}__${key}`),
  ]);
  return { oarTools, disallowedTools, refused };
}

/** canUseTool with the selection's refusal in front of it (the callback alone when nothing is off). */
export function guardCanUseTool(canUseTool, refused) {
  if (!refused?.size) return canUseTool;
  return async function canUseToolWithSelection(toolName, input, options) {
    const name = String(toolName || '').trim();
    if (refused.has(name)) {
      return {
        behavior: 'deny',
        message: `${name} is turned off for this session; the owner can turn it on in the session settings.`,
      };
    }
    if (typeof canUseTool === 'function') return canUseTool(toolName, input, options);
    return { behavior: 'allow', updatedInput: input };
  };
}
