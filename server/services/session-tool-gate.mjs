'use strict';

/**
 * The relay's half of a session's tool selection: a call made with a
 * session's agent token for a tool that session has off is refused
 * (403 TOOL_DISABLED). Hiding the tool from the model is not enough, since
 * the worker's OAR_AGENT_TOKEN reaches the same routes by hand.
 *
 * Only a session's agent token is checked. The person, the cli token, a step
 * token and a paired relay's key are not: a paired relay's session is held
 * to its own relay's switch. The map is read from the database on every
 * call, so a switch takes effect with the next request.
 */

import { SESSION_TOOL_DISABLED_CODE } from '../../shared/session-tools.mjs';
import { TOOLS_UNAVAILABLE_CODE, readConversationTools } from './session-tools-service.mjs';
import { principalOf } from './relay-principal.mjs';

const TOOL_LABELS = Object.freeze({ relay_tool: 'The relay_tool', preview: 'The preview tool' });

/** The id of the conversation row a token's subject names (its id, or else its session id). */
function conversationRowId(db, subject) {
  const byId = db.prepare('SELECT id FROM conversations WHERE id = ?').get(subject);
  if (byId) return byId.id;
  // As the session repository looks a session id up (getConvBySdkSessionId):
  // the column has no unique index, so the newest live row of that id.
  return db.prepare(`SELECT id FROM conversations WHERE sdk_session_id = ? AND status != 'deleted' ORDER BY updated_at DESC LIMIT 1`).get(subject)?.id || subject;
}

/**
 * `(req, toolKey) => null | { status, body }`: null lets the call through.
 * A failed read refuses (503) rather than letting a switched-off tool run.
 */
export function createSessionToolGate(db) {
  return function sessionToolRefusal(req, toolKey) {
    const principal = principalOf(req);
    if (principal?.kind !== 'agent' || principal.agentKind !== 's') return null;
    const subject = String(principal.conversationId || '').trim();
    if (!subject || !db) return null;
    let tools;
    try {
      tools = readConversationTools(db, conversationRowId(db, subject));
    } catch {
      return { status: 503, body: { ok: false, error: 'The session\'s tool selection could not be read; try again.', code: TOOLS_UNAVAILABLE_CODE } };
    }
    if (tools[toolKey] !== false) return null;
    return {
      status: 403,
      body: {
        ok: false,
        error: `${TOOL_LABELS[toolKey] || `The tool ${toolKey}`} is switched off for this session. The owner can turn it on in the session settings.`,
        code: SESSION_TOOL_DISABLED_CODE,
        tool: toolKey,
      },
    };
  };
}
