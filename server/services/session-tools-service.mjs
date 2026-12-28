'use strict';

/**
 * A session's tool selection on this relay (shared/session-tools.mjs): its
 * map on `conversations.tools_json` (migration 0075) and the defaults in
 * `app_settings` (`tools_default`, `tools_default:<provider>`; a missing key
 * is "not set").
 *
 * A session's map is written whole when it is made (the bootstrap), copied
 * to a compaction's successor, merged by the owner's writes, and replaced by
 * what the defaults give when the owner applies them. Nothing here enforces
 * the map: the worker gets it at launch and with every delivery.
 */

import {
  SESSION_TOOL_KEYS,
  SESSION_TOOL_PROVIDERS,
  SESSION_TOOLS_DEFAULT,
  TOOL_ABOVE_DEFAULT_CODE,
  TOOLS_INVALID_CODE,
  defaultTools,
  mergeDefaultTools,
  mergeSessionTools,
  parseStoredTools,
  providerHasSessionTools,
  readAgentToolsArgument,
  readSessionTools,
  readToolsSetBy,
  resolveCreationTools,
  storedToolsJson,
  switchableToolKeys,
  toolKeysAboveDefault,
  toolKeysIgnored,
  toolKeysOff,
  toolsSetByEntry,
} from '../../shared/session-tools.mjs';
import { hasConversationTools } from '../migrations/0075-conversation-tools.mjs';
import { hasMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { createMcpServerRegistry } from './mcp-server-registry.mjs';
import { MCP_WIRED_PROVIDERS, isMcpToolKey, isMcpWiredProvider, mcpAgentRefusal, mcpOwnerRefusals, mcpSessionView, mcpToolKeys } from '../../shared/mcp-wiring.mjs';

/** The registry's servers as its routes answer them ([] without the table). */
export function readMcpServers(db) {
  if (!db || !hasMcpServers(db)) return [];
  try {
    return createMcpServerRegistry({ db }).list();
  } catch {
    return [];
  }
}

/** An agent's `mcp.*` keys refused for a session of `providerType` (MCP_UNKNOWN, MCP_NOT_WIRED, MCP_DISABLED, MCP_SERVER_PENDING_OWNER, MCP_NOT_SERVED), as { status, body }, or null. */
export function mcpAgentToolsRefusal(db, tools, { providerType, outcome = '' } = {}) {
  if (!tools || typeof tools !== 'object' || !Object.keys(tools).some(isMcpToolKey)) return null;
  const refusal = mcpAgentRefusal({ tools, provider: normalizeProvider(providerType) || 'github', servers: readMcpServers(db) });
  if (!refusal) return null;
  const { status, code, message, ...rest } = refusal;
  return { status, body: { ok: false, code, error: `${message}. ${outcome}`.trim(), ...rest } };
}

/**
 * read_session's `mcp` for a conversation row (tools_json, mcp_tools_json):
 * a row per enabled server, plus a disabled one it still has on; [] without
 * a registry or servers. `healthOf(name)` is the gateway's state, if known.
 */
export function conversationMcpView(db, conv, providerType, { healthOf = () => null } = {}) {
  const servers = readMcpServers(db);
  if (!servers.length) return [];
  let allowLists = null;
  try { allowLists = conv?.mcp_tools_json ? JSON.parse(conv.mcp_tools_json) : null; } catch { allowLists = null; }
  return mcpSessionView({ tools: readSessionTools(conv?.tools_json), provider: normalizeProvider(providerType) || 'github', servers, allowLists, healthOf });
}

/** The owner's write that switches a server on where it cannot be (unknown, not wired, disabled, waiting for the owner, not served), as { status, body }, or null. */
export function mcpOwnerToolsRefusal(db, tools, { providerType } = {}) {
  if (!tools || typeof tools !== 'object' || !Object.keys(tools).some(isMcpToolKey)) return null;
  const refused = mcpOwnerRefusals({ tools, provider: normalizeProvider(providerType) || 'github', servers: readMcpServers(db) });
  if (!refused.length) return null;
  const text = refused.map(({ name, reason }) => `${name} (${reason === 'not_wired' ? 'not wired for this provider yet' : reason === 'disabled' ? 'disabled in Settings' : reason === 'pending_owner' ? 'it waits for you to accept it in Settings → MCP servers' : reason === 'not_served' ? 'its transport is not served by the OAR gateway yet' : 'not in Settings → MCP servers'})`).join(', ');
  return { status: 409, body: { ok: false, code: 'MCP_UNAVAILABLE', error: `Cannot switch on the MCP server ${text}.`, servers: refused } };
}

export const TOOLS_DEFAULT_SETTING_KEY = 'tools_default';
export const toolsDefaultSettingKey = (provider) => (provider ? `${TOOLS_DEFAULT_SETTING_KEY}:${provider}` : TOOLS_DEFAULT_SETTING_KEY);

export const TOOLS_UNAVAILABLE_ERROR = 'The tool selection is unavailable until the relay restarts (its storage is missing).';
export const TOOLS_UNAVAILABLE_CODE = 'TOOLS_UNAVAILABLE';

const normalizeProvider = (provider) => String(provider || '').trim().toLowerCase();

function readSetting(db, key) {
  return db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? null;
}

function writeSetting(db, key, value) {
  db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, value, new Date().toISOString());
}

/** The defaults as stored: { global: {k: bool}, providers: { <P>: {k: bool} } }, every provider listed. */
export function readToolsDefaults(db) {
  const providers = {};
  for (const provider of SESSION_TOOL_PROVIDERS) providers[provider] = parseStoredTools(readSetting(db, toolsDefaultSettingKey(provider)));
  return { global: parseStoredTools(readSetting(db, TOOLS_DEFAULT_SETTING_KEY)), providers };
}

/** What a new session of this provider gets from the defaults now (the full map). */
export function toolsDefaultFor(db, provider) {
  const defaults = readToolsDefaults(db);
  return defaultTools({ providerDefault: defaults.providers[normalizeProvider(provider)] || null, globalDefault: defaults.global });
}

/**
 * Writes the defaults: `global` and each of `providers` are merged into what
 * is stored (null deletes a key). The input is validated by the route.
 */
export function writeToolsDefaults(db, { global, providers } = {}) {
  db.transaction(() => {
    if (global) writeSetting(db, TOOLS_DEFAULT_SETTING_KEY, JSON.stringify(mergeDefaultTools(readSetting(db, TOOLS_DEFAULT_SETTING_KEY), global)));
    for (const [provider, patch] of Object.entries(providers || {})) {
      const key = toolsDefaultSettingKey(provider);
      writeSetting(db, key, JSON.stringify(mergeDefaultTools(readSetting(db, key), patch)));
    }
  })();
}

/** The settings route's answer. */
export function toolsDefaultsPayload(db) {
  const stored = readToolsDefaults(db);
  const servers = readMcpServers(db);
  const mcpKeys = mcpToolKeys(servers);
  const switchable = {};
  for (const provider of SESSION_TOOL_PROVIDERS) {
    switchable[provider] = [...switchableToolKeys(provider), ...(isMcpWiredProvider(provider) ? mcpKeys : [])];
  }
  const mcpServers = servers.filter((server) => server.enabled).map((server) => ({ key: `mcp.${server.name}`, name: server.name, title: server.title || null }));
  return { global: stored.global, providers: stored.providers, keys: [...SESSION_TOOL_KEYS, ...mcpKeys], switchable, mcpServers, mcpWired: [...MCP_WIRED_PROVIDERS] };
}

/** A conversation's stored value ('' when it has none or the column is missing). */
function readStoredToolsJson(db, conversationId) {
  if (!hasConversationTools(db)) return '';
  return String(db.prepare('SELECT tools_json FROM conversations WHERE id = ?').get(String(conversationId || ''))?.tools_json || '');
}

/** A conversation's effective map. */
export function readConversationTools(db, conversationId) {
  return readSessionTools(readStoredToolsJson(db, conversationId));
}

/** Who set a conversation's map, when an agent did (null otherwise). */
export function readConversationToolsSetBy(db, conversationId) {
  return readToolsSetBy(readStoredToolsJson(db, conversationId));
}

/**
 * Replaces a conversation's map (the caller checked the column). `setBy`
 * names the agent's session that set it; any other write clears it.
 */
export function writeConversationTools(db, conversationId, tools, setBy = null) {
  db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?').run(storedToolsJson(tools, setBy), conversationId);
}

/** Merges the keys named into a conversation's map and answers the effective map. */
export function mergeConversationTools(db, conversationId, patch, setBy = null) {
  writeConversationTools(db, conversationId, mergeSessionTools(readStoredToolsJson(db, conversationId), patch), setBy);
  return readConversationTools(db, conversationId);
}

/**
 * The ceiling's refusal: an agent turned on a tool that this relay's
 * defaults give off for that provider (`toolsDefault`, the full map).
 */
export function toolsAboveDefaultRefusal(keys, toolsDefault, provider, outcome) {
  return {
    status: 403,
    body: {
      ok: false,
      code: TOOL_ABOVE_DEFAULT_CODE,
      error: `An agent may not turn on ${keys.join(', ')}: this relay's defaults for ${provider || 'its'} sessions have ${keys.length === 1 ? 'it' : 'them'} off, `
        + `and an agent's tool selection never goes above them. Leave ${keys.length === 1 ? 'it' : 'them'} out, or ask the user. ${outcome}`.trim(),
      tools: keys,
      toolsDefault,
    },
  };
}

/** Who an agent's request says it is (its origin), as a map's set-by entry: null for the person. */
export function toolsSetByOrigin(origin) {
  if (!origin || typeof origin !== 'object') return null;
  return toolsSetByEntry({ title: origin.conversationTitle, session: origin.conversationId, relay: origin.local === true ? '' : origin.relayName });
}

/**
 * An agent's create_session `tools` (the bootstrap's body): checked and
 * held to the ceiling of this relay's defaults for the provider. Answers
 * { asked: null } when none came, { asked, ignored } (asked is what
 * resolveCreationTools takes) or { refusal: { status, body } }.
 */
export function requestedSessionTools(db, raw, { providerType, outcome = '' } = {}) {
  if (raw === undefined || raw === null) return { asked: null, ignored: [] };
  const checked = readAgentToolsArgument(raw);
  if (!checked.ok) return { refusal: { status: 400, body: { ok: false, error: `${checked.error}. ${outcome}`.trim(), code: TOOLS_INVALID_CODE } } };
  if (checked.tools === SESSION_TOOLS_DEFAULT) return { asked: {}, ignored: [] };
  const toolsDefault = toolsDefaultFor(db, providerType);
  const mcpRefusal = mcpAgentToolsRefusal(db, checked.tools, { providerType, outcome });
  if (mcpRefusal) return { refusal: mcpRefusal };
  const above = toolKeysAboveDefault(checked.tools, toolsDefault);
  if (above.length) return { refusal: toolsAboveDefaultRefusal(above, toolsDefault, normalizeProvider(providerType), outcome) };
  return { asked: checked.tools, ignored: toolKeysIgnored(providerType, checked.tools) };
}

/**
 * `tools` without its MCP servers when `providerType` is not wired: a server
 * the defaults turn on reaches only a provider that is wired (a new session,
 * a reset to the defaults by the owner or an agent).
 */
export function wiredSessionTools(tools, providerType) {
  if (isMcpWiredProvider(normalizeProvider(providerType) || 'github')) return tools;
  return Object.fromEntries(Object.entries(tools || {}).filter(([key]) => !isMcpToolKey(key)));
}

/**
 * The map a new session stores, on every path that makes one (the bootstrap
 * and a first message), or a refusal: { tools } (null: nothing to write, the
 * column is missing) or { refusal: { status, body } }. `asked` is the
 * creator's choice (already validated); without the column a session whose
 * provider has session tools and whose defaults turn anything off is not
 * made, because it would run with every tool.
 */
export function newSessionTools(db, { providerType, asked = null } = {}) {
  const defaults = readToolsDefaults(db);
  const tools = wiredSessionTools(resolveCreationTools({
    asked,
    providerDefault: defaults.providers[normalizeProvider(providerType)] || null,
    globalDefault: defaults.global,
  }), providerType);
  if (hasConversationTools(db)) return { tools };
  if (!providerHasSessionTools(providerType) || !toolKeysOff(tools).length) return { tools: null };
  return { refusal: { status: 503, body: { ok: false, error: `${TOOLS_UNAVAILABLE_ERROR} No conversation was created.`, code: TOOLS_UNAVAILABLE_CODE } } };
}

/** A compaction's successor keeps its source's map as stored (inside the compaction's transaction). */
export function carryToolsToCompacted(db, sourceConversationId, targetConversationId) {
  if (!hasConversationTools(db)) return;
  db.prepare('UPDATE conversations SET tools_json = (SELECT tools_json FROM conversations WHERE id = ?) WHERE id = ?')
    .run(sourceConversationId, targetConversationId);
}

/**
 * Writes what the defaults give now into every open session (of one
 * provider when named). Sessions with a tools policy and those of providers
 * without OAR tools are left out. Answers { changed, unchanged, changedIds }.
 * `dryRun` counts the same sessions and writes nothing.
 */
export function applyToolsDefaultsToSessions(db, { provider = null, dryRun = false } = {}) {
  const only = provider ? normalizeProvider(provider) : null;
  const hasPolicy = db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === 'tools_policy');
  const rows = db.prepare(`
    SELECT c.id AS id, c.tools_json AS tools_json, ${hasPolicy ? 'c.tools_policy' : "''"} AS tools_policy, rs.provider_type AS provider_type
    FROM conversations c LEFT JOIN runtime_sessions rs ON rs.conversation_id = c.id
    WHERE c.status != 'deleted' AND c.archived = 0
  `).all();
  const defaults = readToolsDefaults(db);
  const changedIds = [];
  let unchanged = 0;
  const write = db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?');
  db.transaction(() => {
    for (const row of rows) {
      const type = normalizeProvider(row.provider_type) || 'github';
      if (only && type !== only) continue;
      if (String(row.tools_policy || '').trim() || !providerHasSessionTools(type)) continue;
      // The session's MCP servers stay as they are; the defaults' own `mcp.*` keys do not come along.
      const given = defaultTools({ providerDefault: defaults.providers[type] || null, globalDefault: defaults.global });
      const current = readSessionTools(row.tools_json);
      const next = Object.fromEntries([
        ...Object.entries(given).filter(([key]) => !isMcpToolKey(key)),
        ...Object.entries(current).filter(([key]) => isMcpToolKey(key)),
      ]);
      // Compared as the worker reads it: '' with every default on is no change.
      if (JSON.stringify(readSessionTools(row.tools_json)) === JSON.stringify(next)) {
        unchanged += 1;
        continue;
      }
      if (!dryRun) write.run(JSON.stringify(next), row.id);
      changedIds.push(row.id);
    }
  })();
  return { changed: changedIds.length, unchanged, changedIds };
}
