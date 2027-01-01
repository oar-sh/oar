/**
 * The Codex billing switch (codex-billing-switch-service.mjs) built from what
 * the message routes hold, and the billing route's Codex half.
 *
 * Who may switch a Codex chat's billing: the signed-in owner, in the browser.
 * Anyone else gets 403 CODEX_BILLING_OWNER_ONLY: an agent token, whatever its
 * kind and whichever session it names, its own included, and a request that
 * carries no person's sign-in. There is no send that switches on the way.
 * That rule is `codexBillingMaySwitch` alone.
 */

import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID, isCodexWorkerKind } from '../../shared/openai-codex.mjs';
import { openAICodexBootstrapSettings } from '../openai-codex/codex-provider.mjs';
import {
  CODEX_BILLING_CODES,
  codexBillingSwitchOf,
  createCodexBillingSwitchService,
  normalizeCodexBilling,
  registerCodexBillingSwitch,
} from './codex-billing-switch-service.mjs';
import { modelBridgeCapState } from './plan-usage-model-bridge.mjs';
import { isPerson } from './relay-principal.mjs';
import { killTmuxSession } from './session-worker-launch-service.mjs';
import { createWorkerReplacement } from './worker-replacement.mjs';
import { tServer } from '../i18n.mjs';

/** Whether this request may switch a Codex chat's billing: a person's only. */
export function codexBillingMaySwitch(req) {
  return isPerson(req);
}

/**
 * The relay's Codex billing switch, made on first use from the message
 * routes' deps and kept for the relay (codexBillingSwitchOf(stmts)).
 */
export function ensureCodexBillingSwitch({
  db,
  stmts,
  io = null,
  sessionWorkerRegistry = null,
  sessionWorkerSupervisor = null,
  sessionWorkerProcessInspector = null,
  tokenUsageService = null,
  getModelBridgeSettings = null,
  openAICodexProvider = null,
  onQueueChanged = () => {},
  logger = console,
  // Tests: the stop and launch without processes, the timeout, the clock.
  workerReplacement = null,
  resumeTimeoutMs = undefined,
  now = undefined,
} = {}) {
  const existing = codexBillingSwitchOf(stmts);
  if (existing) return existing;
  if (!db || !stmts) return null;
  const replacement = workerReplacement || createWorkerReplacement({
    registry: sessionWorkerRegistry,
    supervisor: sessionWorkerSupervisor,
    processInspector: sessionWorkerProcessInspector,
    killTmuxSession,
    logger,
    logPrefix: 'CODEX BILLING ',
  });
  const service = createCodexBillingSwitchService({
    db,
    stmts,
    emit: (event, payload) => io?.emit?.(event, payload),
    getWorker: (sid) => sessionWorkerRegistry?.getWorker?.(sid) || null,
    // New Chat's own readiness reads, both sides.
    planReadiness: () => openAICodexProvider?.plan?.bootstrapSettings?.() || { enabled: false },
    keyReadiness: () => ({
      ...openAICodexBootstrapSettings(getModelBridgeSettings),
      availableModels: openAICodexProvider?.selection?.()?.availableModels || [],
    }),
    getCapState: () => modelBridgeCapState({
      workerKind: OPENAI_CODEX_PROVIDER_ID,
      getModelBridgeSettings,
      readPeriods: (options) => tokenUsageService.readPeriods(options),
    }),
    copyRollout: typeof openAICodexProvider?.copyThreadRollout === 'function'
      ? (args) => openAICodexProvider.copyThreadRollout(args)
      : null,
    stopWorker: replacement.stopWorker,
    launchWorker: replacement.launchWorker,
    onQueueChanged,
    logger,
    ...(resumeTimeoutMs === undefined ? {} : { resumeTimeoutMs }),
    ...(now === undefined ? {} : { now }),
  });
  return registerCodexBillingSwitch(stmts, service);
}

/** Whether the chat runs on the Codex worker (either billing). */
export function isCodexBillingChat(stmts, conversationId) {
  const provider = stmts?.getRuntimeSessionByConversation?.get?.(String(conversationId || '').trim())?.provider_type;
  return isCodexWorkerKind(String(provider || '').trim().toLowerCase());
}

/** The send route's refusal while the chat's billing is switching, or null. */
export function codexBillingSendRefusal(stmts, conversationId) {
  if (!codexBillingSwitchOf(stmts)?.isSwitching(conversationId)) return null;
  return {
    ok: false,
    code: CODEX_BILLING_CODES.switching,
    error: 'This chat\'s billing is switching. Send again when it is done.',
    conversationId,
  };
}

/**
 * POST /api/conversation/:id/billing for a chat on the Codex worker
 * (`to`: "codex-plan" | "openai-codex"). Answers the request.
 */
export async function handleCodexBillingSwitch(req, res, { service, conversationId } = {}) {
  if (!codexBillingMaySwitch(req)) {
    return res.status(403).json({
      ok: false,
      code: CODEX_BILLING_CODES.ownerOnly,
      error: 'Only the relay\'s owner switches a Codex chat between the ChatGPT plan and the API key, in the chat\'s composer.',
      conversationId,
    });
  }
  if (!service) {
    return res.status(501).json({ ok: false, code: 'CODEX_BILLING_UNAVAILABLE', error: tServer('en', 'errors.codexBillingUnavailable', 'The billing switch is unavailable'), conversationId });
  }
  if (req.body?.message) {
    return res.status(400).json({
      ok: false,
      code: CODEX_BILLING_CODES.invalid,
      error: 'A Codex chat\'s billing is switched on its own, not with a message. Switch first, then send.',
      conversationId,
    });
  }
  const raw = req.body?.to ?? req.body?.provider;
  const to = normalizeCodexBilling(raw);
  if (!to) {
    return res.status(400).json({
      ok: false,
      code: CODEX_BILLING_CODES.invalid,
      error: `Billing must be "${CODEX_PLAN_PROVIDER_ID}" (ChatGPT plan) or "${OPENAI_CODEX_PROVIDER_ID}" (API key)`,
      conversationId,
    });
  }
  const result = await service.switchBilling({ conversationId, to, by: 'user' });
  if (!result?.ok) {
    return res.status(result?.status || 409).json({
      ok: false,
      error: result?.error || 'The billing switch failed',
      code: result?.code || null,
      conversationId,
      ...(result?.model ? { model: result.model } : {}),
      ...(result?.reasonCode ? { reasonCode: result.reasonCode } : {}),
    });
  }
  return res.json({
    ok: true,
    conversationId,
    changed: result.changed,
    provider: result.provider,
    released: false,
    billing: service.billingState(conversationId),
  });
}
