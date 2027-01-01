// The image part of a send (POST /api/message) that is not OpenAI's alone:
// a Qwen Image chat's model, options and cap, and the OpenAI send whose
// preset holds a size only Qwen takes. messages-intake-routes.mjs calls
// these; they read nothing and store nothing themselves.
//
// A Qwen turn's options are layered like an OpenAI turn's: the session's
// defaults, then the preset the turn names, then the turn's own. The
// presets are written in OpenAI's terms; presetValuesForProvider leaves out
// what Qwen does not take and says so (the note goes into the reply).
import {
  QWEN_IMAGE_DEFAULT_MODEL,
  QWEN_IMAGE_MODELS,
  QWEN_IMAGE_OPTION_KEYS,
  checkQwenImageSize,
  isQwenImageModelId,
  normalizeQwenImageOptions,
} from '../../shared/qwen-image-options.mjs';
import { QWEN_PROVIDER_LABEL, QWEN_PROVIDER_TYPE } from '../../shared/qwen-image.mjs';
import { QWEN_IMAGE_CAP_PLACE as QWEN_IMAGE_SETTINGS_PLACE, QWEN_IMAGE_DAILY_CAP_REACHED_CODE } from '../../shared/qwen-image-spend.mjs';
import { checkOpenAIImageSize, openAIImageModelFamily } from '../../shared/openai-image-options.mjs';
import { presetValuesForProvider } from '../../shared/openai-image-presets.mjs';

export const QWEN_IMAGE_MODEL_REQUIRED_CODE = 'QWEN_IMAGE_MODEL_REQUIRED';
export const QWEN_REQUIRES_NEW_CONVERSATION_CODE = 'QWEN_REQUIRES_NEW_CONVERSATION';

const isEmpty = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/** Whether `providerType` (a session's, or a request's) is Qwen Image. */
export function isQwenProviderType(providerType) {
  return String(providerType || '').trim().toLowerCase() === QWEN_PROVIDER_TYPE;
}

export const QWEN_NOT_CONFIGURED_CODE = 'QWEN_NOT_CONFIGURED';

/**
 * Why a new Qwen Image chat cannot start (the twin of OPENAI_NOT_CONFIGURED),
 * or null: Qwen switched off, or no key or workspace saved. Read from the
 * settings service; a service that throws or is missing refuses too.
 */
export function qwenBootstrapRefusal(qwenSettingsService) {
  let settings = null;
  try { settings = qwenSettingsService?.getSettings?.() || null; } catch { settings = null; }
  if (settings?.enabled === true) return null;
  const error = settings?.ready === true
    ? `${QWEN_PROVIDER_LABEL} is switched off for new conversations (${QWEN_IMAGE_SETTINGS_PLACE}).`
    : settings?.configured === true
    ? `${QWEN_PROVIDER_LABEL} has no workspace id saved (${QWEN_IMAGE_SETTINGS_PLACE}).`
    : `${QWEN_PROVIDER_LABEL} API key is not configured (${QWEN_IMAGE_SETTINGS_PLACE}).`;
  return { ok: false, error, code: QWEN_NOT_CONFIGURED_CODE };
}

/** The refusal of a model Qwen Image does not serve. */
export function qwenImageModelRequiredRefusal(model = '') {
  const shown = String(model || '').trim().slice(0, 80);
  return {
    error: `A ${QWEN_PROVIDER_LABEL} chat only makes images: name ${QWEN_IMAGE_MODELS.join(', ')}${shown ? `, not ${shown}` : ''}. Nothing was sent.`,
    code: QWEN_IMAGE_MODEL_REQUIRED_CODE,
    supportedModels: [...QWEN_IMAGE_MODELS],
  };
}

/**
 * The model of a send to a Qwen chat: the one named (a Qwen image model, or
 * "auto"), else the session's own, else the default. Shaped like the other
 * providers' model resolutions; a named model Qwen lacks is `ok: false` with
 * the refusal.
 */
export function resolveQwenIntakeModel({ requested = '', sessionModel = '' } = {}) {
  const named = String(requested || '').trim();
  if (named && named.toLowerCase() !== 'auto' && !isQwenImageModelId(named)) {
    return { ok: false, refusal: qwenImageModelRequiredRefusal(named) };
  }
  const own = String(sessionModel || '').trim();
  const model = (named && named.toLowerCase() !== 'auto' ? named : '')
    || (isQwenImageModelId(own) ? own : '')
    || QWEN_IMAGE_DEFAULT_MODEL;
  return { ok: true, model, modelVariantId: model, reasoningEffort: null, error: null };
}

/** The size a Qwen send names in its context tier (the composer's field), or 'auto'. */
export function qwenContextTierSize(contextTier = '') {
  const text = String(contextTier || '').trim().toLowerCase();
  if (!text || text === 'default' || text === 'long_context') return 'auto';
  const checked = checkQwenImageSize(text);
  return checked.error ? null : checked.size;
}

function qwenFields(source) {
  const own = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  const kept = {};
  for (const key of QWEN_IMAGE_OPTION_KEYS) {
    if (!isEmpty(own[key])) kept[key] = own[key];
  }
  return kept;
}

/**
 * A Qwen turn's image options: `{ ok: true, imageOptions, notes }` or
 * `{ ok: false, error }` (a refusal for what an agent sent).
 * - `ownInput`: the turn's `image` without its preset name;
 * - `preset`: findOpenAIImagePreset's answer ({ values, name });
 * - `sessionDefaults`: the session's stored defaults (OpenAI-only fields in
 *   them are left out without a word: they were not chosen for this turn);
 * - `fieldSize`: the size the composer named in the context tier, or '';
 * - `edit` / `inputImages`: what this turn is (an edit of a generated image,
 *   how many reference images it has). Set after the caller's own fields,
 *   so a turn's `{ edit: true }` cannot ask for a consistent edit with no
 *   image to edit.
 * - `strict`: refuse what fails (an agent's send); else the composer's
 *   choice goes on with what passes.
 */
export function resolveQwenIntakeImageOptions({
  ownInput = null,
  preset = { values: {}, name: '' },
  sessionDefaults = {},
  fieldSize = '',
  remote = false,
  model = QWEN_IMAGE_DEFAULT_MODEL,
  edit = false,
  inputImages = 0,
  strict = false,
} = {}) {
  if (ownInput !== undefined && ownInput !== null && (typeof ownInput !== 'object' || Array.isArray(ownInput))) {
    return { ok: false, error: `image must be an object with any of: ${QWEN_IMAGE_OPTION_KEYS.join(', ')}` };
  }
  const turn = { ...(ownInput || {}), edit: edit === true, inputImages: Number(inputImages) || 0 };
  const own = normalizeQwenImageOptions(turn, { model });
  if (!own.ok) return { ok: false, error: own.error };
  const fromPreset = presetValuesForProvider(preset?.values || {}, QWEN_PROVIDER_TYPE, { name: preset?.name || '' });
  const defaults = presetValuesForProvider(sessionDefaults || {}, QWEN_PROVIDER_TYPE).values;
  const field = fieldSize && fieldSize !== 'auto' ? { size: fieldSize } : {};
  // As for OpenAI: an agent's fields count below the defaults and the
  // preset; the composer's win over them.
  const layers = remote
    ? [field, qwenFields(defaults), qwenFields(fromPreset.values), own.values]
    : [qwenFields(defaults), qwenFields(fromPreset.values), field, own.values];
  const merged = Object.assign({}, ...layers);
  const checked = normalizeQwenImageOptions({ ...merged, edit: edit === true, inputImages: Number(inputImages) || 0 }, { model });
  if (!checked.ok) {
    if (strict) return { ok: false, error: checked.error };
    return { ok: true, imageOptions: { count: 1, ...own.values }, notes: [...own.notes] };
  }
  const notes = [...(fromPreset.note ? [fromPreset.note] : []), ...checked.notes];
  return { ok: true, imageOptions: { count: 1, ...checked.values }, notes };
}

/** The Qwen cap check of a send: null, or `{ code, error }` to refuse with. */
export function qwenSendCapRefusal(qwenImageSpend) {
  if (!qwenImageSpend?.sendRefusal) {
    return { code: QWEN_IMAGE_DAILY_CAP_REACHED_CODE, error: 'The relay could not check the daily cap of Qwen images (no spend service). Nothing was sent.' };
  }
  try {
    return qwenImageSpend.sendRefusal() || null;
  } catch (error) {
    return { code: QWEN_IMAGE_DAILY_CAP_REACHED_CODE, error: `The relay could not check the daily cap of Qwen images (${error?.message || error}). Nothing was sent.` };
  }
}

/**
 * An OpenAI send whose preset holds a size the model does not take (a
 * Qwen-only size such as 1000x1000), while the turn names no size of its
 * own: the preset's size is left out and the reply says so. Answers
 * `{ values, note }`: the preset's values to layer, and the note ('' when
 * nothing was left out).
 */
export function openAIPresetValuesForModel(preset = {}, { model = '', turnNamesSize = false } = {}) {
  const values = preset?.values && typeof preset.values === 'object' ? preset.values : {};
  if (turnNamesSize || isEmpty(values.size)) return { values, note: '' };
  const family = openAIImageModelFamily(model);
  const checked = checkOpenAIImageSize(values.size, family, { model });
  if (!checked?.error) return { values, note: '' };
  const { size, ...rest } = values;
  const name = String(preset?.name || '').trim().slice(0, 60);
  return {
    values: rest,
    note: `${name ? `Preset "${name}"` : 'The preset'} was applied without size ${size}: ${String(model || 'this model').slice(0, 80)} does not take it (${checked.error}).`,
  };
}
