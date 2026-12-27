/**
 * A failed Codex turn → OAR's stable code and guidance.
 *
 * Inputs: Codex's own `codexErrorInfo` (the `error` notification and the
 * turn's `error`), its message, and what the tap saw last (the upstream
 * status and OpenAI's error type/code, scrubbed). The OpenAI codes are the
 * bridge's (`openai-api-key`, `openai-quota`, `openai-billing`,
 * `openai-rate-limit`), so the page's buttons for OpenAI apply as they are;
 * Codex's own failures get `openai-codex.*`. A codex-plan chat (`plan`) runs
 * on the ChatGPT sign-in, not a key: its 401 is the sign-in ended
 * (`codex-plan.signed-out`), its quota the plan's usage limit; never the API
 * key's or OpenAI billing's text.
 */
import { createBridgeFailureDescriber } from '../model-bridge/anthropic-errors.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';

export const CODEX_TURN_CODES = Object.freeze({
  turnError: 'openai-codex.turn-error',
  stalled: 'openai-codex.turn-stalled',
  stopped: 'openai-codex.stopped',
  contextWindow: 'openai-codex.context-window',
  modelUnavailable: 'openai-codex.model-unavailable',
  upstream: 'openai-codex.upstream',
  network: 'openai-codex.network',
  spendCap: 'openai-codex.spend-cap',
});

const describeOpenAIFailure = createBridgeFailureDescriber(MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE]);
const QUOTA_INFOS = new Set(['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'sessionBudgetExceeded']);
const HOST_CODES = new Set(Object.values(OPENAI_CODEX_CODES));

// A codex-plan chat's failures (relay-error-ctas.mjs: signed-out has the Codex settings button).
export const CODEX_PLAN_TURN_CODES = Object.freeze({
  signedOut: 'codex-plan.signed-out',
  usageLimit: 'codex-plan.usage-limit',
  rateLimit: 'codex-plan.rate-limit',
});
const PLAN_SIGNED_OUT_GUIDANCE = 'The ChatGPT sign-in ended: sign in to Codex again in Settings → Providers → Codex, then send the message again.';
const PLAN_USAGE_LIMIT_GUIDANCE = 'The ChatGPT plan\'s Codex usage limit is reached; Check Usage shows when it resets. Until then, continue in an OpenAI API chat.';
const PLAN_RATE_LIMIT_GUIDANCE = 'ChatGPT is limiting Codex requests right now. Send the message again in a moment.';
const PLAN_MODEL_GUIDANCE = 'The ChatGPT plan does not offer this model: pick another model.';

/** The name of a codexErrorInfo (a string, or the key of its one-key object) and its HTTP status, if any. */
export function codexErrorInfoOf(info) {
  if (typeof info === 'string') return { kind: info, status: null };
  if (info && typeof info === 'object') {
    const [kind] = Object.keys(info);
    const status = Number(info[kind]?.httpStatusCode);
    return { kind: kind || '', status: Number.isFinite(status) ? status : null };
  }
  return { kind: '', status: null };
}

/**
 * @param {object} failure
 * @param {any} [failure.codexErrorInfo]
 * @param {string} [failure.message]
 * @param {{status?: number, type?: string, code?: string, message?: string}|null} [failure.tap] the tap's last upstream error
 * @param {string} [failure.code] a host code already set (CodexHostError)
 * @param {boolean} [failure.plan] a codex-plan chat (the ChatGPT sign-in)
 * @returns {{ code: string, message: string, guidance?: string, isAuth?: boolean, isStalled?: boolean, signedOut?: boolean }}
 */
export function classifyCodexFailure({ plan = false, ...failure } = {}) {
  const classified = classifyKeyFailure(failure);
  return plan ? planFailureOf(classified, codexErrorInfoOf(failure.codexErrorInfo)) : classified;
}

/** A key chat's classification in a codex-plan chat's words. */
function planFailureOf(classified, { kind, status }) {
  const { message } = classified;
  if (kind === 'unauthorized' || status === 401 || classified.isAuth || classified.code === 'openai-api-key') {
    return { code: CODEX_PLAN_TURN_CODES.signedOut, message, guidance: PLAN_SIGNED_OUT_GUIDANCE, isAuth: true, signedOut: true };
  }
  if (QUOTA_INFOS.has(kind) || classified.code === 'openai-quota' || classified.code === 'openai-billing') {
    return { code: CODEX_PLAN_TURN_CODES.usageLimit, message, guidance: PLAN_USAGE_LIMIT_GUIDANCE };
  }
  if (kind === 'rateLimitExceeded' || classified.code === 'openai-rate-limit') {
    return { code: CODEX_PLAN_TURN_CODES.rateLimit, message, guidance: PLAN_RATE_LIMIT_GUIDANCE };
  }
  if (classified.code === CODEX_TURN_CODES.modelUnavailable) return { ...classified, guidance: PLAN_MODEL_GUIDANCE };
  return classified;
}

function classifyKeyFailure({ codexErrorInfo = null, message = '', tap = null, code = '' } = {}) {
  const text = String(message || '').trim() || 'Codex turn failed';
  if (HOST_CODES.has(code) || String(code).startsWith('openai-codex.')) return { code, message: text };
  if (/turn stalled|turn exceeded/i.test(text)) return { code: CODEX_TURN_CODES.stalled, message: text, isStalled: true, guidance: 'Send the message again to retry.' };
  if (tap?.code === 'oar_spend_cap') {
    // The gate's own text (with the month's amounts), never the model's.
    return { code: CODEX_TURN_CODES.spendCap, message: String(tap.message || '').trim() || 'The relay\'s monthly OpenAI spend cap is reached.', guidance: 'Raise the cap in Settings → Providers → OpenAI API, or wait for the next month.' };
  }
  if (tap?.code === 'oar_tap_cap_check') {
    return { code: CODEX_TURN_CODES.spendCap, message: 'OAR could not check the monthly OpenAI spend cap, so it refused the call.', guidance: 'Send the message again in a moment.' };
  }
  const { kind, status } = codexErrorInfoOf(codexErrorInfo);
  const tapStatus = Number(tap?.status) || null;
  const hint = [text, tap?.type, tap?.code, tap?.message].filter(Boolean).join(' ');
  const viaOpenAI = (fallbackCode, extra = {}) => {
    const described = describeOpenAIFailure(hint, { status: status || tapStatus });
    if (described) return { code: described.code, message: text, guidance: described.guidance, ...(described.code === 'openai-api-key' ? { isAuth: true } : {}), ...extra };
    return { code: fallbackCode, message: text, ...extra };
  };
  if (kind === 'unauthorized') {
    const described = describeOpenAIFailure(hint, { status: 401 });
    return { code: described.code, message: text, guidance: described.guidance, isAuth: true };
  }
  if (QUOTA_INFOS.has(kind)) {
    const described = describeOpenAIFailure('insufficient_quota', {});
    return { code: described.code, message: text, guidance: described.guidance };
  }
  if (kind === 'rateLimitExceeded') {
    const described = describeOpenAIFailure('rate_limit', { status: 429 });
    return { code: described.code, message: text, guidance: described.guidance };
  }
  if (kind === 'contextWindowExceeded') return { code: CODEX_TURN_CODES.contextWindow, message: text, guidance: 'The context is full: send /compact, then the message again.' };
  if (kind === 'modelNotFound') return { code: CODEX_TURN_CODES.modelUnavailable, message: text, guidance: 'OpenAI does not offer this model to the key: pick another model.' };
  if (kind === 'serverOverloaded' || kind === 'internalServerError') return viaOpenAI(CODEX_TURN_CODES.upstream, { guidance: 'OpenAI could not answer. Send the message again in a moment.' });
  if (kind === 'httpConnectionFailed' || kind === 'responseStreamConnectionFailed' || kind === 'responseStreamDisconnected' || kind === 'responseTooManyFailedAttempts') {
    return viaOpenAI(status || tapStatus ? CODEX_TURN_CODES.upstream : CODEX_TURN_CODES.network);
  }
  return viaOpenAI(CODEX_TURN_CODES.turnError);
}

/** The terminal error the relay stores for a failed turn. */
export function codexTerminalError(classified, message) {
  return {
    kind: 'openai-codex-turn-failed',
    code: classified.code,
    stableCode: classified.code,
    message: classified.message,
    ...(classified.guidance ? { guidance: classified.guidance } : {}),
    failedAt: new Date().toISOString(),
    queueMessageId: String(message?.id || '') || null,
  };
}
