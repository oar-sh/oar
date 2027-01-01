// The daily audio cap in Settings → Providers → OpenAI API: what the pipelines'
// audio steps (OpenAI speech) may cost this relay per day, and the owner's
// "allow past the cap for today". The relay keeps it as it keeps the image
// cap (POST /api/settings/openai: audioDailyCapUsd, allowAudioToday).

import { updateOpenAIAudioSpendSettings } from './api-client.js';
import { t } from './i18n-core.mjs';
import { formatImageMoney, normalizeImageSpendState, spendSettingsLineText } from './openai-image-spend.mjs';

const el = (id) => (typeof document === 'undefined' ? null : document.getElementById(id));
let allowedToday = false;
let dirty = false;
let busy = false;

function show(id, message) {
  const node = el(id);
  if (!node) return;
  node.textContent = message || '';
  if (id === 'openai-audio-spend-error') node.hidden = !message;
}

function renderAllow() {
  const button = el('openai-audio-allow-today-btn');
  if (button) button.textContent = allowedToday ? t('common.action.stopAllowing', 'Stop allowing') : t('images.cap.allowPast', 'Allow past the cap for today');
}

/** The audio spend state (the settings answer's audioSpendToday, or the audio_usage_updated event): the line under the cap. */
export function applyOpenAIAudioSpendState(raw) {
  const line = el('openai-audio-spend-line');
  if (!line) return;
  const state = normalizeImageSpendState(raw);
  // "Today USD x of y · this month USD z", as the image cap's line.
  line.textContent = spendSettingsLineText(raw, 'audio');
  line.dataset.state = state?.reached && !state?.allowedToday ? 'error' : (state?.warning ? 'warning' : 'saved');
}

/** The cap from an OpenAI settings answer; only an answer that names it changes it, never while it is edited. */
export function applyOpenAIAudioCapSettings(settings = {}) {
  bind();
  if (!settings || !Object.prototype.hasOwnProperty.call(settings, 'audioDailyCapUsd')) return;
  allowedToday = settings.audioAllowedToday === true;
  renderAllow();
  const input = el('openai-audio-cap-input');
  if (input && !dirty) input.value = String(Number(settings.audioDailyCapUsd) || 0);
  if (Object.prototype.hasOwnProperty.call(settings, 'audioSpendToday')) applyOpenAIAudioSpendState(settings.audioSpendToday);
}

async function update(patch, done) {
  if (busy) return;
  busy = true;
  show('openai-audio-spend-error', '');
  try {
    const result = await updateOpenAIAudioSpendSettings(patch);
    dirty = false;
    if (result) applyOpenAIAudioCapSettings(result);
    show('openai-audio-spend-status', done);
  } catch (error) {
    show('openai-audio-spend-error', error?.message || t('images.audioCap.updateFailed', 'Could not update the audio cap.'));
  } finally {
    busy = false;
  }
}

function save() {
  const input = el('openai-audio-cap-input');
  const value = Number(String(input?.value ?? '').trim());
  // A positive cap below a cent would round to 0, which is no cap.
  if (input?.validity?.badInput || !Number.isFinite(value) || value < 0 || value > 10000 || (value > 0 && value < 0.01)) {
    show('openai-audio-spend-error', t('images.audioCap.invalid', 'Enter a number of US dollars: 0 (no cap), or 0.01 to 10000.'));
    input?.focus?.();
    return;
  }
  const cap = Math.round(value * 100) / 100;
  void update({ audioDailyCapUsd: cap }, cap > 0
    ? t('images.audioCap.saved', 'Daily audio cap saved: {amount}.', { amount: formatImageMoney(cap) })
    : t('images.audioCap.off', 'Daily audio cap off: audio steps are not stopped by spend.'));
}

function bind() {
  const input = el('openai-audio-cap-input');
  if (!input || input.dataset.audioCapBound === '1') return;
  input.dataset.audioCapBound = '1';
  input.addEventListener('input', () => { dirty = true; });
  el('openai-audio-cap-save-btn')?.addEventListener('click', save);
  el('openai-audio-allow-today-btn')?.addEventListener('click', () => {
    const allow = !allowedToday;
    void update({ allowAudioToday: allow }, allow
      ? t('images.audioCap.allowed', 'Audio steps are allowed past the cap until the end of the relay\'s day.')
      : t('images.audioCap.stopped', 'Audio steps stop at the cap again.'));
  });
}
