// "Stop idle session workers after" in Settings › General: a slider of
// 1 … 24 h with one step past 24 h for Never (the default). A relay setting:
// the relay reads it at every sweep, so a change applies at once. The slider
// is bound here (no inline handlers); settings-modal.js calls
// refreshIdleWorkerStopSetting when the modal opens.

import { apiFetch } from './api-client.js';
import { showTransientRelayNotice } from './store.js';
import { t } from './i18n-core.mjs';
import {
  DEFAULT_IDLE_WORKER_STOP_HOURS,
  DEFAULT_WORKER_STOP_GRACE_MS,
  IDLE_WORKER_STOP_NEVER,
  formatIdleWorkerStopLabel,
  formatWorkerStopGraceLabel,
  idleWorkerStopHoursFromSlider,
  idleWorkerStopSliderValue,
  normalizeWorkerStopGraceMs,
} from './idle-worker-stop-setting.mjs';

const SLIDER_ID = 'idle-worker-stop-slider';
const LABEL_ID = 'idle-worker-stop-value';
const ROUTE = '/api/settings/idle-worker-stop';

let hours = DEFAULT_IDLE_WORKER_STOP_HOURS;
let updateInFlight = false;

export function loadIdleWorkerStopSetting() {
  return apiFetch(ROUTE);
}

export function saveIdleWorkerStopSetting(value) {
  return apiFetch(ROUTE, { method: 'POST', body: JSON.stringify({ hours: Number(value) }) });
}

function elements(doc = globalThis.document) {
  return {
    slider: doc?.getElementById?.(SLIDER_ID) || null,
    label: doc?.getElementById?.(LABEL_ID) || null,
  };
}

export function syncIdleWorkerStopSlider(doc = globalThis.document) {
  const { slider, label } = elements(doc);
  if (slider) {
    slider.value = String(idleWorkerStopSliderValue(hours));
    slider.disabled = updateInFlight;
  }
  if (label) label.textContent = formatIdleWorkerStopLabel(hours);
}

/** Live label feedback while dragging; nothing is saved until change fires. */
export function previewIdleWorkerStopSetting(sliderValue, doc = globalThis.document) {
  const { label } = elements(doc);
  if (label) label.textContent = formatIdleWorkerStopLabel(idleWorkerStopHoursFromSlider(sliderValue));
}

export async function refreshIdleWorkerStopSetting(doc = globalThis.document) {
  bindIdleWorkerStopSlider(doc);
  syncIdleWorkerStopSlider(doc);
  try {
    const result = await loadIdleWorkerStopSetting();
    if (result && Number.isFinite(Number(result.hours))) hours = Number(result.hours);
  } catch {
    // Keep the last known value; the setting is not critical.
  } finally {
    syncIdleWorkerStopSlider(doc);
  }
}

export async function updateIdleWorkerStopSetting(sliderValue, doc = globalThis.document) {
  if (updateInFlight) {
    syncIdleWorkerStopSlider(doc);
    return;
  }
  const requested = idleWorkerStopHoursFromSlider(sliderValue);
  updateInFlight = true;
  syncIdleWorkerStopSlider(doc);
  try {
    const result = await saveIdleWorkerStopSetting(requested);
    if (!result) throw new Error(t('bots.idleStop.failed', 'Failed to update when idle session workers are stopped.'));
    hours = Number.isFinite(Number(result.hours)) ? Number(result.hours) : requested;
    showTransientRelayNotice(hours === IDLE_WORKER_STOP_NEVER
      ? t('bots.idleStop.savedNever', 'Idle session workers are never stopped.')
      : t('bots.idleStop.saved', 'The worker of a session idle for {hours} is stopped; the session wakes on its next message.', { hours: formatIdleWorkerStopLabel(hours) }));
  } catch (error) {
    globalThis.alert?.(error?.message || t('bots.idleStop.failed', 'Failed to update when idle session workers are stopped.'));
  } finally {
    updateInFlight = false;
    syncIdleWorkerStopSlider(doc);
  }
}

export function bindIdleWorkerStopSlider(doc = globalThis.document) {
  const { slider } = elements(doc);
  if (!slider || slider.dataset.idleStopBound === 'true') return;
  slider.dataset.idleStopBound = 'true';
  slider.addEventListener('input', () => previewIdleWorkerStopSetting(slider.value, doc));
  slider.addEventListener('change', () => { void updateIdleWorkerStopSetting(slider.value, doc); });
}

// "Grace period when the relay stops a worker" in Settings › General: a
// slider of 0 … 30 s in 0.5 s steps (3 s by default). A relay setting: every
// stop reads it, so a change applies at once. The slider is bound here (no
// inline handlers); settings-modal.js calls refreshWorkerStopGraceSetting
// when the modal opens.

const GRACE_SLIDER_ID = 'worker-stop-grace-slider';
const GRACE_LABEL_ID = 'worker-stop-grace-value';
const GRACE_ROUTE = '/api/settings/worker-stop-grace';

let graceMs = DEFAULT_WORKER_STOP_GRACE_MS;
let graceUpdateInFlight = false;

function graceElements(doc = globalThis.document) {
  return {
    slider: doc?.getElementById?.(GRACE_SLIDER_ID) || null,
    label: doc?.getElementById?.(GRACE_LABEL_ID) || null,
  };
}

export function syncWorkerStopGraceSlider(doc = globalThis.document) {
  const { slider, label } = graceElements(doc);
  if (slider) {
    slider.value = String(graceMs);
    slider.disabled = graceUpdateInFlight;
  }
  if (label) label.textContent = formatWorkerStopGraceLabel(graceMs);
}

export async function refreshWorkerStopGraceSetting(doc = globalThis.document) {
  bindWorkerStopGraceSlider(doc);
  syncWorkerStopGraceSlider(doc);
  try {
    const result = await apiFetch(GRACE_ROUTE);
    if (result && Number.isFinite(Number(result.ms))) graceMs = normalizeWorkerStopGraceMs(result.ms);
  } catch {
    // Keep the last known value; the setting is not critical.
  } finally {
    syncWorkerStopGraceSlider(doc);
  }
}

export async function updateWorkerStopGraceSetting(sliderValue, doc = globalThis.document) {
  if (graceUpdateInFlight) {
    syncWorkerStopGraceSlider(doc);
    return;
  }
  const requested = normalizeWorkerStopGraceMs(sliderValue);
  graceUpdateInFlight = true;
  syncWorkerStopGraceSlider(doc);
  try {
    const result = await apiFetch(GRACE_ROUTE, { method: 'POST', body: JSON.stringify({ ms: requested }) });
    if (!result) throw new Error(t('bots.stopGrace.failed', 'Failed to update the worker stop grace period.'));
    graceMs = Number.isFinite(Number(result.ms)) ? normalizeWorkerStopGraceMs(result.ms) : requested;
    showTransientRelayNotice(graceMs === 0
      ? t('bots.stopGrace.savedNone', 'The relay stops session workers at once, without asking them first.')
      : t('bots.stopGrace.saved', 'The relay asks a session worker to stop and gives it {grace} before it ends it.', { grace: formatWorkerStopGraceLabel(graceMs) }));
  } catch (error) {
    globalThis.alert?.(error?.message || t('bots.stopGrace.failed', 'Failed to update the worker stop grace period.'));
  } finally {
    graceUpdateInFlight = false;
    syncWorkerStopGraceSlider(doc);
  }
}

export function bindWorkerStopGraceSlider(doc = globalThis.document) {
  const { slider, label } = graceElements(doc);
  if (!slider || slider.dataset.workerStopGraceBound === 'true') return;
  slider.dataset.workerStopGraceBound = 'true';
  slider.addEventListener('input', () => {
    if (label) label.textContent = formatWorkerStopGraceLabel(slider.value);
  });
  slider.addEventListener('change', () => { void updateWorkerStopGraceSetting(slider.value, doc); });
}
