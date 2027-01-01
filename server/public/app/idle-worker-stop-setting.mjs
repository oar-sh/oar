// "Stop idle session workers after" (app_settings key idle_worker_stop_hours):
// the relay stops the worker (the CLI and the worker process) of a session
// that has been idle this many hours; the session stays and its next message
// starts the worker again. 0 is Never, the default.
//
// The Settings slider runs 1 … 24 h in 1 h steps and one step past 24 h
// (IDLE_WORKER_STOP_SLIDER_NEVER) is Never; the relay stores 0 for it.
//
// The relay imports this module too (its routes); the route errors here stay
// English, the labels are the page's.

import { t, tp } from './i18n-core.mjs';

export const IDLE_WORKER_STOP_SETTING_KEY = 'idle_worker_stop_hours';
export const IDLE_WORKER_STOP_HOURS_MIN = 1;
export const IDLE_WORKER_STOP_HOURS_MAX = 24;
export const IDLE_WORKER_STOP_NEVER = 0;
export const DEFAULT_IDLE_WORKER_STOP_HOURS = IDLE_WORKER_STOP_NEVER;
export const IDLE_WORKER_STOP_SLIDER_NEVER = IDLE_WORKER_STOP_HOURS_MAX + 1;
const HOUR_MS = 60 * 60_000;

/** Hours 1 … 24, or 0 (Never); `fallback` for a value that is no number. */
export function normalizeIdleWorkerStopHours(value, fallback = DEFAULT_IDLE_WORKER_STOP_HOURS) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  if (typeof value === 'boolean') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const hours = Math.round(number);
  if (hours <= 0 || hours > IDLE_WORKER_STOP_HOURS_MAX) return IDLE_WORKER_STOP_NEVER;
  return hours;
}

/** An unset or unreadable setting is Never. */
export function readIdleWorkerStopHoursSetting(storedValue) {
  return normalizeIdleWorkerStopHours(storedValue);
}

export function parseIdleWorkerStopHoursUpdate(value) {
  const hours = normalizeIdleWorkerStopHours(value, null);
  if (hours === null) return { ok: false, error: 'hours must be a number (0 for never)' }; // i18n-ignore: route error
  return { ok: true, hours };
}

export function idleWorkerStopMs(hours) {
  return normalizeIdleWorkerStopHours(hours) * HOUR_MS;
}

/** The slider's position for stored hours: Never sits one step past 24 h. */
export function idleWorkerStopSliderValue(hours) {
  const normalized = normalizeIdleWorkerStopHours(hours);
  return normalized === IDLE_WORKER_STOP_NEVER ? IDLE_WORKER_STOP_SLIDER_NEVER : normalized;
}

/** The hours a slider position stands for (the last step is Never: 0). */
export function idleWorkerStopHoursFromSlider(value) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number) || number >= IDLE_WORKER_STOP_SLIDER_NEVER) return IDLE_WORKER_STOP_NEVER;
  return Math.max(IDLE_WORKER_STOP_HOURS_MIN, number);
}

export function formatIdleWorkerStopLabel(hours) {
  const normalized = normalizeIdleWorkerStopHours(hours);
  if (normalized === IDLE_WORKER_STOP_NEVER) return t('bots.idleStop.never', 'Never');
  return tp('bots.idleStop.hours', { one: '{count} hour', other: '{count} hours' }, { count: normalized });
}

// "Grace period when the relay stops a worker" (app_settings key
// worker_stop_grace_ms): before the relay ends a session worker by force, it
// asks the worker to stop and waits up to this long for it to end on its own,
// so the worker's cleanup runs (a turn's usage booked, its CLI ended). 0 asks
// nothing and stops at once, as before 0.9.51. Several workers stopped
// together share one such wait.

export const WORKER_STOP_GRACE_SETTING_KEY = 'worker_stop_grace_ms';
export const WORKER_STOP_GRACE_MS_MIN = 0;
export const WORKER_STOP_GRACE_MS_MAX = 30_000;
export const WORKER_STOP_GRACE_MS_STEP = 500;
export const DEFAULT_WORKER_STOP_GRACE_MS = 3_000;

/** Milliseconds 0 … 30000; `fallback` for a value that is no number. */
export function normalizeWorkerStopGraceMs(value, fallback = DEFAULT_WORKER_STOP_GRACE_MS) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(WORKER_STOP_GRACE_MS_MAX, Math.max(WORKER_STOP_GRACE_MS_MIN, Math.round(number)));
}

/** An unset or unreadable setting is the default. */
export function readWorkerStopGraceSetting(storedValue) {
  return normalizeWorkerStopGraceMs(storedValue);
}

/** An update outside 0 … 30000 is refused, not clamped. */
export function parseWorkerStopGraceUpdate(value) {
  const number = normalizeWorkerStopGraceMs(value, null);
  const raw = Number(value);
  if (number === null || raw < WORKER_STOP_GRACE_MS_MIN || raw > WORKER_STOP_GRACE_MS_MAX) {
    return { ok: false, error: `ms must be a number from ${WORKER_STOP_GRACE_MS_MIN} to ${WORKER_STOP_GRACE_MS_MAX}` }; // i18n-ignore: route error
  }
  return { ok: true, ms: number };
}

export function formatWorkerStopGraceLabel(ms) {
  const value = normalizeWorkerStopGraceMs(ms);
  if (value === 0) return t('bots.stopGrace.none', 'None');
  const seconds = value / 1000;
  return t('bots.stopGrace.seconds', '{seconds} s', { seconds: Number.isInteger(seconds) ? seconds : seconds.toFixed(1) });
}
