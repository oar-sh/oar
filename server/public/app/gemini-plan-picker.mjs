// The picker's view of Gemini on the Google AI plan (gemini-plan). agy's
// model ids carry the effort as a suffix (`<base>-high`): New Chat shows the
// base model, and the efforts agy lists for it in the effort row. The worker
// joins them back. A page copy of the worker's split
// (server/gemini-plan-worker/gemini-plan-models.mjs; the test compares).

export const GEMINI_PLAN_PROVIDER = 'gemini-plan';
export const GEMINI_PLAN_PICKER_LABEL = 'Antigravity (Google AI plan)'; // i18n-ignore: provider name
export const GEMINI_PLAN_PICKER_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

const SUFFIX = new RegExp(`^(.+)-(${GEMINI_PLAN_PICKER_EFFORTS.join('|')})$`, 'i');
const NAME_SUFFIX = /\s*\((?:low|medium|high|xhigh)\)\s*$/i;

/** `{ base, effort }` of an agy model id; effort '' without a known suffix. */
export function splitGeminiPlanPickerId(modelId) {
  const id = String(modelId || '').trim();
  const match = SUFFIX.exec(id);
  if (!match) return { base: id, effort: '' };
  return { base: match[1], effort: match[2].toLowerCase() };
}

// The settings payload's models (the enabled ones): [{ modelId, name }].
function listedModels(settings) {
  return (Array.isArray(settings?.models) ? settings.models : [])
    .map((entry) => ({ id: String(entry?.modelId || entry?.id || entry || '').trim(), name: String(entry?.name || '').trim() }))
    .filter((entry) => entry.id);
}

/** Whether New Chat lists the provider: switched on and agy found and verified. */
export function geminiPlanListed(settings) {
  return settings?.enabled === true && settings?.agy?.state === 'ok';
}

/** The base models, in agy's order: [{ value, label }]. */
export function geminiPlanPickerModels(settings) {
  const bases = new Map();
  for (const entry of listedModels(settings)) {
    const { base } = splitGeminiPlanPickerId(entry.id);
    if (!bases.has(base)) bases.set(base, { value: base, label: (entry.name || base).replace(NAME_SUFFIX, '') || base });
  }
  return [...bases.values()];
}

/** The efforts agy lists for a base model (or a full id's base), in order. */
export function geminiPlanPickerEfforts(settings, modelId) {
  const base = splitGeminiPlanPickerId(modelId).base.toLowerCase();
  if (!base) return [];
  const efforts = new Set(listedModels(settings)
    .map((entry) => splitGeminiPlanPickerId(entry.id))
    .filter((entry) => entry.base.toLowerCase() === base && entry.effort)
    .map((entry) => entry.effort));
  return GEMINI_PLAN_PICKER_EFFORTS.filter((effort) => efforts.has(effort));
}
