// Which providers are known to be ready to run a chat, from what the client
// already loads: the provider settings payloads and the model catalog. No DOM.
//
// OpenAI, native OpenAI, Claude, Claude API, Claude Cloud, Cursor, Grok,
// DeepSeek and Qwen Image say so
// themselves: their settings carry `enabled`. Gemini on the Google AI plan is
// ready when it is on, agy is verified and the last check found it signed in. Copilot's settings carry its
// switch: off, it is not ready. On, the relay still never asks whether the
// Copilot CLI is signed in, so the best signal is indirect: has a
// real Copilot model list ever reached the catalog? A fresh database is seeded
// with a curated list under the source `bootstrap-seed`; a server discovery,
// an extension snapshot or a worker snapshot replaces that source. Until one
// has, Copilot is `unknown`, never "not ready": the signal can be wrong (a
// signed-in host whose first discovery timed out), so callers only point to
// Settings and never block.
//
// A payload that failed to load is `null`, and makes the whole answer
// `known: false`. Callers treat an unknown answer as ready, which is today's
// behaviour: a network blip must never show the setup wall.
//
// The agent SDK snapshot (GET /api/agent-sdks/status) is optional. With it, a
// provider whose SDK failed to install or has no build for this host is not
// ready, with the reason in `reasons`. A missing or installing SDK does not
// block: the relay installs it on the first launch and keeps the turn queued,
// so the provider stays ready and only gets a note.

import { codexPlanNotReadyText, codexPlanReady, openAICodexNotReadyText, openAICodexReady } from './openai-codex-picker.mjs';
import { t } from './i18n-core.mjs';

export const SEED_CATALOG_SOURCE = 'bootstrap-seed';

// The SDKs each provider's workers run on (session-worker-launch-service.mjs).
// Native OpenAI and the Gemini API run Claude Code, and their bridges need
// the vendor's SDK.
const PROVIDER_AGENT_SDKS = Object.freeze({
  claude: Object.freeze(['claude']),
  'claude-api': Object.freeze(['claude']),
  deepseek: Object.freeze(['claude']),
  'openai-api': Object.freeze(['claude', 'openai']),
  gemini: Object.freeze(['claude', 'gemini']),
  cursor: Object.freeze(['cursor']),
});

/**
 * Why a provider's SDK keeps it from running, or what it waits for: `null`
 * when the SDK is ready or its state is not one we know.
 * @returns {{ blocking: boolean, text: string } | null}
 */
export function agentSdkReadinessReason(status) {
  if (!status || typeof status !== 'object') return null;
  // The SDK's label is the relay's (a product name); the fallback is ours.
  const sdk = String(status.label || '').trim() || t('settingsPickers.sdk.fallbackLabel', 'The agent SDK');
  switch (status.state) {
    case 'missing':
      return { blocking: false, text: t('settingsPickers.sdk.missing', '{sdk} not installed yet — it installs with the first chat or from Settings', { sdk }) };
    case 'installing':
      return { blocking: false, text: t('settingsPickers.sdk.installing', '{sdk} is installing — the first chat waits for it', { sdk }) };
    case 'error': {
      const error = String(status.error || '').trim();
      return { blocking: true, text: error
        ? t('settingsPickers.sdk.installFailedWith', '{sdk} install failed: {error}', { sdk, error })
        : t('settingsPickers.sdk.installFailed', '{sdk} install failed', { sdk }) };
    }
    case 'unsupported':
      return { blocking: true, text: t('settingsPickers.sdk.unsupported', '{sdk} not available on this platform', { sdk }) };
    default:
      return null;
  }
}

const SETTINGS_PROVIDERS = Object.freeze([
  ['openai', 'openai'],
  ['claude', 'claude'],
  ['claudeApi', 'claude-api'],
  ['claudeCloud', 'claude-cloud'],
  ['cursor', 'cursor'],
  ['grok', 'grok'],
  ['deepseek', 'deepseek'],
  ['openaiApi', 'openai-api'],
  ['geminiApi', 'gemini'],
  ['geminiPlan', 'gemini-plan'],
  ['openaiCodex', 'openai-codex'],
  ['codexPlan', 'codex-plan'],
  ['qwen', 'qwen'],
]);

// Whether a provider's payload says it is on (and, for gemini-plan, usable).
function payloadReady(key, payload) {
  // Codex says itself: key, switch and its install (it has no SDK row here).
  if (key === 'openaiCodex') return openAICodexReady(payload);
  if (key === 'codexPlan') return codexPlanReady(payload);
  if (key === 'geminiPlan') {
    return payload?.enabled === true && payload?.agy?.state === 'ok' && payload?.login?.state === 'signed_in';
  }
  return payload?.enabled === true;
}

/** Payloads whose absence means "could not be loaded" rather than "not offered". */
const REQUIRED_INPUTS = Object.freeze(['copilot', 'openai', 'claude', 'cursor', 'grok', 'catalog']);

/**
 * @param {object} input the settings payloads New Chat loads, plus GET /api/models
 * @param {object|null} [input.copilot] GET /api/settings/copilot; `enabled: false` is off (missing: on)
 * @param {object|null} [input.openai]
 * @param {object|null} [input.claude]
 * @param {object|null} [input.claudeApi] null on a relay without Claude API: not offered, not unknown
 * @param {object|null} [input.claudeCloud] null on a relay without Claude Cloud: not offered, not unknown
 * @param {object|null} [input.cursor]
 * @param {object|null} [input.grok]
 * @param {object|null} [input.deepseek] null on a relay without DeepSeek: not offered, not unknown
 * @param {object|null} [input.openaiApi] native OpenAI (GET /api/settings/openai-api); null on a relay without it
 * @param {object|null} [input.geminiApi] the Gemini API (GET /api/settings/gemini); null on a relay without it
 * @param {object|null} [input.geminiPlan] GET /api/settings/gemini-plan; null on a relay without it
 * @param {object|null} [input.openaiCodex] GET /api/settings/openai-codex; null on a relay without it
 * @param {object|null} [input.codexPlan] GET /api/settings/codex-plan; null on a relay without it
 * @param {object|null} [input.qwen] GET /api/settings/qwen (Qwen Image, an image-only chat); null on a relay without it
 * @param {object|null} [input.catalog]
 * @param {object|null} [input.agentSdks] GET /api/agent-sdks/status; absent or null changes nothing
 * @returns {{ known: boolean, anyReady: boolean, ready: string[], copilot: 'ready' | 'unknown' | 'off', reasons?: Record<string, { blocking: boolean, text: string }> }}
 *   `reasons` only with an agent SDK snapshot: by enabled provider whose SDK is not ready
 */
export function resolveProviderReadiness(input = {}) {
  const payloads = input && typeof input === 'object' ? input : {};
  const known = REQUIRED_INPUTS.every((key) => payloads[key] && typeof payloads[key] === 'object');
  const sdks = payloads.agentSdks && typeof payloads.agentSdks === 'object' && payloads.agentSdks.sdks && typeof payloads.agentSdks.sdks === 'object'
    ? payloads.agentSdks.sdks
    : null;
  const ready = [];
  const reasons = {};
  for (const [key, providerId] of SETTINGS_PROVIDERS) {
    if (!payloadReady(key, payloads[key])) {
      // A Codex with its key set but not usable says why (no key: not offered).
      if (key === 'openaiCodex' && payloads[key]?.keyConfigured === true) reasons[providerId] = { blocking: true, text: openAICodexNotReadyText(payloads[key]) };
      // Codex signed in but not usable says why (signed out: not offered).
      if (key === 'codexPlan' && payloads[key]?.signedIn === true) reasons[providerId] = { blocking: true, text: codexPlanNotReadyText(payloads[key]) };
      continue;
    }
    // The first SDK that blocks, else the first that only waits.
    const sdkReasons = sdks ? (PROVIDER_AGENT_SDKS[providerId] || []).map((id) => agentSdkReadinessReason(sdks[id])).filter(Boolean) : [];
    const reason = sdkReasons.find((entry) => entry.blocking) || sdkReasons[0] || null;
    if (reason) reasons[providerId] = reason;
    if (!reason?.blocking) ready.push(providerId);
  }
  const source = String(payloads.catalog?.source || '').trim();
  const copilot = payloads.copilot?.enabled === false
    ? 'off'
    : (payloads.catalog && typeof payloads.catalog === 'object' && source && source !== SEED_CATALOG_SOURCE ? 'ready' : 'unknown');
  if (copilot === 'ready') ready.push('github');
  const answer = { known, anyReady: ready.length > 0, ready, copilot };
  if (sdks || Object.keys(reasons).length) answer.reasons = reasons;
  return answer;
}

/** The blocking reasons of a readiness answer, each once (four providers share Claude's SDK). */
export function blockingReadinessReasons(readiness) {
  const texts = Object.values(readiness?.reasons || {})
    .filter((reason) => reason?.blocking === true)
    .map((reason) => String(reason.text || '').trim())
    .filter(Boolean);
  return [...new Set(texts)];
}

/** The one question the empty screen, New Chat and the composer ask. */
export function isSetupRequired(readiness) {
  return !!readiness && readiness.known === true && readiness.anyReady !== true;
}

/**
 * Why the composer is locked: 'setup' with no conversation open and no
 * provider ready; 'new-chat' with no conversation open while Copilot is
 * switched off (a send there would start a chat on a provider nobody picked:
 * New Chat names it); 'copilot-off' in a Copilot chat (provider `github`, or
 * none: a chat from before providers) while Copilot is switched off; null
 * otherwise. OpenAI chats share Copilot's worker, not its switch.
 */
export function composerLockReason({ conversationId = '', providerType = '' } = {}, readiness = current) {
  if (!String(conversationId || '').trim()) {
    if (isSetupRequired(readiness)) return 'setup';
    return readiness?.copilot === 'off' ? 'new-chat' : null;
  }
  const type = String(providerType ?? '').trim().toLowerCase();
  return readiness?.copilot === 'off' && (type === '' || type === 'github') ? 'copilot-off' : null;
}

// ── The client's live copy ────────────────────────────────────────────────
// Fed from the initial loads, the socket events that follow a Settings save
// or a catalog change, and New Chat's own fresh loads. Subscribers redraw the
// empty screen and the composer when the answer changes.

const inputs = {
  copilot: undefined,
  openai: undefined,
  claude: undefined,
  claudeApi: undefined,
  claudeCloud: undefined,
  cursor: undefined,
  grok: undefined,
  deepseek: undefined,
  openaiApi: undefined,
  geminiApi: undefined,
  geminiPlan: undefined,
  openaiCodex: undefined,
  codexPlan: undefined,
  qwen: undefined,
  catalog: undefined,
  agentSdks: undefined,
};
let current = resolveProviderReadiness(inputs);
const listeners = new Set();

function readinessKey(readiness) {
  // Log flushes of an install leave the reasons as they were: no event.
  const reasons = readiness.reasons ? JSON.stringify(readiness.reasons) : '';
  return `${readiness.known ? 1 : 0}|${readiness.anyReady ? 1 : 0}|${readiness.ready.join(',')}|${readiness.copilot}|${reasons}`;
}

/**
 * Records fresh payloads; `null` for a failed load, `undefined` keys are left
 * as they were. Listeners run only when the resolved answer changed.
 */
export function updateProviderReadinessInputs(partial = {}) {
  if (!partial || typeof partial !== 'object') return current;
  for (const key of Object.keys(inputs)) {
    if (partial[key] !== undefined) inputs[key] = partial[key];
  }
  const next = resolveProviderReadiness(inputs);
  const changed = readinessKey(next) !== readinessKey(current);
  current = next;
  if (changed) {
    for (const listener of Array.from(listeners)) {
      try { listener(current); } catch {}
    }
  }
  return current;
}

export function getProviderReadiness() {
  return current;
}

export function isProviderSetupRequired() {
  return isSetupRequired(current);
}

export function subscribeProviderReadiness(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only: back to "nothing loaded yet". */
export function resetProviderReadinessForTests() {
  for (const key of Object.keys(inputs)) inputs[key] = undefined;
  current = resolveProviderReadiness(inputs);
  listeners.clear();
}
