// What OpenAI image turns cost, the daily cap and the image presets, as the
// web client shows them: the pure part, no DOM.
//
// The first two blocks mirror shared/openai-image-spend.mjs and
// shared/openai-image-presets.mjs, which the browser cannot import (only
// server/public is served). openai-image-spend.test.mjs asserts they stay
// identical.
//
// Money is always "USD 1.23": a `$` pair renders as maths in this client.
// The mirrors keep the relay's English; what the client shows goes through
// formatImageMoney, the currency code in the reader's language ("1,23 USD").
// The cleaned preset name's errors stay the relay's words.

import { escapeHtml } from './context-usage-view.mjs';
import { activeLocale, fmtClock, fmtNumber, fmtPercentText, fmtUsd, t, tp } from './i18n-core.mjs';
import {
  OPENAI_IMAGE_OPTION_KEYS,
  checkQwenImageSize,
  imageComposerChoices,
  validateOpenAIImageOptions,
} from './openai-image-composer.mjs';

// ---- Mirror of shared/openai-image-spend.mjs ------------------------------

export const OPENAI_IMAGE_DAILY_CAP_DEFAULT_USD = 5;
export const OPENAI_IMAGE_CAP_WARN_RATIO = 0.8;
export const OPENAI_IMAGE_DAILY_CAP_REACHED_CODE = 'OPENAI_IMAGE_DAILY_CAP_REACHED';
export const OPENAI_IMAGE_USAGE_PATH = '/api/image-usage';
export const OPENAI_IMAGE_USAGE_EVENT = 'image_usage_updated';
export const OPENAI_IMAGE_SETTINGS_FIELDS = Object.freeze({
  dailyCapUsd: 'imageDailyCapUsd',
  allowToday: 'allowImagesToday',
});
export const OPENAI_IMAGE_PRESETS_PATH = '/api/openai-image-presets';

// The relay's socket event with `{ presets }` after every preset change
// (settings-routes.mjs), and the top of the cap POST /api/settings/openai
// takes.
export const OPENAI_IMAGE_PRESETS_EVENT = 'openai_image_presets_updated';
export const OPENAI_IMAGE_DAILY_CAP_MAX_USD = 10_000;

export function formatOpenAIImageUsd(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 'USD ?';
  return `USD ${number > 0 && number < 0.01 ? number.toFixed(3) : number.toFixed(2)}`;
}

// ---- Mirror of shared/qwen-image-spend.mjs (what the browser reads) -------

export const QWEN_IMAGE_DAILY_CAP_DEFAULT_USD = 5;
export const QWEN_IMAGE_DAILY_CAP_REACHED_CODE = 'QWEN_IMAGE_DAILY_CAP_REACHED';
export const QWEN_IMAGE_USAGE_EVENT = 'qwen_image_usage_updated';
export const QWEN_IMAGE_USAGE_FIELD = 'qwen';
export const QWEN_IMAGE_CAP_PLACE = 'Settings → Providers → Qwen Image'; // i18n-ignore: the relay's copy, mirrored

// ---- Mirror of shared/openai-image-presets.mjs (names, built-ins) ---------

export const OPENAI_IMAGE_PRESET_LIMITS = Object.freeze({
  ownMax: 30,
  nameChars: 40,
  storedBytesMax: 8 * 1024,
});

export const OPENAI_IMAGE_PRESET_REFUSED_CODE = 'OPENAI_IMAGE_PRESET_REFUSED';

export const OPENAI_IMAGE_BUILTIN_PRESETS = Object.freeze([
  Object.freeze({ name: 'Draft square', size: '1024x1024', quality: 'low' }),
  Object.freeze({ name: 'Photo landscape', size: '1536x1024', quality: 'medium' }),
  Object.freeze({ name: 'Portrait', size: '1024x1536', quality: 'medium' }),
  Object.freeze({ name: 'Wallpaper 4K', size: '3840x2160', quality: 'high' }),
  Object.freeze({ name: 'Sticker', size: '1024x1024', quality: 'medium', output_format: 'png', background: 'transparent' }),
]);

/** The shown name of a preset: a built-in's name in the UI language, an own preset's name as saved. The stored name stays the identifier. */
export function imagePresetLabel(preset) {
  const name = String(preset?.name ?? '');
  if (preset && preset.builtIn === false) return name;
  const index = OPENAI_IMAGE_BUILTIN_PRESETS.findIndex((builtIn) => builtIn.name === name);
  return index === -1 ? name : BUILTIN_PRESET_LABELS[index]();
}

// In OPENAI_IMAGE_BUILTIN_PRESETS order.
const BUILTIN_PRESET_LABELS = Object.freeze([
  () => t('images.preset.builtin.draftSquare', 'Draft square'),
  () => t('images.preset.builtin.photoLandscape', 'Photo landscape'),
  () => t('images.preset.builtin.portrait', 'Portrait'),
  () => t('images.preset.builtin.wallpaper4k', 'Wallpaper 4K'),
  () => t('images.preset.builtin.sticker', 'Sticker'),
]);

function qualityLabel(quality) {
  switch (quality) {
    case 'auto': return t('images.preset.autoQuality', 'auto quality');
    case 'low': return t('images.preset.quality.low', 'low');
    case 'medium': return t('images.preset.quality.medium', 'medium');
    case 'high': return t('images.preset.quality.high', 'high');
    default: return String(quality);
  }
}

const HIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f­؜᠎​-‏‪-‮⁠-⁤⁦-⁯﻿]/u;

// Why a preset name is refused, or the cleaned name. The relay's own words
// (cleanOpenAIImagePresetName, mirrored from shared/openai-image-presets.mjs)
// and the save check's shown sentences (buildImagePresetToSave) both read it.
function checkPresetName(value) {
  if (typeof value !== 'string') return { reason: 'text' };
  const normalized = value.normalize('NFC');
  if (HIDDEN_CHARACTERS.test(normalized)) return { reason: 'hidden' };
  const name = normalized.trim().replace(/\s+/gu, ' ');
  if (!name) return { reason: 'empty' };
  // "." and ".." would be path steps in the preset's URL (DELETE …/:name).
  if (/^\.+$/.test(name)) return { reason: 'dots' };
  if ([...name].length > OPENAI_IMAGE_PRESET_LIMITS.nameChars) return { reason: 'long' };
  return { name };
}

// The relay's words, not shown: they keep this mirror equal to the relay's.
const RELAY_PRESET_NAME_ERRORS = {
  text: 'a preset name must be text',
  hidden: 'a preset name may not hold control or invisible characters',
  empty: 'a preset name may not be empty',
  dots: 'a preset name may not be dots alone',
};

export function cleanOpenAIImagePresetName(value) {
  const checked = checkPresetName(value);
  if (!checked.reason) return { name: checked.name };
  if (checked.reason === 'long') return { error: `a preset name has at most ${OPENAI_IMAGE_PRESET_LIMITS.nameChars} characters` };
  return { error: RELAY_PRESET_NAME_ERRORS[checked.reason] };
}

function presetNameError(reason) {
  switch (reason) {
    case 'text': return t('images.preset.name.text', 'A preset name must be text.');
    case 'hidden': return t('images.preset.name.hidden', 'A preset name may not hold control or invisible characters.');
    case 'empty': return t('images.preset.name.empty', 'A preset name may not be empty.');
    case 'dots': return t('images.preset.name.dots', 'A preset name may not be dots alone.');
    default: return t('images.preset.name.long', 'A preset name has at most {max} characters.', { max: OPENAI_IMAGE_PRESET_LIMITS.nameChars });
  }
}

export function openAIImagePresetKey(value) {
  const cleaned = cleanOpenAIImagePresetName(value);
  return cleaned.error ? '' : cleaned.name.toLowerCase();
}

// ---- The spend state ------------------------------------------------------

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

const usdDigits = (number) => (number > 0 && number < 0.01 ? 3 : 2);

function moneyDigits(value) {
  const digits = usdDigits(Number(value));
  return { minimumFractionDigits: digits, maximumFractionDigits: digits };
}

/**
 * An amount of US dollars as the client shows it: "USD 1.23" in English
 * (formatOpenAIImageUsd), the currency code in the reader's language else.
 */
export function formatImageMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return formatOpenAIImageUsd(value);
  return fmtUsd(number, { digits: usdDigits(number) });
}

/** "5.00": an amount without its unit, for "USD 1.20 of 5.00". */
function bareAmount(value) {
  if (activeLocale() === 'en') return formatOpenAIImageUsd(value).replace(/^USD /, '');
  return fmtNumber(Number(value) || 0, moneyDigits(value));
}

/**
 * The spend state of GET OPENAI_IMAGE_USAGE_PATH or the socket event, with
 * numbers that are numbers; null for anything that is not one. The Qwen
 * state it carries (QWEN_IMAGE_USAGE_FIELD) is read the same way, as `qwen`.
 */
export function normalizeImageSpendState(raw) {
  const state = normalizeOneSpendState(raw);
  if (!state) return null;
  const qwen = normalizeOneSpendState(raw[QWEN_IMAGE_USAGE_FIELD]);
  if (qwen) state.qwen = qwen;
  return state;
}

function normalizeOneSpendState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cap = raw.capUsd === null || raw.capUsd === undefined ? null : Number(raw.capUsd);
  const capUsd = Number.isFinite(cap) && cap > 0 ? cap : null;
  const spentUsd = Math.max(0, finite(raw.spentUsd));
  const reservedUsd = Math.max(0, finite(raw.reservedUsd));
  const ratio = raw.ratio === null || raw.ratio === undefined
    ? (capUsd ? (spentUsd + reservedUsd) / capUsd : null)
    : finite(raw.ratio, null);
  const state = {
    day: String(raw.day || ''),
    capUsd,
    spentUsd,
    reservedUsd,
    estimatedUsd: Math.max(0, finite(raw.estimatedUsd)),
    unknownPriceUsd: Math.max(0, finite(raw.unknownPriceUsd)),
    monthUsd: Math.max(0, finite(raw.monthUsd)),
    ratio: capUsd ? ratio : null,
    warning: capUsd ? raw.warning === true : false,
    reached: capUsd ? raw.reached === true : false,
    allowedToday: raw.allowedToday === true,
    allowedAt: raw.allowedAt ? String(raw.allowedAt) : null,
  };
  const conversation = raw.conversation;
  if (conversation && typeof conversation === 'object' && !Array.isArray(conversation)) {
    state.conversation = {
      costUsd: Math.max(0, finite(conversation.costUsd)),
      estimatedUsd: Math.max(0, finite(conversation.estimatedUsd)),
      images: Math.max(0, Math.floor(finite(conversation.images))),
      tries: Math.max(0, Math.floor(finite(conversation.tries))),
    };
  }
  return state;
}

/** Today's spend the cap counts: booked plus in flight. */
export function imageSpendTodayUsd(state) {
  return finite(state?.spentUsd) + finite(state?.reservedUsd);
}

/** "USD 1.20 of 5.00", or "USD 1.20 (no cap)". */
function todayAgainstCap(state) {
  const today = formatImageMoney(imageSpendTodayUsd(state));
  return state?.capUsd
    ? t('images.spend.ofCap', '{today} of {cap}', { today, cap: bareAmount(state.capUsd) })
    : t('images.spend.noCap', '{today} (no cap)', { today });
}

/**
 * Settings → Providers → OpenAI API's spend line:
 * "Today USD 1.20 of 5.00 · this month USD 7.80", with what is in flight and
 * the day's override when there are any.
 */
export function imageSpendSettingsLine(state) {
  if (!state) return '';
  const parts = [t('images.spend.line.today', 'Today {amount}', { amount: todayAgainstCap(state) })];
  if (state.reservedUsd > 0) parts.push(t('images.spend.line.inFlight', '{amount} of it in flight', { amount: formatImageMoney(state.reservedUsd) }));
  parts.push(t('images.spend.line.month', 'this month {amount}', { amount: formatImageMoney(state.monthUsd) }));
  if (state.capUsd && state.allowedToday) {
    const at = fmtClock(state.allowedAt);
    parts.push(at
      ? t('images.spend.line.allowedSince', 'allowed past the cap today (since {time})', { time: at })
      : t('images.spend.line.allowed', 'allowed past the cap today'));
  } else if (state.reached) {
    parts.push(t('images.spend.line.reached', 'cap reached'));
  }
  return parts.join(' · ');
}

/**
 * The settings line from a raw spend state (an answer or a socket event):
 * imageSpendSettingsLine, or "Today's <what> spend is not known yet."
 * The audio cap's line reads its state the same way.
 */
export function spendSettingsLineText(raw, what = 'image') {
  const state = normalizeImageSpendState(raw);
  if (state) return imageSpendSettingsLine(state);
  return what === 'audio'
    ? t('images.spend.unknownAudio', 'Today\'s audio spend is not known yet.')
    : t('images.spend.unknownImage', 'Today\'s image spend is not known yet.');
}

/**
 * The image chat's banner: `{ kind: 'reached' | 'warning', text }`, or null
 * when the spend is below the warning mark (or there is no cap). `provider`
 * 'qwen': a Qwen chat's, against Qwen's own cap (the state is its `qwen`).
 */
export function imageSpendBanner(state, { provider = 'openai' } = {}) {
  if (!state || !state.capUsd) return null;
  const qwen = provider === 'qwen';
  if (state.reached && !state.allowedToday) {
    return {
      kind: 'reached',
      text: qwen
        ? t('images.banner.qwenReached', 'Daily Qwen image cap reached: Qwen image turns are refused until tomorrow (relay time) or until you allow more today in Settings → Providers → Qwen Image')
        : t('images.banner.reached', 'Daily image cap reached: image turns are refused until tomorrow (relay time) or until you allow more today in Settings → Providers → OpenAI API'),
    };
  }
  if (state.warning || state.reached) {
    const amount = todayAgainstCap(state);
    const allowed = state.allowedToday && state.reached;
    if (qwen) {
      return { kind: 'warning', text: allowed
        ? t('images.banner.qwenWarningAllowed', 'Today\'s Qwen image spend: {amount} (allowed past the cap today)', { amount })
        : t('images.banner.qwenWarning', 'Today\'s Qwen image spend: {amount}', { amount }) };
    }
    return { kind: 'warning', text: allowed
      ? t('images.banner.warningAllowed', 'Today\'s OpenAI image spend: {amount} (allowed past the cap today)', { amount })
      : t('images.banner.warning', 'Today\'s OpenAI image spend: {amount}', { amount }) };
  }
  return null;
}

/** The chat menu's line: "OpenAI images: USD 0.42 in this chat (3 images)" ("Qwen images: …" for a Qwen chat). */
export function imageChatCostText(conversation, { provider = 'openai' } = {}) {
  if (!conversation) return '';
  const images = Math.max(0, Math.floor(finite(conversation.images)));
  const count = tp('images.chatCost.images', { one: '{count} image', other: '{count} images' }, { count: images });
  const amount = formatImageMoney(conversation.costUsd);
  const estimated = finite(conversation.estimatedUsd) > 0 ? formatImageMoney(conversation.estimatedUsd) : '';
  if (provider === 'qwen') {
    return estimated
      ? t('images.chatCost.qwenEstimated', 'Qwen images: {amount} in this chat ({count}, {estimated} of it estimated)', { amount, count, estimated })
      : t('images.chatCost.qwen', 'Qwen images: {amount} in this chat ({count})', { amount, count });
  }
  return estimated
    ? t('images.chatCost.openaiEstimated', 'OpenAI images: {amount} in this chat ({count}, {estimated} of it estimated)', { amount, count, estimated })
    : t('images.chatCost.openai', 'OpenAI images: {amount} in this chat ({count})', { amount, count });
}

/**
 * The Allow / Stop allowing buttons of the settings section: `{ allow:
 * { shown, label }, stop: { shown } }`. Nothing without a cap; while allowed
 * only Stop allowing.
 */
export function imageSpendOverrideButtons(state) {
  const none = { allow: { shown: false, label: '' }, stop: { shown: false } };
  if (!state || !state.capUsd) return none;
  if (state.allowedToday) return { allow: { shown: false, label: '' }, stop: { shown: true } };
  return {
    allow: { shown: true, label: state.reached ? t('images.cap.allowToday', 'Allow for today') : t('images.cap.allowPast', 'Allow past the cap for today') },
    stop: { shown: false },
  };
}

// ---- The cap field ---------------------------------------------------------

/**
 * The cap as the field shows it, from GET /api/settings/openai's
 * imageDailyCapUsd: the default (5) when the relay names none, "0" for no
 * cap, else the amount ("12.5").
 */
export function imageCapInputText(capUsd) {
  if (capUsd === undefined) return String(OPENAI_IMAGE_DAILY_CAP_DEFAULT_USD);
  if (capUsd === null) return '0';
  const value = Number(capUsd);
  if (!Number.isFinite(value) || value < 0) return String(OPENAI_IMAGE_DAILY_CAP_DEFAULT_USD);
  return String(value);
}

/**
 * The cap field's text as the relay takes it: `{ ok: true, capUsd }` (0: no
 * cap) or `{ ok: false, error }`. The relay checks it again.
 */
export function parseImageCapInput(text) {
  const value = String(text ?? '').trim();
  if (!value) return { ok: false, error: t('images.cap.empty', 'Enter the daily image cap in US dollars, or 0 for no cap.') };
  if (!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(value) || Number(value) > OPENAI_IMAGE_DAILY_CAP_MAX_USD) {
    return { ok: false, error: t('images.cap.invalid', 'The daily image cap is an amount of US dollars up to {max} (at most two decimals), or 0 for no cap.', { max: OPENAI_IMAGE_DAILY_CAP_MAX_USD }) };
  }
  return { ok: true, capUsd: Number(value) };
}

// ---- Presets ---------------------------------------------------------------

/** The option values a preset holds, in OPENAI_IMAGE_OPTION_KEYS order. */
export function imagePresetValues(preset) {
  const values = {};
  for (const key of OPENAI_IMAGE_OPTION_KEYS) {
    const value = preset?.[key];
    if (value !== undefined && value !== null && value !== '') values[key] = value;
  }
  return values;
}

const FORMAT_LABELS = Object.freeze({ png: 'PNG', webp: 'WebP', jpeg: 'JPEG' }); // i18n-ignore: format names

/** "1536x1024 · medium · 2 images · PNG · transparent background". */
export function describeImagePreset(preset) {
  const values = imagePresetValues(preset);
  const parts = [];
  if (values.size) parts.push(values.size === 'auto' ? t('images.preset.autoSize', 'auto size') : String(values.size));
  if (values.quality) parts.push(qualityLabel(values.quality));
  const count = Number(values.count);
  if (Number.isInteger(count) && count >= 1) parts.push(tp('images.preset.images', { one: '{count} image', other: '{count} images' }, { count }));
  if (values.output_format) parts.push(FORMAT_LABELS[values.output_format] || String(values.output_format));
  if (values.background) parts.push(t('images.preset.background', '{background} background', { background: values.background }));
  return parts.join(' · ');
}

/**
 * The presets list of GET/PUT/DELETE OPENAI_IMAGE_PRESETS_PATH, kept to
 * entries with a clean name, built-ins first; the client's built-ins when
 * the answer has none (an older relay, a failed read).
 */
export function normalizeImagePresets(answer) {
  const list = Array.isArray(answer?.presets) ? answer.presets : null;
  if (!list) return OPENAI_IMAGE_BUILTIN_PRESETS.map((preset) => ({ ...preset, builtIn: true }));
  const seen = new Set();
  const presets = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const cleaned = cleanOpenAIImagePresetName(entry.name);
    if (cleaned.error) continue;
    const key = cleaned.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    presets.push({ name: cleaned.name, ...imagePresetValues(entry), builtIn: entry.builtIn === true });
  }
  return [...presets.filter((preset) => preset.builtIn), ...presets.filter((preset) => !preset.builtIn)];
}

/** The preset of that name (any case, any spacing), or null. */
export function findImagePreset(presets, name) {
  const key = openAIImagePresetKey(String(name ?? ''));
  if (!key || !Array.isArray(presets)) return null;
  return presets.find((preset) => String(preset?.name || '').toLowerCase() === key) || null;
}

/**
 * What picking `preset` sets in the composer for `model`: `{ values, skipped }`.
 * `values` holds what the model's selects take (quality only when
 * `qualities` lists it: the Quality select's options); `skipped` names the
 * preset's fields the model does not take ("size 1536x1024"), which keep
 * what the composer shows. A Qwen model takes no quality and makes PNG only:
 * a preset's quality or webp/jpeg format is skipped and named.
 */
export function imagePresetComposerValues(preset, model = '', { qualities = null, currentFormat = '' } = {}) {
  const choices = imageComposerChoices(model);
  const values = {};
  const skipped = [];
  if (!choices) return { values, skipped };
  if (choices.provider === 'qwen') return qwenPresetComposerValues(preset, choices);
  for (const [key, value] of Object.entries(imagePresetValues(preset))) {
    const checked = validateOpenAIImageOptions({ [key]: value }, { model });
    const clean = checked.ok ? checked.values[key] : undefined;
    const offered = key !== 'quality' || !Array.isArray(qualities) || qualities.includes(clean);
    if (clean === undefined || !offered) {
      skipped.push(`${key === 'output_format' ? 'format' : key} ${value}`);
      continue;
    }
    values[key] = clean;
  }
  // A transparent background needs PNG or WebP: with JPEG on screen and no
  // format in the preset, PNG goes with it.
  if (values.background === 'transparent' && !values.output_format && String(currentFormat || '').toLowerCase() === 'jpeg') {
    values.output_format = 'png';
  }
  return { values, skipped };
}

function qwenPresetComposerValues(preset, choices) {
  const values = {};
  const skipped = [];
  for (const [key, value] of Object.entries(imagePresetValues(preset))) {
    const text = String(value).trim().toLowerCase();
    let clean;
    if (key === 'size') clean = checkQwenImageSize(text).error ? undefined : checkQwenImageSize(text).size;
    else if (key === 'count') clean = Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= choices.countMax ? Number(value) : undefined;
    else if (key === 'background') clean = choices.backgrounds.includes(text) ? text : undefined;
    // PNG is all Qwen makes: nothing to set and nothing to say.
    else if (key === 'output_format' && text === 'png') continue;
    else if (key === 'quality' && text === 'auto') continue;
    if (clean === undefined) {
      skipped.push(`${key === 'output_format' ? 'format' : key} ${value}`);
      continue;
    }
    values[key] = clean;
  }
  return { values, skipped };
}

/** A save refused because an own preset has that name (the relay's words). */
export function isImagePresetExistsRefusal(error) {
  return /\bexists\b/i.test(String(error?.message ?? error ?? ''));
}

/**
 * The preset a save would write from the composer's checked `image` (the
 * send's values) under `name`: `{ ok: true, preset }` or `{ ok: false,
 * error }` for a name the relay would refuse (a built-in's included).
 */
export function buildImagePresetToSave(name, image = {}) {
  const cleaned = checkPresetName(String(name ?? ''));
  if (cleaned.reason) return { ok: false, error: presetNameError(cleaned.reason) };
  const key = cleaned.name.toLowerCase();
  if (OPENAI_IMAGE_BUILTIN_PRESETS.some((preset) => preset.name.toLowerCase() === key)) {
    return { ok: false, error: t('images.preset.builtInName', '"{name}" is a built-in preset; pick another name.', { name: cleaned.name }) };
  }
  const values = imagePresetValues(image);
  if (!Object.keys(values).length) return { ok: false, error: t('images.preset.nothingToSave', 'Nothing to save: pick a size or a quality first.') };
  return { ok: true, preset: { name: cleaned.name, ...values } };
}

// ---- The Check Usage card ---------------------------------------------------
//
// The relay's "OpenAI images" card of GET /api/usage (provider 'openai')
// carries the spend state as `imageSpend`: plan-usage-view.mjs draws its
// meter, figures and badges from it with these, so a live state (the socket
// event) redraws the whole card.

function usageColor(ratio) {
  if (ratio === null) return '#6e7681';
  if (ratio >= 1) return '#f85149';
  if (ratio >= OPENAI_IMAGE_CAP_WARN_RATIO) return '#e3b341';
  if (ratio >= 0.5) return '#d29922';
  return '#3fb950';
}

/** The figures of the card: `[{ id, label, value, hint? }]`. */
export function imageUsageCardFacts(state) {
  if (!state) return [];
  const facts = [
    { id: 'openai-images-month', label: t('images.card.month', 'This month'), value: formatImageMoney(state.monthUsd) },
    { id: 'openai-images-cap', label: t('images.card.cap', 'Daily cap'), value: state.capUsd ? formatImageMoney(state.capUsd) : t('common.choice.noCap', 'No cap') },
  ];
  if (state.reservedUsd > 0) {
    facts.push({ id: 'openai-images-reserved', label: t('images.card.reserved', 'In progress'), value: formatImageMoney(state.reservedUsd), hint: t('images.card.reservedHint', 'tries running now, counted toward the cap') });
  }
  if (state.estimatedUsd > 0) {
    facts.push({ id: 'openai-images-estimated', label: t('images.card.estimated', 'Estimated'), value: formatImageMoney(state.estimatedUsd), hint: t('images.card.estimatedHint', 'part of today: tries that may have been billed without a usage report') });
  }
  if (state.unknownPriceUsd > 0) {
    facts.push({ id: 'openai-images-unknown-price', label: t('images.card.unknownPrice', 'Unknown price'), value: formatImageMoney(state.unknownPriceUsd), hint: t('images.card.unknownPriceHint', 'part of today: a model the price table lacks, booked at a stand-in price') });
  }
  if (state.capUsd) {
    const at = fmtClock(state.allowedAt);
    let value = t('images.card.notAllowed', 'Not allowed');
    if (state.allowedToday) value = at ? t('images.card.allowedSince', 'Allowed since {time}', { time: at }) : t('images.card.allowed', 'Allowed');
    facts.push({
      id: 'openai-images-override',
      label: t('images.card.override', 'Past the cap today'),
      value,
    });
  }
  return facts;
}

/** The card's badges: the cap reached, or allowed past it today. */
export function imageUsageBadgesHtml(state) {
  if (!state?.capUsd) return '';
  if (state.allowedToday) return `<span class="plan-usage-badge" data-testid="openai-image-usage-allowed">${escapeHtml(t('images.card.allowedToday', 'Allowed today'))}</span>`;
  if (state.reached) return `<span class="plan-usage-badge plan-usage-badge-status" data-testid="openai-image-usage-reached">${escapeHtml(t('images.card.reached', 'Cap reached'))}</span>`;
  return '';
}

/**
 * The card's message, from the state: the cap reached (and whether today
 * is allowed), the warning share, or no cap.
 */
export function imageUsageCardMessage(state) {
  if (!state) return '';
  if (!state.capUsd) return t('images.card.noCapSet', 'No daily cap is set for OpenAI images on this relay.');
  if (state.reached && state.allowedToday) return t('images.card.reachedAllowed', 'Today\'s image spend has reached the daily cap; image turns run anyway, allowed for today in Settings → Providers → OpenAI API.');
  const banner = imageSpendBanner(state);
  return banner ? t('images.card.sentence', '{text}.', { text: banner.text }) : '';
}

/**
 * Today against the cap: the bar with the 80 % mark, "USD 1.20 of 5.00 ·
 * resets at midnight (relay time)"; without a cap the amount alone.
 * `markHtml`: the card's "money" mark for Tokens mode, after the label.
 */
export function renderImageUsageMeterHtml(state, { markHtml = '', label = t('images.meter.today', 'Today'), meterId = 'openai-images-daily-cap', testId = 'openai-image-usage' } = {}) {
  if (!state) return '';
  const today = imageSpendTodayUsd(state);
  const ratio = state.capUsd ? today / state.capUsd : null;
  // No grouping: RC3 printed "1234%" for a spend far over the cap. An English
  // UI keeps RC3's hand-made "25%" in any browser locale.
  const percentLabel = ratio === null ? '—' : fmtPercentText(Math.round(ratio * 100), { useGrouping: false });
  const width = ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));
  const markLeft = Math.round(OPENAI_IMAGE_CAP_WARN_RATIO * 100);
  const meta = state.capUsd
    ? t('images.meter.ofCap', '{today} of {cap} · resets at midnight (relay time)', { today: formatImageMoney(today), cap: bareAmount(state.capUsd) })
    : t('images.meter.noCap', '{today} today · no cap', { today: formatImageMoney(today) });
  const flags = state.estimatedUsd > 0 ? `<span class="plan-usage-flag">${escapeHtml(t('images.meter.estimated', 'estimated'))}</span>` : '';
  const markTitle = t('images.meter.mark', '{percent}: the warning mark', { percent: fmtPercentText(OPENAI_IMAGE_CAP_WARN_RATIO * 100) });
  const barLabel = t('images.meter.barLabel', 'Today: {percent} of the daily cap', { percent: percentLabel });
  const fill = `<span class="plan-usage-bar-fill" style="width:${width.toFixed(1)}%;background:${usageColor(ratio)}"></span>`; // i18n-ignore: markup
  const mark = `<span class="plan-usage-bar-mark" style="left:${markLeft}%" title="${escapeHtml(markTitle)}" aria-hidden="true"></span>`; // i18n-ignore: markup
  const bar = state.capUsd
    ? `<div class="plan-usage-bar plan-usage-bar-marked" role="img" aria-label="${escapeHtml(barLabel)}">
        ${fill}
        ${mark}
      </div>`
    : '';
  return `
    <div class="plan-usage-meter plan-usage-meter-primary" data-meter-id="${escapeHtml(meterId)}" data-testid="${escapeHtml(testId)}-meter">
      <div class="plan-usage-meter-head">
        <span class="plan-usage-meter-label">${escapeHtml(label)}${flags}${markHtml}</span>
        <span class="plan-usage-meter-pct">${escapeHtml(percentLabel)}</span>
      </div>
      ${bar}
      <div class="plan-usage-meter-meta" data-testid="${escapeHtml(testId)}-today">${escapeHtml(meta)}</div>
    </div>
  `;
}

// ---- The Qwen row of the same card ------------------------------------------
//
// `imageSpend.qwen`: the Qwen spend against its own cap, drawn under the
// OpenAI meter. The relay's own figures of it (these ids) give way.

export const QWEN_IMAGE_ROW_IDS = Object.freeze(['qwen-images-daily-cap', 'qwen-images-today', 'qwen-images-month']);

/** The Qwen row's meter: "Qwen images today", against its own cap. */
export function renderQwenImageUsageMeterHtml(qwen, { markHtml = '' } = {}) {
  return qwen ? renderImageUsageMeterHtml(qwen, { markHtml, label: t('images.meter.qwenToday', 'Qwen images today'), meterId: 'qwen-images-daily-cap', testId: 'qwen-image-usage' }) : '';
}

/** The Qwen row's figures: this month and its cap. */
export function qwenImageUsageCardFacts(qwen) {
  if (!qwen) return [];
  return [
    { id: 'qwen-images-month', label: t('images.card.qwenMonth', 'Qwen images this month'), value: formatImageMoney(qwen.monthUsd) },
    { id: 'qwen-images-cap', label: t('images.card.qwenCap', 'Qwen daily cap'), value: qwen.capUsd ? formatImageMoney(qwen.capUsd) : t('common.choice.noCap', 'No cap') },
  ];
}

/** The Qwen row's message: its cap reached or at the warning share, else ''. */
export function qwenImageUsageCardMessage(qwen) {
  if (!qwen?.capUsd) return '';
  if (qwen.reached && qwen.allowedToday) return t('images.card.qwenReachedAllowed', 'Today\'s Qwen image spend has reached its daily cap; Qwen image turns run anyway, allowed for today.');
  if (qwen.reached) return t('images.card.sentence', '{text}.', { text: t('images.banner.qwenReached', 'Daily Qwen image cap reached: Qwen image turns are refused until tomorrow (relay time) or until you allow more today in Settings → Providers → Qwen Image') });
  if (qwen.warning) return t('images.card.sentence', '{text}.', { text: t('images.banner.qwenWarning', 'Today\'s Qwen image spend: {amount}', { amount: todayAgainstCap(qwen) }) });
  return '';
}
