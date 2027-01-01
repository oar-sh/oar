// relay_tool's image parts (shared/remote-relay-contract.mjs imports this and
// re-exports what others read): the `images` and `image` fields of send,
// create_session and update_session, the image path check, the per-provider
// checks of an image session's options, and the version gate for a paired
// relay that predates Qwen Image.
//
// Two providers make images: an OpenAI session on a gpt-image or dall-e model
// and a Qwen Image session (provider `qwen`). When the call names the
// provider (create_session, or the target's own route that knows its
// session), the options are checked against that provider; when it does not
// (send, update_session on this side), they pass when one of the two takes
// them all, and the target checks them against its session.
//
// SDK-free and side-effect free, like the contract.

import {
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_LIMITS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  isImageModelForProvider,
  validateOpenAIImageOptions,
} from './openai-image-options.mjs';
import {
  OPENAI_IMAGE_BUILTIN_PRESETS,
  OPENAI_IMAGE_PRESET_LIMITS,
  cleanOpenAIImagePresetName,
  splitOpenAIImagePreset,
} from './openai-image-presets.mjs';
import {
  QWEN_IMAGE_LIMITS,
  QWEN_IMAGE_MODELS,
  QWEN_IMAGE_PROMPT_EXTEND_MODES,
  QWEN_IMAGE_REFUSED_OPTION_KEYS,
  QWEN_IMAGE_SEED_MAX,
  normalizeQwenImageOptions,
} from './qwen-image-options.mjs';

// The provider of OpenAI image sessions (gpt-image-*, dall-e-*).
export const REMOTE_RELAY_IMAGE_PROVIDER = 'openai';
export const REMOTE_RELAY_QWEN_PROVIDER = 'qwen';
// The providers whose sessions take images and image.
export const REMOTE_RELAY_IMAGE_PROVIDERS = Object.freeze([REMOTE_RELAY_IMAGE_PROVIDER, REMOTE_RELAY_QWEN_PROVIDER]);
// How many images one send or create_session carries, per provider.
export const REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER = Object.freeze({
  [REMOTE_RELAY_IMAGE_PROVIDER]: OPENAI_IMAGE_LIMITS.inputImagesMax,
  [REMOTE_RELAY_QWEN_PROVIDER]: QWEN_IMAGE_LIMITS.inputImagesMax,
});
// The most any image session takes: the schema's bound, and the check when
// the call does not name the provider (the target checks its session's).
export const REMOTE_RELAY_IMAGES_MAX = Math.max(...Object.values(REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER));
export const REMOTE_RELAY_IMAGE_PATH_MAX_CHARS = 4096;
// The image options only a Qwen Image session takes.
export const REMOTE_RELAY_QWEN_IMAGE_FIELDS = Object.freeze(['prompt_extend_mode', 'seed']);
export const REMOTE_RELAY_PROMPT_EXTEND_MODES = QWEN_IMAGE_PROMPT_EXTEND_MODES;
export const REMOTE_RELAY_IMAGE_OUTPUT_FORMATS = OPENAI_IMAGE_OUTPUT_FORMATS;
export const REMOTE_RELAY_IMAGE_BACKGROUNDS = OPENAI_IMAGE_BACKGROUNDS;
// The first OAR that takes provider qwen and the Qwen image fields over
// relay_tool; its identity says so with remoteRelays.qwenImages.
export const REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION = '0.9.53-RC3';

const MB = 1024 * 1024;
const PROVIDER_LABELS = Object.freeze({ openai: 'an OpenAI image session', qwen: 'a Qwen Image session' });

/** How many images a session of `provider` takes in one turn; the widest for an unknown one. */
export function remoteRelayImagesMax(provider = '') {
  const id = String(provider || '').trim().toLowerCase();
  return Object.hasOwn(REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER, id) ? REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER[id] : REMOTE_RELAY_IMAGES_MAX;
}

export const REMOTE_RELAY_IMAGE_TOOL_DESCRIPTION =
  'Image sessions (provider "openai" with a gpt-image or dall-e model, or provider "qwen" with a Qwen Image model): send and create_session take images (absolute paths '
  + 'on the target relay to edit or work from) and image {size, quality, count, output_format, background, prompt_extend_mode, seed, preset} for that turn '
  + '(preset: a name relay_info lists in imagePresets; the fields named win over it); '
  + 'update_session image sets the session\'s defaults. Their replies list images [{path, width, height, mime}] (absolute paths '
  + 'on that relay, which a later send can attach) with a line on size and model; a failed image call is not repeated more than once. ';

// The images and image fields of the tool's JSON schema.
export const REMOTE_RELAY_IMAGE_TOOL_PROPERTIES = Object.freeze({
  images: {
    type: 'array',
    items: { type: 'string' },
    maxItems: REMOTE_RELAY_IMAGES_MAX,
    description: 'send / create_session to an image session: absolute paths of image files on the target relay that the model edits or works from, '
      + `with text as the instruction. OpenAI (a gpt-image or dall-e model): up to ${REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER.openai}, PNG, JPEG or WebP, each at most ${OPENAI_IMAGE_LIMITS.inputImageBytesMax / MB} MB; `
      + `Qwen Image: up to ${REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER.qwen}, JPEG, PNG, BMP, TIFF, WebP or GIF, each at most ${QWEN_IMAGE_LIMITS.inputImageBytesMax / MB} MB. `
      + 'Allowed: files inside the target session\'s working directory, or images any session there '
      + 'generated (the paths its replies list). Refused for other models; a paired relay must run an OAR that takes them.',
  },
  image: {
    type: 'object',
    properties: {
      size: { type: 'string', description: '"auto" or WIDTHxHEIGHT, e.g. 1536x1024. gpt-image takes both edges multiples of 16, the longer at most 3840, at most 3840x2160 pixels (gpt-image-2 and later: at least 655360 pixels, e.g. 1024x640), aspect 1:3 to 3:1; dall-e-3 1024x1024, 1792x1024 or 1024x1792; dall-e-2 256x256, 512x512 or 1024x1024. Qwen Image: 512x512 to 2048x2048 pixels in area, aspect 1:8 to 8:1.' },
      quality: { type: 'string', description: 'OpenAI only (refused for a Qwen Image session, which has none): gpt-image: auto, low, medium or high, and xhigh or max on the gpt-image 2.5 and 2.6 models (checked against the session\'s model); dall-e-3: standard or hd.' },
      count: { type: 'integer', minimum: 1, maximum: Math.max(OPENAI_IMAGE_LIMITS.countMax, QWEN_IMAGE_LIMITS.countMax), description: `Images per turn, 1 to ${OPENAI_IMAGE_LIMITS.countMax} (dall-e-3: 1; Qwen Image: 1 to ${QWEN_IMAGE_LIMITS.countMax}). Default 1.` },
      output_format: { type: 'string', enum: [...OPENAI_IMAGE_OUTPUT_FORMATS], description: 'gpt-image only: png (default), webp or jpeg. Refused for a Qwen Image session (PNG only).' },
      background: { type: 'string', enum: [...OPENAI_IMAGE_BACKGROUNDS], description: 'gpt-image and Qwen Image: auto (default), transparent (gpt-image: png or webp; Qwen Image: no consistent edit that turn) or opaque.' },
      prompt_extend_mode: { type: 'string', enum: [...QWEN_IMAGE_PROMPT_EXTEND_MODES], description: 'Qwen Image only: how Qwen rewrites the prompt, direct (default) or agent (slower).' },
      seed: { type: 'integer', minimum: 0, maximum: QWEN_IMAGE_SEED_MAX, description: `Qwen Image only: a seed from 0 to ${QWEN_IMAGE_SEED_MAX} for repeatable results.` },
      preset: {
        type: 'string',
        maxLength: OPENAI_IMAGE_PRESET_LIMITS.nameChars,
        description: `send / create_session only: a named set of these options, e.g. ${OPENAI_IMAGE_BUILTIN_PRESETS.map((preset) => `"${preset.name}"`).join(', ')} `
          + '(the built-ins; relay_info lists imagePresets with the relay owner\'s own). It sits over the session\'s defaults, '
          + 'and the fields named next to it win over it. An unknown name is refused with the list; nothing is sent.',
      },
    },
    description: 'send / create_session: image options for that turn, over the session\'s defaults. update_session: the image '
      + 'session\'s defaults from now on (the fields named replace those defaults; no preset). On an OpenAI session auto, 1 and png set one back; '
      + 'a Qwen session takes size, count, background, prompt_extend_mode and seed, and refuses quality and output_format. '
      + 'Refused for a session whose model makes no images.',
  },
});

function refused(error) {
  return { ok: false, error };
}

function isEmpty(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function imageProviderOf(provider) {
  const id = String(provider || '').trim().toLowerCase();
  return REMOTE_RELAY_IMAGE_PROVIDERS.includes(id) ? id : '';
}

// Image paths are read on the target relay, whose platform this relay may not
// share: a POSIX path or a drive path (C:\ or C:/). Network and device paths
// (\\host\share, //host/share, \\?\, \\.\) are refused: merely touching one can
// open a connection that hands out the relay's credentials.
const ABSOLUTE_PATH_PATTERN = /^(?:\/(?!\/)|[A-Za-z]:[\\/])/;

/**
 * send / create_session's `images`: absolute paths, at most what `provider`'s
 * sessions take (the widest when it is not known), the same path named twice
 * kept once. A single text is one path. `{ ok, paths }` or `{ ok:false, error }`.
 */
export function readRemoteRelayImagePaths(value, { provider = '' } = {}) {
  if (value === undefined || value === null || value === '') return { ok: true, paths: [] };
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list)) return refused('images must be a list of absolute file paths on the target relay');
  const paths = [];
  for (const entry of list) {
    if (typeof entry !== 'string') return refused('images must be a list of absolute file paths on the target relay');
    const path = entry.trim();
    if (!path) continue;
    if (path.length > REMOTE_RELAY_IMAGE_PATH_MAX_CHARS || path.includes('\0')) return refused('images: a path is too long or not a path');
    if (!ABSOLUTE_PATH_PATTERN.test(path)) {
      return refused(`images: "${path.slice(0, 120)}" is not an absolute local path; give the full path on the target relay (no network paths)`);
    }
    if (!paths.includes(path)) paths.push(path);
  }
  const named = imageProviderOf(provider);
  const max = remoteRelayImagesMax(named);
  if (paths.length > max) {
    return refused(named
      ? `images takes at most ${max} paths for ${PROVIDER_LABELS[named]}`
      : `images takes at most ${max} paths (${PROVIDER_LABELS.openai} ${REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER.openai}, ${PROVIDER_LABELS.qwen} ${REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER.qwen})`);
  }
  return { ok: true, paths };
}

/**
 * A Qwen Image session's options: Qwen's own check, and `quality` and
 * `output_format` refused with the reason whenever they are named (Qwen has
 * no quality, and makes PNG only).
 */
function checkQwenOptions(own, field) {
  for (const key of QWEN_IMAGE_REFUSED_OPTION_KEYS) {
    if (isEmpty(own?.[key])) continue;
    return refused(key === 'quality'
      ? `${field}.quality: a Qwen Image session has no quality setting (the size sets the price tier); leave quality out`
      : `${field}.output_format: a Qwen Image session makes PNG only; leave output_format out`);
  }
  const checked = normalizeQwenImageOptions(own || {}, { field });
  return checked.ok ? { ok: true, values: checked.values } : refused(checked.error);
}

function checkOpenAIOptions(own, field) {
  const checked = validateOpenAIImageOptions(own, { field });
  return checked.ok ? { ok: true, values: checked.values } : refused(checked.error);
}

/**
 * Image options (without a preset) for `provider` ('openai', 'qwen'), or,
 * with no image provider named, for whichever of the two takes them all; the
 * refusal then is the one of the provider the fields point at (a Qwen-only
 * field: Qwen's, else OpenAI's words, as before Qwen).
 */
export function checkRemoteRelayImageOptions(own, { provider = '', field = 'image' } = {}) {
  if (own === undefined || own === null) return { ok: true, values: {} };
  const named = imageProviderOf(provider);
  if (named === REMOTE_RELAY_QWEN_PROVIDER) return checkQwenOptions(own, field);
  if (named === REMOTE_RELAY_IMAGE_PROVIDER) {
    const openai = checkOpenAIOptions(own, field);
    if (openai.ok || typeof own !== 'object' || Array.isArray(own)) return openai;
    const qwenOnly = REMOTE_RELAY_QWEN_IMAGE_FIELDS.filter((key) => !isEmpty(own[key]));
    return qwenOnly.length
      ? refused(`${openai.error} (${qwenOnly.join(' and ')}: ${PROVIDER_LABELS.qwen} only)`)
      : openai;
  }
  const openai = checkOpenAIOptions(own, field);
  if (openai.ok) return openai;
  if (typeof own !== 'object' || Array.isArray(own)) return openai;
  const qwen = checkQwenOptions(own, field);
  if (qwen.ok) return qwen;
  return REMOTE_RELAY_QWEN_IMAGE_FIELDS.some((key) => !isEmpty(own[key])) ? qwen : openai;
}

/**
 * send / create_session's `image`: the options as checkRemoteRelayImageOptions
 * reads them (without a model; the target checks them against its
 * session's), and `preset` as a clean name. Only its shape is checked here:
 * the target relay knows its presets and resolves the name.
 */
export function readRemoteRelayTurnImageOptions(value, { provider = '' } = {}) {
  const { preset, own } = splitOpenAIImagePreset(value);
  const checked = checkRemoteRelayImageOptions(own, { provider, field: 'image' });
  if (!checked.ok) return checked;
  if (preset === null || preset === undefined || (typeof preset === 'string' && !preset.trim())) {
    return { ok: true, values: checked.values };
  }
  const name = cleanOpenAIImagePresetName(preset);
  if (name.error) return refused(`image.preset: ${name.error}`);
  return { ok: true, values: { ...checked.values, preset: name.name } };
}

/**
 * update_session's `image`, an image session's defaults: no preset (it is a
 * turn's), and the fields checked as for `provider` (the target's session,
 * when its route checks them; none on this side).
 */
export function readRemoteRelayImageDefaults(value, { provider = '' } = {}) {
  const { preset, own } = splitOpenAIImagePreset(value);
  if (preset !== null && preset !== undefined && String(preset).trim() !== '') {
    return refused('image.preset: a preset is per turn (send, create_session); name its fields to set defaults');
  }
  return checkRemoteRelayImageOptions(own, { provider, field: 'image' });
}

/**
 * send / create_session's provider check: images and image need an image
 * provider. `action` 'send' names a Claude session's billing; there they
 * never go. null, or the refusal's text.
 */
export function remoteRelayImageProviderRefusal(action, provider, { images, image } = {}) {
  if (!provider || !(images || image)) return null;
  if (action === 'send') return 'images and image go to an image session (OpenAI or Qwen Image), not with provider (a Claude session\'s billing)';
  if (imageProviderOf(provider)) return null;
  return `images and image go with provider "${REMOTE_RELAY_IMAGE_PROVIDER}" and an image model (gpt-image-*, dall-e-*) or provider "${REMOTE_RELAY_QWEN_PROVIDER}" (${QWEN_IMAGE_MODELS.join(', ')}), not provider "${provider}"`;
}

/**
 * create_session once the provider and the model are settled (the
 * dispatcher, this session's provider when none was named): null, or why the
 * images and image cannot go to that session.
 */
export function createSessionImageRefusal({ provider = '', model = '', images, image } = {}) {
  if (!(Array.isArray(images) && images.length) && !image) return null;
  const named = imageProviderOf(provider);
  if (!named || !isImageModelForProvider(named, model)) {
    return 'images and image go to an image session (provider "openai" with a gpt-image or dall-e model, or provider "qwen" with '
      + `${QWEN_IMAGE_MODELS.join(', ')}); this one would run ${provider}${model ? ` ${model}` : ''}. `
      + 'Pass provider "openai" or "qwen" and name an image model relay_info lists for it.';
  }
  const max = remoteRelayImagesMax(named);
  if (Array.isArray(images) && images.length > max) return `images takes at most ${max} paths for ${PROVIDER_LABELS[named]}.`;
  if (image) {
    const { preset: _preset, own } = splitOpenAIImagePreset(image);
    const checked = checkRemoteRelayImageOptions(own, { provider: named });
    if (!checked.ok) return `${checked.error}.`;
  }
  return null;
}

/**
 * Whether a call needs a target that knows Qwen Image over relay_tool:
 * provider qwen, a Qwen-only image field, or more images than an OpenAI
 * session takes (a relay without Qwen would cut or refuse them).
 */
export function remoteRelayCallNeedsQwenImages(args = {}) {
  if (imageProviderOf(args?.provider) === REMOTE_RELAY_QWEN_PROVIDER) return true;
  const image = args?.image && typeof args.image === 'object' ? args.image : null;
  if (image && REMOTE_RELAY_QWEN_IMAGE_FIELDS.some((key) => !isEmpty(image[key]))) return true;
  return Array.isArray(args?.images) && args.images.length > REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER.openai;
}

/**
 * The version gate for a paired relay, from its identity (read fresh):
 * null when it takes the call, else `{ error, extra }`. images and image
 * need `remoteRelays.imageInputs`; Qwen Image's parts need
 * `remoteRelays.qwenImages` too, which OAR REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION
 * and later answer. `nothing` says what was not done.
 */
export function remoteRelayImageGateRefusal(identity, { relayName = '', args = {}, nothing = 'nothing was sent' } = {}) {
  const flags = identity && typeof identity === 'object' && identity.remoteRelays && typeof identity.remoteRelays === 'object'
    ? identity.remoteRelays
    : null;
  const version = typeof identity?.version === 'string' ? identity.version.trim().slice(0, 40) : '';
  if (flags?.imageInputs !== true && (args.images || args.image)) {
    return {
      error: `Relay "${relayName}" runs an older OAR that cannot take images or image options: ${nothing}.`,
      extra: { note: 'Leave images and image out to work there without them, or ask the user to update that relay.' },
    };
  }
  if (!remoteRelayCallNeedsQwenImages(args) || flags?.qwenImages >= 1) return null;
  const runs = version ? `runs OAR ${version}` : 'runs an older OAR';
  return {
    error: `Relay "${relayName}" ${runs}, which does not know Qwen Image sessions over relay_tool (provider "qwen", `
      + `image.prompt_extend_mode, image.seed, more than ${REMOTE_RELAY_IMAGES_MAX_BY_PROVIDER.openai} images). `
      + `They need OAR ${REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION} or later there: ${nothing}.`,
    extra: {
      version: version || null,
      needed: REMOTE_RELAY_QWEN_IMAGES_MIN_VERSION,
      note: 'Ask the user to update that relay, or use an OpenAI image session there.',
    },
  };
}
