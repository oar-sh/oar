// Image presets: named bundles of image options (size, quality, count,
// output format, background). A built-in set, and the owner's own, stored
// relay-wide in app_settings. A turn's options are layered: the session's
// defaults, then a preset, then the turn's own fields; the merged result is
// what the validator checks (validateOpenAIImageOptions with the model).
//
// SDK-free and side-effect free: imported by the server and the session
// workers (the browser keeps a tested copy, as for the options).

import { OPENAI_IMAGE_OPTION_KEYS, imageOptionsForProvider, validateOpenAIImageOptions } from './openai-image-options.mjs';
import { QWEN_PROVIDER_LABEL, QWEN_PROVIDER_TYPE } from './qwen-image.mjs';
import { checkQwenImageSize } from './qwen-image-options.mjs';

export const OPENAI_IMAGE_PRESETS_SETTING_KEY = 'openai_image_presets';

export const OPENAI_IMAGE_PRESET_LIMITS = Object.freeze({
  // Own presets one relay keeps, a name's characters, and the stored JSON.
  ownMax: 30,
  nameChars: 40,
  storedBytesMax: 8 * 1024,
});

// The relay refuses a preset name it does not know, or an own preset that
// breaks the rules (a built-in's name, too many, too long), with this code.
export const OPENAI_IMAGE_PRESET_REFUSED_CODE = 'OPENAI_IMAGE_PRESET_REFUSED';

export const OPENAI_IMAGE_BUILTIN_PRESETS = Object.freeze([
  Object.freeze({ name: 'Draft square', size: '1024x1024', quality: 'low' }),
  Object.freeze({ name: 'Photo landscape', size: '1536x1024', quality: 'medium' }),
  Object.freeze({ name: 'Portrait', size: '1024x1536', quality: 'medium' }),
  Object.freeze({ name: 'Wallpaper 4K', size: '3840x2160', quality: 'high' }),
  Object.freeze({ name: 'Sticker', size: '1024x1024', quality: 'medium', output_format: 'png', background: 'transparent' }),
]);

// Control characters, and the invisible ones that make two names look alike.
const HIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f­؜᠎​-‏‪-‮⁠-⁤⁦-⁯﻿]/u;

/**
 * A preset name as shown: NFC, trimmed, runs of white space as one space;
 * or `{ error }` for an empty, too long or hidden-character name.
 */
export function cleanOpenAIImagePresetName(value) {
  if (typeof value !== 'string') return { error: 'a preset name must be text' };
  const normalized = value.normalize('NFC');
  if (HIDDEN_CHARACTERS.test(normalized)) return { error: 'a preset name may not hold control or invisible characters' };
  const name = normalized.trim().replace(/\s+/gu, ' ');
  if (!name) return { error: 'a preset name may not be empty' };
  // "." and ".." would be path steps in the preset's URL (DELETE …/:name).
  if (/^\.+$/.test(name)) return { error: 'a preset name may not be dots alone' };
  if ([...name].length > OPENAI_IMAGE_PRESET_LIMITS.nameChars) {
    return { error: `a preset name has at most ${OPENAI_IMAGE_PRESET_LIMITS.nameChars} characters` };
  }
  return { name };
}

/** The one key a name is saved and looked up by: the clean name, lower-cased. */
export function openAIImagePresetKey(value) {
  const cleaned = cleanOpenAIImagePresetName(value);
  return cleaned.error ? '' : cleaned.name.toLowerCase();
}

function presetValues(preset) {
  const values = {};
  for (const key of OPENAI_IMAGE_OPTION_KEYS) {
    if (preset?.[key] !== undefined && preset?.[key] !== null && preset?.[key] !== '') values[key] = preset[key];
  }
  return values;
}

/**
 * An own preset as the owner saves it, checked without a model (a preset
 * serves any image session; its use is checked against the session's
 * model): `{ ok:true, preset:{ name, ...values } }` or `{ ok:false, error }`.
 */
export function validateOwnOpenAIImagePreset(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'a preset is an object with a name and image options' };
  const cleaned = cleanOpenAIImagePresetName(input.name);
  if (cleaned.error) return { ok: false, error: cleaned.error };
  const key = cleaned.name.toLowerCase();
  if (OPENAI_IMAGE_BUILTIN_PRESETS.some((preset) => preset.name.toLowerCase() === key)) {
    return { ok: false, error: `"${cleaned.name}" is a built-in preset; pick another name` };
  }
  const { name: _name, ...rest } = input;
  // A size Qwen Image takes (its area and aspect rules) is kept although
  // gpt-image would refuse it: a preset saved in a Qwen chat, e.g. 1000x1000.
  const qwenSize = rest.size === undefined ? null : qwenOnlyPresetSize(rest.size);
  if (qwenSize) delete rest.size;
  const checked = validateOpenAIImageOptions(rest, { field: 'preset' });
  if (!checked.ok) return { ok: false, error: checked.error };
  const values = qwenSize ? { size: qwenSize, ...checked.values } : checked.values;
  if (!Object.keys(values).length) return { ok: false, error: `a preset needs at least one of: ${OPENAI_IMAGE_OPTION_KEYS.join(', ')}` };
  return { ok: true, preset: { name: cleaned.name, ...values } };
}

// The size, as WxH, when the model-less OpenAI check refuses it and Qwen's
// rules take it; else null (the OpenAI check then has the last word).
function qwenOnlyPresetSize(size) {
  if (validateOpenAIImageOptions({ size }, { field: 'preset' }).ok) return null;
  const qwen = checkQwenImageSize(size);
  return qwen.error || qwen.size === 'auto' ? null : qwen.size;
}

/**
 * The owner's presets as stored (the app_settings JSON), the ones that still
 * pass the rules, in their order; anything else is dropped.
 */
export function parseOwnOpenAIImagePresets(stored) {
  let list = stored;
  if (typeof stored === 'string') {
    try { list = JSON.parse(stored); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const presets = [];
  for (const entry of list) {
    const checked = validateOwnOpenAIImagePreset(entry);
    if (!checked.ok) continue;
    const key = checked.preset.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    presets.push(checked.preset);
    if (presets.length >= OPENAI_IMAGE_PRESET_LIMITS.ownMax) break;
  }
  return presets;
}

/** Built-ins first (`builtIn: true`), then the owner's. */
export function listOpenAIImagePresets(ownPresets = []) {
  return [
    ...OPENAI_IMAGE_BUILTIN_PRESETS.map((preset) => ({ ...preset, builtIn: true })),
    ...(Array.isArray(ownPresets) ? ownPresets : []).map((preset) => ({ ...preset, builtIn: false })),
  ];
}

/**
 * The preset a turn names, by its key: `{ ok:true, values }` (the options
 * alone), `{ ok:true, values:{} }` for no name, or `{ ok:false, error }` for
 * a name the relay does not know, with the names it has.
 */
export function findOpenAIImagePreset(name, ownPresets = []) {
  if (name === undefined || name === null || (typeof name === 'string' && !name.trim())) return { ok: true, values: {} };
  const key = openAIImagePresetKey(name);
  const all = listOpenAIImagePresets(ownPresets);
  const found = key ? all.find((preset) => preset.name.toLowerCase() === key) : null;
  if (!found) {
    return { ok: false, error: `no image preset "${String(name).slice(0, 60)}" here; presets: ${all.map((preset) => preset.name).join(', ')}` };
  }
  return { ok: true, values: presetValues(found), name: found.name };
}

/**
 * A preset's values for a session of `provider`. The presets are written in
 * OpenAI's terms; a field the provider lacks (Qwen: quality, a webp or jpeg
 * format, a size outside its limits) is left out, and `note` says so for the
 * reply. `{ values, dropped, note }`: `dropped` lists "quality high"-style
 * entries; `note` is '' when nothing was dropped. OpenAI's values pass as
 * they are (the turn's validator checks them against the model).
 */
export function presetValuesForProvider(values, provider = 'openai', { name = '' } = {}) {
  const own = values && typeof values === 'object' && !Array.isArray(values) ? values : {};
  const rules = imageOptionsForProvider(provider);
  if (!rules || rules.provider === 'openai') return { values: { ...own }, dropped: [], note: '' };
  const kept = {};
  const dropped = [];
  for (const [key, value] of Object.entries(own)) {
    if (value === undefined || value === null || value === '') continue;
    const checked = rules.validate({ [key]: value }, { field: 'preset' });
    const clean = checked.ok ? checked.values[key] : undefined;
    if (clean === undefined) {
      // A no-op for the provider (quality auto, format png): nothing to say.
      if (checked.ok) continue;
      dropped.push(`${key === 'output_format' ? 'format' : key} ${value}`);
      continue;
    }
    kept[key] = clean;
  }
  const label = rules.provider === QWEN_PROVIDER_TYPE ? QWEN_PROVIDER_LABEL : rules.provider;
  const shown = String(name || '').trim().slice(0, 60);
  const note = dropped.length
    ? `${shown ? `Preset "${shown}"` : 'The preset'} was applied without ${dropped.join(', ')}: ${label} does not take ${dropped.length === 1 ? 'it' : 'them'}.`
    : '';
  return { values: kept, dropped, note };
}

/**
 * Splits a turn's `image` into the preset it names and its own fields (the
 * validator takes no `preset` key): `{ preset, own }`.
 */
export function splitOpenAIImagePreset(image) {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return { preset: null, own: image };
  const { preset = null, ...own } = image;
  return { preset, own };
}

/**
 * The stored list after one change, for the server to write in the same
 * transaction it read in: `{ ok:true, presets }` or `{ ok:false, error }`.
 * `op` is 'put' (add, or replace one of that name only with `replace`) or
 * 'delete'.
 */
export function applyOwnOpenAIImagePresetChange(ownPresets, { op, preset = null, name = '', replace = false } = {}) {
  const list = Array.isArray(ownPresets) ? [...ownPresets] : [];
  if (op === 'delete') {
    const key = openAIImagePresetKey(name);
    if (OPENAI_IMAGE_BUILTIN_PRESETS.some((entry) => entry.name.toLowerCase() === key)) return { ok: false, error: 'a built-in preset cannot be deleted' };
    const index = list.findIndex((entry) => entry.name.toLowerCase() === key);
    if (index < 0) return { ok: false, error: `no own preset "${String(name).slice(0, 60)}"` };
    list.splice(index, 1);
    return { ok: true, presets: list };
  }
  if (op !== 'put') return { ok: false, error: 'op must be put or delete' };
  const checked = validateOwnOpenAIImagePreset(preset);
  if (!checked.ok) return checked;
  const key = checked.preset.name.toLowerCase();
  const index = list.findIndex((entry) => entry.name.toLowerCase() === key);
  if (index >= 0 && !replace) return { ok: false, error: `a preset "${list[index].name}" exists; save with replace to change it` };
  if (index >= 0) list[index] = checked.preset;
  else if (list.length >= OPENAI_IMAGE_PRESET_LIMITS.ownMax) return { ok: false, error: `at most ${OPENAI_IMAGE_PRESET_LIMITS.ownMax} own presets` };
  else list.push(checked.preset);
  if (new TextEncoder().encode(JSON.stringify(list)).length > OPENAI_IMAGE_PRESET_LIMITS.storedBytesMax) {
    return { ok: false, error: `the presets would take more than ${OPENAI_IMAGE_PRESET_LIMITS.storedBytesMax} bytes` };
  }
  return { ok: true, presets: list };
}
