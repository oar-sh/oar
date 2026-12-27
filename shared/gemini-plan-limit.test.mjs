import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GEMINI_PLAN_LIMIT_CODE,
  GEMINI_PLAN_LIMIT_KIND,
  isGeminiPlanLimitFailure,
  looksLikeGeminiPlanExhaustion,
} from './gemini-plan-limit.mjs';

// The exhaustion classifier: what a failed gemini-plan turn must say to be
// taken as the plan's limit (and paused) rather than an ordinary failure.

test('429, RESOURCE_EXHAUSTED, quota and limit texts look like exhaustion', () => {
  for (const message of [
    'Request failed with status 429',
    'RESOURCE_EXHAUSTED: try again later',
    'resource exhausted',
    'You have exceeded your quota',
    'Weekly limit reached for this account',
    'rate limit hit',
  ]) {
    assert.equal(looksLikeGeminiPlanExhaustion(new Error(message)), true, message);
  }
});

test('a 429 status alone counts, on the error or in its ACP data', () => {
  assert.equal(looksLikeGeminiPlanExhaustion({ message: 'upstream error', status: 429 }), true);
  assert.equal(looksLikeGeminiPlanExhaustion(Object.assign(new Error('Internal error'), { acp: { code: -32603, data: { status: 429 } } })), true);
  assert.equal(looksLikeGeminiPlanExhaustion({ message: 'upstream error', status: 500 }), false);
});

test('the ACP data text is read too', () => {
  const error = Object.assign(new Error('Internal error'), { acp: { code: -32603, data: { details: 'RESOURCE_EXHAUSTED' } } });
  assert.equal(looksLikeGeminiPlanExhaustion(error), true);
  assert.equal(looksLikeGeminiPlanExhaustion(Object.assign(new Error('Internal error'), { acp: { code: -32603, data: 'quota' } })), true);
});

test('the context window is not the plan limit; other failures are not either', () => {
  for (const message of [
    'context window limit exceeded',
    'prompt is too long: over the limit',
    'max tokens limit',
    'token limit reached for this prompt',
    'agy exited with code 1',
    'turn stalled',
    '',
  ]) {
    assert.equal(looksLikeGeminiPlanExhaustion(new Error(message)), false, message);
  }
  assert.equal(looksLikeGeminiPlanExhaustion(null), false);
  // A plain-word quota beats the context exclusion: quota is never the window.
  assert.equal(looksLikeGeminiPlanExhaustion(new Error('context: quota exceeded')), true);
});

test('the terminal error is recognised by its kind or its code', () => {
  assert.equal(GEMINI_PLAN_LIMIT_CODE, 'gemini-plan.quota');
  assert.equal(isGeminiPlanLimitFailure({ kind: GEMINI_PLAN_LIMIT_KIND }), true);
  assert.equal(isGeminiPlanLimitFailure({ kind: 'gemini-plan-turn-failed', stableCode: 'gemini-plan.quota' }), true);
  assert.equal(isGeminiPlanLimitFailure({ code: 'GEMINI-PLAN.QUOTA' }), true);
  assert.equal(isGeminiPlanLimitFailure({ kind: 'gemini-plan-turn-failed', code: 'gemini-plan.turn-error' }), false);
  assert.equal(isGeminiPlanLimitFailure({ kind: 'claude-usage-limit' }), false);
  assert.equal(isGeminiPlanLimitFailure(null), false);
});
