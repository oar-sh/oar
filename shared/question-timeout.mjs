export const DEFAULT_QUESTION_TIMEOUT_MS = 8 * 60 * 60_000;
export const QUESTION_TIMEOUT_CONTINUATION_TEXT = "[No user response before timeout — continue according to the current relay mode.]";

/**
 * Absolute expiry for a relay question. Only an actual finite number is
 * honored (including 0); anything else — absent, `null`, strings, junk —
 * falls back to the default. The strictness is deliberate: coercing here is
 * how `Number(null) === 0` silently produced questions that expired the
 * moment they were created (the pre-2026-09 relay-question-ui e2e flake),
 * and for a timeout the safe failure direction is "lives 8h", never
 * "expires now".
 */
export function questionExpiresAt(createdAt, timeoutMs = DEFAULT_QUESTION_TIMEOUT_MS) {
  const normalizedTimeoutMs = Number.isFinite(timeoutMs)
    ? Math.max(0, Math.trunc(timeoutMs))
    : DEFAULT_QUESTION_TIMEOUT_MS;
  return new Date(new Date(createdAt).getTime() + normalizedTimeoutMs).toISOString();
}

// The Safety check timeout (Settings → Security): how long a person-only
// Safety check card of a Claude session waits for its answer, in whole
// minutes. 0 means as long as any other question (DEFAULT_QUESTION_TIMEOUT_MS).
export const SAFETY_CHECK_TIMEOUT_MAX_MINUTES = DEFAULT_QUESTION_TIMEOUT_MS / 60_000;
export const DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES = 10;

/** Whole minutes in 0 … 480; junk (absent, empty, not a number) is the fallback. */
export function normalizeSafetyCheckTimeoutMinutes(value, fallback = DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(SAFETY_CHECK_TIMEOUT_MAX_MINUTES, Math.max(0, Math.round(numeric)));
}

/** The card's deadline in ms; 0 minutes is the default question timeout. */
export function safetyCheckTimeoutMinutesToMs(minutes) {
  const normalized = normalizeSafetyCheckTimeoutMinutes(minutes);
  return normalized > 0 ? normalized * 60_000 : DEFAULT_QUESTION_TIMEOUT_MS;
}

export const DEFAULT_SAFETY_CHECK_TIMEOUT_MS = safetyCheckTimeoutMinutesToMs(DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES);

export function parseSafetyCheckTimeoutUpdate(value) {
  const minutes = normalizeSafetyCheckTimeoutMinutes(value, null);
  if (minutes === null) return { ok: false, error: 'safetyCheckTimeoutMinutes must be a number' };
  return { ok: true, minutes };
}

/** The fields every Claude settings payload carries for the Safety check timeout input. */
export function safetyCheckTimeoutSettingsFields(settings = {}) {
  return {
    safetyCheckTimeoutMinutes: normalizeSafetyCheckTimeoutMinutes(settings?.safetyCheckTimeoutMinutes),
    safetyCheckTimeoutMaxMinutes: SAFETY_CHECK_TIMEOUT_MAX_MINUTES,
    safetyCheckTimeoutDefaultMinutes: DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES,
  };
}

/**
 * What a delivery's `settings` does to the worker's Safety check timeout (ms):
 * an absent or junk `claudeSafetyCheckTimeoutMs` (an older relay) keeps the
 * last known value.
 */
export function resolveDeliveredSafetyCheckTimeoutMs(current, settings) {
  const kept = Number.isFinite(current) && current > 0 ? current : DEFAULT_SAFETY_CHECK_TIMEOUT_MS;
  if (!settings || typeof settings !== 'object' || settings.claudeSafetyCheckTimeoutMs === null) return kept;
  const delivered = Number(settings.claudeSafetyCheckTimeoutMs);
  if (!Number.isFinite(delivered) || delivered <= 0) return kept;
  return Math.min(DEFAULT_QUESTION_TIMEOUT_MS, Math.trunc(delivered));
}
