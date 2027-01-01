// The routes a gemini-plan session worker posts to besides the shared ones
// (response, stream, activity, turn-token-usage, ...). Each answers 409 for a
// conversation that is not bound to gemini-plan. Agents may call them (the
// worker runs on its session's agent token); paired relays may not.
//
//   POST /api/gemini-plan-native-session  { conversationId, nativeSessionId }
//     agy's ACP session id, so a later worker session/loads it. Stored in
//     runtime_sessions.grok_native_session_id, which holds the ACP id of both
//     ACP providers; the row's provider_type says whose it is.
//   POST /api/gemini-plan-context-usage   { conversationId, model, contextUsage, modelUsage }
//     the context meter (agy's usage_update), stored as Grok's is.
//   POST /api/gemini-plan-models          { conversationId, models, bases, currentModelId }
//     the model list agy offered at session/new, cached for the picker.
//   POST /api/gemini-plan-session-info    { conversationId, title }
//     a title agy proposed: used only while the chat has the default one.
//   POST /api/gemini-plan-signed-out      { conversationId }
//     agy answered "authentication required": Settings shows Sign in at once.
import { GEMINI_PLAN_PROVIDER_ID } from '../../shared/gemini-plan.mjs';

export const GEMINI_PLAN_WORKER_ROUTES = Object.freeze([
  '/api/gemini-plan-native-session',
  '/api/gemini-plan-context-usage',
  '/api/gemini-plan-models',
  '/api/gemini-plan-session-info',
  '/api/gemini-plan-signed-out',
]);

const DEFAULT_TITLES = new Set(['', 'new conversation']);
const TITLE_MAX = 80;
const MODELS_MAX = 200;
const ID_MAX = 200;

function text(value, max = ID_MAX) {
  return String(value ?? '').trim().slice(0, max);
}

/**
 * @param {import('express').Express} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {object} deps.stmts
 * @param {object} [deps.io]
 * @param {() => void} [deps.touchCli]
 * @param {object} [deps.geminiPlanSettingsService] markSignedOut, saveWorkerModels
 */
export function registerGeminiPlanWorkerRoutes(app, { auth, stmts, io = null, touchCli = () => {}, geminiPlanSettingsService = null, bind } = {}) {
  // The conversation's runtime session when it is bound to gemini-plan, else
  // the refusal already sent.
  function boundRuntime(req, res) {
    touchCli();
    const conversationId = text(req.body?.conversationId);
    if (!conversationId) {
      res.status(400).json({ error: 'Missing conversationId' });
      return null;
    }
    const runtimeSession = stmts.getRuntimeSessionByConversation.get(conversationId);
    if (!runtimeSession) {
      res.status(404).json({ error: 'Runtime session not found for conversation' });
      return null;
    }
    if (String(runtimeSession.provider_type || 'github').trim().toLowerCase() !== GEMINI_PLAN_PROVIDER_ID) {
      res.status(409).json({ error: 'Conversation is not bound to the Gemini (Google AI plan) provider' });
      return null;
    }
    return { conversationId, runtimeSession };
  }

  app.post('/api/gemini-plan-native-session', auth, bind, (req, res) => {
    const bound = boundRuntime(req, res);
    if (!bound) return;
    const nativeSessionId = text(req.body?.nativeSessionId);
    if (!nativeSessionId) return res.status(400).json({ error: 'Missing nativeSessionId' });
    if (typeof stmts.updateRuntimeSessionGrokNativeSessionId?.run !== 'function') {
      return res.status(500).json({ error: 'Native session storage is unavailable' });
    }
    stmts.updateRuntimeSessionGrokNativeSessionId.run(nativeSessionId, new Date().toISOString(), bound.conversationId);
    res.json({ ok: true });
  });

  app.post('/api/gemini-plan-context-usage', auth, bind, (req, res) => {
    const bound = boundRuntime(req, res);
    if (!bound) return;
    const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
    const contextUsage = isObject(req.body?.contextUsage) ? req.body.contextUsage : null;
    const modelUsage = isObject(req.body?.modelUsage) ? req.body.modelUsage : null;
    if (!contextUsage && !modelUsage) return res.status(400).json({ error: 'Missing contextUsage or modelUsage' });
    if (typeof stmts.updateRuntimeSessionContextUsage?.run !== 'function') {
      return res.status(500).json({ error: 'Context usage storage is unavailable' });
    }
    const payload = JSON.stringify({ model: text(req.body?.model) || null, contextUsage, modelUsage });
    stmts.updateRuntimeSessionContextUsage.run(payload, new Date().toISOString(), bound.conversationId);
    res.json({ ok: true });
  });

  app.post('/api/gemini-plan-models', auth, bind, (req, res) => {
    const bound = boundRuntime(req, res);
    if (!bound) return;
    const listed = Array.isArray(req.body?.models) ? req.body.models.slice(0, MODELS_MAX) : null;
    if (!listed) return res.status(400).json({ error: 'Missing models' });
    const availableModels = listed
      .map((entry) => ({ modelId: text(entry?.id || entry?.modelId), name: text(entry?.name || entry?.id || entry?.modelId) }))
      .filter((entry) => entry.modelId);
    const saved = availableModels.length && typeof geminiPlanSettingsService?.saveWorkerModels === 'function'
      ? geminiPlanSettingsService.saveWorkerModels(availableModels) !== false
      : false;
    res.json({ ok: true, saved });
  });

  app.post('/api/gemini-plan-session-info', auth, bind, (req, res) => {
    const bound = boundRuntime(req, res);
    if (!bound) return;
    const title = text(req.body?.title, TITLE_MAX).replace(/[\u0000-\u001f]+/g, ' ').trim();
    if (!title) return res.status(400).json({ error: 'Missing title' });
    const conversation = stmts.getConvAnyStatus?.get?.(bound.conversationId) || null;
    const current = String(conversation?.title || '').trim().toLowerCase();
    const titled = !conversation || String(conversation.title_source || 'auto') === 'manual' || !DEFAULT_TITLES.has(current);
    if (titled || typeof stmts.updateConvAutoTitle?.run !== 'function') return res.json({ ok: true, applied: false });
    stmts.updateConvAutoTitle.run(title, bound.conversationId);
    io?.emit?.('conversation_title_updated', { conversationId: bound.conversationId, title, updatedAt: conversation.updated_at || null, workspaceYamlPath: null });
    res.json({ ok: true, applied: true });
  });

  app.post('/api/gemini-plan-signed-out', auth, bind, (req, res) => {
    const bound = boundRuntime(req, res);
    if (!bound) return;
    try { geminiPlanSettingsService?.markSignedOut?.(); } catch {}
    res.json({ ok: true });
  });
}
