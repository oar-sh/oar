// The relay routes only an OpenAI Codex worker calls (provider `openai-codex`,
// server/openai-codex-worker/). The worker's other reports go to the shared
// worker routes (stream, activity, turn-token usage, background tasks).
//
//   POST /api/openai-codex-native-session  { conversationId, nativeSessionId }
//     the Codex thread id, so a later worker resumes it (`thread/resume`).
//     No migration: it is kept in runtime_sessions.grok_native_session_id,
//     the per-provider native id column no relay code reads for any other
//     provider than its own (claude_native_session_id is read by the Claude
//     transcript cleanup, so it is not used). The claim hands it back as
//     `openaiCodexNativeSessionId` to an `openai-codex` or `codex-plan` session only.
//     With `billingResume: "ok" | "failed"` (and `code`) it stores nothing: it
//     is the word of a worker launched for a billing switch on whether it
//     resumed that thread (services/codex-billing-switch-service.mjs).
//   POST /api/openai-codex-context-usage  { conversationId, model?, contextUsage?, modelUsage? }
//     the context meter after a turn, stored like the Grok worker's.
//
// Both answer for the conversation of the calling agent token only, and only
// while that conversation is bound to `openai-codex` or `codex-plan`.
import { isCodexWorkerKind } from '../../shared/openai-codex.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { agentConversationOf, isAgent } from '../services/relay-principal.mjs';
import { codexBillingSwitchOf } from '../services/codex-billing-switch-service.mjs';

export const OPENAI_CODEX_NATIVE_SESSION_ROUTE = '/api/openai-codex-native-session';
export const OPENAI_CODEX_CONTEXT_USAGE_ROUTE = '/api/openai-codex-context-usage';
// A Codex thread id is a UUID; anything far longer is not one.
const NATIVE_ID_MAX = 200;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function objectOrNull(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * The stored Codex thread id of a runtime session, or null for another
 * provider's row. The column is shared with Grok: in a chat that switched
 * from Grok to Codex this is Grok's session id, Codex's thread/resume fails,
 * and the worker starts a new thread with CODEX_RESUME_FAILED_NOTE.
 */
export function openAICodexNativeSessionIdOf(runtimeSession) {
  if (!isCodexWorkerKind(text(runtimeSession?.provider_type))) return null;
  return text(runtimeSession?.grok_native_session_id) || null;
}

/**
 * Finds the conversation's Codex runtime session or answers the request.
 * Returns the runtime session, or null when it has answered.
 */
function codexSessionFor(req, res, stmts, conversationId) {
  if (isAgent(req) && conversationId !== agentConversationOf(req)) {
    res.status(403).json({ ok: false, code: AUTH_ERROR_CODES.conversationMismatch, error: 'An agent token reports for its own conversation only.' });
    return null;
  }
  const runtimeSession = stmts.getRuntimeSessionByConversation.get(conversationId);
  if (!runtimeSession) {
    res.status(404).json({ error: 'Runtime session not found for conversation' });
    return null;
  }
  if (!isCodexWorkerKind(text(runtimeSession.provider_type || 'github'))) {
    res.status(409).json({ error: 'Conversation is not bound to the OpenAI Codex provider' });
    return null;
  }
  return runtimeSession;
}

export function registerOpenAICodexWorkerRoutes(app, {
  auth,
  stmts,
  touchCli = () => {},
  now = () => new Date().toISOString(),
} = {}) {
  app.post(OPENAI_CODEX_NATIVE_SESSION_ROUTE, auth, (req, res) => {
    touchCli();
    const conversationId = text(req.body?.conversationId);
    const nativeSessionId = text(req.body?.nativeSessionId);
    if (!conversationId || !nativeSessionId) {
      return res.status(400).json({ error: 'Missing conversationId or nativeSessionId' });
    }
    if (nativeSessionId.length > NATIVE_ID_MAX) return res.status(400).json({ error: 'nativeSessionId is too long' });
    if (!codexSessionFor(req, res, stmts, conversationId)) return undefined;
    const billingResume = text(req.body?.billingResume);
    if (billingResume) {
      const heard = codexBillingSwitchOf(stmts)?.settleResumeCheck(conversationId, {
        ok: billingResume === 'ok',
        threadId: nativeSessionId,
        code: text(req.body?.code),
      }) === true;
      // No switch waits for it (it timed out, or the relay restarted): the worker ends.
      return heard ? res.json({ ok: true }) : res.status(409).json({ ok: false, error: 'No billing switch waits for this thread' });
    }
    if (typeof stmts.updateRuntimeSessionGrokNativeSessionId?.run !== 'function') {
      return res.status(500).json({ error: 'Native session storage is unavailable' });
    }
    // Shared with Grok (no migration): this overwrites a Grok session id of
    // the same chat, so a chat that switches Codex → Grok loses Grok's resume
    // too (dedicated column: CODEX-THREAD-COLUMN, 0.9.50).
    stmts.updateRuntimeSessionGrokNativeSessionId.run(nativeSessionId, now(), conversationId);
    return res.json({ ok: true });
  });

  app.post(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, auth, (req, res) => {
    touchCli();
    const conversationId = text(req.body?.conversationId);
    if (!conversationId) return res.status(400).json({ error: 'Missing conversationId' });
    const contextUsage = objectOrNull(req.body?.contextUsage);
    const modelUsage = objectOrNull(req.body?.modelUsage);
    if (!contextUsage && !modelUsage) return res.status(400).json({ error: 'Missing contextUsage or modelUsage' });
    if (!codexSessionFor(req, res, stmts, conversationId)) return undefined;
    if (typeof stmts.updateRuntimeSessionContextUsage?.run !== 'function') {
      return res.status(500).json({ error: 'Context usage storage is unavailable' });
    }
    const payload = JSON.stringify({ model: text(req.body?.model) || null, contextUsage, modelUsage });
    stmts.updateRuntimeSessionContextUsage.run(payload, now(), conversationId);
    return res.json({ ok: true });
  });
}
