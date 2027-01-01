// The options of a Qwen Image turn (provider `qwen`, qwen-image-3.5): size,
// count, transparency, prompt rewriting and seed, checked in one place, and
// turned into the request parameters the adapter sends.
//
// The rules come from Alibaba Cloud Model Studio's API reference for
// qwen-image-3.5 (docs/plans/qwen-image.md §2.3 and §2.4) and the owner's
// decisions D4-D7:
// - D4: prompt rewriting is on, in `direct` mode; `agent` only when the turn
//   asks for it;
// - D5: an edit turn sets `consistent_edit`; a transparent background sets
//   `force_rgba` instead (the two exclude each other) and says so;
// - D6: at most 4 images a turn and 10 reference images;
// - D7: qwen-image-3.5 only (the family table leaves room for 3.0).
//
// There is no quality and no output format: Qwen makes PNG. `negative_prompt`
// is a 3.0-only parameter and is never sent.
//
// SDK-free and side-effect free: imported by the server, the session workers
// and (as a tested copy) the browser.

export const QWEN_IMAGE_FAMILY = 'qwen-image';
export const QWEN_IMAGE_MODELS = Object.freeze(['qwen-image-3.5']);
export const QWEN_IMAGE_DEFAULT_MODEL = QWEN_IMAGE_MODELS[0];

export const QWEN_IMAGE_LIMITS = Object.freeze({
  // Images one turn makes (Qwen takes up to 6; D6 keeps 4).
  countMax: 4,
  // Reference images one turn sends (3.5 takes 1 to 10).
  inputImagesMax: 10,
  // One reference image: at most 10 MB, each side 1 to 8000 px, the long
  // side at most 10 times the short one.
  inputImageBytesMax: 10 * 1024 * 1024,
  inputSideMaxPx: 8000,
  inputAspectMax: 10,
  // The output: area from 512x512 to 2048x2048, aspect from 1:8 to 8:1.
  outputAreaMin: 512 * 512,
  outputAreaMax: 2048 * 2048,
  outputAspect: Object.freeze([1 / 8, 8]),
});

export const QWEN_IMAGE_FAMILIES = Object.freeze({
  [QWEN_IMAGE_FAMILY]: Object.freeze({
    models: QWEN_IMAGE_MODELS,
    countMax: QWEN_IMAGE_LIMITS.countMax,
    inputImagesMax: QWEN_IMAGE_LIMITS.inputImagesMax,
    qualities: null,
    formats: false,
    forceRgba: true,
    consistentEdit: true,
    negativePrompt: false,
  }),
});

// The option keys a Qwen turn takes. `quality` and `output_format` are read
// too, only to refuse them with a reason (a non-PNG format; any quality).
export const QWEN_IMAGE_OPTION_KEYS = Object.freeze(['size', 'count', 'background', 'prompt_extend_mode', 'seed']);
export const QWEN_IMAGE_REFUSED_OPTION_KEYS = Object.freeze(['quality', 'output_format']);

export const QWEN_IMAGE_BACKGROUNDS = Object.freeze(['auto', 'transparent', 'opaque']);
export const QWEN_IMAGE_PROMPT_EXTEND_MODES = Object.freeze(['direct', 'agent']);
export const QWEN_IMAGE_DEFAULT_PROMPT_EXTEND_MODE = 'direct';
export const QWEN_IMAGE_OUTPUT_FORMAT = 'png';
export const QWEN_IMAGE_SEED_MAX = 2147483647;

export const QWEN_IMAGE_INPUT_FORMATS = Object.freeze(['jpg', 'jpeg', 'png', 'bmp', 'tiff', 'webp', 'gif']);
export const QWEN_IMAGE_INPUT_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/bmp', 'image/tiff', 'image/webp', 'image/gif']);

// The sizes the composer lists (auto, three 1K sizes, Qwen's own 2K sizes);
// any other W×H in the limits can be typed.
export const QWEN_IMAGE_SIZE_PRESETS = Object.freeze(['auto', '1024x1024', '1536x1024', '1024x1536', '2048x2048', '2688x1536', '1536x2688']);

// "area ≤ 2,250,000 is qima_output_1k, and area > 2,250,000 is qima_output_2k".
export const QWEN_IMAGE_TIER_1K_AREA_MAX = 2_250_000;

// D5: the reply's note when transparency turns consistent edit off.
export const QWEN_IMAGE_TRANSPARENCY_NOTE = 'transparency asked: consistent edit is off for this turn';

function bareModelId(model) {
  return String(model || '').trim().toLowerCase().replace(/^qwen\//, '');
}

function isEmpty(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function invalid(error) {
  return { ok: false, error };
}

/** Whether `model` is a Qwen image model this relay serves (qwen-image-3.5). */
export function isQwenImageModelId(model = '') {
  return QWEN_IMAGE_MODELS.includes(bareModelId(model));
}

/** 'qwen-image' for a model of the family, else null. */
export function qwenImageModelFamily(model = '') {
  return isQwenImageModelId(model) ? QWEN_IMAGE_FAMILY : null;
}

/** `{ width, height }` of a "WxH" text (also "W×H", "W*H"), or null. */
export function parseQwenImageSize(value) {
  const match = /^\s*(\d{1,5})\s*[x×*]\s*(\d{1,5})\s*$/i.exec(String(value ?? ''));
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * A size as a Qwen turn takes it: `{ size: 'auto' }`, `{ size: 'WxH', width,
 * height }`, or `{ error }`. The area must lie from 512x512 to 2048x2048 and
 * the aspect ratio from 1:8 to 8:1.
 */
export function checkQwenImageSize(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'auto') return { size: 'auto' };
  const parsed = parseQwenImageSize(text);
  if (!parsed) return { error: 'size must be "auto" or WIDTHxHEIGHT in pixels, e.g. 1536x1024' };
  const { width, height } = parsed;
  const size = `${width}x${height}`;
  const { outputAreaMin, outputAreaMax, outputAspect } = QWEN_IMAGE_LIMITS;
  const area = width * height;
  if (area < outputAreaMin || area > outputAreaMax) {
    return { error: `size ${size}: Qwen Image takes ${outputAreaMin} (512x512) to ${outputAreaMax} (2048x2048) pixels, this is ${area}` };
  }
  const ratio = width / height;
  if (ratio < outputAspect[0] || ratio > outputAspect[1]) {
    return { error: `size ${size}: the aspect ratio must lie between 1:8 and 8:1` };
  }
  return { size, width, height };
}

/** '1k' for an output area of at most 2,250,000 pixels, else '2k' (also for an unknown size). */
export function qwenImagePriceTier({ width, height } = {}) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return '2k';
  return w * h <= QWEN_IMAGE_TIER_1K_AREA_MAX ? '1k' : '2k';
}

/**
 * Checks one reference image before it is sent: `{ bytes, width, height,
 * mimeType }` (`format`, a file extension, in place of the MIME type). Each
 * field is checked when given. `{ ok: true }` or `{ ok: false, error }`.
 */
export function checkQwenImageInput({ bytes, width, height, mimeType = '', format = '' } = {}) {
  const { inputImageBytesMax, inputSideMaxPx, inputAspectMax } = QWEN_IMAGE_LIMITS;
  const mime = String(mimeType || '').trim().toLowerCase();
  const ext = String(format || '').trim().toLowerCase().replace(/^\./, '');
  if (mime && !QWEN_IMAGE_INPUT_MIME_TYPES.includes(mime)) {
    return invalid(`a reference image must be ${QWEN_IMAGE_INPUT_FORMATS.map((name) => name.toUpperCase()).join(', ')}, not ${mime.slice(0, 40)}`);
  }
  if (ext && !QWEN_IMAGE_INPUT_FORMATS.includes(ext)) {
    return invalid(`a reference image must be ${QWEN_IMAGE_INPUT_FORMATS.map((name) => name.toUpperCase()).join(', ')}, not .${ext.slice(0, 20)}`);
  }
  if (bytes !== undefined && bytes !== null && (!Number.isFinite(Number(bytes)) || Number(bytes) > inputImageBytesMax)) {
    return invalid(`a reference image may be at most 10 MB for Qwen Image, this one is ${Number(bytes)} bytes`);
  }
  if (width !== undefined && height !== undefined && width !== null && height !== null) {
    const w = Number(width);
    const h = Number(height);
    if (!(w >= 1 && h >= 1 && w <= inputSideMaxPx && h <= inputSideMaxPx)) {
      return invalid(`a reference image's sides must be 1 to ${inputSideMaxPx} px, this one is ${w}x${h}`);
    }
    if (Math.max(w, h) > inputAspectMax * Math.min(w, h)) {
      return invalid(`a reference image's long side may be at most ${inputAspectMax} times its short side, this one is ${w}x${h}`);
    }
  }
  return { ok: true };
}

/**
 * Checks a Qwen turn's options and builds its request parameters.
 *
 * `input` holds any of QWEN_IMAGE_OPTION_KEYS, and the turn's context:
 * `edit` (true when the turn edits an image) and `inputImages` (the number
 * of reference images; more than 0 makes it an edit). Empty values are left
 * out. `model`, when given, must be a Qwen image model.
 *
 * Returns `{ ok: true, values, parameters, notes }` or `{ ok: false, error }`:
 * - `values`: the options named, normalised (what a session or a preset keeps);
 * - `parameters`: what the request sends: `n`, `size` ("WxH"; left out for
 *   auto), `prompt_extend`, `prompt_extend_mode`, `force_rgba`,
 *   `consistent_edit`, `seed`. Never `negative_prompt`;
 * - `notes`: lines for the reply (the D5 note).
 */
export function normalizeQwenImageOptions(input = {}, { model = '', field = 'image' } = {}) {
  if (input === undefined || input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    return invalid(`${field} must be an object with any of: ${QWEN_IMAGE_OPTION_KEYS.join(', ')}`);
  }
  if (model && !isQwenImageModelId(model)) {
    return invalid(`${field} options go with a Qwen image model (${QWEN_IMAGE_MODELS.join(', ')}), not ${String(model).slice(0, 80)}`);
  }
  const { edit = false, inputImages = 0, ...options } = input;
  if (!isEmpty(options.negative_prompt)) {
    return invalid(`${field}.negative_prompt: qwen-image-3.5 takes no negative prompt; say what to leave out in the prompt itself`);
  }
  const known = [...QWEN_IMAGE_OPTION_KEYS, ...QWEN_IMAGE_REFUSED_OPTION_KEYS, 'negative_prompt'];
  const unknown = Object.keys(options).filter((key) => !known.includes(key) && !isEmpty(options[key]));
  if (unknown.length) {
    return invalid(`${field} does not take: ${unknown.slice(0, 10).join(', ')}. Qwen Image takes: ${QWEN_IMAGE_OPTION_KEYS.join(', ')}`);
  }
  if (!isEmpty(options.quality) && String(options.quality).trim().toLowerCase() !== 'auto') {
    return invalid(`${field}.quality: Qwen Image has no quality setting; leave it out (the size sets the price tier)`);
  }
  if (!isEmpty(options.output_format) && String(options.output_format).trim().toLowerCase() !== QWEN_IMAGE_OUTPUT_FORMAT) {
    return invalid(`${field}.output_format: Qwen Image makes PNG only, not ${String(options.output_format).trim().slice(0, 20)}`);
  }

  const refCount = Number(inputImages || 0);
  if (typeof inputImages === 'boolean' || !Number.isInteger(refCount) || refCount < 0) {
    return invalid(`${field}: the number of reference images must be a whole number`);
  }
  if (refCount > QWEN_IMAGE_LIMITS.inputImagesMax) {
    return invalid(`${field}: Qwen Image takes at most ${QWEN_IMAGE_LIMITS.inputImagesMax} reference images, this turn has ${refCount}`);
  }
  const editing = edit === true || refCount > 0;

  const values = {};
  const parameters = {};
  const notes = [];

  if (!isEmpty(options.size)) {
    const checked = checkQwenImageSize(options.size);
    if (checked.error) return invalid(`${field}.${checked.error}`);
    values.size = checked.size;
    if (checked.size !== 'auto') parameters.size = checked.size;
  }

  let count = 1;
  if (!isEmpty(options.count)) {
    count = Number(options.count);
    if (typeof options.count === 'boolean' || !Number.isInteger(count) || count < 1 || count > QWEN_IMAGE_LIMITS.countMax) {
      return invalid(`${field}.count must be a whole number from 1 to ${QWEN_IMAGE_LIMITS.countMax} for Qwen Image`);
    }
    values.count = count;
  }
  parameters.n = count;

  let transparent = false;
  if (!isEmpty(options.background)) {
    const background = String(options.background).trim().toLowerCase();
    if (!QWEN_IMAGE_BACKGROUNDS.includes(background)) {
      return invalid(`${field}.background must be one of: ${QWEN_IMAGE_BACKGROUNDS.join(', ')}`);
    }
    values.background = background;
    transparent = background === 'transparent';
  }

  let mode = QWEN_IMAGE_DEFAULT_PROMPT_EXTEND_MODE;
  if (!isEmpty(options.prompt_extend_mode)) {
    mode = String(options.prompt_extend_mode).trim().toLowerCase();
    if (!QWEN_IMAGE_PROMPT_EXTEND_MODES.includes(mode)) {
      return invalid(`${field}.prompt_extend_mode must be one of: ${QWEN_IMAGE_PROMPT_EXTEND_MODES.join(', ')}`);
    }
    values.prompt_extend_mode = mode;
  }
  parameters.prompt_extend = true;
  parameters.prompt_extend_mode = mode;

  // D5: force_rgba and consistent_edit exclude each other; transparency wins.
  if (transparent) {
    parameters.force_rgba = true;
    if (editing) notes.push(QWEN_IMAGE_TRANSPARENCY_NOTE);
  } else if (editing) {
    parameters.consistent_edit = true;
  }

  if (!isEmpty(options.seed)) {
    const seed = Number(options.seed);
    if (typeof options.seed === 'boolean' || !Number.isInteger(seed) || seed < 0 || seed > QWEN_IMAGE_SEED_MAX) {
      return invalid(`${field}.seed must be a whole number from 0 to ${QWEN_IMAGE_SEED_MAX}`);
    }
    values.seed = seed;
    parameters.seed = seed;
  }

  return { ok: true, values, parameters, notes };
}
