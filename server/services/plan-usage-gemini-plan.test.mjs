import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GEMINI_PLAN_QUOTA_CHECK_ACTION,
  GEMINI_PLAN_QUOTA_CHECK_HINT,
  GEMINI_PLAN_QUOTA_CHECK_TITLE,
  GEMINI_PLAN_QUOTA_NOTE,
  buildGeminiPlanCard,
  geminiPlanContextFillOf,
} from './plan-usage-gemini-plan.mjs';
import { usageCard } from './remote-relay-info.mjs';

// The Gemini (Google AI plan) usage card: ACP only (tokens, context), a note
// that quota is not reported, and "Check quota now" with the last answer.

const noteIds = (card) => card.notes.map((note) => note.id);

test('on, nothing checked: no meter, the not-reported note, and the Check quota now button with its telemetry tooltip', () => {
  const card = buildGeminiPlanCard({ enabled: true });
  assert.equal(card.provider, 'gemini-plan');
  assert.equal(card.label, 'Gemini (Google AI plan)');
  assert.equal(card.status, 'ok');
  assert.deepEqual(card.meters, [], 'no percent-left meter');
  assert.deepEqual(noteIds(card), ['gemini-plan-quota-not-reported']);
  assert.equal(card.notes[0].text, GEMINI_PLAN_QUOTA_NOTE);
  assert.match(GEMINI_PLAN_QUOTA_NOTE, /not reported over ACP; Plus has a weekly limit/);
  assert.deepEqual(card.actions, [{ id: GEMINI_PLAN_QUOTA_CHECK_ACTION, label: 'Check quota now', title: GEMINI_PLAN_QUOTA_CHECK_TITLE, hint: GEMINI_PLAN_QUOTA_CHECK_HINT, busy: false, tone: 'neutral' }]);
  assert.equal(card.limitsReported, undefined);
  assert.match(card.actions[0].title, /sends Google telemetry/);
  // Visible beside the button: a tooltip never shows on a phone.
  assert.equal(GEMINI_PLAN_QUOTA_CHECK_HINT, 'Runs agy usage once; that call sends Google telemetry.');
  assert.equal(card.capturedAt, null);
});

test('off: no card unless it has booked turns; then no button', () => {
  assert.equal(buildGeminiPlanCard({ enabled: false }), null);
  const kept = buildGeminiPlanCard({ enabled: false, hasTurns: true });
  assert.match(kept.message, /switched off/);
  assert.deepEqual(kept.actions, []);
});

test('the last check: one row per bucket with what is left, the reset and when it was checked', () => {
  const card = buildGeminiPlanCard({
    enabled: true,
    quota: {
      ok: true,
      checkedAt: '2031-01-01T10:00:00.000Z',
      note: 'Plus has a weekly limit.',
      buckets: [{ id: 'gemini-weekly', name: 'Gemini weekly', window: 'weekly', remainingFraction: 0.375, resetAt: '2031-01-08T00:00:00.000Z' }],
    },
  });
  const row = card.notes.find((note) => note.id === 'gemini-plan-quota-gemini-weekly');
  assert.deepEqual([row.label, row.value, row.hint], ['Gemini weekly', '37.5 % left', 'resets 2031-01-08 00:00 UTC · checked 2031-01-01 10:00 UTC']);
  assert.ok(noteIds(card).includes('gemini-plan-quota-note'));
  assert.equal(card.capturedAt, '2031-01-01T10:00:00.000Z');
  assert.deepEqual(card.meters, []);
});

test('a failed check is the quota error row, with its time and the reason', () => {
  const card = buildGeminiPlanCard({ enabled: true, quota: { ok: false, code: 'gemini-plan.quota_check_failed', message: 'agy usage ended with code 1', checkedAt: '2031-01-01T10:00:00.000Z' } });
  const row = card.notes.find((note) => note.id === 'gemini-plan-quota-error');
  assert.deepEqual([row.label, row.value, row.hint], ['Quota check', 'failed', '2031-01-01 10:00 UTC']);
  // The reason is said once (a remote reads every note's text).
  assert.equal(row.text, 'The quota check at 2031-01-01 10:00 UTC failed.');
  // A fact row shows label, value and time only: the reason is a sentence note the card shows.
  const reason = card.notes.find((note) => note.id === 'gemini-plan-quota-error-reason');
  assert.equal(reason.label, undefined);
  assert.equal(reason.text, 'Why: agy usage ended with code 1');
  const long = buildGeminiPlanCard({ enabled: true, quota: { ok: false, message: 'x'.repeat(900), checkedAt: '2031-01-01T10:00:00.000Z' } });
  assert.equal(long.notes.find((note) => note.id === 'gemini-plan-quota-error-reason').text.length, 'Why: '.length + 300);
  assert.equal(card.notes.filter((note) => /agy usage ended with code 1/.test(note.text)).length, 1);
  // relay_tool usage on a remote lists every note's text: the reason once.
  const remote = usageCard(card);
  assert.equal(remote.notes.filter((text) => /agy usage ended with code 1/.test(text)).length, 1);
  assert.ok(remote.notes.includes('Why: agy usage ended with code 1'));
});

test('a refusal before agy started names its own code in the reason; the check\'s own codes are not repeated', () => {
  const at = '2031-01-01T10:00:00.000Z';
  const why = (quota) => buildGeminiPlanCard({ enabled: true, quota: { ok: false, checkedAt: at, ...quota } }).notes.find((note) => note.id === 'gemini-plan-quota-error-reason').text;
  assert.equal(why({ code: 'gemini-plan.agy_hash', message: 'agy is not a listed build' }), 'Why: agy is not a listed build (gemini-plan.agy_hash)');
  assert.equal(why({ code: 'gemini-plan.cpu_unsupported', message: 'agy does not run on this processor' }), 'Why: agy does not run on this processor (gemini-plan.cpu_unsupported)');
  assert.equal(why({ code: 'gemini-plan.quota_check_timeout', message: 'agy usage did not answer in time' }), 'Why: agy usage did not answer in time');
  assert.equal(why({ code: 'not a code" <b>', message: 'x' }), 'Why: x');
});

test('agy 1.5.28+: a count-based bucket (no fraction) shows the count left and counts as a known quota', () => {
  const card = buildGeminiPlanCard({
    enabled: true,
    now: Date.parse('2031-01-01T11:00:00Z'),
    quota: {
      ok: true,
      checkedAt: '2031-01-01T10:00:00.000Z',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly', remainingFraction: 0.42, remainingAmount: null, resetAt: '2031-01-08T00:00:00.000Z' },
        { id: 'sample-requests', name: 'Sample requests', remainingFraction: null, remainingAmount: 1200, resetAt: '2031-01-02T00:00:00.000Z' },
        { id: 'none', name: 'No data', remainingFraction: null, remainingAmount: null, resetAt: null },
      ],
    },
  });
  const value = (id) => card.notes.find((note) => note.id === `gemini-plan-quota-${id}`).value;
  assert.deepEqual([value('gemini-weekly'), value('sample-requests'), value('none')], ['42 % left', '1,200 left', 'unknown']);
  assert.equal(card.notes.find((note) => note.id === 'gemini-plan-quota-sample-requests').text, 'Sample requests: 1,200 left, resets 2031-01-02 00:00 UTC (agy usage at 2031-01-01 10:00 UTC).');
  // A count alone is a known quota: no not-reported note, a reported limit.
  const countOnly = buildGeminiPlanCard({ enabled: true, quota: { ok: true, checkedAt: '2031-01-01T10:00:00.000Z', buckets: [{ id: 'r', name: 'R', remainingFraction: null, remainingAmount: 0, resetAt: null }] } });
  assert.ok(!noteIds(countOnly).includes('gemini-plan-quota-not-reported'));
  assert.equal(countOnly.limitsReported, true);
  assert.equal(countOnly.notes.find((note) => note.id === 'gemini-plan-quota-r').value, '0 left');
});

const WEEKLY = (fraction, resetAt = '2031-01-08T00:00:00.000Z') => ({
  ok: true,
  checkedAt: '2031-01-01T10:00:00.000Z',
  buckets: [{ id: 'gemini-weekly', name: 'Gemini weekly', remainingFraction: fraction, resetAt }],
});
const AT = Date.parse('2031-01-01T11:00:00Z');

test('the not-reported note shows only while no quota value is known', () => {
  assert.ok(noteIds(buildGeminiPlanCard({ enabled: true, now: AT })).includes('gemini-plan-quota-not-reported'), 'before the first check');
  assert.ok(noteIds(buildGeminiPlanCard({ enabled: true, now: AT, quota: { ok: false, message: 'x', checkedAt: '2031-01-01T10:00:00.000Z' } })).includes('gemini-plan-quota-not-reported'), 'a failed check');
  assert.ok(noteIds(buildGeminiPlanCard({ enabled: true, now: AT, quota: { ok: true, buckets: [], checkedAt: '2031-01-01T10:00:00.000Z' } })).includes('gemini-plan-quota-not-reported'), 'a check that named nothing');
  assert.ok(noteIds(buildGeminiPlanCard({ enabled: true, now: AT, quota: WEEKLY(null) })).includes('gemini-plan-quota-not-reported'), 'a bucket without a fraction');
  const known = buildGeminiPlanCard({ enabled: true, now: AT, quota: WEEKLY(0.375) });
  assert.ok(!noteIds(known).includes('gemini-plan-quota-not-reported'));
  assert.ok(!known.notes.some((note) => note.text === GEMINI_PLAN_QUOTA_NOTE));
  assert.ok(!noteIds(buildGeminiPlanCard({ enabled: true, now: AT, quota: WEEKLY(0) })).includes('gemini-plan-quota-not-reported'), 'none left is a value too');
});

test('a known quota counts as a reported limit for the modal header', () => {
  assert.equal(buildGeminiPlanCard({ enabled: true, now: AT, quota: WEEKLY(0.375) }).limitsReported, true);
  assert.equal(buildGeminiPlanCard({ enabled: true, now: AT }).limitsReported, undefined);
  assert.equal(buildGeminiPlanCard({ enabled: true, now: AT, quota: { ok: false, message: 'x' } }).limitsReported, undefined);
});

test('Check quota now is neutral while the quota is fine, amber (warn) when it failed or went stale', () => {
  const tone = (quota, now = AT) => buildGeminiPlanCard({ enabled: true, quota, now }).actions[0].tone;
  assert.equal(tone(null), 'neutral', 'nothing checked yet');
  assert.equal(tone(WEEKLY(0.375)), 'neutral', 'a fresh check');
  assert.equal(tone({ ok: false, message: 'x', checkedAt: '2031-01-01T10:00:00.000Z' }), 'warn', 'failed');
  assert.equal(tone(WEEKLY(0.375), Date.parse('2031-01-02T10:00:01Z')), 'warn', 'checked over a day ago');
  assert.equal(tone(WEEKLY(0.375, '2031-01-01T10:30:00.000Z')), 'warn', 'its reset has passed');
});

test('while a check runs the button says so and is busy', () => {
  assert.deepEqual(buildGeminiPlanCard({ enabled: true, checking: true }).actions[0].busy, true);
  assert.equal(buildGeminiPlanCard({ enabled: true, checking: true }).actions[0].label, 'Checking quota…');
});

test('the context fill of the open chat, from its gemini-plan runtime session only', () => {
  const row = { provider_type: 'gemini-plan', context_usage_json: JSON.stringify({ contextUsage: { totalTokens: 262144, maxTokens: 1048576 } }) };
  assert.deepEqual(geminiPlanContextFillOf(row), { used: 262144, size: 1048576 });
  assert.equal(geminiPlanContextFillOf({ ...row, provider_type: 'grok' }), null);
  assert.equal(geminiPlanContextFillOf({ provider_type: 'gemini-plan', context_usage_json: 'nope' }), null);
  assert.equal(geminiPlanContextFillOf(null), null);
  const card = buildGeminiPlanCard({ enabled: true, contextFill: geminiPlanContextFillOf(row) });
  const fill = card.notes.find((note) => note.id === 'gemini-plan-context');
  assert.deepEqual([fill.label, fill.value], ['Context of this chat', '262.1k of 1M (25 %)']);
  // Without a size: the tokens alone.
  assert.equal(buildGeminiPlanCard({ enabled: true, contextFill: { used: 1200, size: null } }).notes.find((note) => note.id === 'gemini-plan-context').value, '1.2k');
});
