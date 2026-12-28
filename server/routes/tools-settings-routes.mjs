'use strict';

/**
 * Settings → Tools: the defaults a new session's tool selection is resolved
 * from (shared/session-tools.mjs), and "Set all sessions to default". The
 * owner's alone: an agent or a paired relay gets 403.
 *
 *   GET  /api/settings/tools                    { global, providers, keys, switchable }
 *   POST /api/settings/tools                    { global?, providers? } (null clears a key)
 *   POST /api/settings/tools/apply-to-sessions  { provider?, dryRun? } → { changed, unchanged }
 *     (dryRun: the same count, nothing written or sent; the confirm dialog's number)
 */

import { SESSION_TOOL_PROVIDERS, validateToolsInput } from '../../shared/session-tools.mjs';
import { isMcpToolKey, mcpToolKey } from '../../shared/mcp-wiring.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import {
  TOOLS_UNAVAILABLE_CODE,
  TOOLS_UNAVAILABLE_ERROR,
  applyToolsDefaultsToSessions,
  readConversationTools,
  readMcpServers,
  toolsDefaultFor,
  toolsDefaultsPayload,
  writeToolsDefaults,
} from '../services/session-tools-service.mjs';
import { hasConversationTools } from '../migrations/0075-conversation-tools.mjs';

const OWNER_ONLY = { error: 'The tool defaults are the owner\'s setting alone.', code: 'AUTH_PERSON_REQUIRED' };

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/** The POST body checked: { ok: true, global, providers } or { ok: false, error }. */
export function parseToolsDefaultsUpdate(body = {}) {
  if (!isPlainObject(body)) return { ok: false, error: 'Expected { global, providers }' };
  const unknown = Object.keys(body).filter((key) => key !== 'global' && key !== 'providers');
  if (unknown.length) return { ok: false, error: `Unknown field "${unknown[0]}"; expected global and providers` };
  let global = null;
  if (body.global !== undefined) {
    const checked = validateToolsInput(body.global, { allowNull: true });
    if (!checked.ok) return { ok: false, error: `global: ${checked.error}` };
    global = checked.tools;
  }
  const providers = {};
  if (body.providers !== undefined) {
    if (!isPlainObject(body.providers)) return { ok: false, error: 'providers must be an object keyed by provider' };
    for (const [provider, map] of Object.entries(body.providers)) {
      if (!SESSION_TOOL_PROVIDERS.includes(provider)) {
        return { ok: false, error: `providers: "${provider}" has no tool selection; providers: ${SESSION_TOOL_PROVIDERS.join(', ')}` };
      }
      const checked = validateToolsInput(map, { allowNull: true });
      if (!checked.ok) return { ok: false, error: `providers.${provider}: ${checked.error}` };
      providers[provider] = checked.tools;
    }
  }
  return { ok: true, global, providers };
}

export function registerToolsSettingsRoutes(app, { auth, io, db, stmts, remoteRelayInbound = null }) {
  const refusedAsAgent = (req) => !!notPerson(req, readRemoteRelayRequest(req, remoteRelayInbound));

  app.get('/api/settings/tools', auth, (req, res) => {
    if (refusedAsAgent(req)) return res.status(403).json(OWNER_ONLY);
    return res.json(toolsDefaultsPayload(db));
  });

  app.post('/api/settings/tools', auth, (req, res) => {
    if (refusedAsAgent(req)) return res.status(403).json(OWNER_ONLY);
    const parsed = parseToolsDefaultsUpdate(req.body || {});
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    // An `mcp.*` key in the defaults names a server of the registry (null clears any).
    const known = new Set(readMcpServers(db).map((server) => mcpToolKey(server.name)));
    const unknownMcp = [parsed.global, ...Object.values(parsed.providers)]
      .flatMap((map) => Object.entries(map || {}))
      .filter(([key, flag]) => isMcpToolKey(key) && flag !== null && !known.has(key))
      .map(([key]) => key);
    if (unknownMcp.length) return res.status(400).json({ error: `No MCP server for ${[...new Set(unknownMcp)].join(', ')} in Settings → MCP servers.`, code: 'MCP_UNKNOWN' });
    writeToolsDefaults(db, parsed);
    const payload = toolsDefaultsPayload(db);
    io?.emit?.('tools_defaults_updated', payload);
    return res.json(payload);
  });

  app.post('/api/settings/tools/apply-to-sessions', auth, (req, res) => {
    if (refusedAsAgent(req)) return res.status(403).json(OWNER_ONLY);
    const provider = req.body?.provider;
    if (provider !== undefined && provider !== null && !SESSION_TOOL_PROVIDERS.includes(provider)) {
      return res.status(400).json({ error: `provider "${provider}" has no tool selection; providers: ${SESSION_TOOL_PROVIDERS.join(', ')}` });
    }
    const dryRun = req.body?.dryRun === undefined ? false : req.body.dryRun;
    if (typeof dryRun !== 'boolean') return res.status(400).json({ error: 'dryRun must be true or false' });
    if (!stmts?.conversationsHaveToolsJson || !hasConversationTools(db)) {
      return res.status(503).json({ error: `${TOOLS_UNAVAILABLE_ERROR} Nothing was changed.`, code: TOOLS_UNAVAILABLE_CODE });
    }
    const result = applyToolsDefaultsToSessions(db, { provider: provider || null, dryRun });
    if (dryRun) return res.json({ ok: true, changed: result.changed, unchanged: result.unchanged });
    const updatedAt = new Date().toISOString();
    for (const conversationId of result.changedIds) {
      const runtime = stmts.getRuntimeSessionByConversation?.get?.(conversationId) || null;
      io?.emit?.('conversation_preferences_updated', {
        conversationId,
        tools: readConversationTools(db, conversationId),
        toolsDefault: toolsDefaultFor(db, runtime?.provider_type || 'github'),
        updatedAt,
      });
    }
    return res.json({ ok: true, changed: result.changed, unchanged: result.unchanged });
  });
}
