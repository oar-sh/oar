// "Stop idle session workers after" in Settings › General: a slider of
// 1 … 24 h with one step past 24 h for Never (the default). A relay setting:
// the relay reads it at every sweep, so a change applies at once. The slider
// is bound here (no inline handlers); settings-modal.js calls
// refreshIdleWorkerStopSetting when the modal opens.

import { apiFetch } from './api-client.js';
import { showTransientRelayNotice } from './store.js';
import {
  DEFAULT_IDLE_WORKER_STOP_HOURS,
  IDLE_WORKER_STOP_NEVER,
  formatIdleWorkerStopLabel,
  idleWorkerStopHoursFromSlider,
  idleWorkerStopSliderValue,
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
    if (!result) throw new Error('Failed to update when idle session workers are stopped.');
    hours = Number.isFinite(Number(result.hours)) ? Number(result.hours) : requested;
    showTransientRelayNotice(hours === IDLE_WORKER_STOP_NEVER
      ? 'Idle session workers are never stopped.'
      : `The worker of a session idle for ${formatIdleWorkerStopLabel(hours)} is stopped; the session wakes on its next message.`);
  } catch (error) {
    globalThis.alert?.(error?.message || 'Failed to update when idle session workers are stopped.');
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
