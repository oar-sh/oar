import { geminiPlanModelNeedsTelemetry } from './agy-host-interface.mjs';

/**
 * agy's model ids carry the effort as a suffix (`<base>-high`). OAR shows the
 * base model with an effort chip and joins them back for agy. An id without
 * a known suffix is a model of its own, with no effort.
 */
export const GEMINI_PLAN_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

const SUFFIX = new RegExp(`^(.+)-(${GEMINI_PLAN_EFFORTS.join('|')})$`, 'i');
const NAME_SUFFIX = /\s*\((?:low|medium|high|xhigh)\)\s*$/i;

/** `{ base, effort }` of a model id; effort '' when the id has no known suffix. */
export function splitGeminiPlanModelId(modelId) {
  const id = String(modelId || '').trim();
  const match = SUFFIX.exec(id);
  if (!match) return { base: id, effort: '' };
  return { base: match[1], effort: match[2].toLowerCase() };
}

/**
 * The agy id for a base model and an effort, picked from the ids agy listed
 * when it listed any: an effort that model does not offer falls back to the
 * id it does offer (the requested effort's nearest, else the first).
 */
export function joinGeminiPlanModelId(base, effort = '', availableIds = []) {
  const baseId = String(base || '').trim();
  const level = String(effort || '').trim().toLowerCase();
  if (!baseId) return '';
  const ids = (Array.isArray(availableIds) ? availableIds : []).map((id) => String(id || '').trim()).filter(Boolean);
  // A full id given as the base stays as it is.
  if (ids.includes(baseId)) return baseId;
  const wanted = GEMINI_PLAN_EFFORTS.includes(level) ? `${baseId}-${level}` : baseId;
  if (!ids.length) return wanted;
  if (ids.includes(wanted)) return wanted;
  const siblings = ids.filter((id) => splitGeminiPlanModelId(id).base === baseId);
  if (!siblings.length) return wanted;
  const rank = (id) => GEMINI_PLAN_EFFORTS.indexOf(splitGeminiPlanModelId(id).effort);
  const target = GEMINI_PLAN_EFFORTS.indexOf(level);
  if (target < 0) return siblings[0];
  return siblings.slice().sort((a, b) => Math.abs(rank(a) - target) - Math.abs(rank(b) - target))[0];
}

/**
 * The model list of a session/new or session/load result, without the models
 * that need telemetry:
 * `{ models: [{ id, name, base, effort }], bases: [{ base, name, efforts }], currentModelId }`.
 */
export function extractGeminiPlanModels(result = null) {
  const state = result?.models && typeof result.models === 'object' ? result.models : {};
  const available = Array.isArray(state.availableModels) ? state.availableModels : [];
  const models = [];
  const bases = new Map();
  const current = String(state.currentModelId || '').trim();
  for (const entry of available) {
    const id = String(typeof entry === 'string' ? entry : (entry?.modelId || entry?.id || '')).trim();
    if (!id) continue;
    const name = String(entry?.name || id).trim();
    // A model that needs agy's telemetry on is never offered (OAR runs agy
    // with --disable-telemetry).
    if (geminiPlanModelNeedsTelemetry({ modelId: id, name })) continue;
    const { base, effort } = splitGeminiPlanModelId(id);
    models.push({ id, name, base, effort });
    if (!bases.has(base)) bases.set(base, { base, name: name.replace(NAME_SUFFIX, '') || base, efforts: [] });
    if (effort && !bases.get(base).efforts.includes(effort)) bases.get(base).efforts.push(effort);
  }
  for (const entry of bases.values()) {
    entry.efforts.sort((a, b) => GEMINI_PLAN_EFFORTS.indexOf(a) - GEMINI_PLAN_EFFORTS.indexOf(b));
  }
  return {
    models,
    bases: [...bases.values()],
    // agy's current model is not offered when its entry is refused.
    currentModelId: geminiPlanModelNeedsTelemetry(current, available) ? '' : current,
  };
}

/**
 * How to switch the model of an open session, from what session/new
 * advertised: `{ method, params }` for ACP `session/set_model`, else for the
 * `model` config option (`session/set_config_option`), else null.
 */
export function modelSwitchCall(sessionId, modelId, result = null) {
  const id = String(modelId || '').trim();
  if (!id || !sessionId) return null;
  if (result?.models && typeof result.models === 'object') {
    return { method: 'session/set_model', params: { sessionId, modelId: id } };
  }
  const options = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const option = options.find((entry) => String(entry?.id || '').toLowerCase() === 'model'
    || String(entry?.category || '').toLowerCase() === 'model');
  if (option) return { method: 'session/set_config_option', params: { sessionId, configId: String(option.id), value: id } };
  return null;
}
