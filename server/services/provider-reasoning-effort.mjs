'use strict';

import { DEEPSEEK_REASONING_EFFORTS } from '../../shared/deepseek-models.mjs';
import { openAIReasoningEffortsForModel } from '../../shared/openai-reasoning.mjs';
import { modelBridgeModelEfforts } from '../../shared/model-bridge-catalogs.mjs';
import { geminiPlanEffortsForModel } from '../gemini-plan/gemini-plan-provider.mjs';

// 'ultracode' is not an Agent SDK EffortLevel: it is a relay-side sentinel for
// the SDK's session-scoped `ultracode` settings flag (xhigh effort plus
// standing workflow orchestration). It rides the effort ladder end to end —
// selector option, queue column, message field — and only the Claude worker
// translates it into `effort: 'xhigh'` + `settings: { ultracode: true }`.
// It must never be sent as an `effort`/`effortLevel` value: the CLI's schema
// silently discards unknown levels.
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';
export const DEFAULT_CLAUDE_REASONING_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max', CLAUDE_ULTRACODE_EFFORT]);
export const DEFAULT_GROK_REASONING_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high']);
export const CLAUDE_CLOUD_REASONING_EFFORTS = Object.freeze(['none']);

// Ultracode requires an xhigh-capable model (the SDK's stated gate), so the
// tier is derived from a model's discovered efforts rather than discovery —
// `supportedModels()` never reports it. Idempotent: augmenting an
// already-augmented ladder is a no-op.
export function withClaudeUltracodeTier(efforts) {
  const levels = (Array.isArray(efforts) ? efforts : []).map(normalizeEffort).filter(Boolean);
  if (!levels.includes('xhigh') || levels.includes(CLAUDE_ULTRACODE_EFFORT)) return levels;
  return [...levels, CLAUDE_ULTRACODE_EFFORT];
}

function normalizeEffort(value) {
  return String(value || '').trim().toLowerCase();
}

function effortsForModel(effortsByModel, model) {
  const key = normalizeEffort(model);
  if (!key || !effortsByModel || typeof effortsByModel !== 'object') return null;
  const efforts = effortsByModel[key];
  return Array.isArray(efforts) ? efforts.map(normalizeEffort).filter(Boolean) : null;
}

// Returns the tiers a provider/model pair accepts, or null when the tiers are
// unknown. null is not "no reasoning": Cursor models that predate effort
// discovery must pass the request through so the worker can validate it against
// the live model params instead of the relay silently disabling thinking.
export function supportedReasoningEffortsForProviderModel({
  providerType = '',
  model = '',
  cursorSettings = null,
  claudeSettings = null,
  claudeApiSettings = null,
  grokSettings = null,
  // gemini-plan's saved settings (agy's last model list).
  geminiPlanSettings = null,
  reasoningByModel = null,
} = {}) {
  const provider = normalizeEffort(providerType);
  if (provider === 'cursor') return effortsForModel(cursorSettings?.effortsByModel, model);
  if (provider === 'claude') {
    return effortsForModel(claudeSettings?.effortsByModel, model) || [...DEFAULT_CLAUDE_REASONING_EFFORTS];
  }
  // Claude API runs the same CLI as Claude: its levels are the Claude
  // provider's (Ultracode included), narrowed by what Anthropic's model list
  // says about the model (claude-api-settings-service.mjs).
  if (provider === 'claude-api') {
    return effortsForModel(claudeApiSettings?.effortsByModel, model)
      || effortsForModel(claudeSettings?.effortsByModel, model)
      || [...DEFAULT_CLAUDE_REASONING_EFFORTS];
  }
  if (provider === 'grok') {
    return effortsForModel(grokSettings?.effortsByModel, model) || [...DEFAULT_GROK_REASONING_EFFORTS];
  }
  // A cloud session takes no effort choice: the only tier is the default one.
  if (provider === 'claude-cloud') return [...CLAUDE_CLOUD_REASONING_EFFORTS];
  // Qwen Image has no quality or effort: none, as for a cloud session.
  if (provider === 'qwen') return ['none'];
  // gemini-plan: the efforts agy listed for the model (its ids carry them);
  // unknown (null) before agy listed any, and the worker picks the nearest.
  if (provider === 'gemini-plan') return geminiPlanEffortsForModel(model, geminiPlanSettings);
  // DeepSeek's levels are the same for every model it serves.
  if (provider === 'deepseek') return [...DEEPSEEK_REASONING_EFFORTS];
  // A bridge provider (openai-api): its model table's levels; Codex takes
  // openai-api's table, and so does codex-plan here (its account's list is
  // the message path's, codex-provider.mjs).
  const bridgeEfforts = modelBridgeModelEfforts(provider === 'openai-codex' || provider === 'codex-plan' ? 'openai-api' : provider, model);
  if (bridgeEfforts) return bridgeEfforts;
  if (provider === 'openai' || provider === 'openai-image') {
    const efforts = openAIReasoningEffortsForModel(model);
    return Array.isArray(efforts) && efforts.length ? efforts.map(normalizeEffort).filter(Boolean) : null;
  }
  return effortsForModel(reasoningByModel, model);
}

// Mirrors the per-turn rules on the message path so a New Chat selection and
// the first send agree: a supported tier is kept, an unsupported one clamps to
// the provider's off-switch, an unstated one takes the provider default, and an
// unknown tier list passes through.
//
// `strict` reproduces the one provider that refuses rather than clamps: OpenAI
// answers an unsupported effort with a 400, so bootstrap must not store a value
// the first send would reject.
//
// `defaultEffort` replaces the off-switch as the answer to an unstated effort
// (DeepSeek thinks at `high` unless told otherwise), and `aliasFor` maps a
// request into the provider's own levels before it is checked.
export function resolveProviderReasoningEffort({
  requestedEffort = '',
  supportedEfforts = null,
  strict = false,
  defaultEffort = '',
  aliasFor = null,
} = {}) {
  const raw = normalizeEffort(requestedEffort);
  const requested = raw && typeof aliasFor === 'function' ? (normalizeEffort(aliasFor(raw)) || raw) : raw;
  const supported = Array.isArray(supportedEfforts)
    ? supportedEfforts.map(normalizeEffort).filter(Boolean)
    : null;
  if (!supported) return { ok: true, effort: requested, supported: [] };
  const providerDefault = supported.includes('none') ? 'none' : (supported[0] || '');
  const preferredDefault = normalizeEffort(defaultEffort);
  if (!requested) {
    return { ok: true, effort: supported.includes(preferredDefault) ? preferredDefault : providerDefault, supported };
  }
  if (supported.includes(requested)) return { ok: true, effort: requested, supported };
  if (strict) {
    return {
      ok: false,
      effort: '',
      supported,
      error: `Reasoning effort "${requested}" is not supported`,
    };
  }
  return { ok: true, effort: providerDefault, supported };
}
