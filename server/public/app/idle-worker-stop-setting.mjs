// "Stop idle session workers after" (app_settings key idle_worker_stop_hours):
// the relay stops the worker (the CLI and the worker process) of a session
// that has been idle this many hours; the session stays and its next message
// starts the worker again. 0 is Never, the default.
//
// The Settings slider runs 1 … 24 h in 1 h steps and one step past 24 h
// (IDLE_WORKER_STOP_SLIDER_NEVER) is Never; the relay stores 0 for it.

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
  if (hours === null) return { ok: false, error: 'hours must be a number (0 for never)' };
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
  if (normalized === IDLE_WORKER_STOP_NEVER) return 'Never';
  return normalized === 1 ? '1 hour' : `${normalized} hours`;
}
