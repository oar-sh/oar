import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_QUESTION_TIMEOUT_MS,
  DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES,
  DEFAULT_SAFETY_CHECK_TIMEOUT_MS,
  SAFETY_CHECK_TIMEOUT_MAX_MINUTES,
  normalizeSafetyCheckTimeoutMinutes,
  parseSafetyCheckTimeoutUpdate,
  questionExpiresAt,
  resolveDeliveredSafetyCheckTimeoutMs,
  safetyCheckTimeoutMinutesToMs,
  safetyCheckTimeoutSettingsFields,
} from './question-timeout.mjs';

const CREATED_AT = '2026-09-01T20:42:29.371Z';
const createdMs = new Date(CREATED_AT).getTime();

function expiresMs(timeoutMs) {
  return new Date(questionExpiresAt(CREATED_AT, timeoutMs)).getTime();
}

test('a missing timeout falls back to the 8h default', () => {
  assert.equal(expiresMs(undefined), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
  assert.equal(new Date(questionExpiresAt(CREATED_AT)).getTime(), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
});

test('null falls back to the default instead of collapsing to zero', () => {
  // Regression: the route feeds normalizeTimeoutMs(req.body.timeout_ms) in,
  // which is null when the caller omits timeout_ms. null skips a default
  // parameter and Number(null) === 0, so questions expired at creation and the
  // 10s sweeper killed them before anyone could answer (relay-question-ui:82).
  assert.equal(expiresMs(null), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
});

test('non-number junk falls back to the default', () => {
  assert.equal(expiresMs(NaN), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
  assert.equal(expiresMs('soon'), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
  assert.equal(expiresMs(Infinity), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
  // Strings are junk even when numeric-looking: a timeout must fail toward
  // "lives the default", never toward an accidental early expiry.
  assert.equal(expiresMs('5000'), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
  assert.equal(expiresMs(''), createdMs + DEFAULT_QUESTION_TIMEOUT_MS);
});

test('explicit finite timeouts are honored, including zero', () => {
  assert.equal(expiresMs(120000), createdMs + 120000);
  assert.equal(expiresMs(0), createdMs);
  assert.equal(expiresMs(-5000), createdMs, 'negative clamps to zero');
  assert.equal(expiresMs(1500.9), createdMs + 1500, 'fractional truncates');
});

test('the Safety check timeout: 10 min by default, whole minutes in 0 … 480, 0 is the 8 h of any other question', () => {
  assert.equal(DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES, 10);
  assert.equal(SAFETY_CHECK_TIMEOUT_MAX_MINUTES, 480);
  assert.equal(DEFAULT_SAFETY_CHECK_TIMEOUT_MS, 10 * 60_000);
  for (const junk of [undefined, null, '', '  ', 'soon', NaN, Infinity, {}, [], true]) {
    assert.equal(normalizeSafetyCheckTimeoutMinutes(junk), 10, String(junk));
  }
  assert.equal(normalizeSafetyCheckTimeoutMinutes('3'), 3);
  assert.equal(normalizeSafetyCheckTimeoutMinutes(2.6), 3);
  assert.equal(normalizeSafetyCheckTimeoutMinutes(-5), 0);
  assert.equal(normalizeSafetyCheckTimeoutMinutes(9999), 480);
  assert.equal(safetyCheckTimeoutMinutesToMs(3), 3 * 60_000);
  assert.equal(safetyCheckTimeoutMinutesToMs(0), DEFAULT_QUESTION_TIMEOUT_MS, '0 falls back to 8 h');
  assert.equal(safetyCheckTimeoutMinutesToMs(480), DEFAULT_QUESTION_TIMEOUT_MS);
  assert.equal(safetyCheckTimeoutMinutesToMs(undefined), 10 * 60_000);
});

test('a Safety check timeout update: a number is saved, anything else is refused', () => {
  assert.deepEqual(parseSafetyCheckTimeoutUpdate(0), { ok: true, minutes: 0 });
  assert.deepEqual(parseSafetyCheckTimeoutUpdate('15'), { ok: true, minutes: 15 });
  for (const junk of [undefined, null, '', 'ten', {}]) {
    assert.deepEqual(parseSafetyCheckTimeoutUpdate(junk), { ok: false, error: 'safetyCheckTimeoutMinutes must be a number' });
  }
  assert.deepEqual(safetyCheckTimeoutSettingsFields({ safetyCheckTimeoutMinutes: 4 }), {
    safetyCheckTimeoutMinutes: 4, safetyCheckTimeoutMaxMinutes: 480, safetyCheckTimeoutDefaultMinutes: 10,
  });
  assert.equal(safetyCheckTimeoutSettingsFields().safetyCheckTimeoutMinutes, 10);
});

test('a delivery sets the worker\'s Safety check timeout; an older relay\'s delivery keeps the last one', () => {
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(DEFAULT_SAFETY_CHECK_TIMEOUT_MS, { claudeSafetyCheckTimeoutMs: 180_000 }), 180_000);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(180_000, {}), 180_000);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(180_000, undefined), 180_000);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(180_000, { claudeSafetyCheckTimeoutMs: null }), 180_000);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(180_000, { claudeSafetyCheckTimeoutMs: 'x' }), 180_000);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(180_000, { claudeSafetyCheckTimeoutMs: 0 }), 180_000);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(undefined, {}), DEFAULT_SAFETY_CHECK_TIMEOUT_MS);
  assert.equal(resolveDeliveredSafetyCheckTimeoutMs(180_000, { claudeSafetyCheckTimeoutMs: 10 * DEFAULT_QUESTION_TIMEOUT_MS }), DEFAULT_QUESTION_TIMEOUT_MS, 'capped at 8 h');
});
